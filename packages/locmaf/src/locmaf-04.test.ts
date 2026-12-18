/**
 * Packaging version 0.4 (draft-einarsson-moq-locmaf-02): the mfhd sequence
 * number (fields 18 and 20, sections 10.1, 12.3) and the canonical trun version
 * of a video track without an edit list (section 15.6).
 */
import { describe, expect, it } from 'vitest';
import { deserializeLocmafObject } from './deserializer.js';
import { LocmafFrameReader } from './frame-reader.js';
import { LocmafEncoder, deltaFields } from './encoder.js';
import { LocmafFormatError } from './errors.js';
import { LocmafElementType, LocmafFieldId as F } from './fields.js';
import { LocmafGroupState } from './group-state.js';
import { LocmafHeader, type LocmafObject } from './model.js';
import { LocmafReconstructor, buildCanonicalChunk, trackTrunVersionOne } from './reconstruct.js';
import { serializeLocmafObject } from './serializer.js';
import { parseLocmafTrackContext, type LocmafTrackContext } from './track-context.js';
import { LocmafTrackDecoder } from './track-decoder.js';
import { encodeVi64, zigzagEncode } from './vi64.js';
import { NON_SYNC_FLAGS, SYNC_FLAGS, audioInit, buildChunk, buildInit, videoInit } from '../test-support/cmaf.js';
import { concat } from '../test-support/bytes.js';
import { inspectChunk } from '../test-support/inspect.js';
import { fullHeader, setList, setScalar } from '../test-support/locmaf.js';

