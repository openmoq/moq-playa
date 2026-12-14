/**
 * Aggregate stats — polled QoE metrics for dashboards, A/B testing, alerting.
 *
 * Direct writes, not event listeners: StatsAccumulator methods called inline
 * at each milestone. Zero event subscription overhead.
 *
 * Wall-clock for TTFF: Date.now() for human dashboards / cross-session
 * comparison, not the player's ClockSource (microsecond monotonic for render).
 *
 * TTFF stores absolute, snapshot computes relative: Internal timestamps are
 * absolute Date.now() values. snapshot() converts to ms-relative-to-loadStart.
 *
 * @see draft-jennings-moq-metrics-02 (informational — metrics transport)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status — gap counting)
 * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
 * @module
 */

import type { VideoPlaybackQualityStats } from './interfaces.js';

/** Publisher-declared explicit encode anchor at an ordinary playing selected live
 * CMAF Object receipt. Excludes FETCH, local replay, staged candidates, seek-live,
 * paused playback, and ambiguous timelines. Receipt precedes transforms and is
 * not proof of media usability, capture time, decoding, presentation, or clock
 * synchronization. The fixed signed difference may be negative. Unknown or
 * unindexed Objects do not refresh this historical record; owner retirement
 * clears it.
 */
export interface VideoEncodeObservation {
  readonly source: { readonly namespaceFields: readonly string[]; readonly name: string };
  readonly timeline: { readonly namespaceFields: readonly string[]; readonly name: string };
  /** Exact decimal IDs keep the public stats snapshot JSON-serializable. */
  readonly location: { readonly groupId: string; readonly objectId: string };
  readonly mediaPtsMs: number;
  readonly encodedWallclockMs: number;
  readonly receivedWallclockMs: number;
  readonly encodeToReceiptMs: number;
}

/** The same explicit anchor at presentation of the first sample of its Object
 * in the selected live CMAF media element. requestVideoFrameCallback mediaTime
 * must match that sample's appended time (assembler placement plus native
 * timestampOffset) within the engine's microsecond quantization, and its PTS
 * must match the anchor's mediaPtsMs. The wallclock is read in the callback,
 * not at display scan-out. Same qualification as VideoEncodeObservation; may
 * be negative; frames without such an anchor do not refresh it.
 */
export interface VideoPresentationObservation extends Pick<VideoEncodeObservation,
  'source' | 'timeline' | 'location' | 'mediaPtsMs' | 'encodedWallclockMs'> {
  /** requestVideoFrameCallback mediaTime (element timeline, seconds). */
  readonly presentedMediaTime: number;
  readonly presentedWallclockMs: number;
  readonly encodeToPresentationMs: number;
}

// ─── TTFF Breakdown ──────────────────────────────────────────────────

/**
 * Time-to-first-frame breakdown — each milestone relative to loadCalledMs.
 *
 * All times are wall-clock (Date.now()) milliseconds relative to when load() was called (0).
 * A system clock step can skew these durations.
 * null means the stage has not been reached or its time is unknown.
 * startupJoin is the one label: the group decoding started from, not a time.
 *
 * @see draft-jennings-moq-metrics-02 §4 (startup latency)
 */
export interface TTFFBreakdown {
  /** Reference point — always 0. */
  readonly loadCalledMs: 0;
  /** Time from load() to transport connection established.
   * null for an externally supplied, already-connected adapter: its transport time is unknown. */
  readonly transportConnectedMs: number | null;
  /** Time from load() to MOQT session setup complete (SERVER_SETUP received).
   * null for an externally supplied, already-connected adapter: its setup time is unknown. */
  readonly setupCompleteMs: number | null;
  /** Time from load() to first catalog object received and parsed. */
  readonly catalogReceivedMs: number | null;
  /** Time from load() to first media object received on any track. */
  readonly firstObjectReceivedMs: number | null;
  /** Time from load() to first decoder configured with codec parameters. */
  readonly decoderConfiguredMs: number | null;
  /** Time from load() to first video frame rendered to the display surface. */
  readonly firstFrameRenderedMs: number | null;
  /** The group playback started decoding from, relative to the Largest Group accepted for the live startup
   * subscription; a label, not a time. It is the group of the first independent Object playback admitted
   * for the startup track:
   * 'current-group': the Largest Group itself, which only history can supply (warmStartCurrentGroup).
   * 'next-group-fallback': a later group, although history was requested.
   * 'next-group': a later group with no history requested, or the first group of a track that had published nothing.
   * Committed when firstFrameRenderedMs is set, and never changed. A decoded frame that the renderer drops
   * before its first presentation is not tracked, nor is an admitted Object the decoder path then discards,
   * so the first frame shown can come from a later group than the label.
   * null until then; when that subscription was refused, replaced or handed over, or playback was reset
   * (pause, seek, recovery), before the first frame; when it did not ask for the next group's start (another filter, or subscribe options without a filter); and for audio
   * alone on the frame path, which has no first-frame moment. Video decides whenever video is selected. */
  readonly startupJoin?: 'next-group' | 'current-group' | 'next-group-fallback' | null;
}
type StartupJoin = NonNullable<TTFFBreakdown['startupJoin']>;

