/**
 * Player configuration — connection, playback tuning, extension points.
 *
 * Flat namespace (like HLS.js): `config.targetLatencyMs`, not `config.latency.targetMs`.
 * Type composition for documentation grouping — IDE autocomplete stays flat.
 * Validate at merge time — bad values throw immediately.
 * Sensible defaults — most users pass only `url` + `namespace`.
 *
 * @see draft-ietf-moq-transport-16 §9.2.2.2 (DELIVERY_TIMEOUT)
 * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
 * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup for ABR)
 * @module
 */

import type { MoqtConnection, WebTransportLike, ConnectionAuthorization } from '@openmoq/webtransport';
import type { QlogEvent, MoqtObject, DraftVersion } from '@openmoq/transport';
import type { TrackConstraints, CatalogTrack, CatalogState } from '@openmoq/msf';
import { assertUtf8EncodableIdentity, contextFields, fieldsFromCatalogText } from '@openmoq/msf';
import type { ClockSource, DecoderCommand, RecoveryController } from '@openmoq/playback';
import type { VideoDecoderLike, AudioDecoderLike, VideoRendererLike, AudioOutputLike, MediaSourceLike, CmafAssemblerLike } from './interfaces.js';
import type { PlayerError } from './errors.js';
import type { LogLevel, LoggerLike } from './logger.js';
import { preferredLanguage } from './language-preference.js';

// ─── Known Track Metadata (TTFF optimization) ────────────────────────

/**
 * Pre-known track metadata for TTFF optimization.
 *
 * When provided via `knownTracks`, the player subscribes to media tracks
 * in parallel with the catalog subscription — saving one full RTT.
 * Includes enough metadata to pre-create decoders and pipelines before
 * the catalog arrives.
 *
 * @see draft-ietf-moq-transport-16 §9.5 (MAX_REQUEST_ID — parallel subscriptions)
 * @see draft-ietf-moq-msf-00 §5.1.20 (initData)
 * @see DESIGN-production-readiness.md §2 (TTFF optimization)
 */
export interface KnownTrackConfig {
  /** Track name (must match the catalog track name exactly). */
  readonly name: string;

  /** Codec string (e.g., 'avc1.64001f', 'opus'). */
  readonly codec: string;

  /** Video width in pixels. */
  readonly width?: number;

  /** Video height in pixels. */
  readonly height?: number;

  /** Audio sample rate in Hz. */
  readonly samplerate?: number;

  /** Audio channel count. */
  readonly channels?: number;

  /**
   * Base64-encoded codec-specific initialization data (SPS/PPS, ConfigOBU).
   * Enables eager decoder configuration before the catalog arrives.
   * @see draft-ietf-moq-msf-00 §5.1.20 (initData)
   */
  readonly initData?: string;
}

// ─── Category Interfaces (documentation grouping — type stays flat) ───

export interface PlayerAuthorization extends Omit<ConnectionAuthorization, 'relayUrl'> {
  /** Additional trusted relay origins for GOAWAY migration. Default: original origin only. */
  readonly allowedRelayOrigins?: readonly string[];
}

/** Connection options. */
export interface ConnectionConfig {
  /** WebTransport URL to the relay (e.g., "https://relay.example.com/moq"). */
  readonly url: string;

  /**
   * Externally owned connection — use an existing connected MoqtConnection.
   *
   * When set, the player uses this connection directly without calling connect().
   * The connection must already be connected (session state ESTABLISHED).
   * `createTransport` and `createConnection` are ignored.
   *
   * On destroy(), the player detaches (unsubscribes its own tracks, nulls its
   * callbacks) but does NOT close the connection — the caller owns its lifecycle.
   *
   * Enables shared connections: thumbnails, scoreboards, and other raw
   * subscriptions on the same QUIC connection via connection.subscribeTrack().
   *
   * @see draft-ietf-moq-transport-16 §3 (Session)
   */
  readonly connection?: MoqtConnection;

  /**
   * Track namespace for the broadcast.
   * @see draft-ietf-moq-msf-00 §5.1.10 (Track Namespace)
   */
  /**
   * Track Namespace — the publisher's namespace this player subscribes
   * under (spec §2.4.1: an ordered set of 1-32 byte-string fields).
   *
   * Accepts either form:
   * - `string`: split on `/` into fields.
   *   `"live/broadcast"` → `["live", "broadcast"]` (2 fields).
   * - `readonly string[]`: each entry is one field, used verbatim.
   *   `["cmsf/clear"]` → one 10-byte field with the slash inside.
   *
   * Both forms are spec-compliant; the spec is silent on how a
   * user-facing string maps to fields. Pick the form that matches the
   * publisher you intend to subscribe to.
   */
  readonly namespace: string | readonly string[];

  /**
   * Compatibility override for nonstandard catalog track names.
   * Default: 'catalog', as required by MSF-01 §5.
   */
  readonly catalogTrackName?: string;

  /**
   * MAX_REQUEST_ID for the MOQT session. Default: 100.
   * Must be nonzero for subscriptions to work.
   * @see draft-ietf-moq-transport-16 §9.3.1.3
   */
  readonly maxRequestId?: number;

  /**
   * Connection timeout in milliseconds. Default: 10_000.
   * If the connection isn.t established within this time, load() rejects.
   */
  readonly connectionTimeoutMs?: number;

  /**
   * Accepted for compatibility; has no effect. Default: 3.
   */
  readonly reconnectAttempts?: number;

  /** Accepted for compatibility; has no effect. Default: 1_000. */
  readonly reconnectDelayMs?: number;

  /** Accepted for compatibility; has no effect. Default: 'exponential'. */
  readonly reconnectBackoff?: 'linear' | 'exponential';

  /**
   * CLIENT_SETUP AUTHORITY parameter.
   *
   * Most WebTransport deployments identify the authority in the connection
   * URL and should leave this unset. Sending AUTHORITY in SETUP over
   * WebTransport is a deliberate interop override for tenant-routed relays:
   * a spec-compliant relay MUST close the session with INVALID_AUTHORITY.
   *
   * @see draft-ietf-moq-transport-16 §9.3.1.1
   */
  readonly authority?: string;

  /**
   * Authorization tokens to include in CLIENT_SETUP.
   * Each Uint8Array is a serialized Token structure (Figure 4).
   * @see draft-ietf-moq-transport-16 §9.3.1.5
   */
  readonly authTokens?: Uint8Array[];
  /** Credentials for SETUP and every authorized request, including recovery and reconnects. */
  readonly authorization?: PlayerAuthorization;

  /**
   * MOQT implementation identifier included in CLIENT_SETUP.
   * Default: 'proto-moq'.
   * @see draft-ietf-moq-transport-16 §9.3.1.6
   */
  readonly moqtImplementation?: string;

