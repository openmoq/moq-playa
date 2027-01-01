/**
 * Player event types — typed events covering the full player lifecycle.
 *
 * Each event is grounded in a spec section. Events bridge the gap
 * between the sans-I/O core (which returns actions/commands) and
 * application code (which listens for events).
 *
 * @see draft-ietf-moq-transport-16 §3 (Session)
 * @see draft-ietf-moq-transport-16 §5 (Subscriptions)
 * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status)
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 * @see draft-ietf-moq-loc-01 §2.3 (LOC Headers)
 * @module
 */

import type { PlayerStateValue } from './state.js';
import type { RecoveryAction, DecoderCommand } from '@openmoq/playback';
import type { CatalogState, SapTimelineEntry, EventTimelineRecord } from '@openmoq/msf';
import type { EmsgEvent } from '@openmoq/locmaf';
import type { PlayerError } from './errors.js';
import type { MediaSelectionSnapshot } from './player-selection-state.js';

/** The engine's accepted/adopted output selection or available choices changed. */
export interface SelectionChangedEvent {
  readonly type: 'selection_changed';
  readonly selection: MediaSelectionSnapshot;
  /** A defensive copy from the same adopted context as the selection. */
  readonly catalog: CatalogState | null;
}

// ─── Session Events ──────────────────────────────────────────────────

/**
 * Session is connecting to the relay.
 * @see draft-ietf-moq-transport-16 §3.3 (CLIENT_SETUP)
 */
export interface SessionConnectingEvent {
  readonly type: 'session_connecting';
  readonly url: string;
}

/**
 * Session handshake complete (SERVER_SETUP received).
 * @see draft-ietf-moq-transport-16 §3.4 (SERVER_SETUP)
 */
export interface SessionEstablishedEvent {
  readonly type: 'session_established';
  /** The negotiated MoQT draft number, for example 16n for draft-ietf-moq-transport-16; 0n when the connection reports none. */
  readonly selectedVersion: bigint;
}

/**
 * GOAWAY received — server is draining.
 * Player SHOULD connect to newSessionUri in background and migrate subscriptions.
 * @see draft-ietf-moq-transport-16 §3.7 (GOAWAY)
 */
export interface SessionGoawayEvent {
  readonly type: 'session_goaway';
  readonly newSessionUri?: string;
}

/**
 * GOAWAY received on ONE request stream — a per-request migration signal that
 * leaves the rest of the session in place. Unrelated subscriptions keep
 * delivering and the session does not drain, so this deliberately does NOT
 * emit `session_goaway`: a listener on that event may reconnect the whole
 * player, which is the wrong response to a single request migrating.
 *
 * Re-issuing the request is application policy; nothing is re-issued
 * automatically.
 *
 * @see draft-ietf-moq-transport-18 §10.4
 * @see draft-ietf-moq-transport-22 §9.2, §6.6.1
 */
export interface RequestGoawayEvent {
  readonly type: 'request_goaway';
  /** The request the peer asked to migrate, from its stream context. */
  readonly requestId: bigint;
  /** Where to re-issue it; empty means the current session. */
  readonly newSessionUri: string;
  /** Track name when the request was a known media or catalog subscription. */
  readonly trackName?: string;
}

/**
 * Session migrated to a new relay after GOAWAY.
 *
 * Emitted ONCE, after the replacement has been adopted — meaning its catalog
 * converged through its own retrieval, the required playback set was ACCEPTED
 * by the new relay, usable initialization is in hand, and it is now the
 * authoritative session. The replacement is established before the old
 * session's subscriptions are cancelled, so this is not a gap announcement.
 *
 * It is not evidence of rendered output: it says the session was replaced
 * without interrupting playback, not that a frame has been presented since.
 * A failed attempt emits nothing — playback simply continues on the old
 * session, and the failure is reported through the error channel.
 *
 * @see draft-ietf-moq-transport-16 §3.5 (Migration)
 * @see draft-ietf-moq-transport-16 §8.4.1 (Graceful Subscriber Relay Switchover)
 * @see draft-ietf-moq-transport-22 §7.4.1 (new subscriptions succeed, then the old are cancelled)
 */
export interface SessionMigratedEvent {
  readonly type: 'session_migrated';
}