// ─── PlayerStats ─────────────────────────────────────────────────────

/**
 * Aggregate player statistics — polled snapshot of QoE metrics.
 *
 * Returned by player.stats as a plain frozen object.
 * Capture timestamp age is nullable; its legacy numeric alias uses zero
 * when unavailable.
 *
 * @see draft-jennings-moq-metrics-02 (informational)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status)
 * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
 */
export interface PlayerStats {
  // ── Timing ──────────────────────────────────────────────────
  /** Total time from load() to first frame rendered (ms). null if not yet reached. */
  readonly timeToFirstFrameMs: number | null;
  /** Detailed TTFF breakdown. null before load() is called. */
  readonly ttffBreakdown: TTFFBreakdown | null;
  /** Legacy numeric capture-timestamp age; 0 also means unavailable.
   * Use captureTimestampAgeMs to distinguish unavailable from measured zero.
   * Neither field establishes synchronized clocks or presentation latency.
   */
  readonly currentLatencyMs: number;
  /** Latest uncorrected receiver-wall-clock minus LOC wall-clock timestamp.
   * May be negative. Null without a measurement; not end-to-end latency.
   */
  readonly captureTimestampAgeMs?: number | null;
  /** Exact explicit anchor already known at original receipt; null without qualified evidence. */
  readonly videoEncodeObservation?: VideoEncodeObservation | null;
  /** Exact explicit anchor of the presented frame; null without qualified evidence. */
  readonly videoPresentationObservation?: VideoPresentationObservation | null;
  /** Target latency from MSF catalog (ms). @see draft-ietf-moq-msf-00 §5.1.16 */
  readonly targetLatencyMs: number;
  /** Cumulative active playback time (ms). Excludes paused/stalled time. */
  readonly playbackDurationMs: number;
  /** Time since load() was called (ms). */
  readonly sessionAgeMs: number;

  // ── Quality ─────────────────────────────────────────────────
  /** Catalog bitrate recorded for video (bps), not measured; initially 0. A quality switch without bitrate retains the previous value. */
  readonly currentBitrate: number;
  /** Latest catalog width and height recorded for video, not measured; null until declared. Missing dimensions retain the previous value. */
  readonly currentResolution: { width: number; height: number } | null;
  /** Current video codec string. null before catalog received. */
  readonly currentVideoCodec: string | null;
  /** Current audio codec string. null before catalog received. */
  readonly currentAudioCodec: string | null;
  /** Number of quality (ABR) switches for the player's lifetime; survives migration. */
  readonly qualitySwitchCount: number;
  /** Player lifetime (survives migration) committed switches by source/target catalog bitrate. Equal rates count as equal;
   * absent or nonfinite rates count as unknown. Sum equals qualitySwitchCount. Survives migration. */
  readonly qualitySwitchCountByDirection?: Readonly<Record<'up' | 'down' | 'equal' | 'unknown', number>>;
  /** Player lifetime (survives migration) switches by the reason given at commit.
   * Retains the first 16 reason strings, including a literal "other" as an ordinary reason.
   * Survives migration. Omission means unavailable; reads never reset either switch breakdown. */
  readonly qualitySwitchCountByReason?: Readonly<Record<string, number>>;
  /** Switches beyond the retained reasons; this plus the reason map sum equals qualitySwitchCount. */
  readonly qualitySwitchCountByReasonOverflow?: number;