  /**
   * MOQT draft version for protocol wire format.
   * Default: 16 (default supported draft). Set to 14 for interop with draft-14 servers (moq-rs, etc.).
   *
   * Passed to `new MoqtConnection(draftVersion)` when using `createConnection`.
   * @see draft-ietf-moq-transport-16
   * @see draft-ietf-moq-transport-14
   */
  readonly draftVersion?: DraftVersion;

  /**
   * Pre-known track metadata for TTFF optimization.
   *
   * When set, the player subscribes to media tracks in parallel with the
   * catalog subscription and pre-creates decoders/pipelines — saving one
   * full RTT (~50-100ms). Track names and codecs must match the broadcast.
   *
   * @see draft-ietf-moq-transport-16 §9.5 (MAX_REQUEST_ID — parallel subscriptions)
   * @see DESIGN-production-readiness.md §2 (TTFF optimization)
   */
  readonly knownTracks?: {
    readonly video?: KnownTrackConfig;
    readonly audio?: KnownTrackConfig;
  };

  /**
   * External catalog injection — provide track metadata from any source.
   *
   * When set, the player skips the catalog subscription entirely and uses
   * these tracks directly. Useful when:
   * - The server doesn't support catalog (Red5 catalogs-mode, etc.)
   * - Track metadata comes from an external signaling plane (REST API, SDP)
   * - Testing with known content
   *
   * Accepts the same `CatalogTrack[]` that the MSF parser produces —
   * the player doesn't care where the catalog came from.
   *
   * @see draft-ietf-moq-msf-00 §5 (Catalog)
   */
  readonly catalog?: { readonly tracks: readonly CatalogTrack[] } & Partial<Omit<CatalogState, 'tracks'>>;

  /**
   * How the catalog track is retrieved at tune-in.
   *
   * - `'auto'` (default) — the MSF-01 §5 mandated pattern on EVERY draft:
   *   SUBSCRIBE with a relative Joining FETCH (offset 0), so the latest
   *   independent catalog and its deltas arrive via the fetch and the live
   *   tail via the subscription. On draft 14 the fetch is issued after
   *   SUBSCRIBE_OK (§9.16.2 references an existing subscription there).
   *   Relay refusal degrades through a diagnosed fallback ladder
   *   (standalone-FETCH emulation first, legacy resubscribe last) — but a
   *   catalog that classifies as MSF-01/CMSF-01 is REJECTED when acquired
   *   through a fallback rung (its spec makes the joining fetch
   *   unconditional); accepting such content requires the explicit
   *   `'subscribe'` compatibility option.
   * - `'joining-fetch'` — same retrieval as `'auto'`, stated explicitly.
   * - `'strict'` — standards mode: any fallback off the joining path is a
   *   fatal load error (no emulation, no legacy resubscribe).
   * - `'subscribe'` — the explicitly named COMPATIBILITY escape hatch:
   *   legacy wire behavior (`AbsoluteStart{0,0}` subscription, no fetch),
   *   accepting any catalog profile. Forever reachable.
   *
   * Ignored when {@link catalog} is injected (no catalog subscription exists).
   *
   * @see draft-ietf-moq-msf-01 §5
   * @see draft-ietf-moq-transport-16 §9.16.2, draft-ietf-moq-transport-18 §10.12.2
   */
  readonly catalogBootstrap?: 'auto' | 'joining-fetch' | 'strict' | 'subscribe';
}

/** Playback tuning options. */
export interface PlaybackTuningConfig {
  /**
   * Maximum wait time in milliseconds for a missing group before skip-forward.
   * Default: 500ms.
   * @see draft-ietf-moq-transport-16 §9.2.2.2 (DELIVERY_TIMEOUT)
   */
  readonly gapTimeoutMs?: number;

  /**
   * A/V sync drift threshold in milliseconds before resync.
   * Default: 30ms.
   * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp)
   */
  readonly driftThresholdMs?: number;

  /**
   * Maximum number of objects in the jitter buffer.
   * Default: 500.
   * @see draft-ietf-moq-transport-16 §7 (Priority-based dropping)
   */
  readonly maxBufferDepth?: number;

  /**
   * Object delivery timeout in milliseconds. If omitted, the player sends no
   * DELIVERY_TIMEOUT (drafts 14 and 16) or OBJECT_DELIVERY_TIMEOUT (draft 18 and later).
   * Applies to media subscriptions, including switches, recovery and handover,
   * and to media and event timelines. The player excludes catalog and init
   * subscriptions, FETCH requests and the seek-to-live bridge.
   * A short timeout can cause a relay to reset streams or drop datagrams,
   * losing late media or timeline updates.
   * @see draft-ietf-moq-transport-16 §9.2.2.2 and draft-ietf-moq-transport-18 §10.2.4
   */
  readonly deliveryTimeoutMs?: number;

  /**
   * Subgroup delivery timeout in milliseconds. Set a positive safe integer
   * or validation throws RangeError. The player requests SUBGROUP_DELIVERY_TIMEOUT
   * on draft 18 and later. If omitted or on earlier drafts, it sends no such parameter.
   * Applies to media subscriptions, including switches, recovery and handover,
   * and to media and event timelines. The player excludes catalog and init
   * subscriptions, FETCH requests and the seek-to-live bridge.
   * A short timeout can cause a relay to reset streams or drop datagrams,
   * losing late media or timeline updates.
   * @see draft-ietf-moq-transport-18 §8 and §10.2.3
   */
  readonly subgroupDeliveryTimeoutMs?: number;

  /**
   * Subscriber priority for media subscriptions. Range 0-255, lower = higher priority.
   * Default: omitted (publisher uses 128).
   * Down-switch targets and their history use one step more urgent than the outgoing
   * priority, only when still less urgent than audio; otherwise they tie.
   * No outgoing or post-adoption update is sent. Consecutive down-switches
   * tie once the audio boundary is reached; an up-switch restores this value.
   * @see draft-ietf-moq-transport-16 §9.2.2.3 (SUBSCRIBER_PRIORITY)
   */
  readonly subscriberPriority?: number;

  /**
   * Subscriber priority for audio subscriptions (0 = highest, 255 = lowest).
   * Default: two steps more urgent than `subscriberPriority`, clamped at 0
   * (126 when unset, against the publisher default of 128 for video). This
   * expresses a scheduling preference, not a delivery guarantee; priority 0 ties.
   * @see draft-ietf-moq-transport-16 §9.2.2.3 (SUBSCRIBER_PRIORITY)
   */
  readonly audioSubscriberPriority?: number;

