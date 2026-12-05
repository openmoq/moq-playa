/**
 * Media publication for the broadcast example, DOM-free so the concurrency
 * and wire contracts are unit-testable.
 *
 * WebCodecs chunk callbacks are synchronous and void — they must never be
 * given an async handler directly, because under backpressure several
 * handler invocations would interleave at their first await: two video
 * chunks could read the same object ID before either increments it, and a
 * keyframe's stream rotation could close a subgroup a delta frame is still
 * writing to. Publication is therefore an explicit BOUNDED QUEUE per media
 * type with a single-flight pump: `publish*` are synchronous enqueues, and
 * all state (object IDs, group IDs, the open subgroup) is read and written
 * only inside the pump, so IDs are unique and ordered by construction.
 *
 * Backpressure is bounded, with codec-safe overflow behavior:
 * - VIDEO: a full queue means continuity is lost — queued dependents are
 *   invalidated (dropped) and further dependents are dropped until the next
 *   keyframe opens a fresh group at Object 0.
 * - AUDIO: chunks are independently decodable (one per group), so the
 *   OLDEST queued chunk is dropped, favoring live latency.
 *
 * Wire behavior binds to the NEGOTIATED draft supplied at construction:
 * LOC extension properties use `locWireProfileForDraft(draft)` (draft-18's
 * vi64 codec diverges from the QUIC varint), and on draft-18 every subgroup
 * this original publisher opens sets the mandatory FIRST_OBJECT bit
 * (draft-18 §2.2); draft-14/16 bytes are unchanged.
 *
 * One instance is bound to ONE connection for its whole life — a broadcast
 * generation. A restart builds a fresh publisher (aliases start unset, so
 * nothing can be sent through a stale alias before the relay subscribes),
 * and `retire()` makes the old generation inert: queued work is dropped,
 * in-flight work is awaited by `drain()`, and late enqueues are ignored —
 * an old generation can never write to a replacement session.
 */
import { encodeLocHeaders, locWireProfileForDraft, type LocVersion } from '@openmoq/loc';
import type { DraftVersion } from '@openmoq/transport';
import { isRequestStreamDraft } from '@openmoq/transport';

/** The subset of MoqtConnection the media publication path uses. */
export interface MediaPublishConnection {
  openSubgroup(
    alias: unknown,
    groupId: unknown,
    subgroupId: unknown,
    options: Record<string, unknown>,
  ): Promise<bigint>;
  sendObject(streamId: bigint, objectId: unknown, payload: Uint8Array, extensions?: Uint8Array): Promise<void>;
  closeSubgroup(streamId: bigint): Promise<void>;
}

export interface VideoChunkMeta {
  isKeyframe: boolean;
  /**
   * WebCodecs chunk timestamp in microseconds. Its base is browser-defined
   * (and may differ between the audio and video tracks), so the publisher
   * rebases it per track using the capture-time anchor. Without a capture
   * observation, the first enqueue supplies the anchor.
   * @see draft-ietf-moq-loc-04 §2.3.1.1
   */
  timestampUs: number;
  /** Codec description (decoder config) to ride as the LOC videoConfig. */
  videoConfig?: Uint8Array;
}

export interface AudioChunkMeta {
  /** WebCodecs chunk timestamp in microseconds; rebased like {@link VideoChunkMeta.timestampUs}. */
  timestampUs: number;
}