/**
 * Session closed (clean or with error).
 * @see draft-ietf-moq-transport-16 §3.6 (Session Termination)
 */
export interface SessionClosedEvent {
  readonly type: 'session_closed';
  readonly error?: number;
  readonly reason?: string;
}

/**
 * Fatal error or an error whose source is connection.
 * @deprecated Use `error` event with structured PlayerError instead.
 * Retained for backward compatibility; `errorFilter` applies to both events.
 * @see draft-ietf-moq-transport-16 §13.4 (Error Codes)
 */
export interface SessionErrorEvent {
  readonly type: 'session_error';
  readonly error: Error;
}

/**
 * Structured error event — replaces session_error for new code.
 *
 * Provides severity, source, numeric code, and optional context
 * for programmatic error handling and recovery.
 */
export interface PlayerErrorEvent {
  readonly type: 'error';
  readonly error: PlayerError;
}

// ─── Catalog Events ──────────────────────────────────────────────────

/**
 * Raw catalog object received — fires before parsing.
 *
 * Useful for debugging catalog format issues, logging what the server
 * actually sent, or implementing custom catalog parsers.
 *
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 */
export interface CatalogRawEvent {
  readonly type: 'catalog_raw';
  /** Raw payload bytes from the catalog track object. */
  readonly payload: Uint8Array;
  /** Payload decoded as UTF-8 text (null if not valid UTF-8). */
  readonly text: string | null;
}

/**
 * Initial catalog received and parsed.
 * @see draft-ietf-moq-msf-00 §5.1 (Catalog)
 */
export interface CatalogReceivedEvent {
  readonly type: 'catalog_received';
  readonly catalog: CatalogState;
}

/**
 * Delta catalog update applied.
 * @see draft-ietf-moq-msf-00 §5.2 (Delta Updates)
 */
export interface CatalogUpdatedEvent {
  readonly type: 'catalog_updated';
  readonly catalog: CatalogState;
}

// ─── Subscription Events ─────────────────────────────────────────────

/**
 * Subscribed to a media track.
 * @see draft-ietf-moq-transport-16 §5.1 (Subscription Lifecycle)
 */
export interface TrackSubscribedEvent {
  readonly type: 'track_subscribed';
  readonly trackName: string;
  readonly mediaType: 'video' | 'audio';
  readonly requestId: bigint;
}

/**
 * Unsubscribed from a media track (PUBLISH_DONE or UNSUBSCRIBE).
 * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
 */
export interface TrackUnsubscribedEvent {
  readonly type: 'track_unsubscribed';
  readonly trackName: string;
  readonly reason: string;
}

/** Media track subscription refused by the relay. @see draft-ietf-moq-transport-16 §9.8 */
export interface TrackSubscribeFailedEvent {
  readonly type: 'track_subscribe_failed';
  readonly trackName: string;
  readonly mediaType: 'video' | 'audio';
  readonly requestId: bigint;
  readonly errorCode: bigint;
  readonly reason: string;
}

// ─── Playback Events (bridged from @openmoq/playback) ──────────────────

/**
 * Group gap detected — missing objects in sequence.
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status)
 */
export interface GapDetectedEvent {
  readonly type: 'gap_detected';
  readonly mediaType: 'video' | 'audio';
  readonly groupId: bigint;
}

/**
 * Skipped forward past a gap to the next sync point.
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status: End of Group)
 */
export interface SkipForwardEvent {
  readonly type: 'skip_forward';
  readonly mediaType: 'video' | 'audio';
  readonly fromGroupId: bigint;
  readonly toGroupId: bigint;
}

/**
 * Video presentation-schedule drift: the renderer missed the exact time a
 * frame was scheduled to present. Measured as `actual - scheduled` on the local
 * clock. For actual audio/video skew see `sync_skew`.
 */
export interface SyncDriftEvent {
  readonly type: 'sync_drift';
  readonly driftMs: number;
}

/**
 * Measured A/V skew (LOC observability, throttled to ~1/s): the rendered
 * video frame's CaptureTimestamp minus the capture timestamp audibly playing
 * at that instant. Positive = video ahead of audio. Diagnostic only — unlike
 * sync_drift (expected-vs-actual video render time), this measures actual
 * audio playout against actual video render.
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp for sync)
 */
