import { RequestError, RequestError18, RequestError22, RequestError23 } from '@openmoq/transport';
import { publicationState, type PublicationConnection } from '../shared/publication-state.js';
/**
 * One broadcast generation, session-local and DOM-free.
 *
 * Everything a broadcast touches — the connection, the media publisher, and
 * the alias allocator — is captured HERE at construction, never read from a
 * mutable global. Lifecycle callbacks are identity-guarded: once a
 * generation is retired (stop, or replacement by a new broadcast), a
 * delayed `onSubscribe` from its session can no longer accept
 * subscriptions or consume aliases, and a delayed `onClose` can no longer
 * stop or mutate the replacement generation.
 */
import { acceptCatalogSubscribe } from './catalog-publisher.js';
import type { BroadcastCatalogParams } from './catalog-publisher.js';
import { MediaPublisher } from './media-publisher.js';
import type { MediaPublishConnection, MediaPublisherOptions } from './media-publisher.js';

/** The subset of MoqtConnection a broadcast generation uses. */
export interface BroadcastSessionConnection extends MediaPublishConnection, PublicationConnection {
  acceptSubscribe(requestId: unknown, alias: unknown): Promise<void>;
  rejectSubscribe(requestId: unknown, errorCode: unknown, reason: string): Promise<void>;
  rejectFetch(requestId: unknown, errorCode: unknown, reason: string): Promise<void>;
  /** Terminal for a subscription accepted but not servable (catalog transaction). */
  publishDone(requestId: unknown, statusCode: unknown, reason: string): Promise<void>;
  close(): Promise<void>;
}

export interface BroadcastSessionOptions {
  catalog: BroadcastCatalogParams;
  /** MediaPublisher options; `draft` (the negotiated draft) also selects the
   *  catalog subgroup's wire flags. */
  publisher: MediaPublisherOptions;
  log: (message: string) => void;
  /** Grace window for a normal shutdown drain before the connection is
   *  hard-closed (which unblocks any permanently stalled write). */
  shutdownGraceMs?: number;
  /** The catalog went out — the broadcast is live (UI hook). */
  onCatalogPublished?: (bytes: number) => void;
  /** THIS generation's session closed while it was still current (UI hook).
   *  Never invoked for a retired generation — a superseded session must not
   *  stop its replacement. */
  onSessionClosed?: (error?: number, reason?: string) => void;
}

const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
/** Bound on the connection close itself — a close() that never settles must
 *  not wedge the shutdown either. */
const CLOSE_DEADLINE_MS = 1000;
/** Final window granted to publication work after the close, which SHOULD
 *  have rejected any held write. If it did not, the work is ABANDONED
 *  (it never rejects, so abandoning it surfaces nothing). */
const POST_CLOSE_DEADLINE_MS = 250;

export class BroadcastSession {
  readonly publisher: MediaPublisher;
  publishedCatalog: Uint8Array | undefined;
  private readonly connection: BroadcastSessionConnection;
  private readonly opts: BroadcastSessionOptions;
  private readonly wrapInt: (n: bigint) => unknown;
  /** Per-generation alias space — a restart starts a fresh allocator. */
  private nextAlias = 1n;
  private retired = false;
  private readonly mediaSubscriptions = new Map<'video' | 'audio', { requestId: bigint; alias: bigint }>();
  /** Session-owned in-flight work (catalog publication) that shutdown()
   *  must account for. */
  private readonly pendingWork = new Set<Promise<void>>();
  /** Single-flight shutdown. */
  private shutdownPromise: Promise<void> | null = null;

