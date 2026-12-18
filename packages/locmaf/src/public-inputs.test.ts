import { expect, it } from 'vitest';
import * as locmaf from './index.js';

it('defaults hand-built samples and track context to sequence zero and no edit list', () => {
    const samples: locmaf.LocmafEffectiveSamples = {
        baseMediaDecodeTime: 0n, sampleDescriptionIndex: 1, durations: [3000], sizes: [1],
        flags: [0], compositionTimeOffsets: [0], cenc: null,
    };
    const context: locmaf.LocmafTrackContext = {
        trackId: 1, timescale: 90000, defaultSampleDescriptionIndex: 1, defaultSampleDuration: 3000,
        defaultSampleSize: 1, defaultSampleFlags: 0, handlerType: 'vide', sampleEntryType: 'avc1',
        codecFourcc: 'avc1', isProtected: false, perSampleIvSize: 0, defaultKid: null, constantIv: null, schemeType: null,
    };
    const payload = Uint8Array.of(1);
    const chunk = locmaf.buildCanonicalChunk([], samples, payload, context);
    expect(chunk).toEqual(locmaf.buildCanonicalChunk([], { ...samples, sequenceNumber: 0 }, payload, { ...context, hasEditList: false }));
    expect(locmaf).not.toHaveProperty('trackTrunVersionOne');
});
