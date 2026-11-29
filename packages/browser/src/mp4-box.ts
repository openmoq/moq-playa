/**
 * MP4/ISO BMFF box parsing utilities.
 *
 * Pure functions for reading, writing, and filtering MP4 box structures.
 * Used by both CmafAssembler (moof/mdat pairing) and MseMediaSource
 * (init segment filtering).
 *
 * Box structure and field parsing is delegated to `@svta/cml-iso-bmff`
 * version 2: boxes are located with its read cursor (`seekIsoBox`,
 * `iterateChildBoxes`) and their fields are read with the tfhd/tfdt/trun/trex/mdhd/
 * hdlr/tkhd readers. The cursor carries each box's byte range, and the
 * `readInt64AsBigInt` option keeps `tfdt.baseMediaDecodeTime` an exact
 * `bigint`. What stays local is Playa policy, not parsing:
 *
 *   - Top-level segment framing (`readSegmentTimeRanges`, `peekSegmentMetadata`,
 *     `locateMoofMdat`) keeps the tolerant walk that clamps an overrunning
 *     top-level moof to the buffer (the conformance corpus pins that
 *     behaviour), whereas CML stops before a box that overruns its container.
 *   - `readFirstSamplePresentationTime` is an exact-layout validator. CML
 *     walks the boxes and reads the tfhd and tfdt fields. The strict rules
 *     (one moof, one traf, known versions and flags, exact box sizes, no
 *     `size == 0` or largesize header) are checks on the cursor positions and
 *     on the fields that CML returns.
 *   - `trun` is read through a guard that caps `sample_count`. CML's `readTrun`
 *     already rejects a count whose sample records do not fit the box.
 *   - Sample resolution uses CML's `resolveTrunSamples` with Playa's policy
 *     on top: a trex default of 0 is not a duration source for the overlap
 *     check, and an unresolved field is 0.
 *   - The sample-dropping rewriter (`rewriteFragmentDropSamples`) and the
 *     in-place tfdt patch are byte surgery on the original buffer; CML's
 *     writers produce new boxes and have no in-place or splice operations.
 *   - The HEVC NAL helpers are codec-layer, not ISO BMFF.
 *
 * Every function is TOTAL: malformed input yields null/empty, never a throw.
 * CML's readers throw (RangeError) on a box too short for its fields, so each
 * parse is wrapped and a thrown error is treated as "malformed".
 *
 * @see ISO/IEC 14496-12 (ISO Base Media File Format)
 * @module
 */

import {
  createIsoBoxReadCursor,
  iterateChildBoxes,
  readHdlr,
  readInt64AsBigInt,
  readMdhd,
  readTfdt,
  readTfhd,
  readTkhd,
  readTrex,
  readTrun,
  readTrunTotals,
  readUint24,
  readUint32,
  readUint8,
  resolveTrunSamples as resolveCmlTrunSamples,
  seekIsoBox,
  seekIsoBoxes,
  type IsoBoxReadCursor,
  type TrackFragmentBaseMediaDecodeTimeBox,
  type TrackFragmentHeaderBox,
  type TrackRunBox,
  type TrackRunSample,
  type TrackRunTotals,
} from '@svta/cml-iso-bmff';

/** Read a big-endian uint32 from a Uint8Array at offset. */
export function readU32(data: Uint8Array, offset: number): number {
  return ((data[offset]! << 24) | (data[offset + 1]! << 16) |
          (data[offset + 2]! << 8) | data[offset + 3]!) >>> 0;
}

