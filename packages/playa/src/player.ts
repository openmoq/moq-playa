/**
 * Player — batteries-included MoQ media player.
 *
 * Pass a container element and options, call load() + play(), done.
 * Internally creates an MoqtPlayer with the appropriate adapters based
 * on browser capabilities (WebCodecs+Canvas or MSE+<video>).
 *
 * **Classic usage** (Player manages DOM elements automatically):
 * ```ts
 * const player = new Player(document.getElementById('container')!, {
 *   url: 'https://relay.example.com/moq',
 *   namespace: 'live/stream',
 * });
 * await player.load();
 * player.play();
 * ```
 *
 * **Framework usage** (caller owns DOM elements, e.g. React):
 * ```ts
 * const player = new Player(null, {
 *   url: 'https://relay.example.com/moq',
 *   namespace: 'live/stream',
 *   canvas: canvasRef.current,   // <canvas> declared in JSX
 *   video: videoRef.current,     // <video> declared in JSX
 * });
 * await player.load();
 * player.play();
 * ```
 * When elements are provided via options the Player never touches the DOM
 * (no `appendChild`, no `removeChild`, no `hidden` or style mutations).
 *
 * @see draft-ietf-moq-transport-16 §3 (Session lifecycle)
 * @module
 */

import {
  MoqtPlayer, QualityController, TypedEmitter, checkSupport, usesMsePath,
  composeSelection, selectionIntentFromConfig, PlayerErrorCode, buildCatalogSelection,
} from '@openmoq/player';
import type { AudioSelectionOptions, AudioTimelineReference, FrameOutput, FrameOutputContext, MediaSelectionOptions, MediaTimelineReference, LocmafDecoding, MediaSelectionSnapshot, MoqtPlayerConfig, SupportReport, TrackIdentity, VideoPresentation, VideoRendererLike } from '@openmoq/player';
import { MoqtConnection } from '@openmoq/webtransport';
import {
  AudioAlignedClock,
  WebCodecsVideoDecoder,
  WebCodecsAudioDecoder,
  CanvasRenderer,
  DeferredAudioOutput,
  WebAudioOutput,
  MseMediaSource,
  CmafAssembler,
  createWebTransport,
} from '@openmoq/browser';

import { detectStrategy } from './auto-detect.js';
import type { DecoderStrategy } from './auto-detect.js';
import { VolumeController } from './volume-controller.js';
import { TimeController } from './time-controller.js';
import { mapLevels, mapAudioTracks } from './level-mapper.js';
import { selectionMenu } from './selection-menu.js';
import { programMenu } from './program-menu.js';
import type { PlayerOptions, Level, AudioTrack, PlayerStats, PlayerState, Program, ProgramSelectionOptions, View } from './types.js';
import type { PlayerEventMap } from './events.js';
import type { AltGroup, CatalogState, CatalogTrack } from '@openmoq/msf';
import { contextFields, identityKey, namespaceFieldsOf, sameNamespaceFields } from '@openmoq/msf';

function selectionCode(error: unknown) {
  try {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === PlayerErrorCode.SELECTION_BUSY || code === PlayerErrorCode.SELECTION_REFERENCE_UNAVAILABLE) return code;
  } catch { /* A foreign code getter may throw. */ }
  return PlayerErrorCode.SELECTION_FAILED;
}

/** Default player options, merged with user-provided options. */
const DEFAULTS = {
  draftVersion: 16 as const,
  catalogTrackName: 'catalog',
  autoplay: false,
  volume: 1,
  muted: false,
  autoQuality: true,
  startLevel: 'auto' as const,
} satisfies Partial<PlayerOptions>;

/**
 * Batteries-included MoQ media player.
 *
 * Wraps MoqtPlayer (@openmoq/player) with browser adapters (@openmoq/browser)
 * and a UI-friendly API. Handles DOM element creation, adapter wiring,
 * volume control, time tracking, and event bridging automatically.
 */
export class Player {
  // ─── Static ──────────────────────────────────────────────────────

  /** Player version (set at build time). */
  static readonly version = '0.7.0';

  /** Check if the current browser supports MoQ playback: WebTransport in a secure context and a decoder. */
  static isSupported(): boolean {
    return Player.checkSupport().supported;
  }

  /** Detailed capability report. This player connects only over WebTransport. */
  static checkSupport(): SupportReport {
    const report = checkSupport();
    if (report.transport === 'webtransport') return report;
    return { ...report, supported: false, reason: 'WebTransport in a secure context is required' };
  }

  // ─── Internals ───────────────────────────────────────────────────

  /** App-side observation target; one facade and its engine are one diagnostic source. */
  get diagnosticSource(): MoqtPlayer { return this.engine; }

  private readonly engine: MoqtPlayer;
  private presentationRetired = false;
  private destroyWork: Promise<void> | null = null;
  private readonly emitter = new TypedEmitter<PlayerEventMap>();
  private readonly container: HTMLElement | null;
  private readonly options: PlayerOptions;
  private readonly strategy: DecoderStrategy;
  /** How the engine consumes LOCMAF tracks; decides the render sink for them. */
  private readonly locmafDecoding: LocmafDecoding | undefined;
  private readonly selectionConfig: MoqtPlayerConfig;

  // DOM elements — may be user-provided (borrowed) or created by Player (owned).
  private canvas: HTMLCanvasElement | null = null;
  private videoElement: HTMLVideoElement | null = null;
  // Track whether each element was created by the Player (owned) or supplied by the
  // caller (borrowed).  Owned elements are appended to the container in the
  // constructor and removed in destroy().  Borrowed elements are never touched.
  private ownsCanvas = false;
  private ownsVideo = false;

  // Resolved after catalog_received — 'canvas' for LOC/WebCodecs, 'video' for CMAF/MSE.
  private _activeMediaType: 'canvas' | 'video' | null = null;
  private webAudioRequired = false;

  // Controllers
  private volumeCtrl: VolumeController | null = null;
  private timeCtrl: TimeController | null = null;

  // Adapter instances (held for lifecycle)
  private readonly audioClock = new AudioAlignedClock();
  private deferredAudio = new DeferredAudioOutput();
  private renderer: CanvasRenderer | null = null;
  private audioCtx: AudioContext | null = null;
  private _prepareAudioPromise: Promise<void> | null = null;
  private audioPreparationPending = false;

  // State
  private _state: PlayerState = 'idle';
  private _levels: Level[] = [];
  private _audioTracks: AudioTrack[] = [];
  private _currentLevel = -1;
  private _currentAudioTrack = -1;
  private latestCatalog: CatalogState | null = null;
  private adoptedSelection: MediaSelectionSnapshot | null = null;
  private acceptedProgram: string | null = null;
  private acceptedView: string | null = null;
  private audioReferences = new Map<string, TrackIdentity>();
  private audioIndexes: readonly (string | null)[] = [];
  private qualityCalls = new Set<{ id: string; done: Promise<boolean> }>();
  private _autoQuality: boolean;
  private _volume: number;
  private _muted: boolean;
  private _duration: number | undefined;
  private _isLive: boolean | undefined;
  private catalogReady = false;
  // Keep ready readback stable while reentrant selections commit their final value.
  private readyLiveness: boolean | undefined;
  private reportedLiveness: boolean | undefined;
  private reportedPrograms = '';
  private reportedLevels = '';
  private reportedAudioTracks = '';
  private liveTracks = new Map<string, CatalogTrack>();
  private _currentTime = 0;
  private clockAt: number | null = null;
  private clockOutput: VideoRendererLike | null = null;
  private readonly presentedOutputs = new WeakSet<VideoRendererLike>();
  private clockVideo = true;
  private clockStalled = false;
  private clockTimeline = false;
  private elementOffset: number | null = 0;
  private clockTransition = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  // ─── Constructor ─────────────────────────────────────────────────