  /** Player lifetime (survives migration) admitted seeks, counted at seeking. Superseded before landing counts only as started.
   * Internal resume/quality operations are excluded. All seek counts survive migration and reads never reset them. */
  readonly seeksStarted?: number;
  /** Player lifetime (survives migration) seeks emitting seeked, including the legacy optimistic landing. Omission means unavailable. */
  readonly seeksLanded?: number;
  /** Player lifetime (survives migration) admitted seeks reporting SEEK_FAILED, once per seek. Later pages of a landed
   * seek output can fail, including pages from a switched retrieval. Excludes failures of internal
   * resume/quality operations and later failures of seeks superseded before landing.
   * Omission of any seek counter means unavailable. */
  readonly seeksFailed?: number;

  // ── Frames ──────────────────────────────────────────────────
  /** Emitted video decode commands after transforms, before native dispatch. Legacy name; not decoded output. */
  readonly framesDecoded: number;
  /** Player lifetime (survives migration) viewer losses: canvas late display discards plus video pre-decode
   * discards, excluding replays, superseded tracks and decoder resets. Stale Objects count only
   * at/after the first unplayed Object in the 32 most recently skipped Groups;
   * duplicates of played frames never count, but another copy of an unplayed
   * skipped frame can count again. A late-filled hole in the played prefix is
   * rejected as a replay and excluded. Very late arrivals from Groups skipped
   * long ago may be omitted. Reset/track switch clear that record.
   * MSE uses native dropped frames across loads. Retired totals remain included;
   * omitted optional counters contribute zero. */
  readonly framesDropped: number;
  /** Recorded renderer callbacks, not physical display measurements. */
  readonly framesRendered: number;
  /** Drops / (decode commands + pre-decode viewer losses + native total frames).
   * Late display drops are already in decode commands; native totals include native drops.
   * All terms survive output replacement.
   * Zero when the denominator is unavailable or zero. */
  readonly dropRatio: number;
  /** Separate media-element-load counters; null when unavailable. Legacy
   * frame fields retain their engine/pipeline scopes and are not overwritten.
   */
  readonly videoPlaybackQuality?: Readonly<VideoPlaybackQualityStats> | null;

  // ── Buffer ──────────────────────────────────────────────────
  /** Video buffer depth at read time (seconds). WebCodecs path: buffered groups
   * times the retained duration of the most recently measured track, across carrier
   * and player state changes. Only that track's duration is kept; other tracks,
   * including a previously measured track selected again, read 0 until measurable.
   * Media element path: playable buffer ahead. 0 without either. */
  readonly videoBufferDepth: number;
  /** Audio buffer depth at read time (seconds): the media element's playable
   * buffer ahead of the playhead, which spans every source buffer. 0 on the
   * WebCodecs path, which has no audio depth measurement. */
  readonly audioBufferDepth: number;
  /** Video decoder queue depth at read time (frames); 0 without a WebCodecs video decoder. */
  readonly videoDecoderQueueDepth: number;

  // ── Network (§10.2.1.1 Object Status) ──────────────────────
  /** Total media objects received. */
  readonly objectsReceived: number;
  /** Total bytes received (payload only). */
  readonly bytesReceived: number;
  /** Total gap objects received (Object Status signals). */
  readonly gapsReceived: number;