/** Write a big-endian uint32 into a Uint8Array at offset. */
export function writeU32(data: Uint8Array, offset: number, value: number): void {
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

/** Get the 4-character box type at offset. */
export function boxType(data: Uint8Array, offset: number): string {
  return String.fromCharCode(data[offset + 4]!, data[offset + 5]!,
                             data[offset + 6]!, data[offset + 7]!);
}

/** Get box size at offset (supports standard 32-bit size only). */
export function boxSize(data: Uint8Array, offset: number): number {
  return readU32(data, offset);
}

// ─── CML parse layer ────────────────────────────────────────────────

/**
 * A CML read cursor that reads 64-bit fields as `bigint`.
 *
 * A cursor bounded to one box has the box's byte range: `start` is the first
 * header byte, `pos` starts at the first byte after the header, and `end` is
 * the first byte after the box. All three count from the first byte of the
 * buffer the cursor was created over, and a reader that reads past `end`
 * throws a RangeError instead of reading a sibling.
 */
type BoxCursor = IsoBoxReadCursor<bigint>;

type TfhdBox = TrackFragmentHeaderBox<bigint>;
type TfdtBox = TrackFragmentBaseMediaDecodeTimeBox<bigint>;

/** A cursor at the first byte of `data`. */
function cursorOver(data: Uint8Array): BoxCursor {
  return createIsoBoxReadCursor(data, { int64: readInt64AsBigInt });
}


/** The bytes of a box (header included) as a view into the cursor's buffer. */
function boxBytes(box: BoxCursor): Uint8Array {
  return new Uint8Array(box.view.buffer, box.view.byteOffset + box.start, box.end - box.start);
}

/** The fields of a box read by a CML reader, with the box's byte range. */
interface Located<B> {
  readonly box: B;
  /** Offset of the first header byte. */
  readonly start: number;
  /** Offset of the first byte after the header. */
  readonly body: number;
  /** Offset of the first byte after the box. */
  readonly end: number;
}

/** Read the fields of the box at `cursor` and keep its byte range. */
function locate<B>(cursor: BoxCursor, reader: (cursor: BoxCursor) => B): Located<B> {
  const { start, pos: body, end } = cursor;
  return { box: reader(cursor), start, body, end };
}

/**
 * Upper bound on `trun.sample_count` accepted by {@link readTrunGuarded}.
 * CML's `readTrun` rejects a count whose sample records do not fit the box,
 * but a trun with no per-sample fields has records of 0 bytes, so any count
 * fits. Playa resolves one sample object per declared sample, so an unbounded
 * count from a malformed fragment would be a memory hazard. Real CMAF chunks
 * carry tens to hundreds of samples per trun.
 */
const MAX_TRUN_SAMPLE_COUNT = 100_000;

/**
 * tfdt reader that rejects versions other than 0 and 1. CML's `readTfdt`
 * reads every version other than 1 as a 32-bit value. With the `bigint`
 * cursor, `baseMediaDecodeTime` is exact for both versions.
 */
function readTfdtChecked(cursor: BoxCursor): TfdtBox {
  const tfdt = readTfdt(cursor);
  if (tfdt.version !== 0 && tfdt.version !== 1) {
    throw new RangeError(`unsupported tfdt version ${tfdt.version}`);
  }
  return tfdt;
}

/** A parsed trun with one record per declared sample. */
type TrunBox = Extract<TrackRunBox, { samples: TrackRunSample[] }>;

/**
 * trun reader that rejects a `sample_count` above
 * {@link MAX_TRUN_SAMPLE_COUNT}. CML's `readTrun` throws before allocating
 * when the declared sample records exceed the box. For a trun with no
 * per-sample fields CML returns only `sampleCount`, and this reader adds one
 * empty record per sample so that callers see one shape.
 */
function readTrunGuarded(cursor: BoxCursor): TrunBox {
  const trun = readTrun(cursor);
  const sampleCount = trun.samples ? trun.samples.length : trun.sampleCount;
  if (sampleCount > MAX_TRUN_SAMPLE_COUNT) {
    throw new RangeError(`trun sample_count ${sampleCount} exceeds ${MAX_TRUN_SAMPLE_COUNT}`);
  }
  if (trun.samples) return trun;
  const samples = Array.from({ length: sampleCount }, (): TrackRunSample => ({}));
  const { sampleCount: _count, ...fields } = trun;
  return { ...fields, samples };
}

/** The boxes of one traf that Playa reads. Offsets count from the moof's first byte. */
interface TrafBoxes<T> {
  /** Offset of the traf's first header byte. */
  readonly start: number;
  /** Offset of the first byte after the traf. */
  readonly end: number;
  /** The first tfhd, if any. */
  readonly tfhd: Located<TfhdBox> | undefined;
  /** The first tfdt, if any. */
  readonly tfdt: Located<TfdtBox> | undefined;
  readonly truns: readonly Located<T>[];
}

/**
 * Read the first tfhd, the first tfdt and every trun of every traf in a moof
 * (header included). `readTrunBox` reads each trun, so a caller that needs
 * only durations does not pay for one object per sample. The moof's declared size is not consulted: its children are read
 * from byte 8 to the end of `moof`, so the caller passes a moof it has
 * already bounded.
 *
 * Returns null when one of those boxes is too short for its fields (CML
 * throws), a tfdt has an unsupported version, or a trun fails the guard. A
 * child whose declared size overruns its parent ends that parent's walk
 * without an error.
 */
function readTrafs<T>(
  moof: Uint8Array,
  readTrunBox: (cursor: BoxCursor) => T,
): TrafBoxes<T>[] | null {
  const moofBody = cursorOver(moof);
  moofBody.pos = 8;
  try {
    return seekIsoBoxes(moofBody, ['traf']).map((traf) => {
      const tfhd = seekIsoBox(traf, ['tfhd']);
      const tfdt = seekIsoBox(traf, ['tfdt']);
      return {
        start: traf.start,
        end: traf.end,
        tfhd: tfhd ? locate(tfhd, readTfhd) : undefined,
        tfdt: tfdt ? locate(tfdt, readTfdtChecked) : undefined,
        truns: seekIsoBoxes(traf, ['trun']).map((trun) => locate(trun, readTrunBox)),
      };
    });
  } catch {
    return null;
  }
}

// ─── Init segment filtering ─────────────────────────────────────────

/**
 * Find the handler type (first mdia → first hdlr → handler_type) inside a trak.
 * Returns 'vide', 'soun', or null.
 */
function trakHandlerType(trak: BoxCursor): string | null {
  const hdlr = seekIsoBox(trak, ['mdia', 'hdlr']);
  return hdlr ? readHdlr(hdlr).handlerType : null;
}

/** Get track_id from the first tkhd inside a trak. */
function trakTrackId(trak: BoxCursor): number | null {
  const tkhd = seekIsoBox(trak, ['tkhd']);
  return tkhd ? readTkhd(tkhd).trackId : null;
}

/** Build a container box from a type string and children. */
export function buildBox(type: string, children: Uint8Array[]): Uint8Array {
  const contentSize = children.reduce((sum, c) => sum + c.byteLength, 0);
  const box = new Uint8Array(8 + contentSize);
  writeU32(box, 0, 8 + contentSize);
  box[4] = type.charCodeAt(0);
  box[5] = type.charCodeAt(1);
  box[6] = type.charCodeAt(2);
  box[7] = type.charCodeAt(3);
  let offset = 8;
  for (const child of children) {
    box.set(child, offset);
    offset += child.byteLength;
  }
  return box;
}

/** Filter mvex to keep only trex entries matching keepTrackId. */
function filterMvex(mvex: BoxCursor, keepTrackId: number): Uint8Array {
  const children: Uint8Array[] = [];
  for (const [type, child] of iterateChildBoxes(mvex)) {
    if (type === 'trex' && readTrex(child).trackId !== keepTrackId) continue;
    children.push(boxBytes(child));
  }
  return buildBox('mvex', children);
}

/**
 * Filter a multiplexed init segment to keep only the trak matching
 * the given handler type. MSE rejects moovs with non-matching traks.
 *
 * Returns the input unchanged when it has no moov, a single trak, no trak of
 * the handler, or an hdlr, tkhd or trex too short for its fields.
 */
export function filterInitSegment(initData: Uint8Array, keepHandler: 'vide' | 'soun'): Uint8Array {
  try {
    const moov = seekIsoBox(cursorOver(initData), ['moov']);
    if (!moov) return initData;

    const children = [...iterateChildBoxes(moov)];
    const traks = children.filter(([type]) => type === 'trak').map(([, trak]) => trak);
    const kept = new Set(traks.filter((trak) => trakHandlerType(trak) === keepHandler));
    let keepTrackId: number | null = null;
    for (const trak of kept) keepTrackId = trakTrackId(trak);
    if (traks.length <= 1 || keepTrackId === null) return initData;

    const moovChildren: Uint8Array[] = [];
    for (const [type, child] of children) {
      if (type === 'trak') {
        if (kept.has(child)) moovChildren.push(boxBytes(child));
      } else if (type === 'mvex') {
        moovChildren.push(filterMvex(child, keepTrackId));
      } else {
        moovChildren.push(boxBytes(child));
      }
    }

    const before = initData.subarray(0, moov.start);
    const after = initData.subarray(moov.end);
    const newMoov = buildBox('moov', moovChildren);
    const result = new Uint8Array(before.byteLength + newMoov.byteLength + after.byteLength);
    let offset = 0;
    result.set(before, offset); offset += before.byteLength;
    result.set(newMoov, offset); offset += newMoov.byteLength;
    result.set(after, offset);
    return result;
  } catch {
    return initData;
  }
}

/** Debug: list top-level box types and sizes. */
export function describeBoxes(data: Uint8Array): string {
  const boxes: string[] = [];
  // A walk with no field readers, so a malformed leaf cannot abort the
  // listing. It ends before a trailing partial box.
  for (const [type, box] of iterateChildBoxes(cursorOver(data))) {
    boxes.push(`${type}(${box.end - box.start})`);
    if (type === 'moov') {
      for (const [childType, child] of iterateChildBoxes(box)) {
        boxes.push(`  ${childType}(${child.end - child.start})`);
      }
    }
  }
  return boxes.join(', ');
}

// ─── tfdt helpers (for CMAF segment assembler) ──────────────────────

/**
 * Parse a whole moof (header included) and locate the tfdt of its first traf.
 *
 * The top-level moof must itself be fully present: a moof declaring more bytes
 * than the buffer holds is truncated and is rejected here rather than parsed
 * from partial content. Children are read with CML cursors bounded to their
 * parent, so a tfdt declaring more than its traf holds, or one too short for
 * its version's value, yields null instead of reading into a sibling.
 */
function locateTfdt(moof: Uint8Array): Located<TfdtBox> | null {
  if (moof.byteLength < 8 || boxType(moof, 0) !== 'moof') return null;
  const moofSize = boxSize(moof, 0);
  if (moofSize < 8 || moofSize > moof.byteLength) return null;
  // Seek straight to the tfdt of the first traf. No other box is read, so the
  // cost does not grow with the number of samples in the trun.
  const moofBody = cursorOver(moof.subarray(0, moofSize));
  moofBody.pos = 8;
  try {
    const traf = seekIsoBox(moofBody, ['traf']);
    const tfdt = traf && seekIsoBox(traf, ['tfdt']);
    return tfdt ? locate(tfdt, readTfdtChecked) : null;
  } catch {
    return null;
  }
}

/**
 * Find the tfdt box offset inside a moof.
 * Walks: moof → traf → tfdt.
 *
 * @returns offset of the tfdt box start and its version, or null if not found
 */
export function findTfdtOffset(moof: Uint8Array): { offset: number; version: number } | null {
  const tfdt = locateTfdt(moof);
  return tfdt ? { offset: tfdt.start, version: tfdt.box.version } : null;
}

/**
 * Read baseMediaDecodeTime from a moof's tfdt box.
 *
 * @returns baseMediaDecodeTime as bigint, or null if tfdt not found
 */
export function readBaseMediaDecodeTime(moof: Uint8Array): bigint | null {
  return locateTfdt(moof)?.box.baseMediaDecodeTime ?? null;
}

/**
 * True when the box header has the 32-bit size form, so the size field is the
 * size of the box. False for `size == 0` (the box extends to the end of its
 * container) and for `size == 1` (largesize). CML's cursor accepts both forms
 * as ISO/IEC 14496-12 allows; {@link readFirstSamplePresentationTime} rejects
 * them.
 */
function hasSize32(box: BoxCursor): boolean {
  return box.view.getUint32(box.start) === box.end - box.start;
}

/**
 * The single child box of `type` in a child list that ends exactly at the end
 * of `parent`. Returns null when there is no such child or more than one, when
 * any child has a `size == 0` or `size == 1` header, and when the children do
 * not cover the parent. CML's walk stops before a box that overruns its
 * parent, a size below the header size, or a partial header, so in each of
 * those cases the last child ends before the parent does.
 */
function onlyChild(parent: BoxCursor, type: string): BoxCursor | null {
  let found: BoxCursor | null = null;
  let end = parent.pos;
  for (const [childType, child] of iterateChildBoxes(parent)) {
    if (!hasSize32(child)) return null;
    end = child.end;
    if (childType !== type) continue;
    if (found) return null;
    found = child;
  }
  return end === parent.end ? found : null;
}

/**
 * First sample's raw presentation time in TRACK TICKS, not microseconds.
 * Accepts one moof with optional bounded prefix/suffix boxes. Multiple moofs
 * or trafs are ambiguous. Empty runs contribute no sample; later samples are
 * never searched for a minimum PTS. This does not prove native presentation.
 *
 * This is an exact-layout validator on CML's read cursor. The cursor bounds
 * every box to its parent, and the tfhd and tfdt fields come from CML's
 * readers. The strict rules are checks on what the cursor and the readers
 * return: {@link onlyChild} and {@link hasSize32} for the box structure, the
 * version and flags of each box, and `pos === end` after a reader, which holds
 * only when the box has exactly the size its version and flags imply.
 */
export function readFirstSamplePresentationTime(moof: Uint8Array): bigint | null {
  try {
    const root = onlyChild(cursorOver(moof), 'moof');
    const traf = root && onlyChild(root, 'traf');
    if (!traf) return null;

    let decodeTime: bigint | null = null;
    let firstOffset: bigint | undefined;
    let hasHeader = false;
    let end = traf.pos;
    for (const [type, box] of iterateChildBoxes(traf)) {
      if (!hasSize32(box)) return null;
      end = box.end;
      if (type === 'tfhd') {
        if (hasHeader) return null;
        const { version, flags, trackId } = readTfhd(box);
        if (version !== 0 || flags & ~TFHD_KNOWN_FLAGS || flags & TFHD_FLAG_DURATION_IS_EMPTY
            || trackId === 0 || box.pos !== box.end) return null;
        hasHeader = true;
      } else if (type === 'tfdt') {
        if (decodeTime !== null) return null;
        const tfdt = readTfdt(box);
        if (tfdt.version > 1 || tfdt.flags !== 0 || box.pos !== box.end) return null;
        decodeTime = tfdt.baseMediaDecodeTime;
      } else if (type === 'trun') {
        // Read with CML's field functions, not readTrun: only sample zero is
        // needed, and readTrun creates one object per sample.
        const version = readUint8(box);
        const flags = readUint24(box);
        const count = readUint32(box);
        if (version > 1 || flags & ~TRUN_KNOWN_FLAGS
            || (flags & TRUN_FLAG_FIRST_SAMPLE_FLAGS) && (flags & TRUN_FLAG_SAMPLE_FLAGS)) return null;
        if (flags & TRUN_FLAG_DATA_OFFSET) box.pos += 4;
        if (flags & TRUN_FLAG_FIRST_SAMPLE_FLAGS) box.pos += 4;
        // Bytes of one sample record before its composition time offset.
        let ctoOffset = 0;
        if (flags & TRUN_FLAG_SAMPLE_DURATION) ctoOffset += 4;
        if (flags & TRUN_FLAG_SAMPLE_SIZE) ctoOffset += 4;
        if (flags & TRUN_FLAG_SAMPLE_FLAGS) ctoOffset += 4;
        const stride = flags & TRUN_FLAG_SAMPLE_CTO ? ctoOffset + 4 : ctoOffset;
        // Bound the WHOLE declared table, even though only sample zero is read.
        if (box.pos + count * stride !== box.end) return null;
        if (count && firstOffset === undefined) {
          const at = box.pos + ctoOffset;
          firstOffset = flags & TRUN_FLAG_SAMPLE_CTO
            ? BigInt(version === 1 ? box.view.getInt32(at) : box.view.getUint32(at)) : 0n;
        }
      }
    }
    if (end !== traf.end || !hasHeader || decodeTime === null || firstOffset === undefined) return null;
    return decodeTime + firstOffset;
  } catch {
    // A CML reader throws a RangeError for a field that passes the end of its box.
    return null;
  }
}

/**
 * Patch baseMediaDecodeTime in-place inside a moof's tfdt box.
 * Zero-copy — modifies the existing Uint8Array via DataView.
 *
 * @param moof The moof Uint8Array to modify in-place
 * @param newValue New baseMediaDecodeTime value
 */
export function patchBaseMediaDecodeTime(moof: Uint8Array, newValue: bigint): void {
  const tfdt = locateTfdt(moof);
  if (!tfdt) return;

  const version = tfdt.box.version;
  const max = version === 0 ? 0xffff_ffffn : 0xffff_ffff_ffff_ffffn;
  if (newValue < 0n || newValue > max) {
    throw new RangeError(`baseMediaDecodeTime ${newValue} does not fit tfdt version ${version}`);
  }

  // tfdt body: version(1) + flags(3) + baseMediaDecodeTime(4 or 8).
  // locateTfdt proved the declared box holds the value (CML's bounded cursor).
  const view = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
  const valueOffset = tfdt.body + 4;
  if (version === 0) {
    view.setUint32(valueOffset, Number(newValue));
  } else {
    view.setBigUint64(valueOffset, newValue);
  }
}

/**
 * Concatenate two Uint8Arrays into a single buffer.
 * Used for moof+mdat assembly.
 */
export function concatBuffers(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.byteLength + b.byteLength);
  result.set(a, 0);
  result.set(b, a.byteLength);
  return result;
}