export interface MediaPublisherOptions {
  onObject?: (alias: bigint, group: bigint, object: bigint) => void;
  /** Wraps a bigint as the wire integer type (the example passes `varint`). */
  wrapInt: (n: bigint) => unknown;
  /** NEGOTIATED MoQT draft — selects the LOC wire profile and, on draft 18+,
   *  the mandatory FIRST_OBJECT subgroup bit. Typed (not `number`) so an
   *  unsupported draft cannot silently inherit draft-16 LOC behavior. */
  draft: DraftVersion;
  /** LOC draft to emit: 1 (default), 4 or 5. */
  locVersion?: LocVersion;
  /**
   * WebCodecs codec strings for the LOC-05 Codec String property, which rides
   * on every object of the track. Ignored for LOC-01 and LOC-04. Pass the
   * strings the catalog advertises so the two agree.
   * @see draft-ietf-moq-loc-05 §2.3.1.3
   */
  codecStrings?: { video?: string; audio?: string };
  /**
   * Wall clock in microseconds since the Unix epoch, used to anchor each
   * track's capture timestamp. Injectable for tests. Default:
   * `() => Date.now() * 1000`.
   */
  wallClockUs?: () => number;
  /** Failure sink — publication errors are contained, never unhandled. */
  onError?: (context: string, err: unknown) => void;
  /** Counter sink for UI updates: called after each published object. */
  onCounts?: (videoFrames: number, audioChunks: number) => void;
  /** Queue bounds (frames/chunks). Defaults: video 60, audio 50. */
  videoQueueMax?: number;
  audioQueueMax?: number;
  /**
   * Maximum audio publications in flight at once (default 8). Audio chunks
   * are independent groups on independent streams, so they are published
   * CONCURRENTLY: serializing an open+send+close round trip per 20ms chunk
   * caps throughput far below the encoder's output rate. This bounds the
   * fan-out so concurrency is still backpressure, not unlimited streams.
   */
  audioMaxInFlight?: number;
}

/** Drafts whose wire behavior this publisher implements explicitly. */
const SUPPORTED_DRAFTS: readonly DraftVersion[] = [14, 16, 18, 22, 23];

/** Validate a queue bound: NaN/Infinity would disable backpressure entirely
 *  and a non-positive or fractional cap has no coherent meaning. */
function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
}

interface QueuedVideo { data: Uint8Array; meta: VideoChunkMeta }
interface QueuedAudio { data: Uint8Array; meta: AudioChunkMeta }

export class MediaPublisher {
  private readonly connection: MediaPublishConnection;
  private readonly wrapInt: (n: bigint) => unknown;
  private readonly draft: DraftVersion;
  private readonly locVersion: LocVersion;
  private readonly codecStrings: { video?: string; audio?: string };
  private readonly wallClockUs: () => number;
  /** Per-track WebCodecs-to-wall-clock offset, fixed at the first capture observation. */
  private videoTsOffsetUs: number | null = null;
  private audioTsOffsetUs: number | null = null;
  private readonly onError: (context: string, err: unknown) => void;
  private readonly onCounts: ((v: number, a: number) => void) | null;
  private readonly videoQueueMax: number;
  private readonly audioQueueMax: number;
  private readonly audioMaxInFlight: number;

  private videoAlias: bigint | null = null;
  private audioAlias: bigint | null = null;
  private videoEpoch = 0;
  private audioEpoch = 0;

  private videoGroupId: bigint;
  private videoObjectId = 0n;
  private videoStreamId: bigint | null = null;
  private audioGroupId: bigint;

  private readonly queueCounts = {
    video: { objectsDroppedByReason: Object.create(null) as Record<string, number>, objectsDroppedByReasonOverflow: 0, queueOverflowCount: 0 },
    audio: { objectsDroppedByReason: Object.create(null) as Record<string, number>, objectsDroppedByReasonOverflow: 0, queueOverflowCount: 0 },
  };

  getStats(kind: 'video' | 'audio') {
    return { ...structuredClone(this.queueCounts[kind]), objectsQueued: (kind === 'video' ? this.videoQueue : this.audioQueue).length };
  }

  private drop(kind: 'video' | 'audio', reason: string, count = 1): void {
    if (!count) return;
    const stats = this.queueCounts[kind], map = stats.objectsDroppedByReason;
    if (Object.hasOwn(map, reason) || Object.keys(map).length < 16) map[reason] = (map[reason] ?? 0) + count;
    else stats.objectsDroppedByReasonOverflow += count;
  }

  private videoFrames = 0;
  private audioChunks = 0;