  /**
   * Subscriber priority for the catalog subscription and its Joining FETCH
   * (0 = highest, 255 = lowest). Default: one step more urgent than both
   * `subscriberPriority` and `audioSubscriberPriority`, clamped at 0 (125 when
   * both are unset). The catalog is small, and selection, switching and
   * recovery wait on it, so it should not queue behind media on a congested
   * link. Not applied in `catalogBootstrap: 'subscribe'` mode, which keeps its
   * wire options unchanged, or to standalone catalog FETCHes.
   * @see draft-ietf-moq-transport-16 §9.2.2.3 (SUBSCRIBER_PRIORITY)
   */
  readonly catalogSubscriberPriority?: number;

  /**
   * Group ordering: 'ascending' (0x1) or 'descending' (0x2).
   * Default: omitted (publisher's preference from the Track is used).
   * @see draft-ietf-moq-transport-16 §9.2.2.4 (GROUP_ORDER)
   */
  readonly groupOrder?: 'ascending' | 'descending';

  /**
   * Subscription filter for media track subscriptions.
   * Live tracks default to NextGroupStart and finite tracks to AbsoluteStart
   * at group 0, object 0. Warm starts and continuing live handovers use
   * LargestObject by default. A video switch can choose its own start group.
   * Recovery resubscriptions use the live or finite default.
   * @see draft-ietf-moq-transport-16 §5.1.2 (Subscription Filters)
   * @see draft-ietf-moq-transport-16 §9.2.2.5 (SUBSCRIPTION_FILTER parameter)
   */
  readonly subscriptionFilter?: {
    readonly type: 'NextGroupStart' | 'LargestObject' | 'LatestObject' | 'AbsoluteStart' | 'AbsoluteRange';
    readonly startGroup?: number;
    readonly startObject?: number;
    readonly endGroup?: number;
  };

  /**
   * Warm-start the current group at initial tune-in instead of waiting for
   * the next group boundary. Drafts 14/16/18 pair a Largest Object SUBSCRIBE
   * with a relative Joining FETCH (Joining Start 0, draft-16 §9.16.2 /
   * draft-18 §10.12.2). Its saved Largest Location makes the two ranges
   * contiguous and non-overlapping. Draft 22 uses a Next Object SUBSCRIBE
   * with an initial fill for the current group (§3.4 / §3.5).
   *
   * Scope: initial tune-in only (never ABR switches), live LOC, CMAF and
   * LOCMAF tracks. Non-live tracks already start from group 0. The saved
   * Largest Location bounds a contiguous prefix; live tail processing waits
   * for that prefix, including asynchronous object transforms. The sequencing
   * gate has a 100-data-object / 4 MiB budget and a one-second readiness deadline,
   * plus one zero-byte EndOfTrack marker independent of the data budget.
   * Expiry fences late transforms; their resources remain owned until settlement.
   * A refused, incomplete or expired prefix falls back to a later live group
   * start; terminal completion markers retain their separate control path.
   * These bounds and fallback behavior are player policy, not wire rules.
   *
   * Default: off. Incompatible with an explicit `subscriptionFilter` other
   * than `'LargestObject'` — draft-16 §9.16.2 closes the session when a
   * Joining Fetch references a subscription with any other filter.
   */
  readonly warmStartCurrentGroup?: boolean;
}

/** Latency and catch-up options. */
export interface LatencyConfig {
  /** Live LOC buffered-ahead threshold in ms. Default: 3000; 0 disables.
   * After 1 s above it, jump toward received media with 500 ms headroom, at most
   * once per 5 s. Flushes queued A/V. Never applies to seeks, VOD or caller ranges.
   * Also caps cumulative late-audio slips until latency is repaid; 0 permits no slip. */
  readonly liveJumpThresholdMs?: number;
  /**
   * Target end-to-end latency in milliseconds.
   * Uses the configured/catalog target when output latency is available; media elements use buffer ahead.
   * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
   */
  readonly targetLatencyMs?: number;

  /**
   * Maximum playback rate for catch-up (e.g., 1.05 = 5% faster).
   * Default: 1.0 (catch-up disabled).
   * Must be >= 1.0. Live ordinary playback only, through an output that changes
   * audio and video together. Media elements preserve pitch. LOC requires the
   * renderer rate hook and timed audio output; WebAudio raises pitch (about
   * 0.85 semitone at 1.05x). Queued audio and video are retimed together.
   */
  readonly maxCatchUpRate?: number;

  /**
   * Excess-buffer threshold in ms before catch-up activates. Default: 500.
   * Uses the least buffer ahead over 2 seconds, less catalog buffers min/target (500 ms if absent).
   */
  readonly catchUpThresholdMs?: number;

  /**
   * Threshold in ms for considering a frame "late" for drop decisions.
   * Default: 100ms.
   * Frames arriving later than this behind their render time may be dropped.
   */
  readonly lateFrameThresholdMs?: number;

  /**
   * Maximum A/V drift in milliseconds before corrective action.
   * Default: 500ms.
   */
  readonly maxDriftMs?: number;

  /**
   * Excess-buffer threshold for deactivating catch-up (hysteresis).
   * Catch-up stops when standing buffer minus the jitter floor falls to this value.
   * Default: 50ms.
   * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
   */
  readonly catchUpRecoveryMs?: number;
}

/** Quality / ABR options. */
export interface QualityConfig {
  /**
   * Enable automatic quality selection from altGroup alternatives.
   * Default: true.
   * When false, the player stays at the initially selected level.
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  readonly autoQuality?: boolean;

  /**
   * Initial quality level selection.
   * - `'auto'`: highest quality matching constraints (default)
   * - `'lowest'`: start at lowest bitrate (conservative)
   * - number: index into sorted alternatives (0 = highest bitrate)
   */
  readonly startLevel?: number | 'lowest' | 'auto';

  /**
   * Cap video quality to a maximum resolution.
   * Tracks exceeding this resolution are excluded from selection.
   * Useful for mobile devices or bandwidth-constrained environments.
   */
  readonly capLevelToResolution?: { readonly width: number; readonly height: number };

  /**
   * Minimum time in ms between quality switches. Default: 5_000.
   * Prevents oscillation in unstable network conditions.
   */
  readonly qualitySwitchCooldownMs?: number;


  /**
   * Constraints for initial video track selection from altGroup.
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  readonly videoConstraints?: TrackConstraints;

  /**
   * Video alternate group to select at tune-in. Omitted: first video group.
   * Quality selection and ABR stay within this group. Selecting another group
   * requires a new player; groups need not share a media timeline or Group IDs.
   * Cannot be combined with the catalog-free knownTracks fast path.
   * @see draft-ietf-moq-msf-01 §4.2, §5.2.12
   */
  readonly videoAltGroup?: number;