  // ── Errors ──────────────────────────────────────────────────
  /** Player lifetime (survives migration) missing-group skip decisions across owned pipelines, including interrupted skips. */
  readonly gapCount: number;
  /** Number of playback stalls: MSE starts from a stopped media clock (`waiting`);
   * LOC uses the renderer's missing-frame timeout. A `media-gap` stall reports
   * an already-elapsed skipped source hole, not an ongoing episode.
   * Video frozen while audio advances the clock is not an MSE stall. Read
   * freezeCount / totalFreezesDuration in the stats report's `video-playout` entry
   * from createStatsSource in `@openmoq/player/diagnostics`, or in
   * diagnosticSnapshot().videoPlayout. Adjacent-frame gaps over 5 s contribute to
   * pauseCount / totalPausesDuration; batched observations use mean intervals
   * and contribute no durations.
   */
  readonly stallCount: number;
  /** Bounded buffered-hole gap-jumps performed by the MSE adapter (source
   *  media missing and skipped; distinct from the LOC-pipeline gapCount). */
  readonly gapJumpCount: number;
  /** LOCMAF Objects that could not be reconstructed into a CMAF chunk and were
   *  dropped (malformed, or a delta without its in-group reference after a gap).
   *  @see draft-einarsson-moq-locmaf-01 §3, §18 */
  readonly locmafObjectsRejected: number;
  /**
   * Summed length of stalls that recovered or ended in a live catch-up jump or late-audio reference slip.
   * MSE stalls start from a stopped media clock (`waiting`); LOC stalls use the
   * renderer's missing-frame timeout. See {@link stallCount} for freeze/pause counters.
   *
   * A detection reports elapsed-at-threshold, a fixed latency into an outage
   * still in progress, so it contributes nothing. Episodes censored by pause,
   * seek, or destroy never complete and are likewise excluded. A gap-jump's
   * `media-gap` stall reports an already-elapsed skipped source hole, not an
   * ongoing episode, and contributes once.
   */
  readonly totalStallDurationMs: number;
  /**
   * Elapsed time of the counted stall still in progress, in milliseconds; 0 when
   * none is. It is measured at read time from the stall's onset, and is not part
   * of {@link totalStallDurationMs} until the stall completes. A stall that never
   * recovers otherwise shows only in {@link stallCount}.
   */
  readonly currentStallDurationMs: number;
  /** Number of decode errors. */
  readonly decodeErrorCount: number;
  /** Number of pipeline recoveries and player recovery actions, each counted once:
   * skips, quality reductions, subscription pauses/resubscribes, termination,
   * jumps to live (latency or repeated stalls), track restarts/resubscribes,
   * and playhead watchdog recoveries.
   * A pipeline recovery also published as recovery_action is not counted again.
   */
  readonly recoveryActionCount: number;

  // ── Session ─────────────────────────────────────────────────
  /** Number of reconnections (GOAWAY migrations). 0 until reconnection logic. */
  readonly reconnectCount: number;

  // ── A/V sync (LOC observability) ────────────────────────────
  /**
   * Last measured A/V skew (ms): video frame CaptureTimestamp minus the
   * capture timestamp audibly playing at render time. Positive = video
   * ahead of audio. null until first measurement (CMAF, video-only, or
   * audio output without playhead support).
   */
  readonly avSkewMs: number | null;
  /** EWMA of measured A/V skew (ms, α=0.1). null until first measurement. */
  readonly avSkewEwmaMs: number | null;

  // ── LOC pipeline diagnostics (stutter observability) ────────
  /**
   * Cumulative counters and live timing gauges for the LOC pipeline's
   * disruptive events, so field stutter can be correlated with its cause:
   * gap-fuse skips vs backlog shedding vs decoder/keyframe waits, and A/V
   * skew steps with sync resets. Observability only — nothing acts on these.
   */
  readonly loc: LocDiagnostics;
}

/** Kinds of LOC pipeline diagnostic events counted in {@link LocDiagnostics}. */
export type LocDiagnosticKind =
  | 'gap_detected'
  | 'skip_forward'
  | 'keyframe_waiting'
  | 'partial_group_abandoned'
  | 'backlog_shed'
  | 'recovery_action'
  | 'sync_reset';

/** LOC pipeline diagnostics block of {@link PlayerStats}. */
export interface LocDiagnostics {
  /** Player lifetime (survives migration) missing-group skip decisions across owned pipelines, including interrupted skips. */
  readonly gapDetectedCount: number;
  /** Skip-forwards past a (possibly merely-late) group. */
  readonly skipForwardCount: number;
  /** Keyframe waits after a gap/reset (visible freeze while waiting). */
  readonly keyframeWaitingCount: number;
  /** Partially-received video GOPs abandoned on intra-group timeout. */
  readonly partialGroupAbandonedCount: number;
  /** Backlog sheds (buffered groups dropped after a burst). */
  readonly backlogShedCount: number;
  /** Recovery actions that passed the player's recovery hook. */
  readonly recoveryActionCount: number;
  /** A/V sync baseline resets actually performed (skip-triggered). */
  readonly syncResetCount: number;
  /** Live adaptive gap-timeout of the video pipeline (ms). null without a LOC video pipeline. */
  readonly videoEffectiveGapTimeoutMs: number | null;
  /**
   * The SHARED playout cushion (ms): max(adaptive gap timeout, static
   * floor), the single policy source for BOTH media. Video render times
   * adopt it per-frame; audio adopts it at anchor/underrun boundaries
   * (a healthy audio chain is never retimed mid-run), so a cushion change
   * can diverge transiently until the next audio anchor. null without a
   * LOC video pipeline.
   */
  readonly renderCushionMs: number | null;
}

