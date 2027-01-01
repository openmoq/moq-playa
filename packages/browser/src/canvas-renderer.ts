/**
 * CanvasRenderer — draws decoded VideoFrames to a Canvas2D surface.
 *
 * Implements VideoRendererLike for use with CommandDispatcher.
 * Maintains a frame queue and provides a renderTick() method
 * for timing control.
 *
 * **Critical invariant**: Every VideoFrame that enters enqueue() MUST be
 * closed — either by render+close, late drop+close, flush, or destroy.
 * VideoFrame holds GPU memory outside JavaScript GC (~200MB/sec for 1080p25).
 *
 * Uses requestAnimationFrame when the page is visible, and falls back to
 * setInterval (~16ms) when hidden. This ensures frames are still processed
 * even when the tab is backgrounded.
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp for sync)
 * @module
 */

import type { VideoRendererLike, VideoPresentation, VideoFrameObservation, VideoFrameObserver, VideoFrameReason, VideoProducedTiming } from '@openmoq/player';
import type { ClockSource } from '@openmoq/playback';
import { VideoFrameIntervals } from './video-frame-intervals.js';
import { validateStallThresholdMs } from './mse-adapter.js';

/** A queued frame awaiting presentation. */
interface QueuedFrame {
  readonly frame: VideoFrame;
  renderTimeUs: number;
  token?: object;
  outputTiming?: VideoProducedTiming;
}

/** Default stall threshold: 500ms without rendering a frame. */
const DEFAULT_STALL_THRESHOLD_MS = 500;

/** Maximum acceptable lateness before a frame is dropped (500ms). */
const LATE_THRESHOLD_US = 500_000;

/** Fallback interval when page is hidden (~60fps). */
const FALLBACK_INTERVAL_MS = 16;

/** A canvas with no size set (HTML, the canvas element). */
const HTML_DEFAULT_SIZE = { width: 300, height: 150 } as const;
/** The size each canvas was last given here, kept for the renderer that replaces this one. */
const givenSizes = new WeakMap<object, { readonly width: number; readonly height: number }>();

/**
 * Canvas2D video renderer behind VideoRendererLike.
 *
 * Usage:
 * 1. Construct with a canvas element
 * 2. CommandDispatcher wires videoDecoder.onFrame → enqueue()
 * 3. Call start() to begin automatic rendering, or drive renderTick() manually
 * 4. Late frames are automatically dropped (with close())
 * 5. First frame and stall detection fire lifecycle callbacks
 */
export class CanvasRenderer implements VideoRendererLike {
  readonly supportsOutputTiming = true;
  private readonly frameIntervals = new VideoFrameIntervals();
  get freezeCount(): number { return this.frameIntervals.freezeCount; }
  get totalFreezesDuration(): number { return this.frameIntervals.totalFreezesDuration; }
  get pauseCount(): number { return this.frameIntervals.pauseCount; }
  get totalPausesDuration(): number { return this.frameIntervals.totalPausesDuration; }
  breakVideoContinuity(): void { this.frameIntervals.breakContinuity(); }
  private _lateFramesDiscarded = 0;
  /** Instance lifetime frames discarded over 500 ms late while a newer frame waits; survives flush. */
  get lateFramesDiscarded(): number { return this._lateFramesDiscarded; }
  private readonly ctx: CanvasRenderingContext2D;
  private readonly queue: QueuedFrame[] = [];
  private readonly stallThresholdMs: number;
  private readonly clock: ClockSource;
  private readonly sizeToFrame: boolean;
  private playbackRate = 1;
  private firstFrameRendered = false;
  private lastRenderTimeMs = 0;
  /**
   * The in-flight stall episode, if any.
   *
   * `startedMs` is when rendering actually stopped, so a completion reports the
   * whole outage rather than the detection latency. Survives a flush, because
   * the player's own stall recovery resets the pipeline and flushes this
   * renderer: dropping the episode there would make automatic recovery
   * permanently unable to report a completed stall.
   */
  private stallEpisode: { startedMs: number; detected: boolean } | null = null;
  private renderDiagCount = 0;
  private lastActualRenderUs = 0;
  private renderDiagEnabled = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('debug') === 'render';
  private rafId: number | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private destroyed = false;
  private lastVideoPresentation: VideoPresentation | null = null;
  private drawDepth = 0;
  private drawRevision = 0;
  private queueRevision = 0;
  private frameObservers: Set<VideoFrameObserver> | undefined;