export interface SyncSkewEvent {
  readonly type: 'sync_skew';
  readonly skewMs: number;
  readonly ewmaMs: number;
}

/**
 * Waiting for a keyframe after a gap (decoder cannot decode delta frames).
 * @see draft-ietf-moq-loc-01 §2.3.2.2 (VideoFrameMarking)
 */
export interface KeyframeWaitingEvent {
  readonly type: 'keyframe_waiting';
  readonly mediaType: 'video' | 'audio';
  readonly groupId: bigint;
}

/**
 * The track ended after an observed END_OF_TRACK or drained TRACK_ENDED publication.
 * PUBLISH_DONE receipt alone is not a data-delivery barrier; filter completion does not assert track completion.
 * This does not assert that all frames were presented or that the shared MSE media element has ended.
 * @see draft-ietf-moq-transport-16 §10.2.1.1, §9.15
 */
export interface TrackEndedEvent {
  readonly type: 'track_ended';
  readonly mediaType: 'video' | 'audio';
}

/** A partial video GOP was abandoned before END_OF_GROUP was received. */
export interface PartialGroupAbandonedEvent {
  readonly type: 'partial_group_abandoned';
  readonly mediaType: 'video' | 'audio';
  readonly fromGroupId: bigint;
  readonly toGroupId: bigint;
  readonly reason: string;
}

// ─── Recovery Events ─────────────────────────────────────────────────

/**
 * Player-level recovery actions, layered on top of the pipeline's
 * {@link RecoveryAction} union:
 *
 * - `jump_to_live` — stalls resubscribed from live, excess live LOC latency
 *   advanced the shared timeline and flushed queued output.
 * - `track_restart` — the media-liveness ladder restarted a starved track's
 *   delivery (REQUEST_UPDATE refresh or full resubscribe).
 * - `playhead_recovery` — an MSE watchdog action ran: rung 1 nudges forward
 *   or seeks to the same position after a wide-hole crossing; rung 2 pulses pause/play;
 *   rung 3 seeks toward live. Fatal rung 4 is excluded.
 * - `track_resubscribe` — the publisher ended the subscription for a reason
 *   the player recovers from by replacing it. The logical track stays
 *   selected, so this is NOT a `track_unsubscribed`; `trigger` names the
 *   reason so an application can tell backpressure from anything else.
 */
export type PlayerRecoveryAction =
  | RecoveryAction
  | { readonly type: 'playhead_recovery'; readonly rung: 1 | 2 | 3;
    readonly method: 'nudge' | 'seek' | 'pulse' }
  | { readonly type: 'jump_to_live';
    /** Cause, when known; omitted by legacy emitters. */
    readonly trigger?: 'stalls' | 'latency';
    /** Timeline advance in milliseconds, when known. */
    readonly byMs?: number }
  | {
    readonly type: 'track_restart';
    readonly mediaType: 'video' | 'audio';
    readonly trackName: string;
    readonly attempt: number;
  }
  | {
    /**
     * A replacement subscription was started after PUBLISH_DONE.
     * @see draft-ietf-moq-transport-16 §13.4.3 (TOO_FAR_BEHIND)
     * @see draft-ietf-moq-transport-18 §15.10.3 (renumbered)
     */
    readonly type: 'track_resubscribe';
    readonly trigger: 'too_far_behind';
    readonly trackName: string;
    readonly mediaType: 'video' | 'audio';
  };

/**
 * Recovery controller recommends an action.
 * @see draft-ietf-moq-transport-16 §7 (Priorities)
 * @see draft-ietf-moq-transport-16 §13.4.3 (TOO_FAR_BEHIND)
 * @see draft-ietf-moq-transport-16 §13.4.4 (DELIVERY_TIMEOUT)
 */
export interface RecoveryActionEvent {
  readonly type: 'recovery_action';
  readonly action: PlayerRecoveryAction;
}

// ─── Decoder Command Events ─────────────────────────────────────────

/**
 * Decoder command produced by the PlaybackPipeline.
 * The browser adapter consumes these to drive WebCodecs/Canvas/AudioContext.
 *
 * @see draft-ietf-moq-loc-01 §4.2 (decode order)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status)
 */