  /**
   * Create a new Player.
   *
   * @param container DOM element to render into.  When neither `options.canvas`
   *                  nor `options.video` is supplied the Player creates
   *                  `<canvas>` and/or `<video>` elements inside this container
   *                  automatically (classic behaviour).  Pass `null` when you
   *                  supply both media elements via `options` (e.g. in React).
   * @param options   Connection and playback options.  Optionally includes
   *                  `canvas` and/or `video` elements owned by the caller.
   */
  constructor(container: HTMLElement | null, options: PlayerOptions) {
    this.container = container;
    this.options = options;
    this._autoQuality = options.autoQuality ?? DEFAULTS.autoQuality;
    this._volume = this.clampVolume(options.volume ?? DEFAULTS.volume);
    this._muted = options.muted ?? DEFAULTS.muted;

    // Detect decode strategy
    this.strategy = detectStrategy();

    // ── Canvas element ──────────────────────────────────────────────
    if (options.canvas) {
      // Caller owns this element — use it as-is, no DOM mutations.
      this.canvas = options.canvas;
      this.ownsCanvas = false;
    } else if (container) {
      // Classic mode: create the element and append it to the container.
      this.canvas = document.createElement('canvas');
      this.canvas.style.width = '100%';
      this.canvas.style.height = '100%';
      this.canvas.style.objectFit = 'contain';
      this.canvas.hidden = this.strategy !== 'webcodecs';
      container.appendChild(this.canvas);
      this.ownsCanvas = true;
    }

    // ── Video element ───────────────────────────────────────────────
    if (options.video) {
      // Caller owns this element — use it as-is, no DOM mutations.
      this.videoElement = options.video;
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
      this.ownsVideo = false;
    } else if (container) {
      // Classic mode: create the element and append it to the container.
      this.videoElement = document.createElement('video');
      this.videoElement.style.width = '100%';
      this.videoElement.style.height = '100%';
      this.videoElement.style.objectFit = 'contain';
      this.videoElement.playsInline = true;
      this.videoElement.hidden = this.strategy === 'webcodecs';
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
      container.appendChild(this.videoElement);
      this.ownsVideo = true;
    }

    // Build MoqtPlayer config and create MoqtPlayer
    const moqtPlayerConfig = this.buildMoqtPlayerConfig();
    this.locmafDecoding = moqtPlayerConfig.locmafDecoding;
    this.selectionConfig = moqtPlayerConfig;
    this.engine = new MoqtPlayer(moqtPlayerConfig);

    // Wire MoqtPlayer events → Player events
    this.wireEngineEvents();

    // Time controller for timeupdate events
    this.timeCtrl = new TimeController(() => {
      if (this.presentationRetired) return;
      const currentTime = this.currentTime;
      if (!this.presentationRetired) this.emitter.emit('timeupdate', { currentTime });
    });
  }

  // ─── Properties ──────────────────────────────────────────────────

  /** Current player state. */
  get state(): PlayerState { return this._state; }

  /**
   * Which media element is currently used as the render sink.
   *
   * Resolves to `'canvas'` (WebCodecs/LOC path) or `'video'` (MSE/CMAF path)
   * once the catalog has been received, or `null` before that.
   *
   * Useful when the caller owns the media elements (e.g. in React) and needs
   * to know which one to show after the `'ready'` event fires.
   */
  get activeMediaType(): 'canvas' | 'video' | null { return this._activeMediaType; }

  /**
   * Position in milliseconds, sampled on access. Seek-owned or mapped media
   * time wins. LOC with an applicable video timeline holds until mapping is
   * available; an empty or broken index may hold indefinitely. Origins differ,
   * so the first mapped value can jump, including backwards.
   * Otherwise LOC video estimates 1× eligible playing time after its first
   * drawn frame, holding during pause and detected stalls. Hidden reads still
   * return an elapsed estimate, not proof of drawing. Audio-only LOC starts at
   * play(), without detecting audio startup buffering. CMAF uses element time.
   * Output changes carry the accumulated value. Custom renderers must report
   * their first successful draw through onFirstFrame; no timeout substitutes.
   * Apps needing total elapsed playing time should keep their own clock.
   */
  get currentTime(): number {
    if (this.presentationRetired) return this._currentTime;
    // The engine owns seek admission, pending targets and native activation.
    // Read it directly even when hidden, paused, or no RAF tick has run.
    const owned = this.engine.playbackPositionMs;
    if (this.presentationRetired) return this._currentTime;
    if (typeof owned === 'number') {
      this.clockAt = null;
      if (Number.isFinite(owned) && owned >= 0) this._currentTime = owned;
      return this._currentTime;
    }
    this.syncClock();
    if (this._state !== 'playing') return this._currentTime;

    // Legacy playback uses the active native sink only while playing.
    // Borrowed visibility belongs to the caller; selection determines its sink.
    const videoIsActive = this.ownsVideo
      ? this.videoElement != null && !this.videoElement.hidden
      : (this._activeMediaType ?? (this.strategy === 'webcodecs' ? 'canvas' : 'video')) === 'video';
    let sampled: number;
    if (videoIsActive && this.videoElement) {
      try {
        sampled = this.videoElement.currentTime * 1000;
        if (Number.isFinite(sampled) && sampled >= 0) {
          this.elementOffset ??= this._currentTime - sampled;
          sampled += this.elementOffset;
        }
      }
      catch { return this._currentTime; }
    } else {
      this.sampleClock();
      sampled = this._currentTime;
    }
    if (!this.presentationRetired && this._state === 'playing' && Number.isFinite(sampled) && sampled >= 0) {
      this._currentTime = sampled;
    }
    return this._currentTime;
  }

  /** Last video draw evidence, not content position; null for unsupported outputs. */
  get videoPresentation(): VideoPresentation | null {
    if (this.presentationRetired) return null;
    const observation = this.engine.videoPresentation;
    return this.presentationRetired ? null : observation;
  }

  /** Whether the planned selection at ready, then adopted video or audio, is live. Undefined before catalog acceptance.
   * Empty or unresolved selections retain the last known value.
   * Retains its last value after destroy; no further livechange events are emitted. */
  get isLive(): boolean | undefined { return this.readyLiveness ?? this._isLive; }

  /** Catalog track duration, otherwise the last timeline entry's media PTS, in ms.
   * Defined for live streams with timeline entries; undefined without either. */
  get duration(): number | undefined { return this._duration; }

  /** Whether the transport draft supports seeking and the timeline covers the selected tracks. */
  get seekable(): boolean { return this.engine.seekable; }

  /**
   * Earliest indexed media time (ms) with a floor entry for every selected track.
   * Returns undefined on draft 23, where seeking is unavailable.
   * With accessibleWindowTime, each floor and its group's first indexed Object
   * must both be in the window. Without a common start this returns undefined,
   * even when seekable still reports coverage. The relay may have evicted older media.
   * Recheck periodically and on durationchange. There is no dedicated event.
   * @see draft-ietf-moq-msf-02 §5.2.45 and §7
   */
  get seekableStart(): number | undefined { return this.engine.seekableStart; }

  /** Current volume (0–1). */
  get volume(): number { return this._volume; }

  /** Whether audio is muted. */
  get muted(): boolean { return this._muted; }

  /** Available quality levels (sorted by bitrate, highest first). */
  get levels(): readonly Level[] { return this._levels; }

  /** Available catalog video views; select one with videoAltGroup at tune-in. */
  get videoGroups(): readonly AltGroup[] { return this.engine.availableVideoGroups; }

  /** Catalog programs, including a separate pool for tracks without a render group. */
  get programs(): readonly Program[] { return this.programChoices().programs; }

