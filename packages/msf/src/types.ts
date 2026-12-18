/**
 * MSF catalog types.
 *
 * All types correspond to fields defined in draft-ietf-moq-msf-00 §5.1.
 * Each field is annotated with the spec section that defines it.
 *
 * @see draft-ietf-moq-msf-00 §5
 * @module
 */

import type { ResolvedTrackNamespace } from './track-identity.js';

/**
 * Allowed packaging values.
 * @see draft-ietf-moq-msf-00 §5.1.12 Table 3
 * @see draft-ietf-moq-cmsf-00 §3.5.1 (adds 'cmaf')
 * @see draft-einarsson-moq-locmaf-01 §5 (adds 'locmaf'; CMSF catalogs only)
 */
export type Packaging = 'loc' | 'mediatimeline' | 'eventtimeline' | 'cmaf' | 'locmaf' | 'moqlog' | 'moqmetrics' | 'catalog';

/**
 * MSF-01 media-timeline template (§5.2.15 / §7.4): the inline fixed-duration
 * timeline on a media track. Carried in its canonical 6-item wire-array shape
 *   [startMediaMs, deltaMediaMs, [startGroup, startObject],
 *    [deltaGroup, deltaObject], startWallclockMs, deltaWallclockMs]
 * (a positional tuple, not a named record) so it projects losslessly with no
 * shape-reconstruction step. All values are non-negative integer ms / MOQT
 * Location ids.
 * @see draft-ietf-moq-msf-01 §5.2.15
 */
export type MsfMediaTemplate = readonly [
    startMediaMs: number,
    deltaMediaMs: number,
    startLocation: readonly [group: number, object: number],
    deltaLocation: readonly [group: number, object: number],
    startWallclockMs: number,
    deltaWallclockMs: number,
];

/**
 * MSF-01 root Initialization Data List entry (§5.1.7). `data` is carried as an
 * OPAQUE base64 string, never decoded or validated as a media structure.
 * @see draft-ietf-moq-msf-01 §5.1.7
 */
export interface MsfInitDataEntry {
    readonly id: string;
    readonly type: string;
    readonly data: string;
}

/**
 * CMSF-01 URL reference object (laURL/certURL/authorizationURL) — §4.1.1.4.2-.4.
 * @see draft-ietf-moq-cmsf-01 §4.1.1.4
 */
export interface CmsfUrlRef {
    readonly url: string;
    readonly type?: string;
}

/**
 * CMSF-01 DRM system metadata (§4.1.1.4). Carried as OPAQUE metadata only —
 * `pssh` is not decoded, and no protected-playback capability is implied.
 * @see draft-ietf-moq-cmsf-01 §4.1.1.4
 */
export interface CmsfDrmSystem {
    readonly systemID: string;
    readonly laURL?: CmsfUrlRef;
    readonly certURL?: CmsfUrlRef;
    readonly authorizationURL?: CmsfUrlRef;
    readonly pssh?: string;
    readonly robustness?: string;
}

/**
 * CMSF-01 content-protection entry (§4.1.1). Parse is lenient: string fields are
 * carried as-is; only required keys and shape are checked. `refID` MUST be
 * unique across the array (§4.1.1.1).
 * @see draft-ietf-moq-cmsf-01 §4.1.1
 */
export interface CmsfContentProtection {
    readonly refID: string;
    readonly defaultKID: readonly string[];
    readonly scheme: string;
    readonly drmSystem: CmsfDrmSystem;
}

/**
 * Reserved track roles.
 * Custom roles are allowed as long as they don't collide with reserved ones.
 * @see draft-ietf-moq-msf-00 §5.1.14 Table 4
 */
export type TrackRole =
    | 'video'
    | 'audio'
    | 'audiodescription'
    | 'mediatimeline'
    | 'eventtimeline'
    | 'caption'
    | 'subtitle'
    | 'data'
    | 'log'
    | 'metrics'
    | 'signlanguage'
    | (string & {});

/**
 * Track object — a JSON object describing a single track.
 * @see draft-ietf-moq-msf-00 §5.1.9
 */
