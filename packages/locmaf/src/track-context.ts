/**
 * Per-track constants a LOCMAF receiver takes from the CMAF Header.
 *
 * The box tree is walked by {@link ./iso-box.js} so every malformation is
 * reported with its draft section and byte offset; the fields of the located
 * tkhd, mdhd, hdlr, trex, frma, schm and tenc boxes are read with
 * `@svta/cml-iso-bmff` readers.
 *
 * @see draft-einarsson-moq-locmaf-01 section 4.1 (single trak), section 6
 *   step 3 (track_ID, mdhd.timescale, trex defaults, tenc defaults), section 13
 * @module
 */

import {
    createIsoBoxReadCursor,
    readFrma,
    readHdlr,
    readMdhd,
    readSchm,
    readTenc,
    readTkhd,
    readTrex,
    type IsoBoxReadCursor,
} from '@svta/cml-iso-bmff';
import { LocmafFormatError } from './errors.js';
import type { LocmafReadBudget } from './read-budget.js';
import { childBoxes, findChild, readBoxHeader, viewOf, type IsoBoxHeader } from './iso-box.js';

/** Reconstruction inputs from the CMAF Header (section 15.1, last paragraph). */
export interface LocmafTrackContext {
    /** track_ID of the single trak. */
    readonly trackId: number;
    /** mdhd.timescale. */
    readonly timescale: number;
    /** trex.default_sample_description_index. */
    readonly defaultSampleDescriptionIndex: number;
    /** trex.default_sample_duration. */
    readonly defaultSampleDuration: number;
    /** trex.default_sample_size. */
    readonly defaultSampleSize: number;
    /** trex.default_sample_flags. */
    readonly defaultSampleFlags: number;
    /** hdlr.handler_type, e.g. `vide` or `soun` (empty without hdlr). */
    readonly handlerType: string;
    /** The trak carries an EditListBox (edts with elst), false when omitted. This decides the canonical trun version (section 15.6). */
    readonly hasEditList?: boolean;
    /** Type of the first sample entry, e.g. `avc1` or `encv`, or null when stsd has none. */
    readonly sampleEntryType: string | null;
    /** Sample entry type, or the frma original format for encv/enca; null without a sample entry. */
    readonly codecFourcc: string | null;
    /** tenc.default_isProtected == 1. */
    readonly isProtected: boolean;
    /** tenc.default_Per_Sample_IV_Size (0 without tenc). */
    readonly perSampleIvSize: number;
    /** tenc.default_KID, or null without tenc. */
    readonly defaultKid: Uint8Array | null;
    /** tenc.default_constant_IV, or null when absent. */
    readonly constantIv: Uint8Array | null;
    /** schm.scheme_type, or null without schm. */
    readonly schemeType: string | null;
}

const SECTION = '6';

function need(box: IsoBoxHeader | undefined, what: string, at: number): IsoBoxHeader {
    if (box === undefined) {
        throw new LocmafFormatError(SECTION, at, `${what} missing`);
    }
    return box;
}

function requireContent(box: IsoBoxHeader, bytes: number): void {
    if (box.end - box.contentStart < bytes) {
        throw new LocmafFormatError(SECTION, box.start, `'${box.type}' box too short (${box.end - box.contentStart} < ${bytes} bytes)`);
    }
}

/**
 * Read the fields of a box the walker located, with a `@svta/cml-iso-bmff`
 * reader on a cursor over its content. CML's readers throw a RangeError when
 * the box is too short for its fields; that is reported as an error of
 * `section` at the box, matching the walker's own malformation reports.
 */
function readFields<T>(
    buf: Uint8Array,
    box: IsoBoxHeader,
    reader: (cursor: IsoBoxReadCursor) => T,
    section: string = SECTION,
): T {
    try {
        return reader(createIsoBoxReadCursor(buf.subarray(box.contentStart, box.end)));
    } catch (error) {
        // Any other error is a defect, not a malformed Header.
        if (!(error instanceof RangeError)) throw error;
        throw new LocmafFormatError(section, box.start, `'${box.type}' box too short for its fields`);
    }
}

/**
 * Parse a CMAF Header (ftyp + moov) into the LOCMAF track context.
 *
 * The sample entry is not a reconstruction input (section 6 step 3 names
 * track_ID, timescale, trex and tenc only), so a Header whose stsd carries no
 * entry is accepted with no protection information.
 *
 * @throws {LocmafFormatError} section 4.1 unless exactly one trak; section 6 for
 *   a missing moov, tkhd, mdia, mdhd, mvex or matching trex, or a malformed moov,
 *   trak, tkhd, mdhd, hdlr or trex. Section 13 for a malformed protection scheme box.
 */
