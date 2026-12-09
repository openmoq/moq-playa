import type { MoqtConnection } from '@openmoq/webtransport';
import type { PlayerEventMap } from './events.js';
import type { VideoPlayoutCounters, AudioOutputLike } from './interfaces.js';
import type { PlayerStats } from './stats.js';
import type { PlayerStateValue } from './state.js';

/** Application-side observation handles. Never serialize connection references. */
export interface PlayerDiagnosticConnection {
  readonly connection: MoqtConnection;
  /** Configured destination only; no userinfo, query or fragment. */
  readonly endpoint: { readonly origin: string; readonly path: string } | null;
}
export type PlayerConnectionObservation =
  | ({ readonly kind: 'available' } & PlayerDiagnosticConnection)
  | { readonly kind: 'retired'; readonly connection: MoqtConnection };
export interface PlayerDiagnosticTrack {
  readonly namespace: readonly string[];
  readonly name: string;
  readonly mediaType: string | null;
  readonly codec: string | null;
  readonly packaging: string | null;
}
export interface PlayerDiagnosticSubscription {
  readonly connection: MoqtConnection;
  readonly requestId: bigint;
  /** Null until the player's own validated SUBSCRIBE_OK binding. */
  readonly trackAlias: bigint | null;
  readonly namespace: readonly string[];
  readonly name: string;
  readonly mediaType: string;
}
export interface PlayerDiagnosticSnapshot {
  /** Lifetime display totals across outputs; absent until measured. Durations are seconds. */
  readonly videoPlayout?: VideoPlayoutCounters;
  /** Current output's context-wide playback statistics, copied on read; absent when unavailable. */
  readonly audioContextPlaybackStats?: AudioOutputLike['audioContextPlaybackStats'];
  /** Player lifetime (survives migration) video keyframes submitted to decoders, not decoded, across all frame pipelines.
   * Absent until a video frame pipeline offers the counter; submission can still fail. */
  readonly keyframesSubmitted?: number;
  /** Player lifetime (survives migration) native total of video frames on the media-element path, drops included,
   * accumulated across element loads and replaced media sources. Absent until a media source measures it. */
  readonly totalVideoFrames?: number;
  /** Diagnostics-only report availability: video is selected or previously used by a frame path;
   * videoBuffer is currently owned; frame, videoFrame and mediaElement persist once used.
   * videoDrops requires a video frame path or a measured native drop counter, retained after retirement. */
  readonly playbackPaths?: {
    readonly video: boolean;
    readonly videoBuffer: boolean;
    readonly frame: boolean;
    readonly videoFrame: boolean;
    readonly mediaElement: boolean;
    readonly videoDrops: boolean;
  };
  /** Output-owned player lifetime (survives migration) totals accumulated across replacements; absent until offered.
   * Durations are milliseconds of context time; source silence can also cause run-dry. */
  readonly audioPlayout?: Pick<AudioOutputLike, 'runDryCount' | 'runDrySilenceMs' | 'scheduledDurationMs'>;
  /** Jitter in milliseconds, measured per frame, keyed by feeding subscription independently of consumed Group.
   * Restarts whenever the player resets the frame pipeline (seek, resume after pause, stall recovery,
   * decode-error recovery, track restart) and when a timing source is installed.
   * Continues across quality switches and session handovers, so a new feeding subscription can carry earlier samples.
   * Absent without a measured live owner; includes audio when it has a frame pipeline. */
  readonly pipelineJitter?: readonly (Pick<PlayerDiagnosticSubscription, 'connection' | 'requestId'>
    & { readonly jitterEmaMs: number; readonly jitterVarMs: number })[];
  /** Consuming live frame subscription and Group; absent without a known position and owner. */
  readonly currentVideoGroup?: { readonly connection: MoqtConnection; readonly requestId: bigint; readonly groupId: bigint };
  readonly mediaStages?: { readonly evidenceLossCount: number; readonly unobservableAppendCount: number; readonly unattributedInputCount: number;
    readonly decodedVideoCount?: number | null; readonly decodedAudioCount?: number | null;
    readonly unobservableVideoCount?: number; readonly unobservableAudioCount?: number;
    readonly refusedReconstructionCount?: number; readonly refusedVideoCount?: number; readonly refusedAudioCount?: number;
    readonly inputAdmissionRefusalCount?: number;
  };
  readonly destroyed: boolean;
  readonly state: PlayerStateValue;
  readonly connections: readonly PlayerDiagnosticConnection[];
  readonly tracks: readonly PlayerDiagnosticTrack[];
  readonly subscriptions: readonly PlayerDiagnosticSubscription[];
}
/** Structural app-side interface for separately imported optional tooling. */
export interface PlayerDiagnosticSource {
  readonly state: PlayerStateValue;
  readonly stats: Readonly<PlayerStats>;
  on<K extends keyof PlayerEventMap>(event: K, listener: (event: PlayerEventMap[K]) => void): () => void;
  observeConnections(listener: (event: PlayerConnectionObservation) => void | Promise<void>): () => void;
  readonly mediaStageCapabilities?: readonly ('cmaf-append-stages' | 'loc-video-stages' | 'loc-audio-stages')[];
  observeMediaStages?(listener: import('./media-diagnostic-types.js').MediaStageObserver, options?: { createTracker?: import('./media-diagnostic-types.js').MediaDiagnosticsFactory }): () => void;
  diagnosticSnapshot(): PlayerDiagnosticSnapshot;
  /** Notify once on destruction, even if the final state event is not delivered. */
  observeDestroy?(listener: () => void): () => void;
}
export interface PlayerDiagnosticFacade {
  /** The same engine for every access; facade and engine represent one source. */
  readonly diagnosticSource: PlayerDiagnosticSource;
}

/** @internal Single optional report capture; called before teardown, never a public observer. */
export const diagnosticTeardown = new WeakMap<object, () => void>();