  /**
   * Constraints for initial audio track selection from altGroup.
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  readonly audioConstraints?: TrackConstraints;

  /**
   * Ordered basic language ranges for automatic audio choice within the chosen
   * scope. Exact tags precede regional variants; unmatched preferences retain
   * the scope-local default. Explicit track pins and audioConstraints still
   * apply. Omitted: catalog order, unchanged.
   */
  readonly audioLanguages?: readonly string[];

  /**
   * An explicit presentation choice, resolved against the catalog.
   *
   * Every field omitted means "apply the documented default", so this changes
   * nothing until something is named. A selector that cannot be satisfied is
   * reported, never substituted: a caller who names a render group, an
   * alternate group or a track gets that or an error.
   *
   * @see draft-ietf-moq-msf-01 §4.2, §5.2.12 (alternate groups)
   * @see draft-ietf-moq-msf-01 §5.6.15 (render groups)
   */
  readonly selection?: SelectionConfig;

  /** Never select a video track, regardless of catalog contents. Default: false. */
  readonly disableVideo?: boolean;
  /** Never select an audio track, regardless of catalog contents. Default: false. */
  readonly disableAudio?: boolean;
}

/**
 * A track as a CONFIG author names it.
 *
 * `namespace` omitted means the namespace the catalog was retrieved under,
 * which msf-01 §5.2.2 makes the inherited namespace of any track declaring
 * none. A string is catalog TEXT, canonicalized by this library's
 * split-on-slash convention; an array is the wire tuple, used verbatim — the
 * only way to name a track whose single namespace field contains a slash.
 *
 * @see draft-ietf-moq-transport-22 §2.4.1 (namespace is an ordered field set)
 */
export interface TrackRefConfig {
  readonly name: string;
  readonly namespace?: string | readonly string[];
}

/**
 * An explicit presentation choice.
 *
 * `renderGroup: null` names the tracks that declare no render group, so "no
 * render group" is a choice rather than a missing field.
 */
export interface SelectionConfig {
  readonly renderGroup?: number | null;
  readonly videoAltGroup?: number;
  readonly videoTrack?: TrackRefConfig;
  readonly audioAltGroup?: number;
  readonly audioTrack?: TrackRefConfig;
}

/** Recovery options. */
export interface RecoveryConfig {
  /**
   * Number of consecutive gaps within the escalation window that triggers
   * quality reduction. Default: 5.
   */
  readonly maxConsecutiveGaps?: number;

  /**
   * Maximum decode errors before terminating playback. Default: 10.
   */
  readonly maxDecodeErrors?: number;

  /**
   * @deprecated No longer used — gap escalation is now event-driven
   * (consecutive count) rather than time-windowed. Kept for backward compat.
   */
  readonly gapEscalationWindowMs?: number;

  /**
   * CMAF bootstrap deadline: once CMAF media objects are arriving, an init
   * segment must materialize (inline initData, initTrack delivery, or an
   * in-band ftyp+moov object) — and after MSE initialization, a first frame
   * must render — within this window, or playback fails with a specific
   * fatal error instead of a silent black player.
   * Default: 10_000. Set 0 to disable both bootstrap deadlines.
   */
  readonly cmafBootstrapTimeoutMs?: number;

  /**
   * CMAF first-frame bootstrap deadline EXTENSION ceiling.
   *
   * The `cmaf_first_frame` deadline (`cmafBootstrapTimeoutMs`) is renewed
   * each time a video segment is appended, as long as media keeps arriving —
   * a fixed 10s deadline from `cmaf_init` alone misfires on longer-RTT paths
   * (e.g. long-haul QUIC handshakes) where legitimate startup buffering can
   * take longer than 10s even though delivery is healthy the whole time.
   * This caps the total renewal window measured from `cmaf_init`: once
   * elapsed time since init exceeds this value, renewal stops and the next
   * `cmafBootstrapTimeoutMs` deadline is allowed to fire — so a genuinely
   * broken decode path (segments arriving, appendBuffer succeeding, but the
   * browser never painting a frame) still surfaces as fatal instead of
   * buffering forever.
   * Default: 60_000. Only meaningful when `cmafBootstrapTimeoutMs` > 0.
   */
  readonly cmafFirstFrameMaxWaitMs?: number;

  /**
   * Consumption path for LOCMAF tracks (draft-einarsson-moq-locmaf-01 §16).
   * `'mse'` (default) reconstructs every Object into a canonical CMAF chunk
   * and plays it through MSE like a cmaf track. `'frame'` slices every Object
   * into its coded samples and feeds them to the LOC WebCodecs pipeline
   * (`createVideoDecoder` / `createAudioDecoder`), with the codec configuration
   * read from the track's CMAF Header. The frame path cannot decrypt: a
   * protected (CENC) LOCMAF track is dropped with a warning there, while the
   * MSE path hands the reconstructed senc/saiz/saio to the browser for EME.
   * Default: 'mse'.
   */
  readonly locmafDecoding?: 'mse' | 'frame';

  /**
   * Opt into publisher discovery and bound a refused media restart's announcement wait (ms).
   * A relay announcement permits one DOES_NOT_EXIST retry despite Retry Interval 0:
   * publisher presence changed. Positive Retry Interval minima still apply.
   * A refused watch disables discovery for that session. Publishers announcing
   * only through PUBLISH give no recovery signal. On d14, discovery also forwards
   * PUBLISH; tracks the application did not request are refused with UNINTERESTED.
   * Opens one extra SUBSCRIBE_NAMESPACE per session; applications' overlapping
   * namespace subscriptions can receive PREFIX_OVERLAP. Relay re-announcements
   * can immediately replace silent media subscriptions. Default: 0 (disabled).
   * Also bounds the initial catalog announcement wait; positive Retry Intervals remain retryable.
   */
  readonly publisherWaitMs?: number;

  /**
   * Media-liveness starvation threshold: while PLAYING, a track with no
   * object arrivals for this long triggers the restart ladder.
   * The gap detector handles gaps BETWEEN arrivals; this handles NO
   * arrivals (transport stream death, relay restart).
   * Default: 10_000. Set 0 to disable timer-driven starvation detection.
   */
  readonly livenessTimeoutMs?: number;

  /**
   * Shortened liveness fuse after a data-stream reset on a delivering
   * track: a healthy track re-stamps via its successor stream within this
   * window; a dead one starves fast instead of waiting the full timeout.
   * Default: 2_000.
   */
  readonly livenessResetProbeMs?: number;