  /** Stable id of the adopted program, or null before acceptance. */
  get currentProgram(): string | null { return this.programChoices().currentProgram; }

  /** Raw adopted reference for explicit presentation maps; unavailable until observed. */
  get mediaTimelineReference(): MediaTimelineReference | null {
    return this.presentationRetired ? null : this.engine.mediaTimelineReference;
  }

  /** Views within the adopted program, including ungrouped singleton tracks. */
  get views(): readonly View[] {
    const menu = this.programChoices();
    return menu.programs.find(program => program.id === menu.currentProgram)?.views ?? [];
  }

  /** Stable id of the adopted video view, or null while unknown. */
  get currentView(): string | null { return this.programChoices().currentView; }

  /** Current quality level index, or -1 if unknown. */
  get currentLevel(): number { return this._currentLevel; }

  /** Whether ABR is active. */
  get autoQuality(): boolean { return this._autoQuality; }

  /** Available audio tracks. */
  get audioTracks(): readonly AudioTrack[] { return this._audioTracks; }

  /** Current adopted audio track index, or -1 while unknown. */
  get currentAudioTrack(): number { return this._currentAudioTrack; }

  /** Arms source-time collection; may be null until subsequent accepted audio. Not the output playhead. */
  get audioTimelineReference(): AudioTimelineReference | null {
    return this.presentationRetired ? null : this.engine.audioTimelineReference;
  }

  /** Simplified stats for UI display. */
  get stats(): PlayerStats {
    const s = this.engine.stats;
    return {
      framesDecoded: s.framesDecoded,
      framesRendered: s.framesRendered,
      framesDropped: s.framesDropped,
      bitrate: s.currentBitrate,
      latencyMs: s.currentLatencyMs,
      captureTimestampAgeMs: s.captureTimestampAgeMs ?? null,
      videoPlaybackQuality: s.videoPlaybackQuality ?? null,
      videoPresentationObservation: s.videoPresentationObservation ?? null,
      stallCount: s.stallCount,
      timeToFirstFrameMs: s.timeToFirstFrameMs,
      resolution: s.currentResolution ?? null,
      videoCodec: s.currentVideoCodec ?? null,
      audioCodec: s.currentAudioCodec ?? null,
      sessionAgeMs: s.sessionAgeMs,
    };
  }

  // ─── Lifecycle Methods ───────────────────────────────────────────

  /**
   * Connect to the relay, fetch catalog, subscribe to tracks.
   * Resolves when the session is established and catalog is loaded.
   */
  async load(): Promise<void> {
    this.setState('loading');
    await this.engine.load();
  }

  /**
   * Start playback. In 'auto' mode, creates AudioContext eagerly.
   * In 'gesture' mode, audio stays deferred until prepareAudio()/unmute().
   */
  play(): void {
    if (this.engine.state === 'error' || this.engine.state === 'ended') throw new Error('Cannot play after playback terminated');
    // Idempotent while playing: autoplay and an explicit play() after load()
    // must not race into a playing → playing transition.
    if (this._state === 'playing') { this.clockStalled = false; this.syncClock(); return; }
    if (this.options.audioActivation !== 'gesture') {
      this.ensureAudioContext();
    }
    this.engine.play();
    this.renderer?.start();
    this.timeCtrl?.start();
    this.startStatsTimer();
    this.setState('playing');
    this.clockStalled = false; this.syncClock();
    this.emitter.emit('play', {});
  }

  /** Pause playback (REQUEST_UPDATE forward:0). */
  pause(): void {
    this._currentTime = this.currentTime;
    this.clockAt = null; this.clockStalled = false;
    this.engine.pause();
    this.renderer?.stop();
    this.timeCtrl?.stop();
    this.setState('paused');
    this.emitter.emit('pause', {});
  }

  /** Toggle between play and pause. */
  togglePlay(): void {
    if (this._state === 'playing') this.pause();
    else this.play();
  }

  /**
   * Request a position in ms from the current media timeline. Resolution means
   * admission; use seeked for output landing on the built-in MSE and frame paths.
   */
  async seek(timeMs: number): Promise<void> {
    await this.engine.seek(timeMs);
  }

  /**
   * Move live playback to the newest received media; no timeline is needed.
   * False when not playing live or nothing newer is available. A move emits
   * seeking, then seeked once the video element lands.
   */
  jumpToLive(): boolean {
    if (this.presentationRetired || this._state !== 'playing' || !this.engine.jumpToLive()) return false;
    this.emitter.emit('seeking', { targetTime: this.currentTime });
    const seeked = () => { if (!this.presentationRetired) this.emitter.emit('seeked', { currentTime: this.currentTime }); };
    if (this.videoElement?.seeking) this.videoElement.addEventListener('seeked', seeked, { once: true });
    else seeked();
    return true;
  }

  /**
   * Set quality level by index, or 'auto' for ABR.
   *
   * When a number is passed, ABR is disabled and the engine switches
   * to the specified track. `_currentLevel` is NOT updated until the
   * `quality_switched` event fires (deferred commit).
   *
   * When 'auto' is passed, ABR is re-enabled on the engine.
   */
  async setQuality(levelIndex: number | 'auto'): Promise<void> {
    if (levelIndex === 'auto') {
      this._autoQuality = true;
      this.engine.setAutoQuality(true);
      return;
    }
    if (levelIndex < 0 || levelIndex >= this._levels.length) return;
    this._autoQuality = false;
    this.engine.setAutoQuality(false);
    const level = this._levels[levelIndex]!;
    let settle!: (accepted: boolean) => void;
    const call = { id: level.id!, done: new Promise<boolean>(resolve => { settle = resolve; }) };
    this.qualityCalls.add(call);
    try {
      await this.engine.selectVideoTrack(level.namespace === undefined ? level.trackName
        : { name: level.trackName, namespace: [...level.namespace] }, 'manual');
      settle(true);
    } catch (error) { settle(false); throw error; }
    finally { this.qualityCalls.delete(call); }
  }

  /** Set audio track by index. */
  setAudioTrack(index: number): void {
    const id = this.audioIndexes[index];
    if (id === undefined || id === null) return;
    void this.selectAudioTrack(id).catch(error => {
      if (this.presentationRetired || this._state === 'error') return;
      try {
        this.emitter.emit('error', { severity: 'recoverable', code: PlayerErrorCode.SELECTION_FAILED,
          message: `Audio selection failed: ${error instanceof Error ? error.message : String(error)}` });
      } catch { /* A void compatibility method must own its rejection. */ }
    });
  }

  /** Select an audioTracks entry by stable id; resolves after engine adoption. */
  async selectAudioTrack(id: string, options?: AudioSelectionOptions): Promise<void> {
    try {
      if (this.presentationRetired) throw new Error('Cannot select audio after player destruction');
      const reference = this.audioReferences.get(id);
      if (reference === undefined) throw new RangeError('Unknown audio track identity');
      await this.engine.selectAudioTrack({ name: reference.name,
        namespace: [...reference.namespaceFields] }, options);
    } catch (error) {
      const code = selectionCode(error);
      if (!this.presentationRetired) {
        try {
          this.emitter.emit('audiochangefailed', { trackId: id, code,
            message: error instanceof Error ? error.message : String(error) });
        } catch { /* Observer failure does not change the selection outcome. */ }
      }
      throw error;
    }
  }