  constructor(connection: BroadcastSessionConnection, opts: BroadcastSessionOptions) {
    // Validate before anything is constructed or any wire work can start.
    if (opts.shutdownGraceMs !== undefined) {
      assertPositiveFinite(opts.shutdownGraceMs, 'shutdownGraceMs');
    }
    this.connection = connection;
    publicationState(connection);
    this.opts = opts;
    this.wrapInt = opts.publisher.wrapInt;
    // The catalog's codecs ride as the LOC-05 Codec String unless the caller set them.
    this.publisher = new MediaPublisher(connection, {
      ...opts.publisher,
      onObject: (alias, group, object) => publicationState(connection).sent(alias, group, object),
      codecStrings: {
        video: opts.catalog.videoCodec,
        ...(opts.catalog.audio ? { audio: 'opus' } : {}),
        ...opts.publisher.codecStrings,
      },
    });
  }

  /** d22 §3.2: every FETCH needs a response; this publisher retains no history. */
  handleFetch(requestId: bigint): void {
    const codes = { 14: RequestError, 16: RequestError, 18: RequestError18, 22: RequestError22, 23: RequestError23 };
    void this.connection.rejectFetch(this.wrapInt(requestId), codes[this.opts.publisher.draft].NOT_SUPPORTED, 'FETCH is not supported')
      .catch(error => this.safeLog(`Failed to reject FETCH: ${(error as Error)?.message ?? error}`));
  }

  /**
   * Serve an incoming SUBSCRIBE on THIS generation's connection. Synchronous
   * and void (the connection does not await its onSubscribe callback); every
   * async operation contains its own failure. Inert once retired.
   */
  handleSubscribe(requestId: bigint, trackName: string): void {
    if (this.retired) {
      this.safeLog(`Ignoring SUBSCRIBE for "${trackName}" on a retired broadcast session`);
      return;
    }
    const alias = this.nextAlias++;
    this.safeLog(`Relay subscribed to "${trackName}" (reqId=${requestId}, alias=${alias})`);
    const report = (err: unknown) => {
      this.safeLog(`Failed to serve "${trackName}" subscription: ${(err as Error)?.message ?? err}`);
    };

    if (trackName === 'catalog' || trackName === 'video' || trackName === 'audio') publicationState(this.connection).bind(requestId, alias);
    if (trackName === 'catalog') {
      // Catalog publication is SESSION-OWNED work: tracked so shutdown()
      // accounts for it; the retired-guard keeps a stale completion from
      // touching a replacement generation's UI.
      const work = acceptCatalogSubscribe(
        this.connection as never, requestId, alias, this.opts.catalog, { draft: this.opts.publisher.draft, onCatalog: payload => { this.publishedCatalog = payload; }, onObject: group => publicationState(this.connection).sent(alias, group, 0n) })
        .then((bytes) => {
          this.safeLog(`Catalog published (${bytes} bytes)`);
          if (!this.retired) this.opts.onCatalogPublished?.(bytes);
        })
        .catch(report);
      this.trackWork(work);
    } else if (trackName === 'video' || trackName === 'audio') {
      if (trackName === 'audio' && !this.opts.catalog.audio) {
        // The capture has no audio track — the catalog does not advertise
        // one, and a subscription for it cannot ever be served.
        this.connection.rejectSubscribe(this.wrapInt(requestId), this.wrapInt(0n), 'No audio in this broadcast')
          .catch(report);
        return;
      }
      const previous = this.mediaSubscriptions.get(trackName);
      if (previous) this.handleSubscribeClosed(previous.requestId);
      const subscription = { requestId, alias };
      this.mediaSubscriptions.set(trackName, subscription);
      this.connection.acceptSubscribe(this.wrapInt(requestId), this.wrapInt(alias))
        .then(() => {
          if (this.retired || this.mediaSubscriptions.get(trackName) !== subscription) return;
          if (trackName === 'video') this.publisher.setVideoAlias(alias);
          else this.publisher.setAudioAlias(alias);
          this.safeLog(`Accepted ${trackName} subscription`);
        })
        .catch((err) => {
          if (this.mediaSubscriptions.get(trackName) !== subscription) return;
          this.handleSubscribeClosed(requestId);
          report(err);
        });
    } else {
      this.connection.rejectSubscribe(this.wrapInt(requestId), this.wrapInt(0n), `Unknown track: ${trackName}`)
        .catch(report);
    }
  }