/** Live timing gauges supplied by the player at snapshot time. */
export interface LocTimingGauges {
  readonly videoEffectiveGapTimeoutMs: number | null;
  readonly renderCushionMs: number | null;
}

// ─── StatsAccumulator ────────────────────────────────────────────────

/**
 * Mutable accumulator for player statistics.
 *
 * Methods are called inline at each player milestone. snapshot() produces
 * an immutable plain object with computed fields (relative TTFF, dropRatio,
 * in-progress playback duration).
 *
 * @see draft-jennings-moq-metrics-02 (informational)
 */
export class StatsAccumulator {
  // ── TTFF absolute timestamps (Date.now()) ──────────────────
  private _loadStartMs: number | null = null;
  private _transportConnectedMs: number | null = null;
  private _setupCompleteMs: number | null = null;
  private _catalogReceivedMs: number | null = null;
  private _firstObjectReceivedMs: number | null = null;
  private _decoderConfiguredMs: number | null = null;
  private _firstFrameRenderedMs: number | null = null;
  private _startupJoin: StartupJoin | null = null;

  // ── Quality ─────────────────────────────────────────────────
  private _currentBitrate = 0;
  private _currentResolution: { width: number; height: number } | null = null;
  private _currentVideoCodec: string | null = null;
  private _currentAudioCodec: string | null = null;
  private _qualitySwitchCount = 0;
  private _qualitySwitchCountByDirection = { up: 0, down: 0, equal: 0, unknown: 0 };
  private _qualitySwitchCountByReason = new Map<string, number>();
  private _qualitySwitchReasonOverflow = 0;
  private _targetLatencyMs = 0;
  private _seeks = { started: 0, landed: 0, failed: 0 };
  private _seekOutcomes = new WeakMap<object, number>();
  private _pendingSeek: object | undefined;

  // ── Frames ──────────────────────────────────────────────────
  private _framesDecoded = 0;
  private _framesDropped = 0;
  private _framesRendered = 0;

  // ── Network ─────────────────────────────────────────────────
  private _objectsReceived = 0;
  private _bytesReceived = 0;
  private _gapsReceived = 0;

  // ── Errors ──────────────────────────────────────────────────
  private _gapCount = 0;
  private _stallCount = 0;
  private _gapJumpCount = 0;
  private _locmafObjectsRejected = 0;
  private _totalStallDurationMs = 0;
  private _decodeErrorCount = 0;
  private _recoveryActionCount = 0;

  // ── Session ─────────────────────────────────────────────────
  private _reconnectCount = 0;

  // ── A/V sync observability ──────────────────────────────────
  private _avSkewMs: number | null = null;
  private _avSkewEwmaMs: number | null = null;

  // ── Latency (Item 8) ──────────────────────────────────────
  private _captureTimestampAgeMs: number | null = null;

  // ── Playback duration tracking ─────────────────────────────
  /** Whether currently in an active playback segment. */
  private _playing = false;
  /** Accumulated active playback time from completed segments. */
  private _accumulatedPlayMs = 0;
  /** Start of current playback segment (Date.now()). null when paused/stopped. */
  private _playSegmentStartMs: number | null = null;

  // ── TTFF recording (idempotent — first write wins) ─────────

  /** Mark load() called. */
  recordLoadStart(): void {
    if (this._loadStartMs === null) this._loadStartMs = Date.now();
  }

  /** Mark WebTransport connection established. */
  recordTransportConnected(): void {
    if (this._transportConnectedMs === null) this._transportConnectedMs = Date.now();
  }

  /** Mark MOQT session setup complete (SERVER_SETUP received). */
  recordSetupComplete(): void {
    if (this._setupCompleteMs === null) this._setupCompleteMs = Date.now();
  }

  /** Mark first catalog object received. */
  recordCatalogReceived(): void {
    if (this._catalogReceivedMs === null) this._catalogReceivedMs = Date.now();
  }

  /** Mark first media object received on any track. */
  recordFirstObjectReceived(): void {
    if (this._firstObjectReceivedMs === null) this._firstObjectReceivedMs = Date.now();
  }

  /** Mark first decoder configured. */
  recordDecoderConfigured(): void {
    if (this._decoderConfiguredMs === null) this._decoderConfiguredMs = Date.now();
  }