export interface CatalogTrack {
    /** @see draft-ietf-moq-msf-00 §5.1.11 — Required, unique per namespace */
    readonly name: string;
    /** @see draft-ietf-moq-msf-00 §5.1.12 — Required */
    readonly packaging: Packaging;
    /** @see draft-ietf-moq-msf-00 §5.1.15 — Required */
    readonly isLive: boolean;
    /** @see draft-ietf-moq-msf-00 §5.1.10 — Optional; inherits catalog namespace if absent */
    readonly namespace?: string;
    /**
     * Resolved wire namespace — ordered fields plus how they were determined.
     *
     * LIBRARY-PRODUCED and never read from catalog JSON: the formats declare
     * only the `namespace` string, so accepting this from the wire would let a
     * publisher assert a resolution the syntax cannot express. Parsers set it
     * from the catalog context; an application supplying normalized tracks may
     * set it on that explicit entry path.
     *
     * Absent means UNRESOLVED — parsed without catalog context — not "no
     * namespace". `namespace` keeps its declared/inherited text unchanged.
     *
     * ENUMERABLE ON PURPOSE. It is normalized application state, so it must
     * survive the spread-based clone and state operations this library and its
     * callers use; hiding it would silently drop identity at the first `{...t}`.
     * The consequence is that it is visible to `JSON.stringify` and to deep
     * equality, which makes the serialization boundary explicit rather than
     * incidental:
     *
     * - PROTOCOL serialization must project only the format's own fields.
     *   The catalog builders emit a fixed field set and never this annotation.
     * - APPLICATION serialization and cloning may keep it, and that is the
     *   supported way to hand an already-normalized track to this library.
     * - `JSON.stringify` of normalized state is NOT a catalog-wire serializer.
     *   Re-parsing that output as raw protocol JSON deliberately ignores the
     *   annotation, and text that was inherited would be re-read as declared,
     *   so that round trip is not supported.
     */
    readonly resolvedNamespace?: ResolvedTrackNamespace;
    /** @see draft-ietf-moq-msf-00 §5.1.14 */
    readonly role?: TrackRole;
    /** @see draft-ietf-moq-msf-00 §5.1.18 */
    readonly renderGroup?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.19 */
    readonly altGroup?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.24 (WebCodecs Codec Registry strings) */
    readonly codec?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.25 */
    readonly mimeType?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.26 — frames per second */
    readonly framerate?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.27 — time units per second */
    readonly timescale?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.28 — bits per second */
    readonly bitrate?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.29 — encoded width in pixels */
    readonly width?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.30 — encoded height in pixels */
    readonly height?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.31 — audio samples per second */
    readonly samplerate?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.32 */
    readonly channelConfig?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.33 — display width in pixels */
    readonly displayWidth?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.34 — display height in pixels */
    readonly displayHeight?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.35 — BCP 47 language tag */
    readonly lang?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.17 — human-readable label */
    readonly label?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.20 — Base64-encoded initialization data */
    readonly initData?: string;
    /** @see draft-ietf-moq-catalogformat-01 §3.2.16 — name of separate initialization track */
    readonly initTrack?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.21 — array of track names this track depends on */
    readonly depends?: readonly (string | number)[];
    /** @see draft-ietf-moq-msf-00 §5.1.22 — temporal layer (0 = base) */
    readonly temporalId?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.23 — spatial layer (0 = base) */
    readonly spatialId?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.16 — target latency in ms; MUST NOT be present if isLive=false */
    readonly targetLatency?: number;
    /**
     * Live playback buffer limits in ms (msf-01 §5.2.9). Players SHOULD stabilize
     * at `target` and SHOULD NOT operate below `min` or above `max`. Ignored when
     * the track is not live.
     */
    readonly buffers?: { readonly min?: number; readonly target?: number; readonly max?: number };
    /** @see draft-ietf-moq-msf-00 §5.1.37 — track duration in ms; MUST NOT be present if isLive=true */
    readonly trackDuration?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.13 — required if packaging="eventtimeline", MUST NOT appear otherwise */
    readonly eventType?: string;
    /** @see draft-ietf-moq-msf-00 §5.1.36 — parent track name for clone operations only */
    readonly parentName?: string;
    /** @see draft-ietf-moq-msf-01 §5.2 — parent track namespace for clone operations only */
    readonly parentNamespace?: string;

    // ─── CMSF extensions (draft-ietf-moq-cmsf-00 §3.5.2) ─────────