  /** Explicit bounded queues + single-flight pumps (the serialization). */
  private readonly videoQueue: QueuedVideo[] = [];
  private readonly audioQueue: QueuedAudio[] = [];
  private videoPump: Promise<void> = Promise.resolve();
  private videoPumping = false;
  /** In-flight audio publications (bounded by {@link audioMaxInFlight}). */
  private readonly audioInFlight = new Set<Promise<void>>();

  /** Video continuity lost (queue overflow): dependents are invalid until
   *  the next keyframe opens a fresh group at Object 0. */
  private videoContinuityLost = false;
  private audioOverflowing = false;

  private stopped = false;

  /** Every subgroup close ever initiated — drain() waits for all of them. */
  private readonly pendingCloses = new Set<Promise<void>>();

  constructor(connection: MediaPublishConnection, private readonly options: MediaPublisherOptions) {
    // Validate before any state exists: a NaN/Infinity bound would silently
    // disable backpressure, and an unsupported draft would silently emit
    // draft-16 LOC bytes on a session that negotiated something else.
    if (!SUPPORTED_DRAFTS.includes(options.draft)) {
      throw new Error(`unsupported draft ${String(options.draft)} — supported: ${SUPPORTED_DRAFTS.join(', ')}`);
    }
    if (options.videoQueueMax !== undefined) assertPositiveInteger(options.videoQueueMax, 'videoQueueMax');
    if (options.audioQueueMax !== undefined) assertPositiveInteger(options.audioQueueMax, 'audioQueueMax');
    if (options.audioMaxInFlight !== undefined) assertPositiveInteger(options.audioMaxInFlight, 'audioMaxInFlight');
    this.connection = connection;
    this.wrapInt = options.wrapInt;
    this.draft = options.draft;
    this.locVersion = options.locVersion ?? 1;
    if (this.locVersion !== 1 && this.locVersion !== 4 && this.locVersion !== 5) throw new Error('Unsupported LOC version');
    this.codecStrings = options.codecStrings ?? {};
    this.wallClockUs = options.wallClockUs ?? (() => Date.now() * 1000);
    this.onError = options.onError ?? (() => {});
    this.onCounts = options.onCounts ?? null;
    this.videoQueueMax = options.videoQueueMax ?? 60;
    this.audioQueueMax = options.audioQueueMax ?? 50;
    this.audioMaxInFlight = options.audioMaxInFlight ?? 8;
    this.videoGroupId = BigInt(Date.now());
    this.audioGroupId = BigInt(Date.now()) + 1_000_000n; // offset to avoid collision
  }

  /** Bind the relay-subscribed aliases (from the accepted SUBSCRIBEs). */
  setVideoAlias(alias: bigint | null): void {
    if (this.videoAlias === alias) return;
    this.videoEpoch++;
    this.videoAlias = alias;
    this.drop('video', 'alias-change', this.videoQueue.length);
    this.videoQueue.length = 0;
    this.videoContinuityLost = false;
    const streamId = this.videoStreamId;
    this.videoStreamId = null;
    if (streamId !== null) this.trackClose(streamId);
  }
  setAudioAlias(alias: bigint | null): void {
    if (this.audioAlias === alias) return;
    this.audioEpoch++;
    this.audioAlias = alias;
    this.drop('audio', 'alias-change', this.audioQueue.length);
    this.audioQueue.length = 0;
    this.audioOverflowing = false;
  }
  clearVideoAlias(alias: bigint): void {
    if (this.videoAlias === alias) this.setVideoAlias(null);
  }
  clearAudioAlias(alias: bigint): void {
    if (this.audioAlias === alias) this.setAudioAlias(null);
  }

  get frameCount(): number { return this.videoFrames; }
  get audioChunkCount(): number { return this.audioChunks; }