  /** Mark first video frame rendered, and commit the join decided for the original startup subscription. */
  recordFirstFrameRendered(startupJoin: StartupJoin | null = null): void {
    if (this._firstFrameRenderedMs !== null) return;
    this._firstFrameRenderedMs = Date.now();
    this._startupJoin = startupJoin;
  }

  // ── Quality ─────────────────────────────────────────────────

  /**
   * Set initial track info from catalog selection.
   * @see draft-ietf-moq-msf-00 §5.1.24 (codec)
   * @see draft-ietf-moq-msf-00 §5.1.29 (width)
   * @see draft-ietf-moq-msf-00 §5.1.30 (height)
   */
  setTrackInfo(
    video?: { codec?: string; bitrate?: number; width?: number; height?: number },
    audio?: { codec?: string },
  ): void {
    if (video) {
      this._currentVideoCodec = video.codec ?? null;
      this._currentBitrate = video.bitrate ?? 0;
      if (video.width !== undefined && video.height !== undefined) {
        this._currentResolution = { width: video.width, height: video.height };
      }
    }
    if (audio) {
      this._currentAudioCodec = audio.codec ?? null;
    }
  }

  /**
   * Record a quality switch (ABR).
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  recordQualitySwitch(
    newTrack: { codec?: string; bitrate?: number; width?: number; height?: number },
  ): void {
    this.recordCommittedQualitySwitch(newTrack, undefined, 'unknown');
  }

  /** @internal Record a committed switch with its source bitrate and reason. */
  recordCommittedQualitySwitch(
    newTrack: Parameters<StatsAccumulator['recordQualitySwitch']>[0], fromBitrate: number | undefined, reason: string,
  ): void {
    this._qualitySwitchCount++;
    const toBitrate = newTrack.bitrate;
    const direction = fromBitrate === undefined || toBitrate === undefined || !Number.isFinite(fromBitrate) || !Number.isFinite(toBitrate)
      ? 'unknown' : toBitrate > fromBitrate ? 'up' : toBitrate < fromBitrate ? 'down' : 'equal';
    this._qualitySwitchCountByDirection[direction]++;
    if (!this._qualitySwitchCountByReason.has(reason) && this._qualitySwitchCountByReason.size >= 16) {
      this._qualitySwitchReasonOverflow++;
    } else this._qualitySwitchCountByReason.set(reason, (this._qualitySwitchCountByReason.get(reason) ?? 0) + 1);
    this._currentVideoCodec = newTrack.codec ?? this._currentVideoCodec;
    this._currentBitrate = newTrack.bitrate ?? this._currentBitrate;
    if (newTrack.width !== undefined && newTrack.height !== undefined) {
      this._currentResolution = { width: newTrack.width, height: newTrack.height };
    }
  }

  /** @internal Only admitted public seeks acquire an entry; retirement never changes totals. */
  recordSeek(kind: 'started' | 'landed' | 'failed', owner: object): void {
    if (kind === 'started') {
      if (this._pendingSeek) this._seekOutcomes.delete(this._pendingSeek);
      this._pendingSeek = owner;
      this._seekOutcomes.set(owner, 0);
    } else {
      const outcomes = this._seekOutcomes.get(owner), bit = kind === 'landed' ? 1 : 2;
      if (outcomes === undefined || (outcomes & bit) !== 0) return;
      this._seekOutcomes.set(owner, outcomes | bit);
      if (kind === 'landed' && this._pendingSeek === owner) this._pendingSeek = undefined;
    }
    this._seeks[kind]++;
  }

  /** Set target latency from catalog. @see draft-ietf-moq-msf-00 §5.1.16 */
  setTargetLatency(ms: number): void {
    this._targetLatencyMs = ms;
  }

  // ── Frames ──────────────────────────────────────────────────

  /** Record a frame decoded. */
  recordFrameDecoded(): void {
    this._framesDecoded++;
  }

  /** Record a frame rendered. */
  recordFrameRendered(): void {
    this._framesRendered++;
  }

  // ── Network (§10.2.1.1) ────────────────────────────────────

  /**
   * Record a media object received.
   * @param bytes Payload byte count.
   */
  recordMediaObject(bytes: number): void {
    this._objectsReceived++;
    this._bytesReceived += bytes;
  }

  /** Record a gap object received (Object Status signal). */
  recordGapObject(): void {
    this._gapsReceived++;
  }

  // ── Errors ──────────────────────────────────────────────────