const video = parseLocmafTrackContext(videoInit());
const videoWithEdits = parseLocmafTrackContext(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', editList: true }));
const audio = parseLocmafTrackContext(audioInit());

/** A delta header; `step` sets field 20 (zigzag on the wire). */
function delta(step?: number): LocmafHeader {
    const h = new LocmafHeader(false);
    if (step !== undefined) h.set(F.MFHD_SEQUENCE_NUMBER_STEP, { kind: 'scalar', value: zigzagEncode(BigInt(step)) });
    return h;
}

function moof(header: LocmafHeader): LocmafObject {
    return { kind: 'moof', genBoxes: [], header, mdat: new Uint8Array(1) };
}

/** Reconstruct a chain of one-sample chunks in one group; returns each chunk's mfhd sequence_number. */
function sequences(headers: LocmafHeader[], context: LocmafTrackContext = video): number[] {
    const reconstructor = new LocmafReconstructor();
    const state = new LocmafGroupState();
    return headers.map((header, i) => {
        const out = reconstructor.reconstruct(moof(header), state, context, BigInt(i));
        if (out.kind !== 'chunk') throw new Error('expected a chunk');
        expect(out.effective.sequenceNumber).toBe(inspectChunk(out.bytes).mfhdSequence);
        return out.effective.sequenceNumber!;
    });
}

const seq = (n: number | bigint): LocmafHeader => setScalar(fullHeader(1, 0), F.MFHD_SEQUENCE_NUMBER, n);

/** A raw Object whose single header carries `fields` as (id, scalar) pairs, bypassing the model's checks. */
function wireHeader(full: boolean, fields: Array<[number, bigint]>): Uint8Array {
    const props = concat(...fields.flatMap(([id, v]) => [encodeVi64(BigInt(id)), encodeVi64(v)]));
    const type = full ? LocmafElementType.FULL_HEADER : LocmafElementType.DELTA_HEADER;
    return concat(encodeVi64(BigInt(type)), encodeVi64(BigInt(props.length)), props, Uint8Array.of(0));
}

function sectionOf(run: () => unknown): string {
    try {
        run();
    } catch (e) {
        expect(e).toBeInstanceOf(LocmafFormatError);
        return (e as LocmafFormatError).section;
    }
    throw new Error('expected a LocmafFormatError');
}

describe('LOCMAF 0.4 mfhd sequence number (sections 10.1, 12.3, 15.3)', () => {
    it('writes field 18 of a full header into mfhd, and 0 without it', () => {
        expect(sequences([seq(4242)])).toEqual([4242]);
        expect(sequences([fullHeader(1, 0)])).toEqual([0]);
        expect(sequences([seq(0xffffffff)])).toEqual([0xffffffff]);
    });

    it('derives a delta chunk as previous + step; the step persists until changed', () => {
        // Steps +1, +1 (inherited), +94, +1, -51, 0: field 20 carries each change of the step.
        expect(sequences([seq(10), delta(1), delta(), delta(93), delta(-93), delta(-52), delta(51)]))
            .toEqual([10, 11, 12, 106, 107, 56, 56]);
    });

    it('wraps modulo 2^32 in both directions', () => {
        expect(sequences([seq(0xffffffff), delta(1), delta()])).toEqual([0xffffffff, 0, 1]);
        expect(sequences([seq(0), delta(-1)])).toEqual([0, 0xffffffff]);
    });

    it('resets the step to 0 after a full header, and when field 27 lists field 20', () => {
        expect(sequences([seq(5), delta(3), seq(100), delta()])).toEqual([5, 8, 100, 100]);
        const deleted = setList(delta(), F.DELTA_DELETED_LOCMAF_IDS, [F.MFHD_SEQUENCE_NUMBER_STEP]);
        expect(sequences([seq(5), delta(3), delta(), deleted])).toEqual([5, 8, 11, 11]);
        const deletedThenSet = setList(delta(2), F.DELTA_DELETED_LOCMAF_IDS, [F.MFHD_SEQUENCE_NUMBER_STEP]);
        expect(sequences([seq(5), delta(3), deletedThenSet])).toEqual([5, 8, 10]);
    });

    it('does not inherit field 18 into a delta chunk', () => {
        expect(sequences([seq(7), delta()])).toEqual([7, 7]);
    });

    it('a 0.3 stream, with neither field, keeps every sequence number at 0', () => {
        expect(sequences([fullHeader(1, 0), delta(), delta()])).toEqual([0, 0, 0]);
    });

    it('rejects field 18 in a delta header and field 20 in a full header on the wire', () => {
        expect(sectionOf(() => deserializeLocmafObject(wireHeader(false, [[F.MFHD_SEQUENCE_NUMBER, 1n]])))).toBe('10.1');
        expect(sectionOf(() => deserializeLocmafObject(wireHeader(true, [[F.TRUN_SAMPLE_COUNT, 1n], [F.TFDT_BASE_MEDIA_DECODE_TIME, 0n],
            [F.MFHD_SEQUENCE_NUMBER_STEP, 2n]])))).toBe('12.3');
        expect(() => new LocmafHeader(false).set(F.MFHD_SEQUENCE_NUMBER, { kind: 'scalar', value: 1n })).toThrow(TypeError);
        expect(() => new LocmafHeader(true).set(F.MFHD_SEQUENCE_NUMBER_STEP, { kind: 'scalar', value: 1n })).toThrow(TypeError);
    });

    it('rejects field 18 above 0xFFFFFFFF, and a step outside the signed 32-bit range', () => {
        expect(sectionOf(() => sequences([seq(0x1_0000_0000n)]))).toBe('10.1');
        expect(sectionOf(() => sequences([seq(0), delta(2 ** 31 - 1), delta(1)]))).toBe('12.3');
        expect(sectionOf(() => sequences([seq(0), delta(-(2 ** 31)), delta(-1)]))).toBe('12.3');
        expect(sequences([seq(0), delta(2 ** 31 - 1)])).toEqual([0, 2 ** 31 - 1]);
    });

    it('a rejected chunk clears the group, so the next delta waits for a full header', () => {
        const reconstructor = new LocmafReconstructor();
        const state = new LocmafGroupState();
        reconstructor.reconstruct(moof(seq(1)), state, video, 0n);
        expect(() => reconstructor.reconstruct(moof(delta(2 ** 31)), state, video, 1n)).toThrow(LocmafFormatError);
        expect(state.hasReference).toBe(false);
        expect(state.sequenceStep).toBe(0);
    });
});

describe('LOCMAF 0.4 encoder: sequence-number fields', () => {
    const chunk = (sequenceNumber: number, i: number) => buildChunk({
        bmdt: 3000 * i, sequenceNumber, trunVersion: 1,
        samples: [{ duration: 3000, size: 1, flags: i === 0 ? SYNC_FLAGS : NON_SYNC_FLAGS }], mdat: Uint8Array.of(i),
    });
    // The seqnum-jumps shape: steps +1, +94, +1, -51, 0.
    const numbers = [10, 11, 105, 106, 55, 55];

    it('emits field 18 on a full header, field 20 for each change of the step, and round-trips the number', () => {
        const encoder = new LocmafEncoder();
        const decoder = new LocmafTrackDecoder(videoInit());
        const encodeState = new LocmafGroupState();
        const steps: Array<bigint | undefined> = [];
        numbers.forEach((n, i) => {
            const source = chunk(n, i);
            const object = encoder.encode(source, encodeState, video, false, BigInt(i));
            if (object.kind !== 'moof') throw new Error('expected a moof-carrying object');
            if (i === 0) expect(object.header.scalar(F.MFHD_SEQUENCE_NUMBER)).toBe(10n);
            else steps.push(object.header.has(F.MFHD_SEQUENCE_NUMBER_STEP) ? object.header.scalar(F.MFHD_SEQUENCE_NUMBER_STEP) : undefined);
            const out = decoder.push(0n, BigInt(i), serializeLocmafObject(object));
            if (out.kind !== 'chunk') throw new Error(`expected a chunk, got ${out.kind}`);
            expect(inspectChunk(out.bytes).mfhdSequence).toBe(n);
            expect(out.effective.sequenceNumber).toBe(n);
        });
        expect(steps).toEqual([zigzagEncode(1n), zigzagEncode(93n), zigzagEncode(-93n), zigzagEncode(-52n), zigzagEncode(51n)]);
    });

    it('canonical 0.3 bytes carry mfhd sequence_number 0 whatever the effective value', () => {
        const effective = { baseMediaDecodeTime: 0n, sampleDescriptionIndex: 1, durations: [3000], sizes: [1], flags: [SYNC_FLAGS],
            compositionTimeOffsets: [0], cenc: null, sequenceNumber: 77 };
        expect(inspectChunk(buildCanonicalChunk([], effective, Uint8Array.of(1), video)).mfhdSequence).toBe(77);
        expect(inspectChunk(buildCanonicalChunk([], effective, Uint8Array.of(1), video, undefined, '0.3')).mfhdSequence).toBe(0);
    });

    it('a 0.3 encoder emits neither field, so its receiver reconstructs 0', () => {
        const encoder = new LocmafEncoder({ version: '0.3' });
        const decoder = new LocmafTrackDecoder(videoInit(), { version: '0.3' });
        const state = new LocmafGroupState();
        numbers.forEach((n, i) => {
            const object = encoder.encode(chunk(n, i), state, video, false, BigInt(i));
            if (object.kind !== 'moof') throw new Error('expected a moof-carrying object');
            expect(object.header.has(F.MFHD_SEQUENCE_NUMBER) || object.header.has(F.MFHD_SEQUENCE_NUMBER_STEP)).toBe(false);
            const out = decoder.push(0n, BigInt(i), serializeLocmafObject(object));
            if (out.kind !== 'chunk') throw new Error('expected a chunk');
            expect(inspectChunk(out.bytes).mfhdSequence).toBe(0);
        });
    });
});

describe('LOCMAF 0.4 canonical trun version (section 15.6)', () => {
    const trunVersion = (context: LocmafTrackContext, ctos: number[], version?: '0.3' | '0.4') => {
        const header = setList(setScalar(fullHeader(ctos.length, 0), F.TFHD_DEFAULT_SAMPLE_SIZE, 1),
            F.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, ctos.map((c) => zigzagEncode(BigInt(c))));
        const out = new LocmafReconstructor(version ? { version } : {}).reconstruct(
            { kind: 'moof', genBoxes: [], header, mdat: new Uint8Array(ctos.length) }, new LocmafGroupState(), context, 0n);
        return inspectChunk(out.bytes).trun.version;
    };

    it('reads the edit list from the CMAF Header', () => {
        expect(video.hasEditList).toBe(false);
        expect(videoWithEdits.hasEditList).toBe(true);
        expect(trackTrunVersionOne(video)).toBe(true);
        expect(trackTrunVersionOne(video, '0.3')).toBe(false);
        expect(trackTrunVersionOne(videoWithEdits)).toBe(false);
        expect(trackTrunVersionOne(audio)).toBe(false);
    });

    it('a video track without an edit list gets version 1 in every chunk', () => {
        expect(trunVersion(video, [0, 0])).toBe(1);
        expect(trunVersion(video, [3000, 0])).toBe(1);
        expect(trunVersion(video, [-3000, 3000])).toBe(1);
    });

    it('a video track with an edit list, and any other track, get version 1 only for a negative offset', () => {
        expect(trunVersion(videoWithEdits, [3000, 0])).toBe(0);
        expect(trunVersion(videoWithEdits, [-3000, 3000])).toBe(1);
        expect(trunVersion(audio, [0])).toBe(0);
        expect(trunVersion(audio, [-1])).toBe(1);
    });

    it('version 0.3 keeps version 0 for video without a negative offset', () => {
        expect(trunVersion(video, [3000, 0], '0.3')).toBe(0);
        expect(trunVersion(video, [-3000, 3000], '0.3')).toBe(1);
    });

    it('the encoder carries a video offset above 2^31 - 1 as rawBoxes from 0.4, since a v1 trun cannot hold it', () => {
        const source = buildChunk({ bmdt: 0, samples: [{ duration: 3000, size: 1, flags: SYNC_FLAGS, cto: 0x80000000 }], mdat: Uint8Array.of(1) });
        expect(new LocmafEncoder().encode(source, new LocmafGroupState(), video, true, 0n).kind).toBe('rawBoxes');
        expect(new LocmafEncoder({ version: '0.3' }).encode(source, new LocmafGroupState(), video, true, 0n).kind).toBe('moof');
        expect(new LocmafEncoder().encode(source, new LocmafGroupState(), videoWithEdits, true, 0n).kind).toBe('moof');
    });
});

describe('LOCMAF-01 §7.3 unknown sequence fields', () => {
    const full = wireHeader(true, [[10, 0n], [14, 1n]]);
    const dependent = wireHeader(false, []);
    const withStep = setScalar(setScalar(delta(1).copy(true), 10, 0), 14, 1);
    const withNumber = setScalar(delta().copy(true), 18, 1).copy(false);

    it.each([
        ['full with step', withStep, '12.3'],
        ['delta with number', withNumber, '10.1'],
        ['number overflow', seq(2 ** 32), '10.1'],
        ['step overflow', delta(2 ** 31), '12.3'],
    ] as const)('skips %s only in 0.3 and recovers at a full header', (_, header, section) => {
        const bytes = serializeLocmafObject(moof(header));
        for (const version of ['0.4', '0.3'] as const) {
            const decoder = new LocmafTrackDecoder(videoInit(), { version });
            expect(decoder.push(0n, 0n, full).kind).toBe('chunk');
            const accepted = { kind: 'chunk', effective: { sequenceNumber: 0 } };
            expect(decoder.push(0n, 1n, bytes)).toMatchObject(version === '0.3' ? accepted : { kind: 'rejected', error: { section } });
            expect(decoder.push(0n, 2n, dependent).kind).toBe(version === '0.3' ? 'chunk' : 'rejected');
            expect(decoder.push(0n, 3n, full)).toMatchObject(accepted);

            const state = new LocmafGroupState();
            const reader = new LocmafReconstructor({ version });
            reader.reconstruct(moof(seq(0)), state, video, 0n);
            const read = () => reader.reconstruct(moof(header), state, video, 1n);
            if (version === '0.4') expect(sectionOf(read)).toBe(section);
            else expect(read()).toMatchObject(accepted);
            expect(state.hasReference).toBe(version === '0.3');
            expect(state.sequenceStep).toBe(0);
        }
    });

    it.each([[18, seq(7)], [20, withStep]] as const)('omits field %i from the 0.3 reference and its successor', (id, header) => {
        const state = new LocmafGroupState();
        const reader = new LocmafReconstructor({ version: '0.3' });
        for (const [index, input] of [header, delta()].entries()) {
            const out = reader.reconstruct(moof(input), state, video, BigInt(index));
            expect(out).toMatchObject({ kind: 'chunk', effective: { sequenceNumber: 0 } });
            expect(state.sequenceStep).toBe(0);
            expect(header.has(id)).toBe(true);
            expect(state.reference!.has(18)).toBe(false);
            expect(state.reference!.has(20)).toBe(false);
        }
    });

    it.each([18, 20])('rejects duplicate field %i even when skipped in 0.3', id => {
        const bytes = Uint8Array.of(2, 4, id, 1, id, 2, 0);
        expect(sectionOf(() => deserializeLocmafObject(bytes, undefined, '0.3'))).toBe('7.3');
    });

    it('reads a 0.3 frame with field 20', () => {
        const limits = { maxSamples: 10, maxEntries: 10000, maxBytes: 100000, maxGroups: 2 };
        const reader = new LocmafFrameReader(videoInit(), limits, 'attempted', { version: '0.3' });
        expect(reader.push(0n, 0n, Uint8Array.of(2, 6, 10, 0, 14, 1, 20, 2, 0)).kind).toBe('batch');
    });

    it('excludes sequence fields from delta values and deletions', () => {
        expect(deltaFields(fullHeader(1, 0), seq(1)).ids()).toEqual([]);
        expect(deltaFields(seq(1), fullHeader(1, 0)).ids()).toEqual([]);
        expect(deltaFields(withStep, fullHeader(1, 0)).ids()).toEqual([]);
        expect(deltaFields(fullHeader(1, 0), withStep).ids()).toEqual([]);
    });
});