export interface DecoderCommandEvent {
  readonly type: 'decoder_command';
  readonly command: DecoderCommand;
}

// ─── Object Delivery Events ─────────────────────────────────────────

/**
 * Media object received from a subscribed track.
 *
 * Emitted after object routing, LOC header parsing, and objectTransform.
 * Applications use this to feed objects into WebCodecs or other consumers.
 *
 * @see draft-ietf-moq-transport-16 §10.4 (Data Streams)
 * @see draft-ietf-moq-loc-01 §2.3 (LOC Header Extensions)
 */
export interface MediaObjectEvent {
  readonly type: 'media_object';
  readonly mediaType: 'video' | 'audio';
  readonly trackName: string;
  readonly groupId: bigint;
  readonly objectId: bigint;
  readonly kind: 'data' | 'gap';
  readonly payload?: Uint8Array;
  readonly extensions?: Uint8Array;
  readonly status?: bigint;
  readonly captureTimestamp?: bigint;
  readonly isKeyframe?: boolean;
}

// ─── Rendering Events ────────────────────────────────────────────────

/**
 * First video frame rendered to the display surface.
 */
export interface FirstFrameEvent {
  readonly type: 'first_frame';
}

/**
 * Playback stall: MSE starts from a stopped media clock (`waiting`); LOC uses
 * the renderer's missing-frame timeout. A `media-gap` stall reports an already-elapsed
 * skipped source hole, not an ongoing episode.
 * Video freezes are measured by freezeCount / totalFreezesDuration in the stats
 * report's `video-playout` entry from createStatsSource in `@openmoq/player/diagnostics`,
 * or diagnosticSnapshot().videoPlayout. Adjacent-frame gaps over 5 s contribute to
 * pauseCount / totalPausesDuration; batched observations use mean intervals and no durations.
 *
 * Except for `media-gap`, `durationMs` is elapsed-at-detection while the episode
 * is still in progress; wait for {@link StallRecoveredEvent} for its completed duration.
 * For `media-gap`, it is the full skipped-hole interval; no recovery event follows.
 */
export interface StallEvent {
  readonly type: 'stall';
  readonly durationMs: number;
  /** Set when the stall was caused by missing source media that the MSE
   *  adapter resolved by a gap-jump — NOT a bandwidth signal. */
  readonly cause?: 'media-gap';
}

/**
 * A detected stall ended with genuine playback recovery.
 *
 * Emitted once per detected episode, carrying the **full** outage length.
 * An episode cancelled by pause, seek, or destroy never emits this.
 */
export interface StallRecoveredEvent {
  readonly type: 'stall_recovered';
  /** Full outage length, from stall onset to recovery. */
  readonly durationMs: number;
}

/**
 * The MSE adapter jumped the playhead across a bounded buffered hole —
 * source media was missing (content or delivery loss upstream) and
 * playback skipped it rather than freezing. The skipped span is gone;
 * QoE dashboards should count these alongside stalls.
 */
export interface GapJumpEvent {
  readonly type: 'gap_jump';
  /** Playhead position before the jump (seconds). */
  readonly from: number;
  /** Landing position just inside the next buffered range (seconds). */
  readonly to: number;
  /** Width of the skipped hole (seconds). */
  readonly holeSec: number;
  /** How long the hole persisted before the jump (ms). */
  readonly waitedMs: number;
}

/**
 * Quality switch initiated (ABR) — `selectVideoTrack` accepted the
 * request and started preparing the new track. The switch is NOT yet
 * committed; expect `quality_switched` (success), `quality_switch_failed`
 * (rollback), or a fatal error if the running source cannot be restored.
 *
 * UI affordance: render a "switching to ..." spinner here.
 *
 * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
 */
export interface QualitySwitchingEvent {
  readonly type: 'quality_switching';
  readonly fromTrackName: string;
  readonly toTrackName: string;
  readonly reason: string;
  /** Resolved source namespace; omitted by older event producers. */
  readonly fromNamespace?: readonly string[];
  /** Resolved requested target namespace, including on rollback; omitted by older producers. */
  readonly toNamespace?: readonly string[];
}