  /** Select a catalog program by stable id; resolves after all required outputs adopt. */
  async selectProgram(id: string, options?: ProgramSelectionOptions): Promise<void> {
    try {
      if (this.presentationRetired) throw new Error('Cannot select a program after player destruction');
      const menu = this.programChoices();
      let selection = menu.programSelectors.get(id);
      if (!selection) throw new RangeError('Unknown program identity');
      if (options?.view !== undefined) {
        const target = menu.viewSelectors.get(options.view);
        if (!target) throw new RangeError('Unknown view identity');
        if (target.programId !== id) throw new RangeError('View does not belong to the requested program');
        if (this.selectionConfig.disableVideo) throw new RangeError('Cannot select a view with video disabled');
        selection = target.selection;
      }
      await this.engine.selectMedia(structuredClone(selection), options);
    } catch (error) {
      const code = selectionCode(error);
      if (!this.presentationRetired) {
        try { this.emitter.emit('programchangefailed', { programId: id, code, message: error instanceof Error ? error.message : String(error) }); }
        catch { /* An observer cannot change the operation's outcome. */ }
      }
      throw error;
    }
  }

  /** Select a view within the adopted program, retaining its existing audio. */
  async selectView(id: string, options?: MediaSelectionOptions): Promise<void> {
    try {
      if (this.presentationRetired) throw new Error('Cannot select a view after player destruction');
      const menu = this.programChoices(), target = menu.viewSelectors.get(id);
      if (!target) throw new RangeError('Unknown view identity');
      if (target.programId !== menu.currentProgram) throw new Error('View does not belong to the active program');
      await this.engine.selectMedia(structuredClone(target.selection), options);
    } catch (error) {
      const code = selectionCode(error);
      if (!this.presentationRetired) {
        try { this.emitter.emit('viewchangefailed', { viewId: id, code, message: error instanceof Error ? error.message : String(error) }); }
        catch { /* An observer cannot change the operation's outcome. */ }
      }
      throw error;
    }
  }

  /** Set volume (0–1). Does NOT activate audio — use unmute() for that. */
  setVolume(vol: number): void {
    this._volume = this.clampVolume(vol);
    this.applyVolumeState();
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  }

  /** Mute audio. */
  mute(): void {
    if (this.presentationRetired) return;
    this._muted = true;
    this.applyVolumeState();
    if (this.presentationRetired) return;
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  }

  /**
   * Unmute audio. If audio has not been prepared yet (audioActivation: 'gesture'),
   * this creates the AudioContext. `muted` reflects the latest call at once.
   * Audio activates when the context resumes; the promise resolves when audio
   * is ready, even if a later call mutes it. Preparation failures still reject.
   * **Call from a user gesture** to satisfy browser autoplay policy.
   */
  async unmute(): Promise<void> {
    if (this.presentationRetired) return;
    this._muted = false;
    this.applyVolumeState();
    if (this.presentationRetired) return;
    try {
      this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
    } finally {
      // Observer failures must not discard the gesture's audio activation.
      await this.prepareAudio();
    }
  }

  /**
   * Toggle mute on/off; `muted` reflects the latest call at once.
   * On unmute, audio activates when the context resumes and the promise
   * resolves when audio is ready, even if a later call mutes it.
   * The mute branch resolves immediately. Preparation failures still reject.
   */
  async toggleMute(): Promise<void> {
    if (this._muted) {
      await this.unmute();
    } else {
      this.mute();
    }
  }

  /**
   * Prepare audio for playback. Creates AudioContext (WebCodecs path only),
   * attaches the audio-aligned clock, creates VolumeController, and activates
   * the deferred audio output.
   *
   * When the selected audio uses MSE, the HTMLVideoElement owns audio and
   * no AudioContext is created. Safe to call either way.
   *
   * **Call from a user gesture** to satisfy browser autoplay policy.
   *
   * Calls in progress share activation but retry resume within the new call.
   * Retries on failure (does not latch on rejected resume).
   */
  async prepareAudio(): Promise<void> {
    if (this.presentationRetired) return;
    if (this._activeMediaType === 'video' && !this.webAudioRequired) return;

    if (this._prepareAudioPromise) {
      const preparation = this._prepareAudioPromise;
      // A fresh gesture must reach resume even while an earlier call is pending.
      if (this.audioPreparationPending && this.audioCtx) await this.audioCtx.resume();
      return preparation;
    }

    this.audioPreparationPending = true;
    this._prepareAudioPromise = (async () => {
      this.ensureAudioContext();
      await this.audioCtx!.resume();
      if (this.presentationRetired) return;
      this.applyVolumeState();
      if (this.presentationRetired) return;

      // Activate deferred audio output — real WebAudioOutput starts receiving data.
      // The deferred output may or may not have been wired into the pipeline yet
      // (depends on whether createAudioOutput factory has fired). Either way,
      // activating it now means any subsequent or queued schedule() calls forward
      // to the real output.
      if (!this.deferredAudio.isActive) {
        const dest = this.volumeCtrl?.destinationNode;
        // Delay unification: the shared playout cushion arrives inside
        // renderTimeUs (CommandDispatcher adds getPlaybackDelayUs) — the
        // output must not add a second, divergent delay of its own.
        const real = new WebAudioOutput(this.audioCtx!, dest, 0, this.audioClock);
        this.deferredAudio.activate(real);
      }
    })();

    try {
      await this._prepareAudioPromise;
    } catch (err) {
      // Reset so next call retries instead of returning a rejected promise
      this._prepareAudioPromise = null;
      throw err;
    } finally {
      this.audioPreparationPending = false;
    }
  }

  // ─── Event API ───────────────────────────────────────────────────

  /**
   * Subscribe to a player event. Returns an unsubscribe function.
   *
   * ```ts
   * const unsub = player.on('timeupdate', (e) => seekBar.value = e.currentTime);
   * // later:
   * unsub();
   * ```
   */
  on<K extends keyof PlayerEventMap>(
    event: K,
    handler: (data: PlayerEventMap[K]) => void,
  ): () => void {
    return this.emitter.on(event, handler);
  }

  /** Unsubscribe from a player event. */
  off<K extends keyof PlayerEventMap>(
    event: K,
    handler: (data: PlayerEventMap[K]) => void,
  ): void {
    this.emitter.off(event, handler);
  }

  // ─── Cleanup ─────────────────────────────────────────────────────

  /** Destroy the player and release all resources. */
  destroy(): Promise<void> {
    if (this.destroyWork) return this.destroyWork;
    this.sampleClock(); this.clockAt = null; this.clockStalled = false;
    this.presentationRetired = true;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const work = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    // Reserve the one cleanup owner before a supplied DOM/native method can
    // synchronously call destroy again.
    this.destroyWork = work;
    void this.destroyResources().then(resolve, reject);
    return work;
  }

  private async destroyResources(): Promise<void> {
    const failures: unknown[] = [];
    const release = (run: () => void) => {
      try { run(); } catch (error) { failures.push(error); }
    };
    release(() => this.timeCtrl?.stop());
    release(() => this.stopStatsTimer());
    // Stop the embedding's render loop immediately; the engine owns the
    // renderer/decoder graph and performs its one native destruction.
    release(() => this.renderer?.stop());
    try {
      if (this.audioCtx && this.audioCtx.state !== 'closed') await this.audioCtx.close();
    } catch (error) { failures.push(error); }
    release(() => this.audioClock.detachAudioContext());
    // The engine is the sole native graph destructor, even if the separately
    // owned audio context or embedding render loop failed to close.
    try { await this.engine.destroy(); } catch (error) { failures.push(error); }
    this.adoptedSelection = null;
    this.latestCatalog = null;
    this._currentAudioTrack = -1;
    this._currentLevel = -1;
    this._audioTracks = [];
    this._levels = [];
    this.indexAudioReferences();

    // Remove owned DOM elements (never touch caller-provided elements).
    // ownsCanvas/ownsVideo are only true when container was non-null (invariant),
    // so the optional chaining on container is a safety net only.
    if (this.ownsCanvas && this.canvas?.parentNode === this.container) {
      release(() => this.container?.removeChild(this.canvas!));
    }
    if (this.ownsVideo && this.videoElement?.parentNode === this.container) {
      release(() => this.container?.removeChild(this.videoElement!));
    }

    release(() => this.setState('idle'));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Player cleanup failed');
  }