  /**
   * Maximum delivery-restart attempts per starvation incident before
   * escalating to a fatal MEDIA_STARVED error. Default: 3.
   * Also bounds catalog feed recoveries with a counter separate from media tracks,
   * even when livenessTimeoutMs is 0. Catalog exhaustion emits a degraded error
   * and retains the catalog; it does not emit MEDIA_STARVED.
   */
  readonly livenessMaxRestarts?: number;

  /**
   * Base backoff before restart attempt N≥2 (doubles per attempt).
   * Default: 1_000.
   */
  readonly livenessRestartBackoffMs?: number;

  /**
   * Uninterrupted healthy delivery for this long resets the restart
   * budget. Default: 30_000.
   * The separate catalog recovery budget resets after this much live uptime
   * from adoption to PUBLISH_DONE receipt, excluding preparation and drain time,
   * even when livenessTimeoutMs is 0. Exhaustion retains the catalog with a
   * degraded error rather than MEDIA_STARVED.
   */
  readonly livenessHealthyResetMs?: number;
}

/** Audio options. */
export interface AudioSpecificConfig {
  /**
   * How far ahead (in ms) to schedule audio samples. Default: 200.
   * Higher values improve smoothness, lower values reduce latency.
   */
  readonly audioScheduleAheadMs?: number;
}

/** Clock injection. */
export interface ClockConfig {
  /**
   * Injectable clock source for playback timing.
   * Must return monotonic microseconds in the same domain as the renderer.
   * Default: performance.now() * 1000.
   * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp uses microseconds)
   */
  readonly clock?: ClockSource;
}

/** Factory functions for swappable layers. */
export interface FactoryConfig {
  /**
   * Factory to create a WebTransport connection from a URL.
   *
   * The player calls this with the constructed connect URL (base URL + namespace).
   * The factory returns a ready `WebTransportLike` which is passed to `connection.connect()`.
   *
   * This cleanly separates transport creation (browser concern) from protocol logic.
   * Browser usage: `createTransport: createWebTransport({ certHash })` from @openmoq/browser.
   */
  readonly createTransport?: (url: string) => Promise<WebTransportLike>;

  /** Factory for the network connection. */
  readonly createConnection?: () => MoqtConnection;

  /** Factory for the video decoder backend. */
  readonly createVideoDecoder?: () => VideoDecoderLike;

  /** Factory for the audio decoder backend. */
  readonly createAudioDecoder?: () => AudioDecoderLike;

  /** Factory for the video renderer. */
  readonly createRenderer?: () => VideoRendererLike;

  /** Factory for the audio output. */
  readonly createAudioOutput?: () => AudioOutputLike;

  /**
   * Return fresh videoDecoder/renderer and/or audioDecoder/audioOutput pairs
   * for the requested roles. Keep them inactive until onAdopt; the engine
   * owns their destruction. Neither preparation nor onRetire may destroy or
   * reset the current graph. Return a plain record with own data properties;
   * allocations not returned remain the factory's responsibility.
   */
  readonly createFrameOutput?: (context: Readonly<FrameOutputContext>) => FrameOutput;

  /**
   * Factory for the MseMediaSource (CMAF/MSE fallback).
   * When provided, CMAF-packaged tracks are routed directly to the
   * MseMediaSource instead of through the PlaybackPipeline.
   * @see draft-ietf-moq-cmsf-00 §3 (CMAF Packaging)
   */
  readonly createMediaSource?: () => MediaSourceLike;

  /**
   * Factory for the CMAF segment assembler.
   * Pairs moof+mdat objects, patches tfdt to zero-based timestamps.
   * Required when using CMAF packaging with MSE.
   * @see draft-ietf-moq-cmsf-00 §3.3 (Object Packaging)
   */
  readonly createCmafAssembler?: (options: {
    onSegment: (mediaType: 'video' | 'audio', segment: Uint8Array, trackName: string, groupId: bigint, inputs?: readonly (object | undefined)[], sourceKey?: string) => void;
    onDiscard?: (input: object, reason: import('./interfaces.js').CmafAssemblyDiscardReason) => void;
    onDiscontinuity?: (mediaType: 'video' | 'audio', trackName: string, sourceKey?: string) => void;
  }) => CmafAssemblerLike;

  /**
   * Factory for the recovery controller.
   * If not provided, DefaultRecoveryController is used with config values.
   * @see draft-ietf-moq-transport-16 §13.4.3 (TOO_FAR_BEHIND)
   */
  readonly createRecoveryController?: (clock: ClockSource) => RecoveryController;
}

/** Transform/interception insertion points. */
export interface TransformConfig {
  /**
   * Object transform: runs on every MoqtObject before pipeline processing.
   * Return null to drop the object. May be async (e.g., crypto.subtle.decrypt()).
   * @see draft-jennings-moq-secure-objects-03 (Secure Objects)
   */
  readonly objectTransform?: (obj: MoqtObject) => MoqtObject | null | Promise<MoqtObject | null>;

  /**
   * Custom extension parser for non-LOC packaging formats.
   *
   * When set, called instead of parseLocHeaders() for LOC-packaged tracks.
   * The default parser accepts both draft-ietf-moq-loc-01 and -04 property
   * sets; see LocHeaders.version.
   * Return LocHeaders with whatever fields could be extracted.
   * Default: undefined (uses the LOC-01/LOC-04 property parser).
   *
   * Use case: relays that use non-standard extension encoding (e.g., absolute
   * type IDs instead of delta-encoded KVPs per MoQT §1.4.2).
   *
   * @see draft-ietf-moq-loc-01 §2.3 (LOC Header Extensions)
   * @see draft-ietf-moq-transport-16 §1.4.2 (KVP encoding)
   */
  readonly extensionParser?: (extensions: Uint8Array | undefined) => import('@openmoq/loc').LocHeaders;

  /**
   * Command transform: runs on every DecoderCommand before browser adapter execution.
   * Return null to suppress the command.
   */
  readonly commandTransform?: (cmd: DecoderCommand) => DecoderCommand | null;

  /**
   * Error filter: runs on every PlayerError before emission.
   * Return null to suppress.
   */
  readonly errorFilter?: (error: PlayerError) => PlayerError | null;
}

/** Debug and tracing options. */
export interface DebugConfig {
  /**
   * qlog event callback.
   * @see draft-pardue-moq-qlog-moq-events-06
   */
  readonly onQlogEvent?: (event: QlogEvent) => void;

  /**
   * Log verbosity level. Default: 'none'.
   * @see DESIGN-production-readiness.md §6
   */
  readonly logLevel?: LogLevel;

  /**
   * Custom logger backend.
   * @see DESIGN-production-readiness.md §6
   */
  readonly logger?: LoggerLike;
}

// ─── MoqtPlayerConfig ─────────────────────────────────────────────────────