  /** Record a gap detected by the pipeline. */
  recordGapDetected(): void {
    this._gapCount++;
  }

  /** One MSE buffered-hole gap-jump performed. */
  recordGapJump(): void {
    this._gapJumpCount++;
  }

  /** One LOCMAF Object rejected by reconstruction. */
  recordLocmafObjectRejected(): void {
    this._locmafObjectsRejected++;
  }

  /** Record a playback stall. */
  recordStall(durationMs: number): void {
    void durationMs; // elapsed at detection, not the outage length
    this._stallCount++;
  }

  /**
   * Record a stall that recovered or ended in a live catch-up jump or late-audio reference slip.
   *
   * A completed episode contributes to `totalStallDurationMs`. Detection
   * reports elapsed-at-threshold, which is a fixed latency, not the outage —
   * adding it would make a 43 s freeze read as a few hundred milliseconds.
   * Episodes censored by pause, seek, or destroy never complete and so
   * contribute nothing.
   */
  recordStallRecovered(durationMs: number): void {
    this._totalStallDurationMs += durationMs;
  }

  /**
   * Record a stall whose measured interval is already resolved at report time.
   *
   * The gap-jump path reports the span from stall onset to the seek attempt,
   * which has genuinely elapsed — unlike ordinary detection, whose value is a
   * fixed latency into an outage that is still running. It counts and
   * contributes in one call, preserving the aggregate this path had before
   * detection and completion were separated.
   *
   * It is NOT proof that the landing recovered; the gap-attempt lifecycle is
   * deliberately unmodelled here, so no completion event is published.
   */
  recordResolvedStall(durationMs: number): void {
    this._stallCount++;
    this._totalStallDurationMs += durationMs;
  }

  /** Record a decode error. */
  recordDecodeError(): void {
    this._decodeErrorCount++;
  }

  /** Record a recovery action taken. */
  recordRecoveryAction(): void {
    this._recoveryActionCount++;
  }

  // ── Session ─────────────────────────────────────────────────

  /** Record a reconnection (GOAWAY migration). */
  recordReconnect(): void {
    this._reconnectCount++;
  }

  // ── A/V sync (LOC observability) ──────────────────────────

  /** Record a measured A/V skew sample (ms). */
  recordAvSkew(ms: number): void {
    this._avSkewMs = ms;
    this._avSkewEwmaMs = this._avSkewEwmaMs === null
      ? ms
      : this._avSkewEwmaMs * 0.9 + ms * 0.1;
  }

  // ── LOC pipeline diagnostics ─────────────────────────────

  private readonly _locCounts: Record<LocDiagnosticKind, number> = {
    gap_detected: 0, skip_forward: 0, keyframe_waiting: 0,
    partial_group_abandoned: 0, backlog_shed: 0,
    recovery_action: 0, sync_reset: 0,
  };

  /**
   * Count one LOC pipeline diagnostic event. Observability only — called
   * from the pipeline event handler; never influences behavior.
   */
  recordLocDiagnostic(kind: LocDiagnosticKind): void {
    this._locCounts[kind]++;
  }

  // ── Latency ──────────────────────────────────────────────

  /**
   * Record the legacy capture-timestamp clock-difference measurement.
   * @param ms Uncorrected receiver-wall-clock minus capture timestamp (ms).
   * @see draft-ietf-moq-loc-01 §2.3.1.1
   */
  recordLatency(ms: number): void {
    this._captureTimestampAgeMs = ms;
  }

  // ── Playback duration ──────────────────────────────────────

  /** Mark start of active playback segment. */
  recordPlayStart(): void {
    if (!this._playing) {
      this._playing = true;
      this._playSegmentStartMs = Date.now();
    }
  }

  /** Mark end of active playback segment. */
  recordPlayStop(): void {
    if (this._playing && this._playSegmentStartMs !== null) {
      this._accumulatedPlayMs += Date.now() - this._playSegmentStartMs;
      this._playSegmentStartMs = null;
      this._playing = false;
    }
  }

  // ─── Snapshot ──────────────────────────────────────────────