  // ─── Private: MoqtPlayer Config ──────────────────────────────────────

  private createFrameOutput(context: Readonly<FrameOutputContext>): FrameOutput {
    if (this.presentationRetired) throw new Error('Cannot prepare output after player destruction');
    const { video, audio, clock, scope } = context;
    if (scope !== undefined && (scope !== 'video' || !video || audio)) {
      throw new Error('Video-only frame output scope requires only video');
    }
    const previousRenderer = this.renderer, previousAudio = this.deferredAudio;
    const renderer = video ? new CanvasRenderer(this.canvas!, { clock }) : undefined;
    const audioOutput = audio ? new DeferredAudioOutput() : undefined;
    let adopted = false, retired = false;
    return {
      ...(scope ? { scope } : {}),
      ...(video ? { videoDecoder: new WebCodecsVideoDecoder(), renderer: renderer! } : {}),
      ...(audio ? { audioDecoder: new WebCodecsAudioDecoder(), audioOutput: audioOutput! } : {}),
      onAdopt: ({ playing }) => {
        if (retired || this.presentationRetired) throw new Error('Prepared output is retired');
        if (adopted) return;
        if (scope === 'video') {
          if (this.renderer !== previousRenderer || this.deferredAudio !== previousAudio) {
            throw new Error('Prepared video output was displaced');
          }
          adopted = true;
          this.renderer = renderer!;
          if (playing) renderer!.start();
          if (retired || this.presentationRetired || this.renderer !== renderer
              || this.deferredAudio !== previousAudio) throw new Error('Prepared output is retired');
          return;
        }
        adopted = true;
        this.renderer = renderer ?? null;
        this.webAudioRequired = audio;
        const adoptedAudio = audioOutput ?? new DeferredAudioOutput();
        this.deferredAudio = adoptedAudio;
        const assertCurrent = () => {
          if (retired || this.presentationRetired || this.renderer !== (renderer ?? null)
              || this.deferredAudio !== adoptedAudio) throw new Error('Prepared output is retired');
        };
        if (audioOutput) {
          // Preparation must not create or resume an AudioContext. At adoption
          // eager mode may create one; gesture mode only borrows an existing one.
          if (this.options.audioActivation !== 'gesture') this.ensureAudioContext();
          assertCurrent();
          if (this.audioCtx && this.audioCtx.state !== 'closed') {
            audioOutput.activate(new WebAudioOutput(this.audioCtx, this.volumeCtrl?.destinationNode, 0, clock));
            assertCurrent();
          }
        }
        this.applyVolumeState();
        assertCurrent();
        if (renderer && playing) renderer.start();
        assertCurrent();
      },
      onRetire: () => {
        if (retired) return;
        retired = true;
        if (!adopted) return;
        if (this.renderer === renderer) this.renderer = null;
        if (audioOutput && this.deferredAudio === audioOutput) {
          this.deferredAudio = new DeferredAudioOutput();
          this.webAudioRequired = false;
        }
      },
    };
  }

  private buildMoqtPlayerConfig(): MoqtPlayerConfig {
    const opts = this.options;
    const draftVersion = opts.draftVersion ?? DEFAULTS.draftVersion;

    const base: MoqtPlayerConfig = {
      url: opts.url,
      namespace: opts.namespace,
      draftVersion,
      catalogTrackName: opts.catalogTrackName === undefined ? DEFAULTS.catalogTrackName : opts.catalogTrackName,
      autoQuality: opts.autoQuality ?? DEFAULTS.autoQuality,
      startLevel: opts.startLevel ?? DEFAULTS.startLevel,
      clock: this.audioClock,
      createTransport: createWebTransport({
        ...(opts.certHash ? { certHash: opts.certHash } : {}),
        draftVersion,
      }),
      createConnection: () => new MoqtConnection(draftVersion),
    };

    if (this.strategy === 'webcodecs') {
      Object.assign(base, {
        createFrameOutput: (context: Readonly<FrameOutputContext>) => this.createFrameOutput(context),
        createVideoDecoder: () => new WebCodecsVideoDecoder(),
        createAudioDecoder: () => new WebCodecsAudioDecoder(),
        createRenderer: () => {
          this.renderer = new CanvasRenderer(this.canvas!, { clock: this.audioClock });
          // Catalog discovery can create the pipeline after play() has returned.
          if (this._state === 'playing') this.renderer.start();
          return this.renderer;
        },
        createAudioOutput: () => {
          this.webAudioRequired = true;
          if (this.options.audioActivation === 'gesture') {
            // Retiring a seek replaces the deferred sink, but the gesture
            // already unlocked the context for this player.
            if (!this.deferredAudio.isActive && this.audioCtx && this.audioCtx.state !== 'closed') {
              this.deferredAudio.activate(new WebAudioOutput(this.audioCtx, this.volumeCtrl?.destinationNode, 0, this.audioClock));
            }
            return this.deferredAudio;
          }
          // Eager: create AudioContext immediately (backward compat)
          this.ensureAudioContext();
          const dest = this.volumeCtrl?.destinationNode;
          // Delay unification: the shared playout cushion arrives inside
          // renderTimeUs (CommandDispatcher adds getPlaybackDelayUs) — the
          // output must not add a second, divergent delay of its own.
          return new WebAudioOutput(this.audioCtx!, dest, 0, this.audioClock);
        },
      });
    }

    Object.assign(base, {
      createMediaSource: () => new MseMediaSource(this.videoElement!),
      createCmafAssembler: (opts: { onSegment: (mediaType: 'video' | 'audio', segment: Uint8Array) => void }) =>
        new CmafAssembler(opts),
    });

    if (opts.maxResolution) {
      (base as unknown as Record<string, unknown>).capLevelToResolution = opts.maxResolution;
    }
    if (opts.selection !== undefined) {
      Object.assign(base, { selection: opts.selection });
    }
    if (opts.audioLanguages !== undefined) {
      Object.assign(base, { audioLanguages: [...opts.audioLanguages] });
    }
    if (opts.videoAltGroup !== undefined) {
      Object.assign(base, { videoAltGroup: opts.videoAltGroup });
    }
    if (opts.targetLatencyMs !== undefined) {
      (base as unknown as Record<string, unknown>).targetLatencyMs = opts.targetLatencyMs;
    }
    if (opts.authTokens) {
      (base as unknown as Record<string, unknown>).authTokens = opts.authTokens;
    }
    if (opts.authorization !== undefined) {
      Object.assign(base, { authorization: opts.authorization });
    }

    // Power-user escape hatch: merge moqtPlayerConfig overrides last
    if (opts.moqtPlayerConfig) {
      const customFrames = ['createVideoDecoder', 'createAudioDecoder', 'createRenderer', 'createAudioOutput']
        .some(name => Object.hasOwn(opts.moqtPlayerConfig!, name));
      if (customFrames && !Object.hasOwn(opts.moqtPlayerConfig, 'createFrameOutput')) {
        // Startup overrides do not promise that another graph is fresh. A
        // custom backend must provide its own preparation factory as well.
        Reflect.deleteProperty(base, 'createFrameOutput');
      }
      Object.assign(base, opts.moqtPlayerConfig);
    }

    const createRenderer = base.createRenderer, createFrameOutput = base.createFrameOutput, player = this;
    if (createRenderer) Object.assign(base, { createRenderer: function(this: MoqtPlayerConfig) {
      const output = Reflect.apply(createRenderer, this, []); player.setClockOutput(output); return output;
    } });
    if (createFrameOutput) Object.assign(base, { createFrameOutput: (context: Readonly<FrameOutputContext>): FrameOutput => {
      const output = createFrameOutput(context);
      if (output === null || typeof output !== 'object' || 'then' in output) return output;
      const prototype = Object.getPrototypeOf(output);
      const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(output);
      if (prototype !== null && prototype !== Object.prototype) return output;
      for (const key of ['onAdopt', 'onRetire'] as const) {
        const field = fields[key];
        if (field && (!('value' in field) || field.value !== undefined && typeof field.value !== 'function')) return output;
      }
      const adopt = fields.onAdopt?.value as FrameOutput['onAdopt'], retire = fields.onRetire?.value as FrameOutput['onRetire'];
      fields.onAdopt = { ...fields.onAdopt, value: (state: Parameters<NonNullable<FrameOutput['onAdopt']>>[0]) => {
        const result = adopt?.call(output, state);
        if (context.video) this.setClockOutput(output.renderer ?? null);
        this.syncClock();
        return result;
      } };
      fields.onRetire = { ...fields.onRetire, value: () => retire?.call(output) };
      return Object.create(prototype, fields) as FrameOutput;
    } });
    return base;
  }