    /** @see draft-ietf-moq-cmsf-00 §3.5.2.1 — max SAP type at group start */
    readonly maxGrpSapStartingType?: number;
    /** @see draft-ietf-moq-cmsf-00 §3.5.2.2 — max SAP type at object start */
    readonly maxObjSapStartingType?: number;

    // ─── LOCMAF extension (draft-einarsson-moq-locmaf-01/02 §5) ──

    /**
     * The draft-01 `locmafVersion` field, as sent. It MUST NOT appear on any
     * packaging but locmaf. A draft-02 track signals its version in
     * packagingMetadata instead; `locmafVersionOf()` resolves the two. A
     * receiver MUST NOT subscribe to a locmaf track whose version is missing
     * or unsupported — see {@link SUPPORTED_LOCMAF_VERSIONS}.
     * @see draft-einarsson-moq-locmaf-01 §5
     * @see draft-einarsson-moq-locmaf-02 §5
     */
    readonly locmafVersion?: string;

    // ─── MSF-01 / CMSF-01 catalog fields ─────────────────────────

    /** @see draft-ietf-moq-msf-01 §5.2.13 — reference to an initDataList id */
    readonly initRef?: string;
    /** MSF-02 §5.2.45: trailing accessible window in milliseconds; absent is unspecified. */
    readonly accessibleWindowTime?: number;
    /** MSF-02 §5.2.46: positive integral objects per keyframe interval. */
    readonly keyframeSpacing?: number;
    /**
     * MSF-02 §5.2.5: recognized packaging parameters; LOC defaults streamMapping
     * to group. Read for a locmaf track in every catalog draft (its `version`).
     */
    readonly packagingMetadata?: Readonly<Record<string, string>>;
    /** MSF-02 §5.2.38: signaling only; encrypted playback is unsupported. */
    readonly encryptionScheme?: string;
    /** MSF-02 §5.2.42: opaque authorization metadata for the application's provider. */
    readonly authInfo?: unknown;
    /** @see draft-ietf-moq-msf-01 §5.2.15 — inline media-timeline template */
    readonly template?: MsfMediaTemplate;
    /** @see draft-ietf-moq-cmsf-01 §4.1.2 — content-protection refIDs applying to this track */
    readonly contentProtectionRefIDs?: readonly string[];
}

/**
 * Independent (non-delta) catalog.
 * @see draft-ietf-moq-msf-00 §5.1
 */
export interface Catalog {
    /** @see draft-ietf-moq-msf-00 §5.1.1 — Required; normalized to 1 (accepts "1"/"draft-01") */
    readonly version: number;
    /** MSF-02 rules apply only when declared; absent preserves earlier profiles. */
    readonly msfDraft?: 'draft-02';
    /** @see draft-ietf-moq-msf-00 §5.1.8 — Required */
    readonly tracks: readonly CatalogTrack[];
    /** @see draft-ietf-moq-msf-00 §5.1.6 — wallclock time in ms since epoch */
    readonly generatedAt?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.7 — MUST NOT be included if false */
    readonly isComplete?: boolean;

    // ─── MSF-01 / CMSF-01 root fields ────────────────────────────

    /** @see draft-ietf-moq-msf-01 §5.1.7 — root Initialization Data List */
    readonly initDataList?: readonly MsfInitDataEntry[];
    /** @see draft-ietf-moq-cmsf-01 §4.1.1 — root content protections */
    readonly contentProtections?: readonly CmsfContentProtection[];
    /** @see draft-ietf-moq-msf-01 §5.1.5 — publish (reverse-direction) track objects */
    readonly publishTracks?: readonly CatalogTrack[];
}

/**
 * Reference to a track being removed in a delta update.
 * Per §5.1.4: MUST include name, MAY include namespace, MUST NOT have other fields.
 * @see draft-ietf-moq-msf-00 §5.1.4
 */
export interface RemoveTrackRef {
    readonly name: string;
    readonly namespace?: string;
}

/**
 * Delta (partial) catalog update.
 * @see draft-ietf-moq-msf-00 §5.2
 */