  /**
   * Produce an immutable snapshot of current stats.
   *
   * Computes relative TTFF, in-progress playback duration, session age,
   * and dropRatio. Returns a plain object (no class instance).
   */
  snapshot(locGauges?: LocTimingGauges): PlayerStats {
    const now = Date.now();
    const loadStart = this._loadStartMs;

    // Relative TTFF computation
    const relativeMs = (abs: number | null): number | null =>
      abs !== null && loadStart !== null ? abs - loadStart : null;

    const ttffBreakdown: TTFFBreakdown | null = loadStart !== null
      ? {
          loadCalledMs: 0,
          transportConnectedMs: relativeMs(this._transportConnectedMs),
          setupCompleteMs: relativeMs(this._setupCompleteMs),
          catalogReceivedMs: relativeMs(this._catalogReceivedMs),
          firstObjectReceivedMs: relativeMs(this._firstObjectReceivedMs),
          decoderConfiguredMs: relativeMs(this._decoderConfiguredMs),
          firstFrameRenderedMs: relativeMs(this._firstFrameRenderedMs),
          startupJoin: this._startupJoin,
        }
      : null;

    // Playback duration includes in-progress segment
    let playbackDurationMs = this._accumulatedPlayMs;
    if (this._playing && this._playSegmentStartMs !== null) {
      playbackDurationMs += now - this._playSegmentStartMs;
    }

    // Session age
    const sessionAgeMs = loadStart !== null ? now - loadStart : 0;

    // Drop ratio: avoid division by zero
    const totalFrames = this._framesDecoded + this._framesDropped;
    const dropRatio = totalFrames > 0 ? this._framesDropped / totalFrames : 0;

    return {
      // Timing
      timeToFirstFrameMs: relativeMs(this._firstFrameRenderedMs),
      ttffBreakdown,
      currentLatencyMs: this._captureTimestampAgeMs ?? 0,
      captureTimestampAgeMs: this._captureTimestampAgeMs,
      targetLatencyMs: this._targetLatencyMs,
      playbackDurationMs,
      sessionAgeMs,

      // Quality
      currentBitrate: this._currentBitrate,
      currentResolution: this._currentResolution,
      currentVideoCodec: this._currentVideoCodec,
      currentAudioCodec: this._currentAudioCodec,
      seeksStarted: this._seeks.started,
      seeksLanded: this._seeks.landed,
      seeksFailed: this._seeks.failed,
      qualitySwitchCount: this._qualitySwitchCount,
      qualitySwitchCountByDirection: Object.freeze({ ...this._qualitySwitchCountByDirection }),
      qualitySwitchCountByReason: Object.freeze(Object.fromEntries(this._qualitySwitchCountByReason)),
      qualitySwitchCountByReasonOverflow: this._qualitySwitchReasonOverflow,

      // Frames
      framesDecoded: this._framesDecoded,
      framesDropped: this._framesDropped,
      framesRendered: this._framesRendered,
      dropRatio,

      // Buffer depths are measured by the player, which overlays them at read time.
      videoBufferDepth: 0,
      audioBufferDepth: 0,
      videoDecoderQueueDepth: 0,

      // Network
      objectsReceived: this._objectsReceived,
      bytesReceived: this._bytesReceived,
      gapsReceived: this._gapsReceived,

      // Errors
      gapCount: this._gapCount,
      stallCount: this._stallCount,
      gapJumpCount: this._gapJumpCount,
      locmafObjectsRejected: this._locmafObjectsRejected,
      totalStallDurationMs: this._totalStallDurationMs,
      // Measured by the player, which overlays it at read time.
      currentStallDurationMs: 0,
      decodeErrorCount: this._decodeErrorCount,
      recoveryActionCount: this._recoveryActionCount,

      // Session
      reconnectCount: this._reconnectCount,

      // A/V sync (LOC observability)
      avSkewMs: this._avSkewMs,
      avSkewEwmaMs: this._avSkewEwmaMs,

      // LOC pipeline diagnostics
      loc: {
        gapDetectedCount: this._locCounts.gap_detected,
        skipForwardCount: this._locCounts.skip_forward,
        keyframeWaitingCount: this._locCounts.keyframe_waiting,
        partialGroupAbandonedCount: this._locCounts.partial_group_abandoned,
        backlogShedCount: this._locCounts.backlog_shed,
        recoveryActionCount: this._locCounts.recovery_action,
        syncResetCount: this._locCounts.sync_reset,
        videoEffectiveGapTimeoutMs: locGauges?.videoEffectiveGapTimeoutMs ?? null,
        renderCushionMs: locGauges?.renderCushionMs ?? null,
      },
    };
  }
}