  /**
   * Enqueue one encoded video chunk. Synchronous and void — safe to call
   * from a WebCodecs output callback. Dropped if the publisher is stopped
   * or the video alias is not yet bound (never a stale-alias send).
   */
  publishVideo(data: Uint8Array, meta: VideoChunkMeta): void {
    if (this.stopped || this.videoAlias === null) { this.drop('video', this.stopped ? 'retired' : 'unbound'); return; }
    this.observeCaptureTimestamp('video', meta.timestampUs);
    if (this.videoQueue.length >= this.videoQueueMax) {
      this.queueCounts.video.queueOverflowCount++;
      this.drop('video', 'overflow', this.videoQueue.length);
      // Overflow: the queued dependents can never all be delivered in time —
      // continuity is lost. Invalidate the whole backlog and recover at the
      // next keyframe (fresh group, Object 0). Report once per episode.
      this.videoQueue.length = 0;
      if (!this.videoContinuityLost) {
        this.videoContinuityLost = true;
        this.report('video publish', new Error(
          `video queue overflow (${this.videoQueueMax} frames): dropping until the next keyframe`));
      }
    }
    if (this.videoContinuityLost) {
      if (!meta.isKeyframe) { this.drop('video', 'dependent'); return; } // dependents are invalid without their base
      this.videoContinuityLost = false;
    }
    this.videoQueue.push({ data, meta });
    this.pumpVideo();
  }

  /** Enqueue one encoded audio chunk (same contract as {@link publishVideo}). */
  publishAudio(data: Uint8Array, meta: AudioChunkMeta): void {
    if (this.stopped || this.audioAlias === null) { this.drop('audio', this.stopped ? 'retired' : 'unbound'); return; }
    this.observeCaptureTimestamp('audio', meta.timestampUs);
    if (this.audioQueue.length >= this.audioQueueMax) {
      this.queueCounts.audio.queueOverflowCount++;
      this.drop('audio', 'overflow', 1);
      // Audio chunks are independently decodable — drop the OLDEST to keep
      // the live edge. Report once per overflow episode.
      this.audioQueue.shift();
      if (!this.audioOverflowing) {
        this.audioOverflowing = true;
        this.report('audio publish', new Error(
          `audio queue overflow (${this.audioQueueMax} chunks): dropping oldest`));
      }
    }
    this.audioQueue.push({ data, meta });
    this.pumpAudio();
  }

  /**
   * Synchronously retire this broadcast generation: further enqueues are
   * ignored and all queued work is dropped. Retirement never blocks — the
   * caller drives the graceful-drain / hard-close sequence (see
   * BroadcastSession.shutdown) and then awaits {@link drain}.
   */
  retire(): void {
    this.stopped = true;
    this.drop('video', 'retired', this.videoQueue.length);
    this.drop('audio', 'retired', this.audioQueue.length);
    this.videoQueue.length = 0;
    this.audioQueue.length = 0;
  }

  /**
   * Await everything this generation started: both pumps and every tracked
   * subgroup close, then close (FIN) the open video subgroup. After
   * resolution, no publication from this generation can reach the
   * connection. Never rejects (all failures are contained best-effort).
   */
  async drain(): Promise<void> {
    await this.videoPump;
    while (this.audioInFlight.size > 0) {
      await Promise.all([...this.audioInFlight]);
    }
    while (this.pendingCloses.size > 0) {
      await Promise.all([...this.pendingCloses]);
    }
    if (this.videoStreamId !== null) {
      const sid = this.videoStreamId;
      this.videoStreamId = null;
      try { await this.connection.closeSubgroup(sid); } catch { /* already closed */ }
    }
  }

  /** Convenience for callers with no stalled-send hazard: retire + drain. */
  async stop(): Promise<void> {
    this.retire();
    await this.drain();
  }

  /** The error sink is application code — a throw from it must not reject
   *  or poison a publication pump, nor make drain()/stop() reject. */
  private report(context: string, err: unknown): void {
    try {
      this.onError(context, err);
    } catch { /* contained: the sink cannot poison the chain */ }
  }

  /** Initiate a subgroup close and TRACK it — drain() awaits every close,
   *  so none is fire-and-forget. Close failures are best-effort. */
  private trackClose(streamId: bigint): Promise<void> {
    const close = this.connection.closeSubgroup(streamId).then(() => {}, () => {});
    this.pendingCloses.add(close);
    void close.then(() => this.pendingCloses.delete(close));
    return close;
  }