  /** §5.1.1: stop queued publication for the cancelled request; the adapter resets its streams. */
  handleSubscribeClosed(requestId: bigint): void {
    publicationState(this.connection).remove(requestId);
    for (const [track, subscription] of this.mediaSubscriptions) {
      if (subscription.requestId !== requestId) continue;
      this.mediaSubscriptions.delete(track);
      if (track === 'video') this.publisher.clearVideoAlias(subscription.alias);
      else this.publisher.clearAudioAlias(subscription.alias);
    }
  }

  /**
   * THIS generation's session closed. One-shot and identity-guarded: a
   * retired (stopped or superseded) generation's close is inert.
   */
  handleClose(error?: number, reason?: string): void {
    if (this.retired) return;
    this.retired = true;
    publicationState(this.connection).retire();
    this.mediaSubscriptions.clear();
    this.publisher.retire();
    this.opts.onSessionClosed?.(error, reason);
  }

  /**
   * Tear this generation down: single-flight, graceful with a deadline.
   *
   * 1. Retire synchronously — callbacks and enqueues become inert.
   * 2. GRACEFUL: attempt to drain in-flight publication (including the
   *    session-owned catalog work) and FIN the active subgroup, bounded by
   *    the grace window.
   * 3. Close the connection. On the graceful path this happens AFTER the
   *    final subgroup FIN; on deadline expiry the close is what unblocks a
   *    permanently stalled write.
   * 4. Await the (now unblocked) cleanup. Never rejects.
   */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.runShutdown();
    return this.shutdownPromise;
  }

  /** A throwing application logger must never break a protocol path. */
  private safeLog(message: string): void {
    try { this.opts.log(message); } catch { /* contained */ }
  }

  private trackWork(work: Promise<void>): void {
    // Store a CONTAINED view: a rejecting work item must not reject the
    // shutdown drain, and must not surface as an unhandled rejection.
    const contained = work.then(() => {}, () => {});
    this.pendingWork.add(contained);
    void contained.then(() => this.pendingWork.delete(contained));
  }

  /** Resolve true if `p` settles within `ms`, false on timeout. `p` must never
   *  reject (callers pass contained promises). */
  private async settledWithin(p: Promise<void>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      p.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    clearTimeout(timer);
    return result;
  }

  private async runShutdown(): Promise<void> {
    this.retired = true;
    publicationState(this.connection).retire();
    this.mediaSubscriptions.clear();
    this.publisher.retire();

    // Every stage below is CONTAINED and BOUNDED: shutdown resolves even if
    // the drain, the logger, a tracked work item, or close() itself misbehaves.
    const graceful = Promise.all([
      this.publisher.drain().then(() => {}, () => {}),
      ...this.pendingWork,
    ]).then(() => {}, () => {});

    const graceMs = this.opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    if (!await this.settledWithin(graceful, graceMs)) {
      this.safeLog(`Shutdown drain exceeded ${graceMs}ms — hard-closing the connection`);
    }

    // The close is GUARANTEED to be attempted, and bounded in its own right.
    const closed = this.connection.close().then(() => {}, () => {});
    if (!await this.settledWithin(closed, CLOSE_DEADLINE_MS)) {
      this.safeLog(`Connection close exceeded ${CLOSE_DEADLINE_MS}ms — abandoning it`);
    }

    // Closing SHOULD reject any write the grace window could not settle. If it
    // does not (a close() that resolves while a write stays pending), the work
    // is abandoned rather than awaited forever — it never rejects, so an
    // abandoned promise cannot surface as an unhandled rejection.
    if (!await this.settledWithin(graceful, POST_CLOSE_DEADLINE_MS)) {
      this.safeLog('Publication drain still pending after close — abandoned');
    }
  }
}

/** Validate a duration/bound option before any wire work can depend on it. */
function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number of milliseconds, got ${value}`);
  }
}
