/**
 * @openmoq/msf — MOQT Streaming Format catalog parsing, track selection,
 * delta updates, and timeline parsing.
 *
 * Implements the JSON catalog format defined in draft-ietf-moq-msf-00.
 * Provides parsing, validation, track selection, ABR support,
 * delta update application, and timeline track parsing for
 * MSF catalogs used by MOQT publishers and subscribers.
 *
 * @see draft-ietf-moq-msf-00
 * @module
 */

// ─── Types ───────────────────────────────────────────────────────────

export type {
    Packaging,
    TrackRole,
    CatalogTrack,
    Catalog,
    RemoveTrackRef,
    CatalogDelta,
    CatalogObject,
    CatalogState,
    RenderGroup,
    AltGroup,
    TrackConstraints,
    MediaTimelineEntry,
    EventIndex,
    EventTimelineRecord,
    SapTimelineEntry,
    MsfMediaTemplate,
    MsfInitDataEntry,
    CmsfUrlRef,
    CmsfDrmSystem,
    CmsfContentProtection,
    Msf02Delta,
    Msf02DeltaOp,
    Msf02DeltaOpKind,
    Msf01Delta,
    Msf01DeltaOp,
    Msf01DeltaOpKind,
} from './types.js';

export { MSF_VERSION, CATALOG_TRACK_NAME, CMSF_SAP_EVENT_TYPE, LOCMAF_VERSION, SUPPORTED_LOCMAF_VERSIONS, SUPPORTED_PACKAGINGS } from './types.js';

// ─── Catalog parsing ─────────────────────────────────────────────────

export { parseMsfCatalog, isDelta } from './catalog-msf00.js';
// Backward compat alias
export { parseMsfCatalog as parseCatalog } from './catalog-msf00.js';
// catalogformat-01
export { parseCatalogFormat01, applyCf01Patch } from './catalog-cf01.js';
export type { Cf01ParseResult } from './catalog-cf01.js';
// Auto-detect dispatcher
export { parseCatalogAuto } from './catalog-detect.js';
// MSF-01 op-array delta dialect (draft-ietf-moq-msf-01 §5.3)
export { parseMsf01Delta, applyMsf01Delta, parseMsf02Delta, applyMsf02Delta } from './catalog-delta-msf01.js';

// ─── Catalog builder (publisher) ────────────────────────────────────

export { buildCatalog } from './catalog-builder.js';
export type { CatalogBuilderTrack, CatalogBuilderInitDataEntry, BuildCatalogOptions } from './catalog-builder.js';

// ─── Delta updates ───────────────────────────────────────────────────

export { parseDeltaUpdate, applyCatalogUpdate } from './delta.js';

// ─── Track selection ─────────────────────────────────────────────────

export { groupByRender, groupByAlt, selectVideoAltGroup, selectTrack, resolveDependencies, resolveTrackDependencies, isTrackPackagingSupported, locmafVersionOf } from './selection.js';
export {
    fieldsFromCatalogText, namespaceDisplay, contextFields, resolveTrackNamespace,
    identityKey, trackIdentityKey, namespaceFieldsOf, sameNamespaceFields,
    referenceIdentityKey, assertUtf8EncodableIdentity, assertUtf8EncodableIdentityText,
} from './track-identity.js';
export type { ResolvedTrackNamespace, CatalogNamespaceContext } from './track-identity.js';

// ─── Timeline parsing ────────────────────────────────────────────────

export {
    parseMediaTimeline,
    parseEventTimeline,
    parseSapTimeline,
    findLocationForPts,
    mergeMediaTimeline,
} from './timeline.js';