// ─── Segment-level time range (timeline-owned append) ───────────────
//
// Supports the MseMediaSource's timeline index by deriving each moof's
// [startTime, endTime) from tfdt + {trun per-sample | tfhd default |
// trex default}. Returns per-moof ranges so multi-moof payloads are
// handled correctly; returns null on any unscorable moof so the caller
// drops the whole payload (unscored bytes must not reach MSE).
//
// @see ISO/IEC 14496-12 §8.8.7 (tfhd), §8.8.8 (trun), §8.8.3 (trex)

export interface SegmentTimeRange {
  readonly startTime: bigint;
  readonly endTime: bigint;
  readonly sampleCount: number;
}

/**
 * Sample defaults from a track's trex box in the init segment.
 *
 * The trex box body has a fixed layout — `default_sample_duration`,
 * `default_sample_size`, and `default_sample_flags` are at known offsets
 * and are always present on the wire (per ISO/IEC 14496-12 §8.8.3).
 *
 * A value of 0 for any field is treated as "no usable default" by the
 * resolution priority in `iterateTrunSamples`: per-sample value in trun
 * (if its flag is set) → tfhd default → trex default → 0. A
 * well-authored encoder fills these fields; 0 here means either the
 * encoder didn't, or the value genuinely is 0 (which for duration
 * implies variable-rate with per-sample durations in trun).
 */
