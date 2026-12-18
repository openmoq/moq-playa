/**
 * @openmoq/locmaf — Low Overhead CMAF for Media over QUIC.
 *
 * Parses LOCMAF Objects (genBox, full/delta moof headers, rawBoxes), keeps the
 * per-group delta reference, and reconstructs canonical CMAF chunks that feed
 * an unmodified CMAF pipeline such as MSE. Also encodes CMAF chunks into
 * canonical LOCMAF Objects. Pure TypeScript, no browser APIs. The runtime
 * dependencies are the SVTA Common Media Library's ISO BMFF readers
 * (`@svta/cml-iso-bmff`), used for CMAF Header field parsing, and their
 * peer `@svta/cml-utils`.
 *
 * @see draft-einarsson-moq-locmaf-01
 * @module
 */

// ─── Errors ─────────────────────────────────────────────────────────

export { LocmafFormatError } from './errors.js';
export { LocmafReadBudget, LocmafReadLimitError } from './read-budget.js';
export type { LocmafReadBudgetLimits, LocmafReadBudgetUsage } from './read-budget.js';

// ─── vi64 and zigzag ────────────────────────────────────────────────

export { MAX_VI64, encodeVi64, readVi64, vi64Length, vi64ToNumber, zigzagDecode, zigzagEncode } from './vi64.js';

// ─── Element types, field IDs and the Object model ──────────────────

export { LOCMAF_VERSION, LOCMAF_VERSIONS, LocmafElementType, LocmafFieldId, fieldKind, isCencField, isKnownField } from './fields.js';
export type { LocmafFieldIdValue, LocmafFieldKind, LocmafVersion } from './fields.js';
export { LocmafHeader } from './model.js';
export type { GenBox, LocmafObject, LocmafValue } from './model.js';

// ─── Object codec ───────────────────────────────────────────────────

export { MAX_GEN_BOX_SIZE, deserializeLocmafObject, validateRawBoxes } from './deserializer.js';
export { serializeLocmafObject } from './serializer.js';

// ─── CMAF Header ────────────────────────────────────────────────────

export { parseLocmafTrackContext } from './track-context.js';
export type { LocmafTrackContext } from './track-context.js';

// ─── Reconstruction ─────────────────────────────────────────────────

export { LocmafGroupState } from './group-state.js';
export { LocmafReconstructor, MAX_SAMPLE_COUNT, buildCanonicalChunk, trackTrunVersionOne } from './reconstruct.js';
export type { LocmafReconstruction, LocmafReconstructorOptions, LocmafSampleReconstruction } from './reconstruct.js';
export { SAMPLE_IS_NON_SYNC, isSyncSampleFlags, totalDuration } from './effective.js';
export type { LocmafCencSamples, LocmafEffectiveSamples } from './effective.js';

// ─── Encoding ───────────────────────────────────────────────────────

export { LocmafEncoder, deltaFields, representedFields } from './encoder.js';
export type { LocmafEncoderOptions } from './encoder.js';
export { extractEffectiveSamples, parseCmafChunk } from './cmaf-chunk.js';
export type { CmafChunkParse } from './cmaf-chunk.js';

// ─── Playback ───────────────────────────────────────────────────────

export { LocmafTrackDecoder } from './track-decoder.js';
export type { LocmafDecodeResult } from './track-decoder.js';

// ─── Frame interface (section 16) and event-only tracks (section 14) ─

export { sliceFrames, ticksToMicros, codecDescriptionFromInit, isCmafHeader } from './frame.js';
export { readCmafChunkSamples, readCmafObjectSamples } from './chunk-samples.js';
export type { CmafChunkSamples } from './chunk-samples.js';
export type { LocmafFrame, LocmafFrameCenc, LocmafFrameSubsample } from './frame.js';
export { LocmafFrameReader, LocmafFrameReadError } from './frame-reader.js';
export type { LocmafFrameReaderLimits, LocmafFrameLocation, LocmafFrameHeader,
    LocmafFrameUnit, LocmafFrameContinuity, LocmafFrameRead } from './frame-reader.js';
export { parseEmsgPayload, parseEmsgBoxes } from './emsg.js';
export type { EmsgEvent } from './emsg.js';
