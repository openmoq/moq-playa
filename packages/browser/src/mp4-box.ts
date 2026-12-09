/**
 * MP4/ISO BMFF box parsing utilities.
 *
 * Pure functions for reading, writing, and filtering MP4 box structures.
 * Used by both CmafAssembler (moof/mdat pairing) and MseMediaSource
 * (init segment filtering).
 *
 * Box structure and field parsing is delegated to `@svta/cml-iso-bmff`
 * version 2: boxes are located with its read cursor (`seekIsoBox`,
 * `iterateChildBoxes`) and their fields are read with the tfhd/tfdt/trun/trex/mdhd
 * readers. The cursor carries each box's byte range, and the
 * `readInt64AsBigInt` option keeps `tfdt.baseMediaDecodeTime` an exact
 * `bigint`. The two validators, `readSegmentTimeRanges` and
 * `readFirstSamplePresentationTime`, create their cursor with the
 * `truncated: 'throw'` option of version 2.1, so a box with a size below its
 * header size, or past the end of its parent, is an error and not the end of
 * the walk. What stays local is Playa policy, not parsing:
 *
 *   - Top-level segment framing (`readSegmentTimeRanges`, `peekSegmentMetadata`,
 *     `locateMoofMdat`) is a local walk. `readSegmentTimeRanges` clamps an
 *     overrunning top-level moof to the buffer (the conformance corpus pins
 *     that behaviour), whereas CML stops before a box that overruns its
 *     container.
 *   - `readFirstSamplePresentationTime` is an exact-layout validator. CML
 *     walks the boxes and reads the tfhd and tfdt fields. The strict rules
 *     (one moof, one traf, known versions and flags, exact box sizes, no
 *     `size == 0` or largesize header) are checks on the cursor positions and
 *     on the fields that CML returns.
 *   - The init segment filter reads hdlr.handler_type, tkhd.track_ID and
 *     trex.track_ID at their fixed offsets. CML's `readHdlr`, `readTkhd` and
 *     `readTrex` need the whole box, and a short box in a trak that is
 *     dropped must not stop the filter.
 *   - `trun` is read through a guard that caps `sample_count`. CML's `readTrun`
 *     already rejects a count whose sample records do not fit the box.
 *   - Sample resolution uses CML's `resolveTrunSamples` with Playa's policy
 *     on top: a trex default of 0 is not a duration source for the overlap
 *     check, and an unresolved field is 0.
 *   - The sample-dropping rewriter (`rewriteFragmentDropSamples`) and the
 *     init segment filter rebuild boxes with CML's writers: an edited box is
 *     written from a box object and every other box is copied as a raw box,
 *     so CML computes each box size.
 *   - The tfdt patch writes one field in place through the cursor's `view`.
 *   - The HEVC NAL helpers are codec-layer, not ISO BMFF.
 *
 * Malformed input yields null/empty, never a throw. CML's readers throw a
 * RangeError on a box too short for its fields, so each parse is wrapped and
 * a RangeError is treated as "malformed". Any other error is a defect and is
 * rethrown. `patchBaseMediaDecodeTime` throws a RangeError for a value that
 * does not fit the tfdt version: that is a caller error, not malformed input.
 *
 * @see ISO/IEC 14496-12 (ISO Base Media File Format)
 * @module
 */