/**
 * Quality switch committed — the new track is now driving decode and
 * rendering. For CMAF codec changes this fires after
 * `mediaSource.changeType()` resolves and the staged keyframe is
 * appended; for same-codec/LOC switches it fires on the next-group
 * keyframe boundary.
 *
 * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
 */
export interface QualitySwitchedEvent {
  readonly type: 'quality_switched';
  readonly fromTrackName: string;
  readonly toTrackName: string;
  readonly reason: string;
  /** Resolved source namespace; omitted by older event producers. */
  readonly fromNamespace?: readonly string[];
  /** Resolved requested target namespace, including on rollback; omitted by older producers. */
  readonly toNamespace?: readonly string[];
}

/**
 * Quality switch rolled back — the new track could not be committed
 * (e.g. `mediaSource.changeType()` rejected, init bytes missing). The
 * old track stayed subscribed and continues to play.
 *
 * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
 */
export interface QualitySwitchFailedEvent {
  readonly type: 'quality_switch_failed';
  readonly fromTrackName: string;
  readonly toTrackName: string;
  readonly reason: string;
  readonly error: Error;
  /** Resolved source namespace; omitted by older event producers. */
  readonly fromNamespace?: readonly string[];
  /** Resolved requested target namespace, including on rollback; omitted by older producers. */
  readonly toNamespace?: readonly string[];
}

/**
 * Live catch-up state changed — activated, rate adjusted, or deactivated.
 *
 * Emitted when the player adjusts playback rate to catch up to the live
 * edge, or when catch-up deactivates or loses its live output owner.
 * latencyMs is measured latency when available, otherwise standing buffer ahead;
 * an explicit stop retains the last reading. targetMs is the configured/catalog target.
 *
 * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp for latency measurement)
 */
export interface CatchUpChangedEvent {
  readonly type: 'catch_up_changed';
  readonly active: boolean;
  readonly rate: number;
  readonly latencyMs: number;
  readonly targetMs: number;
}

// ─── Namespace Discovery Events ──────────────────────────────────────

/**
 * A namespace suffix was discovered on a namespace subscription.
 * @see draft-ietf-moq-transport-16 §6.1
 * @see draft-ietf-moq-transport-16 §9.25
 */
export interface NamespaceDiscoveredEvent {
  readonly type: 'namespace_discovered';
  readonly requestId: bigint;
  readonly namespaceSuffix: Uint8Array[];
}

/**
 * A namespace suffix was withdrawn (NAMESPACE_DONE received).
 * @see draft-ietf-moq-transport-16 §9.23
 */
export interface NamespaceDoneEvent {
  readonly type: 'namespace_done';
  readonly requestId: bigint;
  readonly namespaceSuffix: Uint8Array[];
}

/**
 * The peer has announced a full Track Namespace via control-stream
 * PUBLISH_NAMESPACE. Fires for both v14 and v16 control-stream
 * announcements (regardless of whether the player issued a matching
 * SUBSCRIBE_NAMESPACE first).
 *
 * @see draft-ietf-moq-transport-16 §9.20, §6.2
 * @see draft-ietf-moq-transport-14 §9.23, §6.2
 */
export interface NamespaceAnnouncedEvent {
  readonly type: 'namespace_announced';
  /** Publisher's PUBLISH_NAMESPACE request ID. */
  readonly requestId: bigint;
  /** Full track namespace tuple. */
  readonly trackNamespace: Uint8Array[];
}

/**
 * The peer has withdrawn a previously announced Track Namespace via
 * control-stream PUBLISH_NAMESPACE_DONE.
 *
 * @see draft-ietf-moq-transport-16 §9.22
 * @see draft-ietf-moq-transport-14 §9.26
 */
export interface NamespaceAnnouncementDoneEvent {
  readonly type: 'namespace_announcement_done';
  /** Publisher's PUBLISH_NAMESPACE request ID. */
  readonly requestId: bigint;
  /** Full track namespace tuple, when carried (v14 only). */
  readonly trackNamespace?: Uint8Array[];
}

// ─── Timeline Events ────────────────────────────────────────────────

/**
 * First media timeline payload received and parsed.
 * Duration may be known from catalog trackDuration or from timeline entries.
 * @see draft-ietf-moq-msf-00 §7 (Media Timeline track)
 */