export function parseLocmafTrackContext(init: Uint8Array, budget?: LocmafReadBudget): LocmafTrackContext {
    if (init.length < 8) {
        throw new LocmafFormatError(SECTION, 0, 'empty initialization segment');
    }
    let moov: IsoBoxHeader | undefined;
    for (let pos = 0; pos < init.length && moov === undefined;) {
        const box = readBoxHeader(init, pos, init.length, SECTION, budget);
        if (box.type === 'moov') moov = box;
        pos = box.end;
    }
    if (moov === undefined) {
        throw new LocmafFormatError(SECTION, 0, 'no moov box in initialization segment');
    }
    const view = viewOf(init);
    const moovChildren = childBoxes(init, moov.contentStart, moov.end, SECTION, budget);
    let trak: IsoBoxHeader | undefined;
    let trakCount = 0;
    for (const child of moovChildren) {
        if (child.type === 'trak') { trak = child; trakCount++; }
    }
    if (trakCount !== 1 || trak === undefined) {
        throw new LocmafFormatError('4.1', moov.start, `LOCMAF requires exactly one trak, found ${trakCount}`);
    }

    const tkhd = need(findChild(init, trak.contentStart, trak.end, 'tkhd', SECTION, budget), 'tkhd', trak.start);
    const { trackId } = readFields(init, tkhd, readTkhd);

    const edts = findChild(init, trak.contentStart, trak.end, 'edts', SECTION, budget);
    const hasEditList = edts !== undefined && findChild(init, edts.contentStart, edts.end, 'elst', SECTION, budget) !== undefined;

    const mdia = need(findChild(init, trak.contentStart, trak.end, 'mdia', SECTION, budget), 'mdia', trak.start);
    const mdiaChildren = childBoxes(init, mdia.contentStart, mdia.end, SECTION, budget);
    const mdhd = need(mdiaChildren.find((b) => b.type === 'mdhd'), 'mdhd', mdia.start);
    const { timescale } = readFields(init, mdhd, readMdhd);
    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
    const handlerType = hdlr === undefined ? '' : readFields(init, hdlr, readHdlr).handlerType;

    const minf = mdiaChildren.find((b) => b.type === 'minf');
    const stbl = minf && findChild(init, minf.contentStart, minf.end, 'stbl', SECTION, budget);
    const stsd = stbl && findChild(init, stbl.contentStart, stbl.end, 'stsd', SECTION, budget);
    let entry: IsoBoxHeader | undefined;
    if (stsd !== undefined) {
        requireContent(stsd, 8);
        if (view.getUint32(stsd.contentStart + 4) !== 0) {
            entry = childBoxes(init, stsd.contentStart + 8, stsd.end, SECTION, budget)[0];
        }
    }

    let codecFourcc = entry?.type ?? null;
    let isProtected = false;
    let perSampleIvSize = 0;
    let defaultKid: Uint8Array | null = null;
    let constantIv: Uint8Array | null = null;
    let schemeType: string | null = null;
    const fixed = entry === undefined ? undefined : protectedEntryFieldsLength(init, entry, init[stsd!.contentStart]!);
    if (entry !== undefined && fixed !== undefined) {
        const sinf = childBoxes(init, entry.contentStart + fixed, entry.end, '13', budget).find((b) => b.type === 'sinf');
        if (sinf !== undefined) {
            const sinfChildren = childBoxes(init, sinf.contentStart, sinf.end, '13', budget);
            const frma = sinfChildren.find((b) => b.type === 'frma');
            if (frma !== undefined) codecFourcc = readFields(init, frma, readFrma, '13').dataFormat;
            const schm = sinfChildren.find((b) => b.type === 'schm');
            if (schm !== undefined) schemeType = readFields(init, schm, readSchm, '13').schemeType;
            const schi = sinfChildren.find((b) => b.type === 'schi');
            const tenc = schi && findChild(init, schi.contentStart, schi.end, 'tenc', '13', budget);
            if (tenc !== undefined) {
                const fields = readFields(init, tenc, readTenc, '13');
                isProtected = fields.defaultIsProtected === 1;
                perSampleIvSize = fields.defaultPerSampleIvSize;
                // CML returns views of the init; the context keeps its own
                // copies, and the read budget is charged before each copy.
                budget?.claimBytes(fields.defaultKid.length);
                defaultKid = fields.defaultKid.slice();
                if (isProtected && perSampleIvSize === 0) {
                    if (fields.defaultConstantIv === undefined) {
                        throw new LocmafFormatError('13', tenc.start, 'tenc constant IV missing');
                    }
                    budget?.claimBytes(fields.defaultConstantIv.length);
                    constantIv = fields.defaultConstantIv.slice();
                }
            }
        }
    }

    const mvex = need(moovChildren.find((b) => b.type === 'mvex'), 'mvex', moov.start);
    let trex: ReturnType<typeof readTrex> | undefined;
    for (const child of childBoxes(init, mvex.contentStart, mvex.end, SECTION, budget)) {
        if (child.type !== 'trex') continue;
        const fields = readFields(init, child, readTrex);
        if (fields.trackId === trackId) trex ??= fields;
    }
    if (trex === undefined) {
        throw new LocmafFormatError(SECTION, mvex.start, `no trex for track ${trackId}`);
    }
    return {
        trackId,
        timescale,
        defaultSampleDescriptionIndex: trex.defaultSampleDescriptionIndex,
        defaultSampleDuration: trex.defaultSampleDuration,
        defaultSampleSize: trex.defaultSampleSize,
        defaultSampleFlags: trex.defaultSampleFlags,
        handlerType,
        hasEditList,
        sampleEntryType: entry?.type ?? null,
        codecFourcc,
        isProtected,
        perSampleIvSize,
        defaultKid,
        constantIv,
        schemeType,
    };
}

/**
 * Length of the fixed fields preceding the child boxes of a protected sample
 * entry (encv: VisualSampleEntry, enca: AudioSampleEntry including the
 * QuickTime v1/v2 extensions), or undefined for any other entry.
 */
function protectedEntryFieldsLength(buf: Uint8Array, entry: IsoBoxHeader, stsdVersion: number): number | undefined {
    if (entry.type === 'encv') return 78;
    if (entry.type !== 'enca') return undefined;
    if (entry.end - entry.contentStart < 28) {
        throw new LocmafFormatError('13', entry.start, 'enca sample entry too short');
    }
    // ISO/IEC 14496-12, 12.2.3: AudioSampleEntry/AudioSampleEntryV1 have 28 fixed bytes.
    // In stsd v1, keep that fallback for unknown entry versions too.
    if (stsdVersion === 1) return 28;
    const version = viewOf(buf).getUint16(entry.contentStart + 8);
    return version === 1 ? 44 : version === 2 ? 64 : 28;
}