import {
  beginIsoBox,
  createIsoBoxReadCursor,
  createIsoBoxWriteCursor,
  endIsoBox,
  iterateChildBoxes,
  readInt64AsBigInt,
  readMdhd,
  readTfdt,
  readTfhd,
  readTrex,
  readTrun,
  readTrunTotals,
  readUint24,
  readUint32,
  readUint8,
  resolveTrunSamples as resolveCmlTrunSamples,
  seekIsoBox,
  seekIsoBoxes,
  writeBytes,
  writeChildBoxes,
  writeIsoBox,
  writeIsoBoxes,
  writeTrun,
  type IsoBoxReadCursor,
  type IsoBoxType,
  type ParsedIsoBox,
  type TrackFragmentBaseMediaDecodeTimeBox,
  type TrackRunBox,
  type TrackRunSample,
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

type TfdtBox = TrackFragmentBaseMediaDecodeTimeBox<bigint>;

/**
 * What a CML walk does before a truncated box: a box with a size below its
 * header size, or a size past the end of its parent. With `'stop'`, the walk
 * ends with no error. With `'throw'`, the walk throws a RangeError.
 */
type Truncated = 'stop' | 'throw';

/**
 * A cursor at the first byte of `data`. Every cursor that a walk creates from
 * it has the same `truncated` option.
 */
function cursorOver(data: Uint8Array, truncated: Truncated = 'stop'): BoxCursor {
  return createIsoBoxReadCursor(data, { int64: readInt64AsBigInt, truncated });
}

/**
 * Rethrow `error` unless it is a RangeError. CML throws a RangeError for
 * malformed data, so any other error is a defect, and a caller must not
 * report it as malformed input.
 */
function rethrowUnlessRangeError(error: unknown): asserts error is RangeError {
  if (!(error instanceof RangeError)) throw error;
}

/** The bytes of a box (header included) as a view into the cursor's buffer. */
function boxBytes(box: BoxCursor): Uint8Array {
  return new Uint8Array(box.view.buffer, box.view.byteOffset + box.start, box.end - box.start);
}

/**
 * The child boxes of `parent` for a CML writer. `edit` returns the box object
 * that replaces a child, `null` to drop the child, or `undefined` to copy the
 * child unchanged as a raw box. Children are read from `parent.pos`, and the
 * list ends before a child that overruns `parent`.
 *
 * With `keepTail`, the bytes after the last complete child are copied
 * unchanged too. They are not a box: padding, or a child that overruns
 * `parent`.
 */
function editChildBoxes(
  parent: BoxCursor,
  edit: (type: IsoBoxType, child: BoxCursor) => ParsedIsoBox | null | undefined,
  keepTail = false,
): ParsedIsoBox[] {
  const boxes: ParsedIsoBox[] = [];
  let end = parent.pos;
  for (const [type, child] of iterateChildBoxes(parent)) {
    end = child.end;
    const edited = edit(type, child);
    if (edited !== null) boxes.push(edited ?? { type, bytes: boxBytes(child) });
  }
  if (keepTail && end < parent.end) {
    const { view } = parent;
    const tail = new Uint8Array(view.buffer, view.byteOffset + end, parent.end - end);
    // CML's writeChildBoxes copies a byte array unchanged, but the type of a
    // container's `boxes` field lists only boxes.
    boxes.push(tail as unknown as ParsedIsoBox);
  }
  return boxes;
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
  /** The last tfhd, if any. */
  readonly tfhd: Located<TfhdHeader> | undefined;
  /** The last tfdt, if any. */
  readonly tfdt: Located<TfdtBox> | undefined;
  readonly truns: readonly Located<T>[];
}

/**
 * Read the last tfhd, the last tfdt and every trun of every traf in a moof
 * (header included). `readTrunBox` reads each trun, so a caller that needs
 * only durations does not pay for one object per sample. The moof's declared
 * size is not consulted: its children are read from byte 8 to the end of
 * `moof`, so the caller passes a moof it has already bounded.
 *
 * The walk uses `truncated: 'throw'`, so a truncated child of the moof or of
 * a traf is an error.
 *
 * @throws RangeError when one of those boxes is too short for its fields, a
 *   tfdt has an unsupported version, a trun fails the guard, or the moof or a
 *   traf has a truncated child. The message names the cause.
 */
function readTrafs<T>(
  moof: Uint8Array,
  readTrunBox: (cursor: BoxCursor) => T,
): TrafBoxes<T>[] {
  const moofBody = cursorOver(moof, 'throw');
  moofBody.pos = 8;
  return seekIsoBoxes(moofBody, ['traf']).map((traf) => {
    const tfhd = seekIsoBoxes(traf, ['tfhd']).at(-1);
    const tfdt = seekIsoBoxes(traf, ['tfdt']).at(-1);
    return {
      start: traf.start,
      end: traf.end,
      tfhd: tfhd ? locate(tfhd, (cursor) => cursor.end - cursor.pos < 8
        ? { flags: 0, defaults: {} } : readTfhdHeader(cursor)) : undefined,
      tfdt: tfdt ? locate(tfdt, readTfdtChecked) : undefined,
      truns: seekIsoBoxes(traf, ['trun']).map((trun) => locate(trun, readTrunBox)),
    };
  });
}

// ─── Init segment filtering ─────────────────────────────────────────

/** Read a four-character code at the cursor's position and move past it. */
function readFourCc(cursor: BoxCursor): string {
  const code = readUint32(cursor);
  return String.fromCharCode(code >>> 24, (code >>> 16) & 0xff, (code >>> 8) & 0xff, code & 0xff);
}

/**
 * The handler_type of the first hdlr in a mdia of a trak, or null for a trak
 * with no hdlr or an hdlr too short for the field.
 *
 * The field is read at its fixed offset: version(1) + flags(3) +
 * pre_defined(4) + handler_type(4). CML's `readHdlr` also reads the
 * reserved fields and the name, so it rejects a short hdlr that has the
 * handler_type.
 */
function trakHandlerType(trak: BoxCursor): string | null {
  const hdlr = seekIsoBox(trak, ['mdia', 'hdlr']);
  if (!hdlr || hdlr.end - hdlr.pos < 12) return null;
  hdlr.pos += 8;
  return readFourCc(hdlr);
}

/**
 * The track_ID of the first tkhd in a trak, or null for a trak with no tkhd or
 * a tkhd too short for the field.
 *
 * The field is read at its fixed offset: version(1) + flags(3) +
 * creation_time and modification_time (4 bytes each for version 0, 8 for
 * version 1) + track_ID(4). CML's `readTkhd` needs the whole 92-byte or
 * 104-byte box.
 */
function trakTrackId(trak: BoxCursor): number | null {
  const tkhd = seekIsoBox(trak, ['tkhd']);
  if (!tkhd || tkhd.pos === tkhd.end) return null;
  const version = readUint8(tkhd);
  const fields = 3 + (version === 1 ? 16 : 8);
  if (tkhd.end - tkhd.pos < fields + 4) return null;
  tkhd.pos += fields;
  return readUint32(tkhd);
}

/**
 * The track_ID of a trex, or null for a trex too short for the field:
 * version(1) + flags(3) + track_ID(4).
 */
function trexTrackId(trex: BoxCursor): number | null {
  if (trex.end - trex.pos < 8) return null;
  trex.pos += 4;
  return readUint32(trex);
}

/** Build a box from a type string and the parts of its body. Only tests call it. */
export function buildBox(type: string, children: Uint8Array[]): Uint8Array {
  const size = children.reduce((sum, child) => sum + child.byteLength, 8);
  const cursor = createIsoBoxWriteCursor({ capacity: size });
  const start = beginIsoBox(cursor, type);
  for (const child of children) writeBytes(cursor, child);
  endIsoBox(cursor, start);
  return cursor.bytes;
}

/**
 * Filter a multiplexed init segment to keep only the trak matching
 * the given handler type. MSE rejects moovs with non-matching traks.
 *
 * The moov and its mvex are rebuilt with CML's writer: the other traks and
 * their trex boxes are dropped and every other child is copied unchanged. A
 * trak with no readable handler_type is dropped, and so is a trex with no
 * readable track_ID.
 *
 * Returns the input unchanged when it has no moov, a single trak, or no trak
 * of the handler with a readable track_ID.
 */
export function filterInitSegment(initData: Uint8Array, keepHandler: 'vide' | 'soun'): Uint8Array {
  const moov = seekIsoBox(cursorOver(initData), ['moov']);
  if (!moov) return initData;

  // The field reads check the size of each box first, so a short hdlr, tkhd
  // or trex gives null and does not stop the filter.
  const traks = seekIsoBoxes(moov, ['trak']);
  const kept = traks.filter((trak) => trakHandlerType(trak) === keepHandler);
  let keepTrackId: number | null = null;
  for (const trak of kept) keepTrackId = trakTrackId(trak);
  if (traks.length <= 1 || keepTrackId === null) return initData;

  const keptStarts = new Set(kept.map((trak) => trak.start));
  const boxes = editChildBoxes(moov, (type, child) => {
    if (type === 'trak') return keptStarts.has(child.start) ? undefined : null;
    if (type !== 'mvex') return undefined;
    return {
      type,
      boxes: editChildBoxes(child, (childType, trex) =>
        childType === 'trex' && trexTrackId(trex) !== keepTrackId ? null : undefined),
    };
  });

  return writeIsoBoxes([
    initData.subarray(0, moov.start),
    { type: 'moov', boxes },
    initData.subarray(moov.end),
  ]);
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
 * Parse a whole moof (header included) and locate the first tfdt of the first
 * traf that has one.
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
  // Seek straight to the tfdt. seekIsoBox moves on to the next traf when a
  // traf has no tfdt. No other box is read, so the cost does not grow with
  // the number of samples in the trun.
  const moofBody = cursorOver(moof.subarray(0, moofSize));
  moofBody.pos = 8;
  try {
    const tfdt = seekIsoBox(moofBody, ['traf', 'tfdt']);
    return tfdt ? locate(tfdt, readTfdtChecked) : null;
  } catch (error) {
    rethrowUnlessRangeError(error);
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
 * container) and for `size == 1` (largesize). Largesize is valid ISO BMFF.
 * Nested size 0 is a CML leniency: ISO/IEC 14496-12 section 4.2 allows size 0
 * only for the last box in a file. {@link readFirstSamplePresentationTime}
 * rejects both forms.
 */
function hasSize32(box: BoxCursor): boolean {
  return box.view.getUint32(box.start) === box.end - box.start;
}

/**
 * The single child box of `type` in the child list of `parent`. Returns null
 * when there is no such child or more than one, and when any child has a
 * `size == 0` or `size == 1` header.
 *
 * `parent` must have the `truncated: 'throw'` option. The walk then throws
 * when the children do not end exactly at the end of `parent`: a box that
 * overruns `parent`, a size below the header size, or 1 to 7 bytes after the
 * last child.
 */
function onlyChild(parent: BoxCursor, type: string): BoxCursor | null {
  let found: BoxCursor | null = null;
  for (const [childType, child] of iterateChildBoxes(parent)) {
    if (!hasSize32(child)) return null;
    if (childType !== type) continue;
    if (found) return null;
    found = child;
  }
  return found;
}

/**
 * First sample's raw presentation time in TRACK TICKS, not microseconds.
 * Accepts one moof with optional bounded prefix/suffix boxes. Multiple moofs
 * or trafs are ambiguous. Empty runs contribute no sample; later samples are
 * never searched for a minimum PTS. This does not prove native presentation.
 *
 * This is an exact-layout validator on CML's read cursor. The cursor bounds
 * every box to its parent, and the tfhd and tfdt fields come from CML's
 * readers. With the `truncated: 'throw'` option, every walk throws unless the
 * children of a box end exactly at the end of the box. The other strict rules
 * are checks on what the cursor and the readers return: {@link onlyChild} and
 * {@link hasSize32} for the box structure, the version and flags of each box,
 * and `pos === end` after a reader, which holds only when the box has exactly
 * the size its version and flags imply.
 */
export function readFirstSamplePresentationTime(moof: Uint8Array): bigint | null {
  try {
    const root = onlyChild(cursorOver(moof, 'throw'), 'moof');
    const traf = root && onlyChild(root, 'traf');
    if (!traf) return null;

    let decodeTime: bigint | null = null;
    let firstOffset: bigint | undefined;
    let hasHeader = false;
    for (const [type, box] of iterateChildBoxes(traf)) {
      if (!hasSize32(box)) return null;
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
    if (!hasHeader || decodeTime === null || firstOffset === undefined) return null;
    return decodeTime + firstOffset;
  } catch (error) {
    // A CML reader throws a RangeError for a field that passes the end of its
    // box, and a walk throws one for a truncated box.
    rethrowUnlessRangeError(error);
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
// handled correctly. On any unscorable moof it returns null; the MSE adapter
// fails open and appends the payload without replay or ordering analysis.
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

/** Keep CML's bounds checks and rescan only totals beyond exact number precision. */
function readTrunTotalsExact(cursor: BoxCursor) {
  const body = cursor.pos;
  const totals = readTrunTotals(cursor);
  const total = totals.totalSampleDuration;
  if (total === undefined) return { sampleCount: totals.sampleCount, totalSampleDuration: undefined };
  let exact = BigInt(total);
  if (!Number.isSafeInteger(total)) {
    const flags = cursor.view.getUint32(body) & 0xffffff;
    const stride = 4 + ((flags & 0x200) ? 4 : 0) + ((flags & 0x400) ? 4 : 0) + ((flags & 0x800) ? 4 : 0);
    exact = 0n;
    for (let at = cursor.pos - totals.sampleCount * stride; at < cursor.pos; at += stride) {
      exact += BigInt(cursor.view.getUint32(at));
    }
  }
  return { sampleCount: totals.sampleCount, totalSampleDuration: exact };
}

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
 * @returns `{ totalDuration, sampleCount, scored }`. With `scored: false`, no
 *          duration source was usable for this trun.
 */
function computeTrunDuration(
  trun: ReturnType<typeof readTrunTotalsExact>,
  tfhdDefault: number | undefined,
  trexDefault: number | undefined,
): { totalDuration: bigint; sampleCount: number; scored: boolean } {
  const { sampleCount, totalSampleDuration } = trun;
  if (totalSampleDuration !== undefined) {
    return { totalDuration: totalSampleDuration, sampleCount, scored: true };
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
 *             multi-traf, malformed). The MSE adapter appends it without
 *             replay or ordering analysis.
 *   - `[]`:   no moofs in the payload (init segment, mdat-only,
 *             unknown). Caller fails open.
 *   - `[r1,...]`: every moof scored successfully. Caller checks each
 *             range against its timeline before appending.
 *
 * The top-level walk is local and tolerant: a moof whose declared size
 * overruns the payload is clamped to the bytes present (the conformance
 * corpus pins this). Its children are read with CML and the
 * `truncated: 'throw'` option, so a truncated box in the moof or in a traf
 * is `malformed-moof`: a size below the header size, a size past the end of
 * the parent, or 1 to 7 bytes after the last child. A walk that stopped
 * there would score only the truns before the truncated box.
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

    let trafs: TrafBoxes<ReturnType<typeof readTrunTotalsExact>>[];
    try {
      // CML's readTrunTotals reads the sample count and the summed durations
      // and creates no object per sample, so it needs no sample_count cap.
      trafs = readTrafs(moof, readTrunTotalsExact);
    } catch (error) {
      rethrowUnlessRangeError(error);
      // Positions in the message count from the first byte of the moof.
      emit('malformed-moof', `moof at ${moofStart}: ${error.message}`);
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
    const tfhdDefault = traf.tfhd?.box.defaults.defaultSampleDuration;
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
 * A trex too short for its fields is skipped, and the other trex boxes are
 * kept. A trex declaring a size past its mvex ends the walk of that mvex, so
 * its fields are never read from a following sibling.
 *
 * @returns Map keyed by track_id. Empty if no mvex is present.
 */
export function readTrexDefaults(initSegment: Uint8Array): Map<number, TrexDefaults> {
  const result = new Map<number, TrexDefaults>();
  for (const trexBox of seekIsoBoxes(cursorOver(initSegment), ['moov', 'mvex', 'trex'])) {
    let trex: ReturnType<typeof readTrex>;
    try {
      trex = readTrex(trexBox);
    } catch (error) {
      rethrowUnlessRangeError(error);
      continue;
    }
    result.set(trex.trackId, {
      trackId: trex.trackId,
      defaultSampleDuration: trex.defaultSampleDuration,
      defaultSampleSize: trex.defaultSampleSize,
      defaultSampleFlags: trex.defaultSampleFlags,
    });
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
  } catch (error) {
    rethrowUnlessRangeError(error);
    return null;
  }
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
  } catch (error) {
    rethrowUnlessRangeError(error);
    return undefined;
  }
}

/** The flags of a tfhd and its flags-gated defaults, with only the present keys set. */
interface TfhdHeader {
  readonly flags: number;
  readonly defaults: TfhdDefaults;
}

/**
 * Read the flags and the flags-gated defaults of the tfhd at the cursor, as
 * the hand-written parser read them. A default whose field passes the end of
 * the box ends the read, and the defaults before it are kept. A tfhd with no
 * room for track_ID has no defaults. CML's `readTfhd` throws for both boxes.
 *
 * @throws RangeError for a tfhd too short for its version and flags.
 */
function readTfhdHeader(tfhd: BoxCursor): TfhdHeader {
  readUint8(tfhd); // version
  const flags = readUint24(tfhd);
  const defaults: { defaultSampleDuration?: number; defaultSampleSize?: number; defaultSampleFlags?: number } = {};
  if (tfhd.end - tfhd.pos < 4) return { flags, defaults };
  tfhd.pos += 4; // track_ID
  if (flags & TFHD_FLAG_BASE_DATA_OFFSET) tfhd.pos += 8;
  if (flags & TFHD_FLAG_SAMPLE_DESCRIPTION_INDEX) tfhd.pos += 4;
  const fits = () => tfhd.end - tfhd.pos >= 4;
  if (flags & TFHD_FLAG_DEFAULT_SAMPLE_DURATION) {
    if (!fits()) return { flags, defaults };
    defaults.defaultSampleDuration = readUint32(tfhd);
  }
  if (flags & TFHD_FLAG_DEFAULT_SAMPLE_SIZE) {
    if (!fits()) return { flags, defaults };
    defaults.defaultSampleSize = readUint32(tfhd);
  }
  if (flags & TFHD_FLAG_DEFAULT_SAMPLE_FLAGS) {
    if (!fits()) return { flags, defaults };
    defaults.defaultSampleFlags = readUint32(tfhd);
  }
  return { flags, defaults };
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
 * A default whose field passes the end of the box is left out, with the
 * defaults after it. Returns `{}` for a tfhd with no room for track_ID.
 */
export function parseTfhdDefaults(box: Uint8Array): TfhdDefaults {
  return readSingleBox(box, 'tfhd', readTfhdHeader)?.defaults ?? {};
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
 * True when every box header of a list has a size field of 8 or more. The
 * list is walked as the hand-written rewriter walked it: from `start`, by the
 * size field of each box, while 8 bytes are left before `end`. A size of 0
 * (to the end) or 1 (largesize) fails, and so do 8 or more bytes after the
 * last box with a size field below 8. CML reads the first two forms, but the
 * rewriter keeps the rule of the hand-written code: it did not rewrite such a
 * fragment.
 */
function hasHeadersOf8(view: DataView, start: number, end: number): boolean {
  for (let pos = start; pos + 8 <= end;) {
    const size = view.getUint32(pos);
    if (size < 8) return false;
    pos += size;
  }
  return true;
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
  tfhd: TfhdHeader;
  trun: TrunBox; trunOffset: number; trunSize: number;
} | null {
  if (moof.byteLength < 8) return null;
  // The rewriter copies bytes that are not a complete box, so a truncated box
  // ends the walk with no error. It reads only the tfhd and the trun, as the
  // hand-written rewriter did.
  const moofBody = cursorOver(moof);
  moofBody.pos = 8;
  const trafs = seekIsoBoxes(moofBody, ['traf']);
  if (trafs.length !== 1) return null;
  const traf = trafs[0]!;
  const view = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
  if (!hasHeadersOf8(view, 8, moof.byteLength) || !hasHeadersOf8(view, traf.start + 8, traf.end)) return null;

  const tfhdBox = seekIsoBox(traf, ['tfhd']);
  const truns = seekIsoBoxes(traf, ['trun']);
  if (!tfhdBox || truns.length !== 1) return null;
  const trunBox = truns[0]!;
  const { start: trunOffset, end: trunEnd } = trunBox;
  try {
    return {
      trafOffset: traf.start, trafSize: traf.end - traf.start,
      tfhd: readTfhdHeader(tfhdBox),
      trun: readTrunGuarded(trunBox), trunOffset, trunSize: trunEnd - trunOffset,
    };
  } catch (error) {
    rethrowUnlessRangeError(error);
    return null;
  }
}

/** The CML writers that `rewriteFragmentDropSamples` needs beyond raw boxes and containers. */
const REWRITE_CONFIG = { writers: { trun: writeTrun } };

/**
 * Rewrite a CMAF fragment to drop a subset of samples chosen by
 * `shouldDrop(sample, sampleBytes)`. Returns the new segment bytes
 * (preserving any styp/sidx prefix and trailing boxes verbatim) or
 * `null` if:
 *   - the segment has no moof/mdat,
 *   - the moof has multi-traf or multi-trun,
 *   - a box of the moof or the traf has a size field below 8 (this includes
 *     `size == 0` and largesize), or overruns its parent,
 *   - the tfhd is too short for its version and flags, or the trun is
 *     malformed,
 *   - mdat is too small to contain the declared samples,
 *   - no samples would be dropped (caller can short-circuit on null).
 * Each of these is found before `shouldDrop` runs. The rebuilt segment must
 * also have the planned size, but no input is known to fail that check.
 *
 * The rules follow the hand-written rewriter that this function replaced.
 * The tfhd defaults that fit the box are used, the tfdt is not read, and the
 * extended duration of the last kept sample and the rebased `data_offset` are
 * written modulo 2^32.
 *
 * Pure: does not mutate the input.
 *
 * The moof is rebuilt with CML's writers. The trun is written from a box
 * object with the kept samples, and every other box of the moof and the traf
 * is copied unchanged, so CML computes the trun, traf and moof sizes. The
 * mdat is written with the bytes of the kept samples, in order.
 *
 * The new trun **always** has `TRUN_FLAG_SAMPLE_DURATION` set with explicit
 * per-sample durations, even when the input relied on
 * `default_sample_duration` from tfhd/trex. The last kept sample's duration
 * is extended by the dropped samples' decode time. Otherwise the fragment
 * ends short and the next fragment's bmd leaves a presentation-time gap that
 * stalls MSE-style demuxers.
 *
 * Note on `tfhd.base_data_offset` / `trun.data_offset`: when the moof
 * shrinks, any absolute `base_data_offset` would need re-anchoring.
 * We do NOT support fragments that set tfhd flag 0x000001
 * (BASE_DATA_OFFSET) — return `null` in that case so the caller falls
 * back to the original. CMAF segments routinely use the
 * `default_base_is_moof` flag (0x020000) instead, where `data_offset` is
 * measured from the moof start. The trun is the only box of the moof that
 * changes size, so the mdat moves by the trun's size change and
 * `data_offset` is rebased by the same amount.
 */
export function rewriteFragmentDropSamples(
  segment: Uint8Array,
  shouldDrop: (sample: TrunSample, sampleBytes: Uint8Array) => boolean,
  trex?: TrexDefaults,
): Uint8Array | null {
  const loc = locateMoofMdat(segment);
  if (!loc) return null;

  const moofEnd = loc.moofOffset + loc.moofSize;
  const mdatEnd = loc.mdatOffset + loc.mdatSize;
  const moof = segment.subarray(loc.moofOffset, moofEnd);
  const mdatPayload = segment.subarray(loc.mdatOffset + 8, mdatEnd);

  const traf = locateTrafBoxes(moof);
  if (!traf) return null;

  // Reject fragments using absolute base_data_offset — re-anchoring is
  // out of scope for this rewriter.
  if ((traf.tfhd.flags & TFHD_FLAG_BASE_DATA_OFFSET) !== 0) return null;

  const samples = resolveTrunSamples(traf.trun, traf.tfhd.defaults, trex);

  // Validate mdat is large enough for the declared samples
  let totalSampleBytes = 0;
  for (const s of samples) totalSampleBytes += s.size;
  if (totalSampleBytes > mdatPayload.byteLength) return null;

  // Split the samples. Track dropped sample bytes (for the mdat size) and
  // dropped sample durations (so the last kept sample can absorb the time
  // hole). A kept record keeps the size / flags / cto fields of its input
  // record and takes its duration from the resolved sample, so defaults are
  // honored.
  const keptRecords: TrackRunSample[] = [];
  const keptBytes: Uint8Array[] = [];
  let droppedBytes = 0;
  let droppedDuration = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const bytes = mdatPayload.subarray(s.mdatOffset, s.mdatOffset + s.size);
    if (shouldDrop(s, bytes)) {
      droppedBytes += s.size;
      droppedDuration += s.duration;
    } else {
      keptRecords.push({ ...traf.trun.samples[i], sampleDuration: s.duration });
      keptBytes.push(bytes);
    }
  }
  if (keptRecords.length === samples.length) return null;
  const lastKept = keptRecords[keptRecords.length - 1];
  // The duration field has 32 bits, and the sum is written modulo 2^32, as
  // the hand-written rewriter did. CML's writer throws for a value above
  // 2^32 - 1, and a null here would leave the RASL samples in the fragment.
  if (lastKept) lastKept.sampleDuration = ((lastKept.sampleDuration ?? 0) + droppedDuration) >>> 0;

  try {
    const trun: TrunBox = {
      ...traf.trun,
      flags: traf.trun.flags | TRUN_FLAG_SAMPLE_DURATION,
      samples: keptRecords,
    };
    // Write the trun once on its own to learn its size change.
    const trunDelta = writeIsoBox(trun, REWRITE_CONFIG).byteLength - traf.trunSize;
    // data_offset is a signed 32-bit field, and the sum is written modulo
    // 2^32, as the hand-written rewriter did. CML's writer throws for a value
    // outside the field.
    if (trun.dataOffset !== undefined) trun.dataOffset = (trun.dataOffset + trunDelta) | 0;

    const moofBody = cursorOver(moof);
    moofBody.pos = 8;
    // Bytes of the moof or the traf that are not a complete box are kept.
    const boxes = editChildBoxes(moofBody, (_type, child) => child.start !== traf.trafOffset ? undefined : {
      type: 'traf',
      boxes: editChildBoxes(child, (_type, box) => box.start === traf.trunOffset ? trun : undefined, true),
    }, true);

    // One buffer of the exact output size: prefix (styp/sidx), moof, the
    // bytes between moof and mdat, mdat, trailing boxes.
    const size = segment.byteLength + trunDelta - droppedBytes;
    const cursor = createIsoBoxWriteCursor({ capacity: size, ...REWRITE_CONFIG });
    writeChildBoxes(cursor, [
      segment.subarray(0, loc.moofOffset),
      { type: 'moof', boxes },
      segment.subarray(moofEnd, loc.mdatOffset),
    ]);
    const mdatStart = beginIsoBox(cursor, 'mdat');
    for (const bytes of keptBytes) writeBytes(cursor, bytes);
    // Bytes of the mdat after the last declared sample are not sample data.
    writeBytes(cursor, mdatPayload.subarray(totalSampleBytes));
    endIsoBox(cursor, mdatStart);
    writeBytes(cursor, segment.subarray(mdatEnd));

    // The buffer has the exact output size. A different size would mean that
    // the rebuild did not reproduce the moof, so no fragment is returned.
    return cursor.pos === size ? cursor.bytes : null;
  } catch (error) {
    // Every value of the new trun comes from the parsed boxes or is written
    // modulo 2^32, so CML's writer is not expected to throw here.
    rethrowUnlessRangeError(error);
    return null;
  }
}