  // ─── Private: Event Bridging ─────────────────────────────────────

  private indexAudioReferences(): void {
    this.audioReferences.clear();
    this.audioIndexes = this._audioTracks.map(track => {
      if (track.id === undefined || track.namespace === undefined || track.trackName === undefined) return null;
      this.audioReferences.set(track.id, { name: track.trackName, namespaceFields: [...track.namespace] });
      return track.id;
    });
  }

  private setRenderSelection(video: CatalogTrack | undefined, audio: CatalogTrack | undefined, pendingAudio = false): void {
    if (this.presentationRetired) return;
    const transition = ++this.clockTransition, sink = video ?? audio;
    if (sink === undefined) {
      this._activeMediaType = null;
      if (!pendingAudio) this.webAudioRequired = false;
      this.syncClock();
      return;
    }
    const mse = usesMsePath(sink.packaging, this.locmafDecoding);
    const next = mse ? 'video' : 'canvas';
    if (this._activeMediaType !== next) {
      const previous = this._activeMediaType;
      let element: number | null = null;
      if (previous !== null && (previous === 'video' || next === 'video')) {
        try {
          const value = this.videoElement?.currentTime;
          if (value !== undefined && Number.isFinite(value * 1000) && value >= 0) element = value * 1000;
        } catch { /* Hold without native evidence. */ }
        if (this.presentationRetired || transition !== this.clockTransition) return;
      }
      if (previous === 'video' && this._state === 'playing' && element !== null) {
        const position = element + (this.elementOffset ?? this._currentTime - element);
        if (Number.isFinite(position) && position >= 0) this._currentTime = position;
      } else this.sampleClock();
      this.clockAt = null; this.clockStalled = false;
      this.elementOffset = previous === null ? 0 : element === null ? null : this._currentTime - element;
    }
    this.clockVideo = video !== undefined && !this.selectionConfig.disableVideo;
    this._activeMediaType = next;
    if (audio !== undefined) this.webAudioRequired = !usesMsePath(audio.packaging, this.locmafDecoding);
    else if (!pendingAudio) this.webAudioRequired = false;
    this.applyVolumeState();
    if (this.ownsCanvas && this.canvas) this.canvas.hidden = mse;
    if (this.ownsVideo && this.videoElement) this.videoElement.hidden = !mse;
    this.syncClock();
  }

  private applySelection(selection: MediaSelectionSnapshot, catalog: CatalogState | null, updateOutput: boolean): void {
    if (this.presentationRetired) return;
    const previous = this.adoptedSelection?.audio;
    this.adoptedSelection = selection;
    this._autoQuality = selection.autoQuality;
    if (catalog === null) return;
    const menu = selectionMenu(catalog, selection, this.selectionConfig.namespace);
    this._levels = menu.levels;
    this._audioTracks = menu.audioTracks;
    this._currentLevel = menu.currentLevel;
    this._currentAudioTrack = menu.currentAudioTrack;
    this.indexAudioReferences();
    const programs = this.programChoices();
    const previousProgram = this.acceptedProgram, previousView = this.acceptedView;
    if (updateOutput) {
      this.acceptedProgram = programs.currentProgram;
      this.acceptedView = programs.currentView;
    }
    if (updateOutput) {
      const previousAudioOutput = this.webAudioRequired;
      if (menu.audio !== undefined) this.webAudioRequired = !usesMsePath(menu.audio.packaging, this.locmafDecoding);
      else if (selection.audioChoices.length === 0) this.webAudioRequired = false;
      // Audio acceptance can precede video. Prepare its output independently,
      // keeping the preview surface until that video is accepted too.
      if (menu.video !== undefined || selection.videoAlternatives.length === 0) {
        this.setRenderSelection(menu.video, menu.audio, selection.audio === null && selection.audioChoices.length > 0);
      } else if (this.webAudioRequired !== previousAudioOutput) this.applyVolumeState();
    }
    this.updateLiveness(menu.video, menu.audio, selection);
    if (updateOutput && selection.audio !== null && this._currentAudioTrack >= 0
        && (previous === undefined || previous === null
          || identityKey(previous.namespaceFields, previous.name) !== identityKey(selection.audio.namespaceFields, selection.audio.name))) {
      this.emitter.emit('audiochange', { track: this._audioTracks[this._currentAudioTrack]! });
    }
    if (updateOutput && !this.presentationRetired && this.adoptedSelection === selection
        && previousProgram !== this.acceptedProgram) {
      this.emitter.emit('programchange', { program: programs.programs.find(item => item.id === this.acceptedProgram) ?? null });
    }
    if (updateOutput && !this.presentationRetired && this.adoptedSelection === selection
        && previousView !== this.acceptedView) {
      const views = programs.programs.find(item => item.id === this.acceptedProgram)?.views;
      this.emitter.emit('viewchange', { view: views?.find(item => item.id === this.acceptedView) ?? null });
    }
    if (this.adoptedSelection === selection) {
      this.emitListChanges();
      this.emitLiveness();
    }
  }

  // Ordered public contents define equality; index is derived from the position.
  private levelsKey(): string {
    return JSON.stringify(this._levels.map(t => [t.id, t.namespace, t.trackName, t.label, t.codec, t.width, t.height, t.bitrate, t.framerate]));
  }

  private audioTracksKey(): string {
    return JSON.stringify(this._audioTracks.map(t => [t.id, t.namespace, t.trackName, t.label, t.language, t.codec]));
  }

  private emitListChanges(): void {
    if (this.presentationRetired || !this.catalogReady || this.readyLiveness !== undefined) return;
    const levels = this.levelsKey();
    if (levels !== this.reportedLevels) {
      this.reportedLevels = levels;
      this.emitter.emit('levelschange', { levels: this._levels });
    }
    // A listener can destroy the player or synchronously replace both lists.
    if (this.presentationRetired) return;
    const audioTracks = this.audioTracksKey();
    if (audioTracks !== this.reportedAudioTracks) {
      this.reportedAudioTracks = audioTracks;
      this.emitter.emit('audiotrackschange', { audioTracks: this._audioTracks });
    }
    if (this.presentationRetired) return;
    const { programs } = this.programChoices(), key = JSON.stringify(programs);
    if (key !== this.reportedPrograms) {
      this.reportedPrograms = key;
      this.emitter.emit('programschange', { programs });
    }
  }