/**
 * Full player configuration.
 *
 * Type intersection of category interfaces — flat namespace for IDE autocomplete.
 * Only `url` and `namespace` are required. Everything else has defaults.
 */
export interface MoqtPlayerConfig extends
  ConnectionConfig,
  PlaybackTuningConfig,
  LatencyConfig,
  QualityConfig,
  RecoveryConfig,
  AudioSpecificConfig,
  ClockConfig,
  FactoryConfig,
  TransformConfig,
  DebugConfig {}

// ─── Defaults ────────────────────────────────────────────────────────

/** @deprecated Use DEFAULT_PLAYER_CONFIG.gapTimeoutMs instead. */
export const DEFAULT_GAP_TIMEOUT_MS = 500;

/** @deprecated Use DEFAULT_PLAYER_CONFIG.driftThresholdMs instead. */
export const DEFAULT_DRIFT_THRESHOLD_MS = 30;

/**
 * @deprecated Use DEFAULT_PLAYER_CONFIG.maxBufferDepth instead.
 *
 * Default max jitter buffer depth: 500 objects.
 */
export const DEFAULT_MAX_BUFFER_DEPTH = 500;

/** @deprecated Use DEFAULT_PLAYER_CONFIG.deliveryTimeoutMs instead. */
export const DEFAULT_DELIVERY_TIMEOUT_MS = 500;

/**
 * @deprecated Use DEFAULT_PLAYER_CONFIG.maxRequestId instead.
 * @see draft-ietf-moq-transport-16 §9.3.1.3
 */
export const DEFAULT_MAX_REQUEST_ID = 10_000;

/**
 * Default values for all player configuration options.
 *
 * Spread over user config: `{ ...DEFAULT_PLAYER_CONFIG, ...userConfig }`.
 * All numeric fields validated by `validateConfig()`.
 */
export const DEFAULT_PLAYER_CONFIG = {
  // Connection
  maxRequestId: 10_000,
  connectionTimeoutMs: 10_000,
  reconnectAttempts: 3,
  reconnectDelayMs: 1_000,
  reconnectBackoff: 'exponential' as const,
  moqtImplementation: 'proto-moq',
  catalogTrackName: 'catalog',

  // Playback tuning
  gapTimeoutMs: 500,
  driftThresholdMs: 200,
  maxBufferDepth: 500,

  liveJumpThresholdMs: 3000,
  // Latency / catch-up
  maxCatchUpRate: 1.0,
  catchUpThresholdMs: 500,
  catchUpRecoveryMs: 50,
  lateFrameThresholdMs: 100,
  maxDriftMs: 500,

  // Quality / ABR
  autoQuality: true,
  startLevel: 'auto' as const,
  qualitySwitchCooldownMs: 5_000,

  // Recovery
  maxConsecutiveGaps: 5,
  maxDecodeErrors: 10,
  gapEscalationWindowMs: 10_000,

  // CMAF bootstrap (0 disables)
  cmafBootstrapTimeoutMs: 10_000,
  cmafFirstFrameMaxWaitMs: 60_000,

  // Media liveness (0 disables)
  publisherWaitMs: 0,
  livenessTimeoutMs: 10_000,
  livenessResetProbeMs: 2_000,
  livenessMaxRestarts: 3,
  livenessRestartBackoffMs: 1_000,
  livenessHealthyResetMs: 30_000,

  // Audio
  audioScheduleAheadMs: 200,

  // Debug
  logLevel: 'none' as LogLevel,
} as const;

// ─── Validation ──────────────────────────────────────────────────────

/**
 * Validate `selection`, before anything is requested.
 *
 * Two rules, both about refusing rather than guessing. A selector that
 * contradicts an ENABLED shorthand is an error, because a caller who wrote
 * both meant something; and a selector the catalog-free `knownTracks` path
 * cannot express is an error, because that path subscribes without a catalog
 * and has nothing to resolve a render group or an identity against. A
 * selector for media that is DISABLED is ignored, which is the reviewed
 * ignored-selector rule — disabling is the stronger statement.
 */
function validateSelection(config: MoqtPlayerConfig): void {
  const selection = config.selection;
  if (selection === undefined) return;
  if (typeof selection !== 'object' || selection === null) {
    throw new TypeError('selection must be an object');
  }
  if (selection.renderGroup !== undefined && selection.renderGroup !== null
    && !Number.isSafeInteger(selection.renderGroup)) {
    throw new RangeError('selection.renderGroup must be a safe integer or null');
  }
  for (const field of ['videoAltGroup', 'audioAltGroup'] as const) {
    const value = selection[field];
    if (value !== undefined && !Number.isSafeInteger(value)) {
      throw new RangeError(`selection.${field} must be a safe integer`);
    }
  }
  for (const [field, disabled] of [
    ['videoTrack', config.disableVideo], ['audioTrack', config.disableAudio],
  ] as const) {
    const track = selection[field];
    if (track === undefined || disabled) continue;
    if (typeof track !== 'object' || track === null || typeof track.name !== 'string') {
      throw new TypeError(`selection.${field} must be a track reference with a name`);
    }
    // The same byte contract the catalog package enforces, through its own
    // validator rather than a second scanner here.
    assertUtf8EncodableIdentity(contextFields(track.namespace), track.name);
  }
  // A contradiction between the shorthand and the selector is refused, not
  // resolved by precedence. Only when video is actually enabled: with video
  // disabled neither selector means anything.
  if (!config.disableVideo && config.videoAltGroup !== undefined
    && selection.videoAltGroup !== undefined
    && config.videoAltGroup !== selection.videoAltGroup) {
    throw new TypeError(
      `videoAltGroup ${config.videoAltGroup} contradicts selection.videoAltGroup `
      + `${selection.videoAltGroup}; specify one`,
    );
  }
  if (!config.knownTracks || config.catalog) return;
  // The catalog-free fast path cannot express any of these.
  const unsupported = ([
    ['renderGroup', selection.renderGroup !== undefined && !(config.disableVideo && config.disableAudio)],
    ['videoAltGroup', selection.videoAltGroup !== undefined && !config.disableVideo],
    ['videoTrack', selection.videoTrack !== undefined && !config.disableVideo],
    ['audioAltGroup', selection.audioAltGroup !== undefined && !config.disableAudio],
    ['audioTrack', selection.audioTrack !== undefined && !config.disableAudio],
  ] as const).filter(([, present]) => present).map(([field]) => field);
  if (unsupported.length > 0) {
    throw new TypeError(
      `selection.${unsupported.join(', selection.')} cannot be combined with knownTracks: `
      + 'that path subscribes without a catalog and has nothing to resolve the selection against. '
      + 'Supply a catalog, or drop the selection.',
    );
  }
}