export interface TimelineLoadedEvent {
  readonly type: 'timeline_loaded';
  readonly trackName: string;
  readonly entryCount: number;
  readonly duration?: number;
}

/**
 * Media timeline entries updated (incremental update received).
 * @see draft-ietf-moq-msf-00 §7.3 (Media Timeline track updating)
 */
export interface TimelineUpdatedEvent {
  readonly type: 'timeline_updated';
  readonly trackName: string;
  readonly entryCount: number;
  readonly duration?: number;
}

/**
 * Duration became known or changed.
 * For VOD: known from catalog trackDuration (§5.1.37).
 * For live: derived from timeline extent, grows over time.
 */
export interface DurationChangedEvent {
  readonly type: 'duration_changed';
  readonly durationMs: number;
}

// ─── SAP / Event Timeline Events ────────────────────────────────────

/**
 * SAP (Stream Access Point) events received from a CMSF SAP timeline track.
 *
 * Emitted when a CMSF SAP timeline object (eventType "org.ietf.moq.cmsf.sap")
 * is received. Each SAP entry identifies the MOQT location and earliest
 * presentation time of a random access point in the media track.
 *
 * Applications may use this to implement keyframe-accurate seeking,
 * adaptive bitrate switching, and start-of-group synchronization.
 *
 * @see draft-ietf-moq-cmsf-00 §3.6.1 (SAP Type Timeline)
 * @see draft-ietf-moq-msf-00 §8 (Event Timeline track)
 */
export interface SapEventReceivedEvent {
  readonly type: 'sap_event';
  /** MSF-02 §8.1 header bytes; absent when no header was provided. */
  readonly header?: Uint8Array;
  /** Name of the SAP timeline track in the catalog. */
  readonly trackName: string;
  /** The SAP timeline entries parsed from this object. */
  readonly entries: SapTimelineEntry[];
}

/**
 * Generic event timeline object received from an eventtimeline track.
 *
 * Emitted for eventtimeline tracks that are NOT CMSF SAP tracks
 * (i.e., eventType is not "org.ietf.moq.cmsf.sap"). The raw parsed
 * records are provided for application-level handling.
 *
 * @see draft-ietf-moq-msf-00 §8 (Event Timeline track)
 */
export interface EventTimelineReceivedEvent {
  readonly type: 'event_timeline';
  /** MSF-02 §8.1 header bytes; absent when no header was provided. */
  readonly header?: Uint8Array;
  /** Name of the eventtimeline track in the catalog. */
  readonly trackName: string;
  /** EventType URI from the catalog (§5.1.13). */
  readonly eventType: string;
  /** The event records parsed from this object. */
  readonly records: EventTimelineRecord[];
}

/**
 * The same object as {@link EventTimelineReceivedEvent}, with the track's
 * namespace and the object's location. A separate event because the location is
 * a bigint, which JSON.stringify refuses. A listener that throws is reported as
 * an uncaught error and does not keep the event from the others.
 */
export interface EventTimelineObjectEvent extends Omit<EventTimelineReceivedEvent, 'type'> {
  readonly type: 'event_timeline_object';
  /** Ordered namespace fields of the track. */
  readonly namespace: readonly string[];
  /**
   * The object's location. Objects can arrive out of order, and late ones are
   * still reported: compare group, then object, when only the newest matters.
   */
  readonly groupId: bigint;
  readonly objectId: bigint;
}

/**
 * Timed events carried by a LOCMAF event-only track: the `emsg` boxes that
 * rode as genBox elements ahead of one chunk's header, parsed. A version-0
 * emsg's presentation time is a delta from this chunk's
 * `baseMediaDecodeTime`; a version-1 emsg's is absolute.
 *
 * @see draft-einarsson-moq-locmaf-01 §8, §14 (Event-Only Tracks)
 */
export interface LocmafEventReceivedEvent {
  readonly type: 'locmaf_event';
  /** Name of the locmaf track in the catalog. */
  readonly trackName: string;
  readonly groupId: bigint;
  readonly objectId: bigint;
  /** The track's timescale (mdhd), which the chunk's decode time is in. */
  readonly timescale: number;
  /** The chunk's tfdt base media decode time. */
  readonly baseMediaDecodeTime: bigint;
  /** The chunk's emsg boxes, in order. */
  readonly events: readonly EmsgEvent[];
}