  private updateLiveness(video: CatalogTrack | undefined, audio: CatalogTrack | undefined, selection?: MediaSelectionSnapshot): void {
    if (this.presentationRetired) return;
    const selected = { video, audio };
    if (selection) {
      const retained = new Map<string, CatalogTrack>();
      for (const role of ['video', 'audio'] as const) {
        const identity = selection[role];
        const key = identity === null ? undefined : identityKey(identity.namespaceFields, identity.name);
        selected[role] = key === undefined ? undefined : selected[role] ?? this.liveTracks.get(key);
        if (key !== undefined && selected[role] !== undefined) retained.set(key, selected[role]);
      }
      this.liveTracks = retained;
    }
    if (selected.video === undefined && selected.audio === undefined) return;
    this._isLive = selected.video?.isLive === true || selected.audio?.isLive === true;
  }

  private emitLiveness(): void {
    const isLive = this._isLive;
    if (this.presentationRetired || !this.catalogReady || this.readyLiveness !== undefined
        || isLive === undefined || isLive === this.reportedLiveness) return;
    this.reportedLiveness = isLive;
    this.emitter.emit('livechange', { isLive });
  }

  private programChoices(): ReturnType<typeof programMenu> {
    if (this.latestCatalog === null || this.presentationRetired) {
      return { programs: [], currentProgram: null, currentView: null,
        programSelectors: new Map(), viewSelectors: new Map() };
    }
    const model = buildCatalogSelection(this.latestCatalog, { catalogNamespace: this.selectionConfig.namespace });
    return programMenu(model, this.adoptedSelection);
  }

  private emitCatalogReady(): void {
    if (this.presentationRetired || this._isLive === undefined) return;
    this.reportedPrograms = JSON.stringify(this.programs);
    this.reportedLevels = this.levelsKey();
    this.reportedAudioTracks = this.audioTracksKey();
    this.readyLiveness = this.reportedLiveness = this._isLive;
    try {
      this.emitter.emit('ready', { levels: this._levels, audioTracks: this._audioTracks, duration: this._duration, isLive: this._isLive });
    } finally {
      this.readyLiveness = undefined;
      this.catalogReady = true;
      this.emitListChanges();
      this.emitLiveness();
    }
    this.emitter.emit('levelsloaded', { levels: this._levels });
    if (this.options.autoplay ?? DEFAULTS.autoplay) this.play();
  }

  private wireEngineEvents(): void {
    this.engine.on('catalog_received', (e) => {
      this.latestCatalog = e.catalog;
      if (this.adoptedSelection?.video || this.adoptedSelection?.audio) {
        this.applySelection(this.adoptedSelection, e.catalog, false);
        this.emitCatalogReady();
        return;
      }
      // Catalog events precede subscription selection. A missing requested
      // group is reported by the engine, not thrown from an event listener.
      const config = this.selectionConfig;
      const selector = new QualityController({
        autoQuality: config.autoQuality ?? true,
        startLevel: config.startLevel ?? 'auto',
        ...(config.capLevelToResolution ? { capLevelToResolution: config.capLevelToResolution } : {}),
        qualitySwitchCooldownMs: config.qualitySwitchCooldownMs ?? 5000,
        clock: this.audioClock,
      });
      let composed;
      try {
        const configuredIntent = selectionIntentFromConfig(config);
        const knownVideo = !config.catalog && !config.disableVideo ? config.knownTracks?.video : undefined;
        const knownAudio = !config.catalog && !config.disableAudio ? config.knownTracks?.audio : undefined;
        const namespace = contextFields(config.namespace)!;
        const activeVideo = knownVideo && e.catalog.tracks.find(t => t.role === 'video'
          && t.name === knownVideo.name
          && sameNamespaceFields(namespaceFieldsOf(t) ?? namespace, namespace));
        const activeAudio = knownAudio && e.catalog.tracks.find(t => t.role === 'audio'
          && t.name === knownAudio.name
          && sameNamespaceFields(namespaceFieldsOf(t) ?? namespace, namespace));
        // A known subscription already names the playing identity. Its catalog
        // declaration bounds the scope and set, exactly as for engine adoption.
        let intent = activeVideo && configuredIntent?.videoTrack === undefined ? {
          ...configuredIntent,
          scope: configuredIntent?.scope ?? (activeVideo.renderGroup === undefined
            ? { kind: 'unassigned' as const }
            : { kind: 'render-group' as const, renderGroup: activeVideo.renderGroup }),
          ...(activeVideo.altGroup !== undefined ? { videoAltGroup: activeVideo.altGroup }
            : { videoTrack: { name: activeVideo.name, namespaceFields: namespace } }),
        } : configuredIntent;
        if (activeAudio && configuredIntent?.audioTrack === undefined) {
          intent = {
            ...intent,
            scope: intent?.scope ?? (activeAudio.renderGroup === undefined
              ? { kind: 'unassigned' } : { kind: 'render-group', renderGroup: activeAudio.renderGroup }),
            audioTrack: { name: activeAudio.name, namespaceFields: namespace },
          };
        }
        composed = composeSelection(e.catalog, {
          catalogNamespace: config.namespace,
          controller: selector,
          ...(intent !== undefined ? { intent } : {}),
          ...(config.videoConstraints !== undefined ? { videoConstraints: config.videoConstraints } : {}),
          ...(config.audioConstraints !== undefined ? { audioConstraints: config.audioConstraints } : {}),
          ...(config.audioLanguages !== undefined ? { audioLanguages: config.audioLanguages } : {}),
        });
        if (!composed.ok) {
          this._levels = [];
          this._audioTracks = [];
          this.indexAudioReferences();
          return;
        }
        if (activeVideo && configuredIntent?.videoTrack === undefined && selector.allAlternatives.includes(activeVideo)) {
          selector.commitVideoTrackRef(activeVideo);
        }
        if (configuredIntent?.videoTrack === undefined && config.autoQuality !== false) selector.unlockAuto();
        this._autoQuality = selector.isAutoQuality;
      } catch {
        this._levels = [];
        this._audioTracks = [];
        this.indexAudioReferences();
        return;
      }
      this._levels = mapLevels({ ...e.catalog, tracks: [...selector.allAlternatives] }, undefined, config.namespace);
      this._audioTracks = mapAudioTracks({ ...e.catalog, tracks: composed.audio.state === 'selected'
        ? composed.audio.considered.map(t => t.track) : [] }, config.namespace);
      this.indexAudioReferences();
      const selected = {
        video: composed.video.state === 'selected' ? selector.currentVideoTrack ?? undefined : undefined,
        audio: composed.audio.state === 'selected' ? composed.audio.track.track : undefined,
      };
      this.setRenderSelection(selected.video, selected.audio);
      this.updateLiveness(selected.video, selected.audio);
      if (selected.video !== undefined || selected.audio !== undefined) this.emitCatalogReady();
    });

    this.engine.on('catalog_updated', e => {
      this.latestCatalog = e.catalog;
      if (this.adoptedSelection?.video || this.adoptedSelection?.audio) {
        this.applySelection(this.adoptedSelection, e.catalog, false);
      } else {
        this.emitListChanges();
      }
      this.syncClock();
    });

    this.engine.on('selection_changed', e => {
      if (this.presentationRetired) return;
      if (e.catalog !== null) this.latestCatalog = e.catalog;
      this.applySelection(e.selection, e.catalog ?? this.latestCatalog, true);
      this.syncClock();
    });

    this.engine.on('first_frame', () => {
      if (this.presentationRetired) return;
      if (this.clockOutput) this.presentedOutputs.add(this.clockOutput);
      this.syncClock();
      this.emitter.emit('playing', {});
    });

    this.engine.on('stall', (e) => {
      if (this.presentationRetired) return;
      if (e.cause !== 'media-gap') this.setClockStalled(true);
      this.emitter.emit('stall', { durationMs: e.durationMs });
    });

    this.engine.on('stall_recovered', (e) => {
      if (this.presentationRetired) return;
      this.setClockStalled(false);
      this.emitter.emit('unstall', { durationMs: e.durationMs });
    });

    this.engine.on('state_changed', (e) => {
      // Error filtering may hide the notification, not the terminal state.
      if (e.to === 'error' && !this.presentationRetired) {
        this.renderer?.stop();
        this.timeCtrl?.stop();
        this.stopStatsTimer();
        this.setState('error');
      }
      if (e.to === 'ended') {
        this.timeCtrl?.stop();
        this.stopStatsTimer();
        this.setState('ended');
        this.emitter.emit('ended', {});
      }
    });

    this.engine.on('quality_switched', (e) => {
      const selected = this.adoptedSelection?.video;
      const level = selected ? this._levels.find(l => l.id === identityKey(selected.namespaceFields, selected.name))
        : this._levels.find(l => l.trackName === e.toTrackName);
      if (level) {
        this._currentLevel = level.index;
        this.emitter.emit('qualitychange', { level, auto: this._autoQuality });
      }
    });

    this.engine.on('quality_switch_failed', e => {
      if (this.presentationRetired || (!this.catalogReady && this.readyLiveness === undefined)) return;
      // These retire intent, not an unsuccessful attempt to keep that intent.
      if (['Switch superseded by a newer selection', 'Automatic quality request withdrawn before emission',
        'Playing catalog declaration replaced', 'Session replaced during the video switch',
        'Playing frame rendition cancelled by pause'].includes(e.error.message)) return;
      if (e.toNamespace === undefined) return; // Older producers cannot identify a failed target exactly.
      const id = identityKey(e.toNamespace, e.toTrackName);
      const calls = e.reason === 'manual' ? [...this.qualityCalls].filter(call => call.id === id) : [];
      // Wait for the caller's outcome and synchronous rollback/ready listeners before publishing.
      void Promise.all(calls.map(call => call.done)).then(accepted => {
        if (accepted.includes(false) || this.presentationRetired || !this.catalogReady
            || this.engine.state === 'error' || this.engine.state === 'ended') return;
        const level = this._levels.find(level => level.id === id) ?? null;
        this.emitter.emit('qualitychangefailed', { level, auto: e.reason !== 'manual', message: e.error.message });
      }).catch(() => { /* Application observers cannot interrupt engine rollback. */ });
    });

    this.engine.on('duration_changed', (e) => {
      this._duration = e.durationMs;
      this.emitter.emit('durationchange', { duration: e.durationMs });
    });

    this.engine.on('event_timeline_object', ({ type: _type, ...event }) => {
      if (!this.presentationRetired) this.emitter.emitReported('eventtimeline', event);
    });

    this.engine.on('seeking', (e) => {
      if (this.presentationRetired) return;
      this.sampleClock(); this.clockAt = null;
      this.emitter.emit('seeking', { targetTime: e.targetTimeMs });
    });

    this.engine.on('seeked', (e) => {
      if (this.presentationRetired) return;
      this.clockAt = null; this._currentTime = e.actualTimeMs;
      this.emitter.emit('seeked', { currentTime: e.actualTimeMs });
    });

    this.engine.on('error', (e) => {
      const severity = e.error.severity === 'fatal' ? 'fatal' as const : 'recoverable' as const;
      const changed = severity === 'fatal' && this._state !== 'error';
      // Commit the hold before application callbacks can read or throw.
      if (severity === 'fatal') {
        this.sampleClock(); this.clockAt = null; this.clockStalled = false;
        this._state = 'error';
        if (changed && (this.engine.state === 'error' || this.engine.state === 'ended')) { this.renderer?.stop(); this.timeCtrl?.stop(); this.stopStatsTimer(); }
      }
      let failed = false, firstFailure: unknown;
      try {
        this.emitter.emit('error', { severity, code: e.error.code, message: e.error.message });
      } catch (error) { failed = true; firstFailure = error; }
      if (changed && this._state === 'error' && !this.presentationRetired) {
        try { this.emitter.emit('statechange', { state: 'error' }); }
        catch (error) { if (!failed) { failed = true; firstFailure = error; } }
      }
      if (failed) throw firstFailure;
    });
  }