export interface CatalogDelta {
    /** @see draft-ietf-moq-msf-00 §5.1.2 — Must be true for delta updates */
    readonly deltaUpdate: true;
    /** @see draft-ietf-moq-msf-00 §5.1.6 */
    readonly generatedAt?: number;
    /** @see draft-ietf-moq-msf-00 §5.1.3 */
    readonly addTracks?: readonly CatalogTrack[];
    /** @see draft-ietf-moq-msf-00 §5.1.4 */
    readonly removeTracks?: readonly RemoveTrackRef[];
    /** Each entry names its parent and inherits omitted attributes. @see draft-ietf-moq-msf-00 §5.1.5, §5.2 */
    readonly cloneTracks?: readonly (Pick<CatalogTrack, 'name'> & Partial<CatalogTrack>)[];
}

/**
 * A single MSF-01 delta operation (§5.3). The operation kind and its ordered
 * list of (partial) track objects. Unlike the MSF-00 delta — whose grouped
 * addTracks/removeTracks/cloneTracks fields lose inter-operation ordering — the
 * MSF-01 op array preserves document order across operations.
 *
 * The tracks are PARTIAL: a `remove` entry carries only a name reference, a
 * `clone` entry carries `parentName`/`parentNamespace` plus overrides, and an
 * `add` entry may omit fields that the base catalog supplies. This is a
 * parse-layer projection — no base-catalog application is performed.
 * @see draft-ietf-moq-msf-01 §5.3
 */
export type Msf01DeltaOpKind = 'add' | 'remove' | 'clone';
export interface Msf01DeltaOp {
    readonly op: Msf01DeltaOpKind;
    readonly tracks: readonly Partial<CatalogTrack>[];
}

/**
 * MSF-01 op-array delta document (§5.3):
 *   { "deltaUpdate": [ { "op": "add"|"remove"|"clone", "tracks": [...] }, ... ] }
 * distinct from the MSF-00 grouped-field {@link CatalogDelta}. Operations apply
 * in `deltaUpdate` order.
 * @see draft-ietf-moq-msf-01 §5.3
 */
export interface Msf01Delta {
    /** @see draft-ietf-moq-msf-00 §5.1.6 */
    readonly generatedAt?: number;
    /** Ordered operations; document order is significant. */
    readonly deltaUpdate: readonly Msf01DeltaOp[];
}

/**
 * Discriminated union: either an independent catalog or a delta update.
 * Use `isDelta()` to discriminate.
 */
export type CatalogObject = Catalog | CatalogDelta;

/**
 * Materialized catalog state — the result of applying zero or more deltas
 * to an initial independent catalog.
 */
export interface CatalogState {
    readonly version: number;
    /** MSF-02 rules apply only when declared; absent preserves earlier profiles. */
    readonly msfDraft?: 'draft-02';
    readonly tracks: CatalogTrack[];
    readonly generatedAt?: number;
    readonly isComplete?: boolean;

    // ─── MSF-01 / CMSF-01 root fields (preserved through materialization) ──

    /** @see draft-ietf-moq-msf-01 §5.1.7 — root Initialization Data List */
    readonly initDataList?: readonly MsfInitDataEntry[];
    /** @see draft-ietf-moq-cmsf-01 §4.1.1 — root content protections (metadata only) */
    readonly contentProtections?: readonly CmsfContentProtection[];
    /** @see draft-ietf-moq-msf-01 §5.1.5 — publish (reverse-direction) track objects */
    readonly publishTracks?: readonly CatalogTrack[];
}

export type { ResolvedTrackNamespace } from './track-identity.js';

// ─── Selection types ──────────────────────────────────────────────────

/**
 * A render group — tracks designed to be rendered together.
 * Tracks with the same renderGroup SHOULD be rendered simultaneously
 * and are time-aligned.
 * @see draft-ietf-moq-msf-00 §5.1.18
 */
export interface RenderGroup {
    readonly renderGroup: number;
    readonly tracks: CatalogTrack[];
}

/**
 * An alt group — alternate versions of the same content.
 * A subscriber typically subscribes to ONE track from an alt group.
 * @see draft-ietf-moq-msf-00 §5.1.19
 */
export interface AltGroup {
    readonly altGroup: number;
    readonly tracks: CatalogTrack[];
}

/**
 * Constraints for selecting a track from a set of candidates.
 * Used with altGroup selection for ABR or quality preference.
 */