export interface TrexDefaults {
  readonly trackId: number;
  readonly defaultSampleDuration: number;
  readonly defaultSampleSize: number;
  readonly defaultSampleFlags: number;
}

/** Reasons `readSegmentTimeRanges` gives up on a specific moof. */
export type DiagnosticKind =
  | 'multi-traf'
  | 'no-tfdt'
  | 'no-trun'
  | 'no-duration'
  | 'malformed-moof';

// tfhd flags (ISO/IEC 14496-12 §8.8.7)
const TFHD_FLAG_BASE_DATA_OFFSET = 0x000001;
const TFHD_FLAG_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_FLAG_DEFAULT_SAMPLE_DURATION = 0x000008;
const TFHD_FLAG_DEFAULT_SAMPLE_SIZE = 0x000010;
const TFHD_FLAG_DEFAULT_SAMPLE_FLAGS = 0x000020;
const TFHD_FLAG_DURATION_IS_EMPTY = 0x010000;
const TFHD_FLAG_DEFAULT_BASE_IS_MOOF = 0x020000;
/** Every tfhd flag that {@link readFirstSamplePresentationTime} accepts. */
const TFHD_KNOWN_FLAGS = TFHD_FLAG_BASE_DATA_OFFSET | TFHD_FLAG_SAMPLE_DESCRIPTION_INDEX
  | TFHD_FLAG_DEFAULT_SAMPLE_DURATION | TFHD_FLAG_DEFAULT_SAMPLE_SIZE | TFHD_FLAG_DEFAULT_SAMPLE_FLAGS
  | TFHD_FLAG_DURATION_IS_EMPTY | TFHD_FLAG_DEFAULT_BASE_IS_MOOF;

// trun flags (ISO/IEC 14496-12 §8.8.8)
const TRUN_FLAG_DATA_OFFSET = 0x000001;
const TRUN_FLAG_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_FLAG_SAMPLE_DURATION = 0x000100;
const TRUN_FLAG_SAMPLE_SIZE = 0x000200;
const TRUN_FLAG_SAMPLE_FLAGS = 0x000400;
const TRUN_FLAG_SAMPLE_CTO = 0x000800;
/** Every trun flag that {@link readFirstSamplePresentationTime} accepts. */
const TRUN_KNOWN_FLAGS = TRUN_FLAG_DATA_OFFSET | TRUN_FLAG_FIRST_SAMPLE_FLAGS | TRUN_FLAG_SAMPLE_DURATION
  | TRUN_FLAG_SAMPLE_SIZE | TRUN_FLAG_SAMPLE_FLAGS | TRUN_FLAG_SAMPLE_CTO;

/**
 * Compute the total sample duration contributed by one trun: the per-sample
 * durations if the trun carries them, else the tfhd default, else the trex
 * default, each applied to every sample.
 *
 * Playa's policy on top: a trex default of 0 is not a duration source. A trex
 * box always carries the field, and encoders that put durations in tfhd or
 * trun leave it 0, so a trun whose only source is that 0 is unscored instead
 * of being scored as zero-length.
 *
 * @returns `{ totalDuration, sampleCount, scored }` — `scored: false`
 *          means no duration source was usable for this trun.
 */
/**
 * Read the sample count and the summed per-sample durations of a trun with
 * CML's `readTrunTotals`, which creates no object per sample.
 * `readSegmentTimeRanges` runs on every appended fragment and needs nothing
 * else from the trun. CML rejects sample records that exceed the box, and
 * this reader applies the same count cap as {@link readTrunGuarded}.
 */
function readTrunTotalsCapped(cursor: BoxCursor): TrackRunTotals {
  const totals = readTrunTotals(cursor);
  if (totals.sampleCount > MAX_TRUN_SAMPLE_COUNT) {
    throw new RangeError(`trun sample_count ${totals.sampleCount} exceeds ${MAX_TRUN_SAMPLE_COUNT}`);
  }
  return totals;
}

function computeTrunDuration(
  trun: TrackRunTotals,
  tfhdDefault: number | undefined,
  trexDefault: number | undefined,
): { totalDuration: bigint; sampleCount: number; scored: boolean } {
  const { sampleCount, totalSampleDuration } = trun;
  if (totalSampleDuration !== undefined) {
    return { totalDuration: BigInt(totalSampleDuration), sampleCount, scored: true };
  }

  const fallback = tfhdDefault ?? (trexDefault !== undefined && trexDefault > 0 ? trexDefault : undefined);
  if (fallback === undefined) return { totalDuration: 0n, sampleCount, scored: false };
  return { totalDuration: BigInt(sampleCount) * BigInt(fallback), sampleCount, scored: true };
}

/**
 * Read ranges from every moof in the payload.
 *
 * Tri-state return:
 *   - `null`: at least one moof was found but could not be fully
 *             scored (missing tfdt, missing trun, no duration source,
 *             multi-traf, malformed). Caller MUST drop the whole
 *             payload — appending unscored bytes would bypass the
 *             overlap check.
 *   - `[]`:   no moofs in the payload (init segment, mdat-only,
 *             unknown). Caller fails open.
 *   - `[r1,...]`: every moof scored successfully. Caller checks each
 *             range against its timeline before appending.
 *
 * The top-level walk is local and tolerant: a moof whose declared size
 * overruns the payload is clamped to the bytes present (the conformance
 * corpus pins this). Its children are read with CML.
 *
 * @param segment Payload bytes (may start with styp/sidx prefix).
 * @param trex Track's trex defaults from the init segment, if known.
 * @param onDiagnostic Optional callback for per-moof failure signals.
 *                     Caller is responsible for deduping (warn-once).
 */