  private sampleClock(): void {
    if (this.clockAt === null) return;
    const now = performance.now();
    this._currentTime += Math.max(0, now - this.clockAt); this.clockAt = now;
  }

  private syncClock(): void {
    if (this.presentationRetired) return;
    const timeline = this.engine.hasApplicableMediaTimeline;
    if (timeline !== this.clockTimeline) { this.sampleClock(); this.clockAt = null; this.clockTimeline = timeline; }
    const eligible = this._state === 'playing' && this._activeMediaType !== 'video' && !timeline
      && !this.clockStalled && (!this.clockVideo || this.selectionConfig.disableVideo
        || this.clockOutput !== null && this.presentedOutputs.has(this.clockOutput));
    if (!eligible) { this.sampleClock(); this.clockAt = null; }
    else this.clockAt ??= performance.now();
  }

  private setClockOutput(output: VideoRendererLike | null): void {
    if (this.presentationRetired || output === this.clockOutput) return;
    this.sampleClock(); this.clockAt = null; this.clockStalled = false; this.clockOutput = output;
    try { if (output?.videoPresentation) this.presentedOutputs.add(output); } catch { /* Optional draw evidence. */ }
  }

  private setClockStalled(stalled: boolean): void {
    if (this._state !== 'playing' || !this.clockVideo || this._activeMediaType === 'video' || !this.clockOutput || !this.presentedOutputs.has(this.clockOutput)) return;
    this.syncClock(); this.sampleClock(); this.clockStalled = stalled; this.syncClock();
  }

  // ─── Private: State ──────────────────────────────────────────────

  private setState(state: PlayerState): void {
    if (this._state === state) return;
    const prev = this._state;
    if (state === 'ended' || state === 'error') { this.sampleClock(); this.clockAt = null; this.clockStalled = false; }
    this._state = state;
    // Avoid emitting during destroy after listeners are cleared
    if (prev !== 'idle' || state !== 'idle') {
      this.emitter.emit('statechange', { state });
    }
  }

  // ─── Private: Audio ──────────────────────────────────────────────

  private ensureAudioContext(): void {
    if (this.audioCtx) return;
    this.audioCtx = new AudioContext();
    this.audioClock.attachAudioContext(this.audioCtx);
    this.volumeCtrl = new VolumeController(this.audioCtx, {
      initialVolume: this._volume,
      initialMuted: this._muted,
    });
  }

  /**
   * Apply volume/mute to both audio outputs. The visible video sink does not
   * determine where audio plays (LOC video can accompany CMAF audio).
   *
   * - CMAF/MSE path: HTMLVideoElement owns audio playout.
   * - LOC/WebCodecs path: WebAudioOutput graph owns audio playout.
   */
  private applyVolumeState(): void {
    if (this.videoElement) {
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
    }

    if (this.strategy === 'webcodecs') {
      // Don't create AudioContext from volume/mute state changes in gesture mode.
      // Audio activation only happens via prepareAudio()/unmute().
      if (this.options.audioActivation !== 'gesture' && (this._activeMediaType !== 'video' || this.webAudioRequired)) {
        this.ensureAudioContext();
      }
      this.volumeCtrl?.setVolume(this._volume);
      this.volumeCtrl?.setMuted(this._muted);
    }
  }

  private clampVolume(vol: number): number {
    return Math.max(0, Math.min(1, vol));
  }

  // ─── Private: Stats ──────────────────────────────────────────────

  private startStatsTimer(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      this.emitter.emit('stats', this.stats);
    }, 1000);
  }

  private stopStatsTimer(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }
}