  /** draft-18 §2.2: the original publisher MUST set FIRST_OBJECT on every
   *  new subgroup. The option is d18-only (the adapter rejects it on 14/16). */
  private subgroupOptions(priority: number): Record<string, unknown> {
    return {
      hasExtensions: true,
      endOfGroup: true,
      publisherPriority: priority,
      ...(isRequestStreamDraft(this.draft) ? { firstObject: true } : {}),
    };
  }

  // ─── Single-flight pumps (only ever one in flight per media type) ────

  private pumpVideo(): void {
    if (this.videoPumping) return;
    this.videoPumping = true;
    this.videoPump = (async () => {
      try {
        while (this.videoQueue.length > 0 && !this.stopped) {
          const item = this.videoQueue.shift()!;
          const epoch = this.videoEpoch;
          try {
            await this.sendVideoChunk(item.data, item.meta);
          } catch (err) {
            if (epoch === this.videoEpoch) this.report('video publish', err);
          }
        }
      } finally {
        this.videoPumping = false;
      }
    })();
  }

  /**
   * Dispatch queued audio up to the in-flight cap. Group IDs are allocated
   * synchronously here, so concurrent publications still carry unique,
   * monotonic group IDs.
   */
  private pumpAudio(): void {
    while (this.audioQueue.length > 0 && !this.stopped && this.audioInFlight.size < this.audioMaxInFlight) {
      const item = this.audioQueue.shift()!;
      const groupId = ++this.audioGroupId;
      const epoch = this.audioEpoch;
      const inFlight = (async () => {
        try {
          await this.sendAudioChunk(item.data, item.meta, groupId);
        } catch (err) {
          if (epoch === this.audioEpoch) this.report('audio publish', err);
        }
      })();
      this.audioInFlight.add(inFlight);
      void inFlight.then(() => {
        this.audioInFlight.delete(inFlight);
        // A freed slot may admit the next queued chunk.
        if (!this.stopped) this.pumpAudio();
      });
    }
  }

  /** Observe raw capture before encoding so encoder and network waits cannot shift A/V time. */
  observeCaptureTimestamp(track: 'video' | 'audio', timestampUs: number): void {
    if (!this.stopped) this.toWallClockUs(track, timestampUs);
  }

  /** The LOC-05 Codec String of a track; no other LOC version carries one. */
  private codecStringFor(track: 'video' | 'audio'): { codecString?: string } {
    const codecString = this.codecStrings[track];
    return this.locVersion === 5 && codecString ? { codecString } : {};
  }

  private locOptions() {
    return { wireProfile: locWireProfileForDraft(this.draft), locVersion: this.locVersion };
  }

  /**
   * Rebase a WebCodecs timestamp to Unix-epoch microseconds. Each track's
   * first capture observation anchors it; later chunks keep their spacing
   * relative to that observation. Audio and video get independent anchors
   * because the browser may hand them timestamps on different bases.
   * @see draft-ietf-moq-loc-04 §2.3.1.1 (Timestamp without Timescale = µs since epoch)
   */
  private toWallClockUs(track: 'video' | 'audio', timestampUs: number): bigint {
    const key = track === 'video' ? 'videoTsOffsetUs' : 'audioTsOffsetUs';
    let offset = this[key];
    if (offset === null) {
      offset = this.wallClockUs() - timestampUs;
      this[key] = offset;
    }
    return BigInt(Math.round(timestampUs + offset));
  }

  private videoExtensions(meta: VideoChunkMeta): Uint8Array | undefined {
    return encodeLocHeaders({
      captureTimestamp: this.toWallClockUs('video', meta.timestampUs),
      videoFrameMarking: {
        independent: meta.isKeyframe,
        // WebCodecs key/delta classification does not identify non-reference frames.
        discardable: false,
        baseLayerSync: false,
        startOfFrame: true,
        endOfFrame: true,
        temporalId: 0,
      },
      ...(meta.videoConfig ? { videoConfig: meta.videoConfig } : {}),
      ...this.codecStringFor('video'),
    }, this.locOptions());
  }