// ─── Seek Events ────────────────────────────────────────────────────

/**
 * Seek preparation initiated for the requested content position. Built-in MSE
 * and frame paths prepare owned historical output; the legacy fallback updates
 * subscription filters in place. This event does not prove output readiness.
 * @see draft-ietf-moq-msf-00 §7 (Media Timeline for PTS→location lookup)
 */
export interface SeekingEvent {
  readonly type: 'seeking';
  readonly targetTimeMs: number;
}

/**
 * Built-in MSE/frame seek output established this content position. Native
 * MSE positioning and producing frame/audio timing do not prove paint or literal
 * speaker output. The legacy subscription-update fallback emits this event
 * optimistically after dispatch, before output is proven.
 * @see draft-ietf-moq-msf-01 §7.2 (Media Timeline)
 */
export interface SeekedEvent {
  readonly type: 'seeked';
  readonly actualTimeMs: number;
  readonly groupId: number;
  readonly objectId: number;
}

// ─── Lifecycle Events ────────────────────────────────────────────────

/**
 * Player state changed.
 */
export interface StateChangedEvent {
  readonly type: 'state_changed';
  readonly from: PlayerStateValue;
  readonly to: PlayerStateValue;
}

// ─── Event Map ───────────────────────────────────────────────────────

/**
 * All player events. Keys are event names, values are event data types.
 * Used as the type parameter for TypedEmitter<PlayerEventMap>.
 */
export interface PlayerEventMap {
  selection_changed: SelectionChangedEvent;
  // Session
  session_connecting: SessionConnectingEvent;
  session_established: SessionEstablishedEvent;
  session_goaway: SessionGoawayEvent;
  request_goaway: RequestGoawayEvent;
  session_migrated: SessionMigratedEvent;
  session_closed: SessionClosedEvent;
  session_error: SessionErrorEvent;

  // Errors (structured)
  error: PlayerErrorEvent;

  // Catalog
  catalog_raw: CatalogRawEvent;
  catalog_received: CatalogReceivedEvent;
  catalog_updated: CatalogUpdatedEvent;

  // Subscription
  track_subscribed: TrackSubscribedEvent;
  track_unsubscribed: TrackUnsubscribedEvent;
  track_subscribe_failed: TrackSubscribeFailedEvent;

  // Decoder commands
  decoder_command: DecoderCommandEvent;

  // Object delivery
  media_object: MediaObjectEvent;

  // Playback
  gap_detected: GapDetectedEvent;
  skip_forward: SkipForwardEvent;
  sync_drift: SyncDriftEvent;
  sync_skew: SyncSkewEvent;
  keyframe_waiting: KeyframeWaitingEvent;
  track_ended: TrackEndedEvent;
  partial_group_abandoned: PartialGroupAbandonedEvent;

  // Recovery
  recovery_action: RecoveryActionEvent;

  // Rendering
  first_frame: FirstFrameEvent;
  stall: StallEvent;
  stall_recovered: StallRecoveredEvent;
  gap_jump: GapJumpEvent;
  quality_switching: QualitySwitchingEvent;
  quality_switched: QualitySwitchedEvent;
  quality_switch_failed: QualitySwitchFailedEvent;
  catch_up_changed: CatchUpChangedEvent;

  // Namespace discovery
  namespace_discovered: NamespaceDiscoveredEvent;
  namespace_done: NamespaceDoneEvent;
  namespace_announced: NamespaceAnnouncedEvent;
  namespace_announcement_done: NamespaceAnnouncementDoneEvent;

  // Timeline
  timeline_loaded: TimelineLoadedEvent;
  timeline_updated: TimelineUpdatedEvent;
  duration_changed: DurationChangedEvent;

  // SAP / Event Timeline
  sap_event: SapEventReceivedEvent;
  event_timeline: EventTimelineReceivedEvent;
  event_timeline_object: EventTimelineObjectEvent;
  locmaf_event: LocmafEventReceivedEvent;

  // Seek
  seeking: SeekingEvent;
  seeked: SeekedEvent;

  // Lifecycle
  state_changed: StateChangedEvent;
}

/** Union of all player event types. */
export type PlayerEvent = PlayerEventMap[keyof PlayerEventMap];