export function readSegmentTimeRanges(
  segment: Uint8Array,
  trex?: TrexDefaults,
  onDiagnostic?: (kind: DiagnosticKind, detail: string) => void,
): readonly SegmentTimeRange[] | null {
  const ranges: SegmentTimeRange[] = [];
  let moofCount = 0;
  let anyUnscorable = false;

  const emit = (kind: DiagnosticKind, detail: string) => {
    onDiagnostic?.(kind, detail);
    anyUnscorable = true;
  };

  let pos = 0;
  while (pos + 8 <= segment.byteLength) {
    const type = boxType(segment, pos);
    const size = boxSize(segment, pos);
    if (size < 8) break; // malformed top level, stop walking
    if (type !== 'moof') {
      pos += size;
      continue;
    }

    moofCount++;
    const moofStart = pos;
    const moof = segment.subarray(pos, pos + size);
    pos += size;

    const trafs = readTrafs(moof, readTrunTotalsCapped);
    if (!trafs) {
      emit('malformed-moof', `moof at ${moofStart}: a child box is too short for its fields`);
      continue;
    }

    if (trafs.length === 0) {
      emit('no-trun', `moof at ${moofStart}: no traf`);
      continue;
    }
    if (trafs.length > 1) {
      emit('multi-traf', `moof at ${moofStart}: ${trafs.length} traf boxes (only first supported)`);
      continue;
    }

    const traf = trafs[0]!;
    if (!traf.tfdt) {
      emit('no-tfdt', `moof at ${moofStart}: traf has no tfdt`);
      continue;
    }
    if (traf.truns.length === 0) {
      emit('no-trun', `moof at ${moofStart}: traf has no trun`);
      continue;
    }

    const bmd = traf.tfdt.box.baseMediaDecodeTime;

    // Resolve per-sample duration source for this moof's truns.
    const tfhdDefault = traf.tfhd?.box.defaultSampleDuration;
    const trexDefault = trex?.defaultSampleDuration;

    let totalDuration = 0n;
    let totalSamples = 0;
    let allTrunsScored = true;
    for (const trun of traf.truns) {
      const r = computeTrunDuration(trun.box, tfhdDefault, trexDefault);
      if (!r.scored) {
        allTrunsScored = false;
        break;
      }
      totalDuration += r.totalDuration;
      totalSamples += r.sampleCount;
    }
    if (!allTrunsScored) {
      emit(
        'no-duration',
        `moof at ${moofStart}: no duration resolvable from trun/tfhd/trex`,
      );
      continue;
    }

    ranges.push({
      startTime: bmd,
      endTime: bmd + totalDuration,
      sampleCount: totalSamples,
    });
  }

  if (moofCount === 0) return [];
  if (anyUnscorable) return null;
  return ranges;
}

/**
 * Read trex defaults for every track declared in an init segment's
 * moov → mvex → trex chain.
 *
 * @returns Map keyed by track_id. Empty if no mvex present, or if the init is
 *          malformed (a box too short for its fields, or a trex declaring a
 *          size past its mvex, is never read from a following sibling).
 */
export function readTrexDefaults(initSegment: Uint8Array): Map<number, TrexDefaults> {
  const result = new Map<number, TrexDefaults>();
  try {
    for (const trexBox of seekIsoBoxes(cursorOver(initSegment), ['moov', 'mvex', 'trex'])) {
      const trex = readTrex(trexBox);
      result.set(trex.trackId, {
        trackId: trex.trackId,
        defaultSampleDuration: trex.defaultSampleDuration,
        defaultSampleSize: trex.defaultSampleSize,
        defaultSampleFlags: trex.defaultSampleFlags,
      });
    }
  } catch {
    return new Map();
  }

  return result;
}

/**
 * Read the media timescale from an init segment's
 * moov → trak → mdia → mdhd chain.
 *
 * CMAF init segments carry one track each, so the first mdhd found is
 * the track's timescale (video: e.g. 90000; audio: the sample rate).
 *
 * @returns The mdhd timescale, or null if no mdhd is present, its version is
 *          not 0 or 1, or its timescale is 0.
 */
export function readMdhdTimescale(initSegment: Uint8Array): number | null {
  try {
    // seekIsoBox moves on to the next moov, trak or mdia when one has no mdhd.
    const mdhdBox = seekIsoBox(cursorOver(initSegment), ['moov', 'trak', 'mdia', 'mdhd']);
    if (!mdhdBox) return null;
    const mdhd = readMdhd(mdhdBox);
    if (mdhd.version !== 0 && mdhd.version !== 1) return null;
    return mdhd.timescale === 0 ? null : mdhd.timescale;
  } catch {
    return null;
  }
  return null;
}

/**
 * Read the baseMediaDecodeTime from a CMAF segment that may have prefix
 * boxes (styp, sidx) before the moof.
 *
 * @returns { bmd, mdatSize } or null if no moof/tfdt found. mdatSize is
 *          the mdat box size if present (useful for diagnosing size
 *          anomalies); null if the segment doesn't include one.
 */
export function peekSegmentMetadata(segment: Uint8Array): {
  bmd: bigint | null;
  mdatSize: number | null;
} | null {
  if (segment.byteLength < 8) return null;

  // Walk top-level boxes to find moof + mdat.
  let moofOffset: number | null = null;
  let moofSize = 0;
  let mdatSize: number | null = null;

  let pos = 0;
  while (pos + 8 <= segment.byteLength) {
    const t = boxType(segment, pos);
    const s = boxSize(segment, pos);
    if (s < 8) break; // malformed
    if (t === 'moof' && moofOffset === null) {
      moofOffset = pos;
      moofSize = s;
    } else if (t === 'mdat' && mdatSize === null) {
      mdatSize = s;
    }
    pos += s;
  }

  if (moofOffset === null) return { bmd: null, mdatSize };
  const bmd = readBaseMediaDecodeTime(segment.subarray(moofOffset, moofOffset + moofSize));
  return { bmd, mdatSize };
}

// ─── HEVC NAL helpers ────────────────────────────────────────────────
//
// HEVC samples in CMAF use length-prefixed (HVCC) framing inside mdat:
// each NAL is preceded by a 4-byte big-endian length field (the
// "lengthSizeMinusOne" in hvcC is 3 → 4-byte lengths).
//
// HEVC NAL unit header (2 bytes):
//   forbidden_zero_bit (1) | nal_unit_type (6) | nuh_layer_id high (1)
//   nuh_layer_id low (5)   | nuh_temporal_id_plus1 (3)
//
// Relevant nal_unit_type values for splice / random-access decisions:
//   0    TRAIL_N        non-reference trailing picture
//   1    TRAIL_R        reference trailing picture
//   2-7  TSA_N..RADL_R  temporal sublayer / leading-decodable
//   8    RASL_N         non-reference leading-skipped picture
//   9    RASL_R         reference leading-skipped picture
//   16-18 BLA*          broken-link access (random-access)
//   19   IDR_W_RADL     IDR with possible RADL leading pictures
//   20   IDR_N_LP       IDR with no leading pictures
//   21   CRA            clean random access
//   32-34 VPS/SPS/PPS   parameter sets
//   35   AUD            access unit delimiter
//   39/40 PREFIX_SEI/SUFFIX_SEI
//
// VCL (video coding layer) range is 0..31. NAL types 32+ are non-VCL.
//
// @see ITU-T H.265 §7.3.1.2 (NAL unit header)
// @see ISO/IEC 14496-15 §8 (HEVC sample structure)

