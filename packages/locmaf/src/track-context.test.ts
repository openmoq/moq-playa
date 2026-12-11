/**
 * Track constants from the CMAF Header (draft-einarsson-moq-locmaf-01 sections
 * 4.1, 6 step 3, 13). Ported from the Java LocmafTrackContextTest.
 */
import { describe, it, expect } from 'vitest';
import { parseLocmafTrackContext } from './track-context.js';
import { LocmafFormatError } from './errors.js';
import { LocmafReadBudget, LocmafReadLimitError } from './read-budget.js';
import { audioInit, buildInit, cencVideoInit, videoInit } from '../test-support/cmaf.js';
import { ascii, concat, indexOfFourcc, isoBox, u32 } from '../test-support/bytes.js';

function sectionOf(init: Uint8Array): string {
    try {
        parseLocmafTrackContext(init);
    } catch (e) {
        expect(e).toBeInstanceOf(LocmafFormatError);
        return (e as LocmafFormatError).section;
    }
    throw new Error('expected a LocmafFormatError');
}

describe('parseLocmafTrackContext', () => {
    it('extracts track constants from a video init', () => {
        const ctx = parseLocmafTrackContext(videoInit());
        expect(ctx.trackId).toBe(1);
        expect(ctx.timescale).toBe(90000);
        expect(ctx.handlerType).toBe('vide');
        expect(ctx.sampleEntryType).toBe('avc1');
        expect(ctx.codecFourcc).toBe('avc1');
        expect(ctx.isProtected).toBe(false);
        expect(ctx.perSampleIvSize).toBe(0);
        expect(ctx.defaultSampleDescriptionIndex).toBe(1);
        expect(ctx.defaultSampleDuration).toBe(0);
        expect(ctx.defaultSampleSize).toBe(0);
        expect(ctx.defaultSampleFlags).toBe(0);
    });

    it('extracts an audio track and non-zero trex defaults', () => {
        expect(parseLocmafTrackContext(audioInit())).toMatchObject({ trackId: 2, timescale: 48000, handlerType: 'soun' });
        const ctx = parseLocmafTrackContext(buildInit({
            trackId: 3, timescale: 48000, handler: 'soun',
            trex: { sampleDescriptionIndex: 2, duration: 1024, size: 300, flags: 0x02000000 },
        }));
        expect(ctx).toMatchObject({ defaultSampleDescriptionIndex: 2, defaultSampleDuration: 1024, defaultSampleSize: 300, defaultSampleFlags: 0x02000000 });
    });

    it('reads version-1 tkhd/mdhd and a 64-bit largesize moov', () => {
        const ctx = parseLocmafTrackContext(buildInit({ trackId: 7, timescale: 60000, handler: 'vide', headerVersion: 1, largesizeMoov: true }));
        expect(ctx.trackId).toBe(7);
        expect(ctx.timescale).toBe(60000);
    });

    it('reads tenc for an encrypted cenc sample entry', () => {
        const kid = new Uint8Array(16);
        kid[15] = 1;
        const ctx = parseLocmafTrackContext(buildInit({
            trackId: 1, timescale: 90000, handler: 'vide', encryption: { scheme: 'cenc', perSampleIvSize: 8, kid },
        }));
        expect(ctx.isProtected).toBe(true);
        expect(ctx.perSampleIvSize).toBe(8);
        expect(ctx.schemeType).toBe('cenc');
        expect(ctx.sampleEntryType).toBe('encv');
        expect(ctx.codecFourcc).toBe('avc1');
        expect(ctx.defaultKid).toEqual(kid);
        expect(ctx.constantIv).toBeNull();
    });

    it('reads a cbcs constant IV and an encrypted audio entry', () => {
        const cbcs = parseLocmafTrackContext(cencVideoInit(0));
        expect(cbcs).toMatchObject({ isProtected: true, perSampleIvSize: 0, schemeType: 'cbcs' });
        expect(cbcs.constantIv).toEqual(new Uint8Array(16));
        const enca = parseLocmafTrackContext(buildInit({
            trackId: 2, timescale: 48000, handler: 'soun', encryption: { scheme: 'cenc', perSampleIvSize: 16 },
        }));
        expect(enca).toMatchObject({ isProtected: true, perSampleIvSize: 16, sampleEntryType: 'enca', codecFourcc: 'mp4a' });
    });

    it.each([
        [1, 1, 28], // ISO AudioSampleEntryV1
        [0, 1, 44], // QuickTime v1
        [0, 2, 64], // QuickTime v2
        [0, 0, 28],
        [0, 3, 28], // Existing unknown-version fallback
        [1, 0, 28],
        [1, 2, 28], // No QuickTime extension in stsd v1
        [1, 3, 28],
    ])('reads audio sinf in stsd v%i, entry v%i at offset %i', (stsdVersion, audioEntryVersion, audioFieldsLength) => {
        const kid = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
        const init = buildInit({ trackId: 2, timescale: 48000, handler: 'soun',
            stsdVersion, audioEntryVersion, audioFieldsLength,
            encryption: { scheme: 'cenc', perSampleIvSize: 8, kid } });
        expect(parseLocmafTrackContext(init)).toMatchObject({
            sampleEntryType: 'enca', codecFourcc: 'mp4a', schemeType: 'cenc',
            isProtected: true, perSampleIvSize: 8, defaultKid: kid,
        });
    });

    it('rejects a schm too short for its fields (section 13)', () => {
        const init = buildInit({
            trackId: 1, timescale: 90000, handler: 'vide', encryption: { scheme: 'cenc', perSampleIvSize: 8 },
        });
        const at = indexOfFourcc(init, 'schm') - 4;
        // Shrink schm to its version and flags; the rest of the old box becomes a free box.
        new DataView(init.buffer).setUint32(at, 12);
        init.set(concat(u32(8), ascii('free')), at + 12);
        expect(sectionOf(init)).toBe('13');
    });

    it('rejects a protected tenc with no constant IV and no per-sample IV (section 13)', () => {
        const init = cencVideoInit(0);
        const at = indexOfFourcc(init, 'tenc') - 4;
        // Shrink tenc to end after default_KID; the constant IV becomes a free box.
        new DataView(init.buffer).setUint32(at, 32);
        init.set(concat(u32(17), ascii('free')), at + 32);
        expect(sectionOf(init)).toBe('13');
    });

    it('rejects a multi-track init (section 4.1)', () => {
        expect(sectionOf(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', extraTraks: 1 }))).toBe('4.1');
    });

    it('rejects a missing moov or trex (section 6)', () => {
        expect(sectionOf(isoBox('ftyp', ascii('iso6'), u32(0)))).toBe('6');
        expect(sectionOf(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', omitTrex: true }))).toBe('6');
        expect(sectionOf(new Uint8Array(0))).toBe('6');
    });

    it('accepts a header without sample entries, which reconstruction does not need (section 6 step 3)', () => {
        // The Eyevinn golden vectors ship clear-track inits with an empty stsd;
        // the Java reference rejected them.
        const ctx = parseLocmafTrackContext(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', emptyStsd: true }));
        expect(ctx.sampleEntryType).toBeNull();
        expect(ctx.codecFourcc).toBeNull();
        expect(ctx.isProtected).toBe(false);
        expect(ctx.timescale).toBe(90000);
    });

    it('rejects an init whose first box declares an oversized size', () => {
        const bytes = concat(u32(0x80000000), ascii('free'), u32(8), ascii('moov'));
        expect(sectionOf(bytes)).toBe('6');
    });

    it('rejects a truncated moov child instead of reading past it', () => {
        const init = videoInit();
        const at = indexOfFourcc(init, 'mdhd') - 4;
        new DataView(init.buffer).setUint32(at, 12); // mdhd too short for its timescale
        expect(sectionOf(init)).toBe('6');
    });
});

/** Shorten one box and its ancestors without introducing broken sibling framing. */
function shortField(init: Uint8Array, type: string, contentBytes: number): Uint8Array {
    const at = indexOfFourcc(init, type) - 4;
    const original = new DataView(init.buffer, init.byteOffset, init.byteLength);
    const oldSize = original.getUint32(at);
    const newSize = 8 + contentBytes;
    const out = concat(init.subarray(0, at + newSize), init.subarray(at + oldSize));
    const view = new DataView(out.buffer);
    view.setUint32(at, newSize);
    for (const parent of ['moov', 'mvex', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'encv', 'sinf', 'schi']) {
        const offset = indexOfFourcc(init, parent) - 4;
        if (offset >= 0 && offset < at && offset + original.getUint32(offset) >= at + oldSize) {
            view.setUint32(offset, original.getUint32(offset) - (oldSize - newSize));
        }
    }
    return out;
}

describe('track field boundaries', () => {
    it.each([
        ['tkhd', 0, 83, '6'], ['tkhd', 1, 95, '6'], ['trex', 0, 23, '6'],
        ['mdhd', 0, 23, '6'], ['mdhd', 1, 35, '6'], ['hdlr', 0, 19, '6'],
        ['frma', 0, 3, '13'], ['schm', 0, 8, '13'], ['schm', 0, 9, '13'],
        ['schm', 0, 10, '13'], ['schm', 0, 11, '13'],
    ] as const)('rejects short %s v%i with %i content bytes', (type, headerVersion, length, section) => {
        const init = buildInit({ trackId: 1, timescale: 90000, handler: 'vide', headerVersion,
            encryption: { scheme: 'cenc', perSampleIvSize: 8 } });
        expect(() => parseLocmafTrackContext(shortField(init, type, length))).toThrow(LocmafFormatError);
        try { parseLocmafTrackContext(shortField(init, type, length)); } catch (error) {
            expect(error).toMatchObject({ section, offset: indexOfFourcc(init, type) - 4 });
        }
    });

    it.each([
        ['rejects a short', 'before', 2, 23], ['rejects a short', 'after', 2, 23],
        ['accepts a full', 'before', 2, 24], ['keeps first match over a full', 'after', 1, 24],
    ] as const)('%s sibling trex %s the matching trex (track %i, %i content bytes)', (_outcome, order, id, length) => {
        const init = videoInit();
        const moov = indexOfFourcc(init, 'moov') - 4;
        const mvex = indexOfFourcc(init, 'mvex') - 4;
        const matching = init.subarray(mvex + 8);
        const sibling = isoBox('trex', u32(0), u32(id), u32(9), new Uint8Array(length - 12));
        const children = order === 'before' ? [sibling, matching] : [matching, sibling];
        const header = concat(init.subarray(0, moov),
            isoBox('moov', init.subarray(moov + 8, mvex), isoBox('mvex', ...children)));
        if (length === 24) {
            expect(parseLocmafTrackContext(header).defaultSampleDescriptionIndex).toBe(1);
        } else {
            const offset = mvex + 8 + (order === 'after' ? matching.length : 0);
            expect(() => parseLocmafTrackContext(header)).toThrow(expect.objectContaining({ section: '6', offset }));
        }
    });

    it.each([8, 0])('charges the tenc KID and constant IV before copying (IV size %i)', (ivSize) => {
        const init = cencVideoInit(ivSize);
        const required = ivSize === 0 ? 32 : 16;
        const budget = new LocmafReadBudget({ maxSamples: 1, maxEntries: 1000, maxBytes: required });
        const context = parseLocmafTrackContext(init, budget);
        expect(budget.usage.bytes).toBe(required);
        expect(context.defaultKid?.buffer).not.toBe(init.buffer);
        if (ivSize === 0) expect(context.constantIv?.buffer).not.toBe(init.buffer);
        const short = new LocmafReadBudget({ maxSamples: 1, maxEntries: 1000, maxBytes: required - 1 });
        expect(() => parseLocmafTrackContext(init, short)).toThrow(LocmafReadLimitError);
        expect(short.usage.bytes).toBe(ivSize === 0 ? 16 : 0);
    });
});