  private async sendVideoChunk(data: Uint8Array, meta: VideoChunkMeta): Promise<void> {
    const alias = this.videoAlias;
    const epoch = this.videoEpoch;
    if (alias === null) return;
    if (meta.isKeyframe) {
      // New group per keyframe. The previous subgroup has no further writers
      // (the pump is the only one), so its close needs no await — but it
      // IS tracked, so drain() waits for it. The slot is cleared BEFORE the
      // new open: a failed open must leave NO stream, not revive the old one.
      if (this.videoStreamId !== null) {
        const oldStreamId = this.videoStreamId;
        this.videoStreamId = null;
        this.trackClose(oldStreamId);
      }
      this.videoGroupId++;
      this.videoObjectId = 0n;
      // endOfGroup: true — required for one-subgroup-per-GOP LOC video.
      // Without this, receivers cannot distinguish normal group completion
      // from an incomplete group and will wait for the intra-group timeout.
      const streamId = await this.connection.openSubgroup(
        this.wrapInt(alias), this.wrapInt(this.videoGroupId), this.wrapInt(0n),
        this.subgroupOptions(128),
      );
      if (epoch !== this.videoEpoch) {
        this.drop('video', 'alias-change');
        this.trackClose(streamId);
        return;
      }
      this.videoStreamId = streamId;
    }
    // No open subgroup — either pre-first-keyframe, or the group was retired
    // by a failure. Dependent frames are dropped until the next keyframe.
    if (this.videoStreamId === null) { this.drop('video', 'dependent'); return; }

    try {
      this.options.onObject?.(alias, this.videoGroupId, this.videoObjectId);
      await this.connection.sendObject(
        this.videoStreamId, this.wrapInt(this.videoObjectId), data, this.videoExtensions(meta));
    } catch (err) {
      if (epoch !== this.videoEpoch) return;
      // LOC: Object 0 of a subgroup must be the independent frame. After a
      // failed (or ambiguous) send the group is unusable — retire it, so
      // deltas drop until the next keyframe opens a fresh group at Object 0.
      const broken = this.videoStreamId;
      this.videoStreamId = null;
      this.trackClose(broken);
      throw err;
    }
    if (epoch !== this.videoEpoch) return;
    this.videoObjectId++;
    this.videoFrames++;
    this.onCounts?.(this.videoFrames, this.audioChunks);
  }

  private async sendAudioChunk(data: Uint8Array, meta: AudioChunkMeta, groupId: bigint): Promise<void> {
    const alias = this.audioAlias;
    const epoch = this.audioEpoch;
    if (alias === null) return;
    const extensions = encodeLocHeaders({
      captureTimestamp: this.toWallClockUs('audio', meta.timestampUs),
      ...this.codecStringFor('audio'),
    }, this.locOptions());
    // Audio: one object per group (independently decodable, LOC §4.1);
    // audio gets higher priority (lower value) than video.
    const streamId = await this.connection.openSubgroup(
      this.wrapInt(alias), this.wrapInt(groupId), this.wrapInt(0n),
      this.subgroupOptions(64),
    );
    if (epoch !== this.audioEpoch) {
      this.drop('audio', 'alias-change');
      this.trackClose(streamId);
      return;
    }
    try {
      this.options.onObject?.(alias, groupId, 0n);
      await this.connection.sendObject(streamId, this.wrapInt(0n), data, extensions);
    } catch (err) {
      this.trackClose(streamId); // best-effort terminal cleanup for the failed stream
      throw err;
    }
    await this.trackClose(streamId);
    if (epoch !== this.audioEpoch) return;
    this.audioChunks++;
    this.onCounts?.(this.videoFrames, this.audioChunks);
    if (this.audioQueue.length < this.audioQueueMax) this.audioOverflowing = false;
  }
}