/** HEVC NAL unit type codes used by the RASL-strip path. */
export const HevcNalType = {
  RASL_N: 8,
  RASL_R: 9,
  IDR_W_RADL: 19,
  IDR_N_LP: 20,
  CRA: 21,
} as const;

/**
 * Extract the HEVC `nal_unit_type` from the first byte of a NAL unit's
 * RBSP. Returns -1 if the unit is too short to contain a valid header.
 */
export function getHevcNalType(nalUnit: Uint8Array): number {
  if (nalUnit.byteLength < 1) return -1;
  return (nalUnit[0]! >> 1) & 0x3f;
}

/** True for HEVC VCL NAL types (0..31). Non-VCL is 32+. */
export function isHevcVclNalType(nalType: number): boolean {
  return nalType >= 0 && nalType <= 31;
}

/** True for HEVC RASL pictures (NAL types 8 and 9). */
export function isHevcRaslNalType(nalType: number): boolean {
  return nalType === HevcNalType.RASL_N || nalType === HevcNalType.RASL_R;
}

/** True for HEVC CRA pictures (NAL type 21). */
export function isHevcCraNalType(nalType: number): boolean {
  return nalType === HevcNalType.CRA;
}

/**
 * Walk the length-prefixed (HVCC, 4-byte lengths) NAL units inside a
 * single sample's bytes and return the type of the first VCL NAL.
 * Returns null if no VCL NAL is found (e.g., a sample that contains
 * only parameter sets / SEIs — uncommon at the sample level but
 * possible in malformed feeds).
 *
 * Bounded walk: stops on length-zero or buffer underrun rather than
 * throwing, so a malformed sample yields null instead of crashing the
 * pipeline.
 */
export function firstHevcVclNalType(sampleBytes: Uint8Array): number | null {
  let pos = 0;
  while (pos + 5 <= sampleBytes.byteLength) {
    const len = readU32(sampleBytes, pos);
    pos += 4;
    if (len === 0 || pos + len > sampleBytes.byteLength) return null;
    const nalType = getHevcNalType(sampleBytes.subarray(pos, pos + 1));
    if (isHevcVclNalType(nalType)) return nalType;
    pos += len;
  }
  return null;
}

// ─── Per-sample iteration over trun ──────────────────────────────────

/** tfhd-derived defaults used by the sample iterator. */
export interface TfhdDefaults {
  readonly defaultSampleDuration?: number;
  readonly defaultSampleSize?: number;
  readonly defaultSampleFlags?: number;
}

/**
 * Read a single standalone box (header included) with a CML reader. Returns
 * undefined when the first box of `box` is not of `type` or is too short for
 * its fields.
 */
function readSingleBox<B>(box: Uint8Array, type: string, reader: (cursor: BoxCursor) => B): B | undefined {
  const [first] = iterateChildBoxes(cursorOver(box));
  if (first?.[0] !== type) return undefined;
  try {
    return reader(first[1]);
  } catch {
    return undefined;
  }
}

/** The flags-gated defaults of a parsed tfhd, with only the present keys set. */
function tfhdDefaults(tfhd: TfhdBox): TfhdDefaults {
  const out: { defaultSampleDuration?: number; defaultSampleSize?: number; defaultSampleFlags?: number } = {};
  if (tfhd.defaultSampleDuration !== undefined) out.defaultSampleDuration = tfhd.defaultSampleDuration;
  if (tfhd.defaultSampleSize !== undefined) out.defaultSampleSize = tfhd.defaultSampleSize;
  if (tfhd.defaultSampleFlags !== undefined) out.defaultSampleFlags = tfhd.defaultSampleFlags;
  return out;
}

/**
 * Parse tfhd flags-gated default fields. Layout per §8.8.7:
 *   header(8) + version(1) + flags(3) + track_ID(4) +
 *   [base_data_offset(8)            if 0x000001] +
 *   [sample_description_index(4)    if 0x000002] +
 *   [default_sample_duration(4)     if 0x000008] +
 *   [default_sample_size(4)         if 0x000010] +
 *   [default_sample_flags(4)        if 0x000020]
 *
 * Returns `{}` for a tfhd too short for the fields its flags announce.
 */
export function parseTfhdDefaults(box: Uint8Array): TfhdDefaults {
  const tfhd = readSingleBox(box, 'tfhd', readTfhd);
  return tfhd ? tfhdDefaults(tfhd) : {};
}

/** One sample's metadata as resolved from trun + tfhd + trex. */
export interface TrunSample {
  /** Index within the trun (0-based). */
  readonly index: number;
  /** Byte offset into the mdat *payload* (i.e., after the 8-byte mdat header). */
  readonly mdatOffset: number;
  /** Sample size in bytes. */
  readonly size: number;
  /** Sample duration in track timescale ticks. */
  readonly duration: number;
  /**
   * Composition time offset (signed in v1, unsigned in v0).
   * 0 if not present and no default applies.
   */
  readonly ctsOffset: number;
  /**
   * 32-bit `sample_flags` word. 0 if neither per-sample flags nor a
   * tfhd/trex default are available. The first sample uses
   * `first_sample_flags` (trun flag 0x000004) when present.
   */
  readonly flags: number;
}

/**
 * Resolve the samples of a parsed trun against tfhd and trex defaults.
 *
 * CML's `resolveTrunSamples` applies the priority of §8.8.8 / §8.8.7: the
 * per-sample value in trun, then the tfhd default, then the trex default.
 * Playa's policy on top of it:
 *   - a field that no box supplies is 0,
 *   - `first_sample_flags` wins for sample 0 even when the trun also carries
 *     per-sample flags (the spec forbids that combination; CML lets the
 *     per-sample field win),
 *   - each sample carries its index and its offset into the mdat payload.
 */
function resolveTrunSamples(trun: TrunBox, tfhd: TfhdDefaults, trex?: TrexDefaults): TrunSample[] {
  const resolved = resolveCmlTrunSamples(trun, tfhd, trex);
  const out: TrunSample[] = [];
  let mdatOffset = 0;
  for (let i = 0; i < resolved.length; i++) {
    const sample = resolved[i]!;
    const size = sample.sampleSize ?? 0;
    const flags = i === 0 && trun.firstSampleFlags !== undefined
      ? trun.firstSampleFlags
      : sample.sampleFlags ?? 0;
    out.push({
      index: i,
      mdatOffset,
      size,
      duration: sample.sampleDuration ?? 0,
      ctsOffset: sample.sampleCompositionTimeOffset,
      flags,
    });
    mdatOffset += size;
  }
  return out;
}

/**
 * Iterate samples described by a single trun box. Yields metadata
 * needed to slice the corresponding bytes out of mdat for re-packing.
 *
 * Resolution priority (per §8.8.8 / §8.8.7):
 *   - per-sample value in trun (if its flag is set)
 *   - tfhd default (if its flag is set)
 *   - trex default (last resort)
 *
 * Returns null if the trun is malformed (sample_count exceeds the
 * remaining bytes for the declared per-sample fields). Caller must
 * fall back to leaving the fragment untouched.
 */
export function iterateTrunSamples(
  trun: Uint8Array,
  tfhd: TfhdDefaults,
  trex?: TrexDefaults,
): readonly TrunSample[] | null {
  const parsed = readSingleBox(trun, 'trun', readTrunGuarded);
  if (!parsed) return null;
  return resolveTrunSamples(parsed, tfhd, trex);
}