export interface TrackConstraints {
    readonly maxBitrate?: number;
    readonly minBitrate?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly codec?: string;
    readonly lang?: string;
    readonly role?: string;
}

// ─── Timeline types ───────────────────────────────────────────────────

/**
 * A single entry in a media timeline track payload.
 * Array of 3-element records: [mediaPts, [groupId, objectId], wallclockTime].
 * @see draft-ietf-moq-msf-00 §7.1
 */
export interface MediaTimelineEntry {
    /** Media presentation timestamp in ms. §7.1 */
    readonly mediaPts: number;
    /** MOQT Location: [groupId, objectId]. §7.1 */
    readonly location: readonly [number, number];
    /** Wallclock time in ms since epoch; 0 for VOD or unknown. §7.1 */
    readonly wallclockTime: number;
}

/**
 * Index reference for an event timeline record.
 * Exactly one of 't' (wallclock), 'l' (location), or 'm' (media PTS).
 * @see draft-ietf-moq-msf-00 §8.1
 */
export type EventIndex =
    | { readonly t: number }
    | { readonly l: readonly [number, number] }
    | { readonly m: number };

/**
 * A single record in an event timeline track payload.
 * @see draft-ietf-moq-msf-00 §8.1
 */
export interface EventTimelineRecord {
    /** Index reference — one of wallclock time, MOQT location, or media PTS. §8.1 */
    readonly index: EventIndex;
    /** Application-defined data; structure determined by eventType (§5.1.13). §8.1 */
    readonly data: unknown;
}

// ─── CMSF types (draft-ietf-moq-cmsf-00) ─────────────────────────────

/**
 * CMSF SAP event type identifier.
 * @see draft-ietf-moq-cmsf-00 §3.6.1
 */
export const CMSF_SAP_EVENT_TYPE = 'org.ietf.moq.cmsf.sap';

/**
 * A single entry in a SAP Type timeline track.
 * @see draft-ietf-moq-cmsf-00 §3.6.1
 */
export interface SapTimelineEntry {
    /** MOQT Location: [groupId, objectId]. */
    readonly location: readonly [number, number];
    /** SAP type: 0 (no SAP), 1 (IDR clean), 2 (IDR with leading), 3 (CRA with RASL). */
    readonly sapType: number;
    /** Earliest presentation timestamp in milliseconds. */
    readonly earliestPresentationTimeMs: number;
}

// ─── Constants ────────────────────────────────────────────────────────

/**
 * MSF version supported by this implementation.
 * @see draft-ietf-moq-msf-00 §5.1.1
 */
export const MSF_VERSION = 1;

/**
 * LOCMAF packaging version specified by draft-einarsson-moq-locmaf-02.
 * @see draft-einarsson-moq-locmaf-02 §5
 */
export const LOCMAF_VERSION = '0.4';

/**
 * LOCMAF versions this implementation can consume: 0.4 (draft-02) and 0.3
 * (draft-01). A locmaf track whose version is missing or not listed MUST NOT be
 * subscribed (the catalog still parses).
 * @see draft-einarsson-moq-locmaf-02 §5
 */
export const SUPPORTED_LOCMAF_VERSIONS: readonly string[] = ['0.3', LOCMAF_VERSION];

/**
 * Packaging values this implementation consumes. A track declaring any other
 * packaging still parses, subject to the common track rules and the eventType
 * and locmafVersion prohibitions, and MUST NOT be subscribed.
 * @see draft-ietf-moq-msf-02 §5.2.4
 */
export const SUPPORTED_PACKAGINGS: readonly string[] = ['loc', 'mediatimeline', 'eventtimeline', 'cmaf', 'locmaf'];

/**
 * The fixed catalog track name.
 * @see draft-ietf-moq-msf-00 §5
 */
export const CATALOG_TRACK_NAME = 'catalog';

/** MSF-02 §5.1.6: ordered operations, including partial updates. */
export type Msf02DeltaOpKind = Msf01DeltaOpKind | 'update';
export interface Msf02DeltaOp {
    readonly op: Msf02DeltaOpKind;
    readonly tracks: readonly Partial<CatalogTrack>[];
}
/** MSF-02 §5.3: generatedAt is required; no independent root fields. */
export interface Msf02Delta {
    readonly generatedAt: number;
    readonly deltaUpdate: readonly Msf02DeltaOp[];
}