/** Full Track Name payload bound: drafts 16/18 §2.4.1; draft 22 §8.7. */
const MAX_FULL_TRACK_NAME_BYTES = 4096;

/**
 * Refuse a catalog Full Track Name that could never be subscribed, before
 * connecting rather than inside the first SUBSCRIBE. Lengths are UTF-8
 * bytes, the form they take on the wire. An empty name is valid.
 */
function assertCatalogFullTrackNameFits(config: MoqtPlayerConfig): void {
  const ns = config.namespace;
  const fields = typeof ns === 'string' ? fieldsFromCatalogText(ns)
    : Array.isArray(ns) && ns.every(field => typeof field === 'string') ? ns : undefined;
  if (fields === undefined) return;
  const enc = new TextEncoder();
  const name = config.catalogTrackName ?? 'catalog';
  const total = fields.reduce((sum, field) => sum + enc.encode(field).length, 0) + enc.encode(name).length;
  if (total > MAX_FULL_TRACK_NAME_BYTES) {
    throw new RangeError(
      `catalog Full Track Name is ${total} bytes (namespace + catalogTrackName); `
      + `the maximum is ${MAX_FULL_TRACK_NAME_BYTES} bytes`,
    );
  }
}

/** Validate configuration before opening a connection. */
export function validateConfig(config: MoqtPlayerConfig): void {
  if (config.catalogTrackName !== undefined) {
    if (typeof config.catalogTrackName !== 'string') throw new TypeError('catalogTrackName must be a string');
    assertUtf8EncodableIdentity(undefined, config.catalogTrackName);
  }
  assertCatalogFullTrackNameFits(config);
  if (config.videoAltGroup !== undefined) {
    if (!Number.isSafeInteger(config.videoAltGroup)) {
      throw new RangeError('videoAltGroup must be a safe integer');
    }
    if (config.knownTracks && !config.catalog && !config.disableVideo) {
      throw new TypeError('videoAltGroup cannot be combined with knownTracks; select from the catalog');
    }
  }
  validateSelection(config);
  if (config.audioLanguages !== undefined && !config.disableAudio) {
    if (!Array.isArray(config.audioLanguages) || !config.audioLanguages.every(range => typeof range === 'string')) {
      throw new TypeError('audioLanguages must be an ordered array of basic language ranges');
    }
    preferredLanguage([], config.audioLanguages);
  }
  if (config.authorization !== undefined && (!config.authorization || typeof config.authorization.getTokens !== 'function')) {
    throw new TypeError('Invalid authorization configuration');
  }
  if (config.authorization && config.authTokens !== undefined) {
    throw new TypeError('Specify authorization or authTokens, not both');
  }
  if (config.authorization && config.connection) {
    throw new TypeError('Configure authorization when connecting an externally owned connection, not on its player');
  }
  if (config.audioSubscriberPriority !== undefined && (!Number.isInteger(config.audioSubscriberPriority)
      || config.audioSubscriberPriority < 0 || config.audioSubscriberPriority > 255)) {
    throw new RangeError(`audioSubscriberPriority must be 0–255, got ${config.audioSubscriberPriority}`);
  }
  if (config.catalogSubscriberPriority !== undefined && (!Number.isInteger(config.catalogSubscriberPriority)
      || config.catalogSubscriberPriority < 0 || config.catalogSubscriberPriority > 255)) {
    throw new RangeError(`catalogSubscriberPriority must be 0–255, got ${config.catalogSubscriberPriority}`);
  }
  // subscriberPriority: 0–255 (§9.2.2.3)
  if (config.subscriberPriority !== undefined) {
    if (!Number.isInteger(config.subscriberPriority) || config.subscriberPriority < 0 || config.subscriberPriority > 255) {
      throw new RangeError(`subscriberPriority must be 0–255, got ${config.subscriberPriority}`);
    }
  }

  // maxCatchUpRate >= 1.0
  if (config.maxCatchUpRate !== undefined && config.maxCatchUpRate < 1.0) {
    throw new RangeError(`maxCatchUpRate must be >= 1.0, got ${config.maxCatchUpRate}`);
  }

  // reconnectAttempts >= 0
  if (config.reconnectAttempts !== undefined && (config.reconnectAttempts < 0 || !Number.isInteger(config.reconnectAttempts))) {
    throw new RangeError(`reconnectAttempts must be a non-negative integer, got ${config.reconnectAttempts}`);
  }

  if (config.liveJumpThresholdMs !== undefined && (!Number.isFinite(config.liveJumpThresholdMs) || config.liveJumpThresholdMs < 0)) {
    throw new RangeError('liveJumpThresholdMs must be finite and nonnegative');
  }
  // All *Ms timeouts > 0
  const msFields: Array<[string, number | undefined]> = [
    ['connectionTimeoutMs', config.connectionTimeoutMs],
    ['reconnectDelayMs', config.reconnectDelayMs],
    ['gapTimeoutMs', config.gapTimeoutMs],
    ['driftThresholdMs', config.driftThresholdMs],
    ['catchUpThresholdMs', config.catchUpThresholdMs],
    ['catchUpRecoveryMs', config.catchUpRecoveryMs],
    ['lateFrameThresholdMs', config.lateFrameThresholdMs],
    ['maxDriftMs', config.maxDriftMs],
    ['qualitySwitchCooldownMs', config.qualitySwitchCooldownMs],
    ['gapEscalationWindowMs', config.gapEscalationWindowMs],
    ['audioScheduleAheadMs', config.audioScheduleAheadMs],
    ['livenessResetProbeMs', config.livenessResetProbeMs],
    ['livenessRestartBackoffMs', config.livenessRestartBackoffMs],
    ['livenessHealthyResetMs', config.livenessHealthyResetMs],
  ];

  for (const [name, value] of msFields) {
    if (value !== undefined && value <= 0) {
      throw new RangeError(`${name} must be > 0, got ${value}`);
    }
  }

  if (config.publisherWaitMs !== undefined && (!Number.isFinite(config.publisherWaitMs) || config.publisherWaitMs < 0)) {
    throw new RangeError('publisherWaitMs must be finite and >= 0 (0 disables)');
  }

  // livenessTimeoutMs: >= 0 (0 disables the liveness monitor)
  if (config.livenessTimeoutMs !== undefined && config.livenessTimeoutMs < 0) {
    throw new RangeError(`livenessTimeoutMs must be >= 0 (0 disables), got ${config.livenessTimeoutMs}`);
  }

  // cmafBootstrapTimeoutMs: >= 0 (0 disables the bootstrap deadlines)
  if (config.cmafBootstrapTimeoutMs !== undefined && config.cmafBootstrapTimeoutMs < 0) {
    throw new RangeError(`cmafBootstrapTimeoutMs must be >= 0 (0 disables), got ${config.cmafBootstrapTimeoutMs}`);
  }

  // cmafFirstFrameMaxWaitMs: > 0 (it bounds renewal, not a disable switch)
  if (config.cmafFirstFrameMaxWaitMs !== undefined
      && (!Number.isFinite(config.cmafFirstFrameMaxWaitMs) || config.cmafFirstFrameMaxWaitMs <= 0)) {
    throw new RangeError(`cmafFirstFrameMaxWaitMs must be finite and > 0, got ${config.cmafFirstFrameMaxWaitMs}`);
  }

  if (config.authority !== undefined && config.authority.trim().length === 0) {
    throw new RangeError('authority must be non-empty when set');
  }

  // warmStartCurrentGroup requires the Largest Object filter: draft-16
  // §9.16.2 makes a Joining Fetch on any other filter a session-fatal
  // PROTOCOL_VIOLATION, so reject the combination at load time.
  // 'LatestObject' is the deprecated compatibility alias for 'LargestObject'
  // (same wire filter type 0x2) and is accepted.
  if (config.warmStartCurrentGroup
      && config.subscriptionFilter !== undefined
      && config.subscriptionFilter.type !== 'LargestObject'
      && config.subscriptionFilter.type !== 'LatestObject') {
    throw new RangeError(
      `warmStartCurrentGroup requires the LargestObject subscription filter (§9.16.2), got ${config.subscriptionFilter.type}`,
    );
  }

  if (config.locmafDecoding !== undefined && !['mse', 'frame'].includes(config.locmafDecoding)) {
    throw new RangeError(`locmafDecoding must be 'mse' | 'frame', got ${String(config.locmafDecoding)}`);
  }

  if (config.catalogBootstrap !== undefined
      && !['auto', 'joining-fetch', 'strict', 'subscribe'].includes(config.catalogBootstrap)) {
    throw new RangeError(
      `catalogBootstrap must be 'auto' | 'joining-fetch' | 'strict' | 'subscribe', got ${String(config.catalogBootstrap)}`,
    );
  }

  // livenessMaxRestarts: positive integer
  if (config.livenessMaxRestarts !== undefined
      && (config.livenessMaxRestarts <= 0 || !Number.isInteger(config.livenessMaxRestarts))) {
    throw new RangeError(`livenessMaxRestarts must be a positive integer, got ${config.livenessMaxRestarts}`);
  }

  // deliveryTimeoutMs: > 0 if set
  if (config.deliveryTimeoutMs !== undefined && config.deliveryTimeoutMs <= 0) {
    throw new RangeError(`deliveryTimeoutMs must be > 0, got ${config.deliveryTimeoutMs}`);
  }

  // subgroupDeliveryTimeoutMs: a positive integer if set (milliseconds on the wire)
  if (config.subgroupDeliveryTimeoutMs !== undefined
      && (!Number.isSafeInteger(config.subgroupDeliveryTimeoutMs) || config.subgroupDeliveryTimeoutMs <= 0)) {
    throw new RangeError(`subgroupDeliveryTimeoutMs must be a positive integer, got ${config.subgroupDeliveryTimeoutMs}`);
  }

  // targetLatencyMs: > 0 if set
  if (config.targetLatencyMs !== undefined && config.targetLatencyMs <= 0) {
    throw new RangeError(`targetLatencyMs must be > 0, got ${config.targetLatencyMs}`);
  }

  // maxBufferDepth: > 0
  if (config.maxBufferDepth !== undefined && (config.maxBufferDepth <= 0 || !Number.isInteger(config.maxBufferDepth))) {
    throw new RangeError(`maxBufferDepth must be a positive integer, got ${config.maxBufferDepth}`);
  }

  // maxRequestId: > 0
  if (config.maxRequestId !== undefined && (config.maxRequestId <= 0 || !Number.isInteger(config.maxRequestId))) {
    throw new RangeError(`maxRequestId must be a positive integer, got ${config.maxRequestId}`);
  }

  // startLevel validation
  if (config.startLevel !== undefined) {
    if (typeof config.startLevel === 'number') {
      if (config.startLevel < 0 || !Number.isInteger(config.startLevel)) {
        throw new RangeError(`startLevel must be >= 0 (integer), 'lowest', or 'auto', got ${config.startLevel}`);
      }
    } else if (config.startLevel !== 'lowest' && config.startLevel !== 'auto') {
      throw new RangeError(`startLevel must be >= 0 (integer), 'lowest', or 'auto', got '${config.startLevel}'`);
    }
  }

  // maxConsecutiveGaps: > 0
  if (config.maxConsecutiveGaps !== undefined && (config.maxConsecutiveGaps <= 0 || !Number.isInteger(config.maxConsecutiveGaps))) {
    throw new RangeError(`maxConsecutiveGaps must be a positive integer, got ${config.maxConsecutiveGaps}`);
  }

  // maxDecodeErrors: > 0
  if (config.maxDecodeErrors !== undefined && (config.maxDecodeErrors <= 0 || !Number.isInteger(config.maxDecodeErrors))) {
    throw new RangeError(`maxDecodeErrors must be a positive integer, got ${config.maxDecodeErrors}`);
  }

  // capLevelToResolution: both dimensions > 0
  if (config.capLevelToResolution !== undefined) {
    if (config.capLevelToResolution.width <= 0 || config.capLevelToResolution.height <= 0) {
      throw new RangeError(`capLevelToResolution dimensions must be > 0, got ${config.capLevelToResolution.width}x${config.capLevelToResolution.height}`);
    }
  }
}

/** Adapters owned by one frame-decoding output graph. */
export interface FrameOutputAdapters {
  readonly videoDecoder?: VideoDecoderLike;
  readonly renderer?: VideoRendererLike;
  readonly audioDecoder?: AudioDecoderLike;
  readonly audioOutput?: AudioOutputLike;
}

export interface FrameOutputContext {
  /** Replace only video, preserving the current audio graph; absent means whole-output adoption. */
  readonly scope?: 'video';
  readonly video: boolean;
  readonly audio: boolean;
  readonly clock: ClockSource;
}

/** A fresh, initially inactive graph for preparing a frame-mode seek. */
export interface FrameOutput extends FrameOutputAdapters {
  /** Must acknowledge a video-only request before its adoption callback may run. */
  readonly scope?: 'video';
  /** Synchronously update the embedding's output pointer after adoption; Promise returns are refused. */
  readonly onAdopt?: (state: Readonly<{ playing: boolean }>) => void;
  /** Synchronously release that pointer after retirement, including a throwing onAdopt. */
  readonly onRetire?: () => void;
}