// ─── Fragment rewriter (drop samples by keep-mask) ──────────────────

/**
 * Locate the first moof and the immediately-following mdat in a CMAF
 * segment payload. Tolerates a styp / sidx prefix.
 *
 * Returns `null` if either box is missing or the segment is malformed.
 */
function locateMoofMdat(segment: Uint8Array): {
  moofOffset: number; moofSize: number;
  mdatOffset: number; mdatSize: number;
} | null {
  let pos = 0;
  let moofOffset = -1;
  let moofSize = 0;
  let mdatOffset = -1;
  let mdatSize = 0;
  while (pos + 8 <= segment.byteLength) {
    const t = boxType(segment, pos);
    const s = boxSize(segment, pos);
    if (s < 8) return null;
    if (t === 'moof' && moofOffset === -1) {
      moofOffset = pos;
      moofSize = s;
    } else if (t === 'mdat' && moofOffset !== -1 && mdatOffset === -1) {
      mdatOffset = pos;
      mdatSize = s;
    }
    pos += s;
  }
  if (moofOffset === -1 || mdatOffset === -1) return null;
  return { moofOffset, moofSize, mdatOffset, mdatSize };
}

/**
 * Locate the single traf inside a moof, plus its tfhd and trun. Returns
 * `null` for shapes the rewriter doesn't handle (multi-traf, multi-trun,
 * malformed). Caller falls back to leaving the fragment untouched.
 *
 * Offsets are relative to the moof's first byte.
 */
function locateTrafBoxes(moof: Uint8Array): {
  trafOffset: number; trafSize: number;
  tfhd: TfhdBox;
  trun: TrunBox; trunOffset: number; trunSize: number;
} | null {
  if (moof.byteLength < 8) return null;
  const trafs = readTrafs(moof, readTrunGuarded);
  if (!trafs || trafs.length !== 1) return null;
  const traf = trafs[0]!;

  const { tfhd, truns } = traf;
  if (!tfhd || truns.length !== 1) return null;
  const trun = truns[0]!;
  return {
    trafOffset: traf.start, trafSize: traf.end - traf.start,
    tfhd: tfhd.box,
    trun: trun.box, trunOffset: trun.start, trunSize: trun.end - trun.start,
  };
}

/**
 * Build a new trun box that keeps only the samples for which
 * `keepMask[i] === true`. Preserves the original version, the
 * `data_offset` and `first_sample_flags` prelude flags, and the
 * `sample_size` / `sample_flags` / `sample_cto` per-sample fields.
 *
 * The output **always** has `TRUN_FLAG_SAMPLE_DURATION` set with
 * explicit per-sample durations, even when the input relied on
 * `default_sample_duration` from tfhd/trex. Resolved per-sample
 * durations come from `samples[i].duration` (which `iterateTrunSamples`
 * already factored in defaults for). This lets the rewriter extend the
 * last kept sample's duration to absorb dropped samples' decode time —
 * otherwise the fragment ends short and the next fragment's bmd leaves
 * a presentation-time gap that stalls MSE-style demuxers.
 *
 * `data_offset` (when its flag is set) is signed and, in CMAF profiles
 * that use `default_base_is_moof` (the norm), measured from moof start.
 * Since rewriting the trun is the only thing that changes the moof
 * size, the mdat that follows shifts earlier (or later) by exactly the
 * trun's size delta — so `data_offset` is rebased by the same delta to
 * keep pointing at the same mdat byte.
 *
 * Caller is responsible for validating that `keepMask.length` matches
 * the original sample_count and that `samples.length` matches too.
 */
function rewriteTrun(
  trun: Uint8Array,
  keepMask: readonly boolean[],
  samples: readonly TrunSample[],
  bumpLastDurationBy: number,
): Uint8Array {
  const view = new DataView(trun.buffer, trun.byteOffset, trun.byteLength);
  const inFlags = (view.getUint8(9) << 16) | (view.getUint8(10) << 8) | view.getUint8(11);

  // Input layout: size(4) + 'trun'(4) + version+flags(4) + sample_count(4)
  // = 16 bytes; followed by optional data_offset(4), first_sample_flags(4),
  // then per-sample records in field order [duration?, size?, flags?, cto?].
  const hasDataOffset = (inFlags & TRUN_FLAG_DATA_OFFSET) !== 0;
  const hasFirstSampleFlags = (inFlags & TRUN_FLAG_FIRST_SAMPLE_FLAGS) !== 0;
  const inHasPerDuration = (inFlags & TRUN_FLAG_SAMPLE_DURATION) !== 0;
  const hasPerSize = (inFlags & TRUN_FLAG_SAMPLE_SIZE) !== 0;
  const hasPerFlags = (inFlags & TRUN_FLAG_SAMPLE_FLAGS) !== 0;
  const hasPerCto = (inFlags & TRUN_FLAG_SAMPLE_CTO) !== 0;
  const prelude = 16 + (hasDataOffset ? 4 : 0) + (hasFirstSampleFlags ? 4 : 0);
  const inRecordSize = (inHasPerDuration ? 4 : 0) + (hasPerSize ? 4 : 0)
    + (hasPerFlags ? 4 : 0) + (hasPerCto ? 4 : 0);

  // Output layout always carries per-sample durations. Other field flags
  // are preserved from the input.
  const outFlags = inFlags | TRUN_FLAG_SAMPLE_DURATION;
  const outRecordSize = 4 /* sample_duration */
    + (hasPerSize ? 4 : 0) + (hasPerFlags ? 4 : 0) + (hasPerCto ? 4 : 0);

  let keptCount = 0;
  let lastKeptIndex = -1;
  for (let i = 0; i < keepMask.length; i++) {
    if (keepMask[i]) { keptCount++; lastKeptIndex = i; }
  }

  const newSize = prelude + keptCount * outRecordSize;
  const trunDelta = newSize - trun.byteLength; // negative when shrinking, 0 if no-op
  const out = new Uint8Array(newSize);
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
  // Copy prelude (box size, type, version+flags, sample_count, optional
  // data_offset + first_sample_flags). We patch fields below.
  out.set(trun.subarray(0, prelude), 0);
  writeU32(out, 0, newSize);
  // Patch flags to include TRUN_FLAG_SAMPLE_DURATION if input lacked it.
  out[9] = (outFlags >> 16) & 0xff;
  out[10] = (outFlags >> 8) & 0xff;
  out[11] = outFlags & 0xff;
  // Patch sample_count
  writeU32(out, 12, keptCount);
  // Re-anchor data_offset by the trun's overall size change. The
  // surrounding moof shrinks/grows by `trunDelta`, mdat shifts by the
  // same amount, so the offset (relative to moof start under
  // default_base_is_moof) must shift by `trunDelta`.
  if (hasDataOffset && trunDelta !== 0) {
    const oldOffset = view.getInt32(16);
    outView.setInt32(16, oldOffset + trunDelta);
  }

  // Write per-sample records. Duration is always written first
  // (sourced from samples[i].duration so defaults are honored).
  // Subsequent fields are byte-copied from the input record.
  let writePos = prelude;
  for (let i = 0; i < keepMask.length; i++) {
    if (!keepMask[i]) continue;
    const baseDuration = samples[i]!.duration;
    const duration = (i === lastKeptIndex)
      ? baseDuration + bumpLastDurationBy
      : baseDuration;
    writeU32(out, writePos, duration);
    writePos += 4;

    // Copy size / flags / cto verbatim from input record (skip its
    // duration field if it had one).
    let srcOffset = prelude + i * inRecordSize + (inHasPerDuration ? 4 : 0);
    const tailLen = (hasPerSize ? 4 : 0) + (hasPerFlags ? 4 : 0) + (hasPerCto ? 4 : 0);
    out.set(trun.subarray(srcOffset, srcOffset + tailLen), writePos);
    writePos += tailLen;
  }
  return out;
}