  /** Last successful canvas draw; retained on pause, cleared on destruction. */
  get videoPresentation(): VideoPresentation | null {
    return this.destroyed || this.drawDepth > 0 ? null : this.lastVideoPresentation;
  }

  // ─── Callbacks ──────────────────────────────────────────────────

  onFirstFrame: (() => void) | null = null;
  /**
   * Presentation report. `scheduledRenderUs` is the EXACT time this frame was
   * queued to present at, which is the authority for presentation-schedule
   * drift — it already includes the playout cushion applied to this frame.
   */
  onFrameRendered: ((captureTimestampUs: bigint, actualRenderUs: number, scheduledRenderUs?: number) => void) | null = null;
  onStall: ((durationMs: number) => void) | null = null;

  /**
   * A detected stall ended with a rendered frame. Carries the full outage.
   */
  onStallRecovered: ((durationMs: number) => void) | null = null;

  /**
   * @param options.sizeToFrame Give the canvas each frame's display size before
   *   drawing it, until something else resizes it. Off by default: frames are
   *   scaled to the canvas as it is.
   */
  constructor(
    canvas: HTMLCanvasElement,
    options?: { stallThresholdMs?: number; clock?: ClockSource; sizeToFrame?: boolean },
  ) {
    // Validate before acquiring any browser state, so an invalid option
    // cannot leave a half-constructed renderer holding a 2d context.
    this.stallThresholdMs = options?.stallThresholdMs === undefined
      ? DEFAULT_STALL_THRESHOLD_MS
      : validateStallThresholdMs(options.stallThresholdMs);
    this.ctx = canvas.getContext('2d')!;
    this.sizeToFrame = options?.sizeToFrame === true;
    this.clock = options?.clock ?? { now: () => performance.now() * 1000 };
    globalThis.document?.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  // Detaching suppresses events; queued tokens are forgotten at their terminal.
  observeFrames(observer: VideoFrameObserver): () => void {
    if (typeof observer !== 'function') throw new TypeError('Expected a frame observer');
    const listeners = this.frameObservers ??= new Set();
    const member: VideoFrameObserver = event => observer(event);
    listeners.add(member);
    return () => {
      listeners.delete(member);
      if (this.frameObservers === listeners && listeners.size === 0) this.frameObservers = undefined;
    };
  }

  private observeFrame(entry: QueuedFrame, state: VideoFrameObservation['state'], reason: VideoFrameReason | null): void {
    const token = entry.token;
    if (token === undefined) return;
    const outputTiming = entry.outputTiming;
    // Forget terminal ownership before any reentrant callback can flush/destroy.
    if (state !== 'scheduled') { delete entry.token; delete entry.outputTiming; }
    const listeners = this.frameObservers;
    if (!listeners) return;
    for (const listener of [...listeners]) {
      if (this.frameObservers !== listeners || !listeners.has(listener)) continue;
      if (state === 'scheduled' && entry.token !== token) break;
      try { const pending = listener({ token, state, reason, ...(outputTiming ? { outputTiming } : {}) }); if (pending) void Promise.resolve(pending).catch(() => {}); }
      catch { /* Optional outcomes cannot change presentation. */ }
    }
  }

  /** Retime owned queued frames and future submissions together. */
  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) throw new RangeError('Invalid playback rate');
    const now = this.clock.now(), ratio = this.playbackRate / rate;
    for (const entry of this.queue) entry.renderTimeUs = now + (entry.renderTimeUs - now) * ratio;
    this.playbackRate = rate;
  }

  /**
   * Enqueue a decoded frame for presentation.
   *
   * Frames are held until renderTick() presents them at the right time.
   * The frame WILL be closed by this renderer — callers must NOT close it.
   */
  enqueue(frame: unknown, renderTimeUs: number, token?: object, outputTiming?: VideoProducedTiming): void {
    if (this.playbackRate !== 1) { const now = this.clock.now(); renderTimeUs = now + (renderTimeUs - now) / this.playbackRate; }
    const observed = this.frameObservers?.size ? token : undefined;
    const entry: QueuedFrame = { frame: frame as VideoFrame, renderTimeUs,
      ...(observed === undefined ? {} : { token: observed, ...(outputTiming ? { outputTiming } : {}) }) };
    if (this.destroyed) {
      (frame as VideoFrame).close();
      this.observeFrame(entry, 'discarded', 'destroyed');
      return;
    }
    this.queue.push(entry);
    this.observeFrame(entry, 'scheduled', null);
  }

  /**
   * Render tick — call from the render loop or manually.
   *
   * 1. Drop late frames (> LATE_THRESHOLD_US behind) — MUST close()
   * 2. Draw frames whose renderTime has passed
   * 3. Stall detection: no frames rendered for > threshold
   * 4. First frame tracking
   *
   * @param nowUs Current time in microseconds
   */
  renderTick(nowUs: number): void {
    if (this.destroyed) return;
    const queueRevision = this.queueRevision;

    let rendered = false;

    // Process queue: drop late (keeping most recent), render on-time.
    // Late frames are only dropped when newer frames exist behind them.
    // The last late frame is always rendered rather than dropped — showing
    // the latest available frame is better than a black screen. This also
    // handles throttled ticks on hidden tabs where setInterval fires at ~1/sec.
    while (this.queue.length > 0) {
      const entry = this.queue[0]!;

      if (entry.renderTimeUs < nowUs - LATE_THRESHOLD_US && this.queue.length > 1) {
        // Late frame with newer frames behind it — drop (MUST close GPU memory)
        this.queue.shift();
        this._lateFramesDiscarded++;
        entry.frame.close();
        this.observeFrame(entry, 'discarded', 'late frame');
        if (this.destroyed || this.queueRevision !== queueRevision) return;
        continue;
      }

      if (entry.renderTimeUs <= nowUs) {
        // On time — render
        this.queue.shift();

        // Capture the decoded timestamp before releasing the frame.
        const frameTimestampUs = entry.frame.timestamp;
        const captureTimestampUs = BigInt(frameTimestampUs);
        const revision = ++this.drawRevision;
        let witnessed = false;

        try {
          this.drawDepth++;
          try {
            if (this.sizeToFrame) this.matchFrameSize(entry.frame);
            this.ctx.drawImage(entry.frame, 0, 0, this.ctx.canvas.width, this.ctx.canvas.height);
          } finally {
            this.drawDepth--;
            // A wrapper may reenter before or after its native draw. Neither
            // invocation nor return order proves the final image in that case.
            if (revision !== this.drawRevision) this.lastVideoPresentation = null;
          }
          witnessed = this.recordVideoPresentation(frameTimestampUs, revision);
        } catch (error) {
          // Publish the failure before propagating it; finally still owns frame.close().
          this.observeFrame(entry, 'discarded', 'draw failed');
          throw error;
        } finally {
          // Release even when drawing fails; only successful draws update evidence.
          entry.frame.close();
        }

        if (!rendered && !globalThis.document?.hidden) this.frameIntervals.observe(performance.now());
        this.observeFrame(entry, witnessed ? 'presented' : 'unavailable', witnessed ? null : 'completion unproven');
        if (this.destroyed || this.queueRevision !== queueRevision) return;
        rendered = true;
        // A genuinely rendered frame is the only thing that completes an
        // episode. Capture it here but publish only after every piece of frame
        // state below is committed: emit() propagates listener exceptions, and
        // a throwing listener must not leave this frame half-recorded or stop
        // the next one being scheduled.
        let recoveredMs: number | null = null;
        if (this.stallEpisode !== null) {
          const episode = this.stallEpisode;
          this.stallEpisode = null;
          if (episode.detected) recoveredMs = performance.now() - episode.startedMs;
        }

        const first = !this.firstFrameRendered;
        this.firstFrameRendered = true;

        // Render-timing diagnostic: logs every 30th frame's scheduling
        // jitter (scheduled vs actual render time, inter-frame delta).
        // Enable via ?debug=render in the URL.
        this.renderDiagCount++;
        if (this.renderDiagEnabled && this.renderDiagCount % 30 === 0) {
          const deltaFromLastUs = this.lastActualRenderUs > 0
            ? nowUs - this.lastActualRenderUs : 0;
          const scheduleJitterUs = nowUs - entry.renderTimeUs;
          console.log('[render] frame=%d scheduled=%d actual=%d jitter=%dµs delta=%dµs',
            this.renderDiagCount,
            Math.round(entry.renderTimeUs),
            Math.round(nowUs),
            Math.round(scheduleJitterUs),
            Math.round(deltaFromLastUs));
        }
        this.lastActualRenderUs = nowUs;
        this.lastRenderTimeMs = performance.now();
        // Complete accounting before first-frame publication. A listener may
        // throw or retire this output, but cannot undo the completed draw.
        let failed = false, failure: unknown;
        try { this.onFrameRendered?.(captureTimestampUs, nowUs, entry.renderTimeUs); }
        catch (error) { failed = true; failure = error; }
        if (!this.destroyed && this.queueRevision === queueRevision && first) {
          try { this.onFirstFrame?.(); }
          catch (error) { if (!failed) { failed = true; failure = error; } }
        }
        if (!this.destroyed && this.queueRevision === queueRevision && recoveredMs !== null) {
          try { this.onStallRecovered?.(recoveredMs); }
          catch (error) { if (!failed) { failed = true; failure = error; } }
        }
        if (failed) throw failure;
      } else {
        // Future frame — stop processing
        break;
      }
    }

    // Stall detection: once per episode. Suppressed when the page is hidden —
    // throttled ticks always exceed the threshold.
    if (!rendered && this.firstFrameRendered
        && this.lastRenderTimeMs > 0 && !document.hidden) {
      this.stallEpisode ??= { startedMs: this.lastRenderTimeMs, detected: false };
      if (!this.stallEpisode.detected) {
        const stallMs = performance.now() - this.stallEpisode.startedMs;
        if (stallMs > this.stallThresholdMs) {
          this.stallEpisode.detected = true;
          this.onStall?.(stallMs);
        }
      }
    }
  }

  /**
   * Setting either dimension clears the canvas, so it is done only on a change
   * and in the task that draws: the browser never paints the cleared canvas.
   * A size that was not given here is the application's choice, and stays.
   */
  private matchFrameSize({ displayWidth, displayHeight }: VideoFrame): void {
    const { canvas } = this.ctx;
    if (!(displayWidth > 0 && displayHeight > 0)) return;
    const { width, height } = givenSizes.get(canvas) ?? HTML_DEFAULT_SIZE;
    if (canvas.width !== width || canvas.height !== height) return;
    if (width !== displayWidth) canvas.width = displayWidth;
    if (height !== displayHeight) canvas.height = displayHeight;
    givenSizes.set(canvas, { width: canvas.width, height: canvas.height });
  }

  /**
   * Start automatic rendering.
   *
   * Uses requestAnimationFrame when the page is visible, falls back to
   * setInterval when hidden (rAF is suspended for background tabs).
   */
  start(): void {
    if (this.destroyed || this.running) return;
    this.running = true;
    this.scheduleLoop();


  }

  /** Stop automatic rendering. */
  stop(): void {
    this.running = false;
    this.cancelLoop();

  }

  /** Discard all queued frames. MUST close() all held frames. */
  flush(): void {
    this.queueRevision++;
    const removed = this.queue.splice(0);
    const reason = this.destroyed ? 'destroyed' : 'flushed';
    // Suppress *new* detection until the next frame renders, so a pause does
    // not read as a stall. An already-detected episode is deliberately kept:
    // the player's stall recovery flushes this renderer, and discarding it here
    // would mean an automatically-recovered stall could never be completed.
    // Callers that genuinely supersede playback call cancelStallEpisode().
    this.lastRenderTimeMs = 0;
    if (this.stallEpisode !== null && !this.stallEpisode.detected) {
      this.stallEpisode = null;
    }
    for (const entry of removed) { entry.frame.close(); this.observeFrame(entry, 'discarded', reason); }
  }

  /**
   * Abandon any in-flight stall episode without completing it.
   *
   * For pause, user seek, and destroy: playback is superseded rather than
   * recovered, so no completion is published and nothing is contributed to
   * aggregate stall time.
   */
  cancelStallEpisode(): void {
    this.stallEpisode = null;
  }

  /** Release resources. MUST close() all held frames. */
  destroy(): void {
    this.breakVideoContinuity();
    globalThis.document?.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.lastVideoPresentation = null;
    this.cancelStallEpisode();
    this.destroyed = true;
    this.stop();
    this.flush();
    this.onFirstFrame = null;
    this.onFrameRendered = null;
    this.onStall = null;
    this.onStallRecovered = null;
  }

  // ─── Internal ──────────────────────────────────────────────────

  private recordVideoPresentation(timestampUs: number, revision: number): boolean {
    if (this.destroyed || this.drawDepth > 0 || revision !== this.drawRevision) return false;
    this.lastVideoPresentation = null;
    let renderedAtUs: number;
    try {
      renderedAtUs = this.clock.now();
    } catch {
      // Treat anything escaping this diagnostic query as unavailable evidence,
      // including exceptions from hooks it calls. Preserve the playback path.
      return false;
    }
    if (this.destroyed || this.drawDepth > 0 || revision !== this.drawRevision) return false;
    if (!Number.isFinite(renderedAtUs)) return false;
    this.lastVideoPresentation = Object.freeze({
      frameTimestampUs: Number.isSafeInteger(timestampUs) ? BigInt(timestampUs) : null,
      timestampDomain: 'unknown',
      renderedAtUs,
    });
    return true;
  }

  private readonly onVisibilityChange = (): void => {
    this.breakVideoContinuity();
    if (!this.running) return;
    this.cancelLoop();
    this.scheduleLoop();
  };

  private scheduleLoop(): void {
    if (document.hidden) {
      // Page is hidden — rAF won't fire. Use setInterval fallback.
      this.intervalId = setInterval(() => {
        // No guard needed: setInterval re-fires regardless of a thrown
        // callback, so a listener exception cannot end this loop. Catching it
        // would only diverge from the rAF path, which propagates by contract.
        this.renderTick(this.clock.now());
      }, FALLBACK_INTERVAL_MS);
    } else {
      // Page is visible — use rAF for smooth rendering.
      const loop = (): void => {
        if (!this.running || this.destroyed) return;
        try {
          this.renderTick(this.clock.now());
        } finally {
          // renderTick publishes to application listeners, and the emitter
          // propagates their exceptions by design. Rescheduling in `finally`
          // keeps one bad listener from silently ending playback — but only
          // while still running, so stop()/destroy() from inside a listener
          // still terminates the loop.
          if (this.running && !this.destroyed) {
            this.rafId = requestAnimationFrame(loop);
          }
        }
      };
      this.rafId = requestAnimationFrame(loop);
    }
  }

  private cancelLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }
}