/**
 * Rewrite a CMAF fragment to drop a subset of samples chosen by
 * `shouldDrop(sample, sampleBytes)`. Returns the new segment bytes
 * (preserving any styp/sidx prefix and trailing boxes verbatim) or
 * `null` if:
 *   - the segment has no moof/mdat,
 *   - the moof has multi-traf or multi-trun,
 *   - the trun is malformed,
 *   - mdat is too small to contain the declared samples,
 *   - no samples would be dropped (caller can short-circuit on null).
 *
 * Pure: does not mutate the input.
 *
 * Sample-table surgery includes:
 *   - rewriting `trun.sample_count` and per-sample arrays
 *   - shrinking the mdat by the dropped samples' bytes
 *   - patching mdat box size, traf box size, and moof box size in turn
 *
 * Note on `tfhd.base_data_offset` / `trun.data_offset`: when the moof
 * shrinks, any absolute `base_data_offset` would need re-anchoring.
 * We do NOT support fragments that set tfhd flag 0x000001
 * (BASE_DATA_OFFSET) — return `null` in that case so the caller falls
 * back to the original. CMAF segments routinely use the
 * `default_base_is_moof` flag (0x020000) instead, where mdat data is
 * implicitly relative to moof; our rewrite preserves that.
 */
export function rewriteFragmentDropSamples(
  segment: Uint8Array,
  shouldDrop: (sample: TrunSample, sampleBytes: Uint8Array) => boolean,
  trex?: TrexDefaults,
): Uint8Array | null {
  const loc = locateMoofMdat(segment);
  if (!loc) return null;

  const moof = segment.subarray(loc.moofOffset, loc.moofOffset + loc.moofSize);
  const mdatPayload = segment.subarray(
    loc.mdatOffset + 8,
    loc.mdatOffset + loc.mdatSize,
  );

  const traf = locateTrafBoxes(moof);
  if (!traf) return null;

  // Reject fragments using absolute base_data_offset — re-anchoring is
  // out of scope for this rewriter.
  if ((traf.tfhd.flags & TFHD_FLAG_BASE_DATA_OFFSET) !== 0) return null;

  const trunBox = moof.subarray(traf.trunOffset, traf.trunOffset + traf.trunSize);
  const samples = resolveTrunSamples(traf.trun, tfhdDefaults(traf.tfhd), trex);

  // Validate mdat is large enough for the declared samples
  let totalSampleBytes = 0;
  for (const s of samples) totalSampleBytes += s.size;
  if (totalSampleBytes > mdatPayload.byteLength) return null;

  // Build keep-mask. Track dropped sample bytes (for mdat resize) and
  // dropped sample durations (so we can extend the last kept sample to
  // absorb the time hole — otherwise the next fragment's bmd leaves a
  // presentation-time gap that stalls MSE-style demuxers).
  const keepMask: boolean[] = new Array(samples.length);
  let droppedCount = 0;
  let droppedBytes = 0;
  let droppedDuration = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const bytes = mdatPayload.subarray(s.mdatOffset, s.mdatOffset + s.size);
    const drop = shouldDrop(s, bytes);
    keepMask[i] = !drop;
    if (drop) {
      droppedCount++;
      droppedBytes += s.size;
      droppedDuration += s.duration;
    }
  }
  if (droppedCount === 0) return null;

  // Rewrite trun with kept samples only. Bumps the last kept sample's
  // duration so the fragment ends where the publisher said it would.
  // Output trun always includes per-sample durations (added if absent
  // in the input), sourced from the resolved `samples[i].duration`.
  const newTrun = rewriteTrun(trunBox, keepMask, samples, droppedDuration);
  const trunDelta = newTrun.byteLength - trunBox.byteLength; // can be + or -

  // Rewrite traf: copy through, splicing newTrun in place of old trun
  const newTrafSize = traf.trafSize + trunDelta;
  const newTraf = new Uint8Array(newTrafSize);
  // Copy traf header + everything before trun
  const trunRelInTraf = traf.trunOffset - traf.trafOffset;
  newTraf.set(moof.subarray(traf.trafOffset, traf.trafOffset + trunRelInTraf), 0);
  // Copy newTrun
  newTraf.set(newTrun, trunRelInTraf);
  // Copy everything after old trun (trailing boxes, e.g., sbgp, subs)
  const oldTrunEnd = traf.trunOffset + traf.trunSize;
  const trafEnd = traf.trafOffset + traf.trafSize;
  newTraf.set(
    moof.subarray(oldTrunEnd, trafEnd),
    trunRelInTraf + newTrun.byteLength,
  );
  // Patch traf size
  writeU32(newTraf, 0, newTrafSize);

  // Rewrite moof: copy through, splicing newTraf in place of old traf
  const newMoofSize = loc.moofSize + trunDelta;
  const newMoof = new Uint8Array(newMoofSize);
  const trafRelInMoof = traf.trafOffset; // moof is moof.subarray, traf.trafOffset is relative to moof start
  newMoof.set(moof.subarray(0, trafRelInMoof), 0);
  newMoof.set(newTraf, trafRelInMoof);
  newMoof.set(
    moof.subarray(trafRelInMoof + traf.trafSize, loc.moofSize),
    trafRelInMoof + newTrafSize,
  );
  writeU32(newMoof, 0, newMoofSize);

  // Rewrite mdat: keep only the bytes of kept samples, in order
  const newMdatPayloadSize = mdatPayload.byteLength - droppedBytes;
  const newMdat = new Uint8Array(8 + newMdatPayloadSize);
  writeU32(newMdat, 0, 8 + newMdatPayloadSize);
  newMdat[4] = 0x6d; newMdat[5] = 0x64; newMdat[6] = 0x61; newMdat[7] = 0x74; // 'mdat'
  let writePos = 8;
  for (let i = 0; i < samples.length; i++) {
    if (!keepMask[i]) continue;
    const s = samples[i]!;
    newMdat.set(mdatPayload.subarray(s.mdatOffset, s.mdatOffset + s.size), writePos);
    writePos += s.size;
  }

  // Stitch back: prefix (styp/sidx) + newMoof + newMdat + trailing
  const prefix = segment.subarray(0, loc.moofOffset);
  const trailing = segment.subarray(loc.mdatOffset + loc.mdatSize);
  const out = new Uint8Array(
    prefix.byteLength + newMoof.byteLength + newMdat.byteLength + trailing.byteLength,
  );
  let o = 0;
  out.set(prefix, o); o += prefix.byteLength;
  out.set(newMoof, o); o += newMoof.byteLength;
  out.set(newMdat, o); o += newMdat.byteLength;
  out.set(trailing, o);
  return out;
}
