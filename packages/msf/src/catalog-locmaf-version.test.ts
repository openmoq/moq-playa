/**
 * The LOCMAF version of a locmaf track through catalog deltas and every catalog
 * format: the draft-02 packagingMetadata `version` key and the draft-01
 * `locmafVersion` field, resolved by locmafVersionOf().
 * @see draft-einarsson-moq-locmaf-02 §5
 */
import { describe, expect, it } from 'vitest';
import { applyMsf01Delta, applyMsf02Delta, parseCatalogAuto, parseMsf01Delta, parseMsf02Delta, parseMsfCatalog } from './index.js';
import { parseCatalogFormat01 } from './catalog-cf01.js';
import { applyCatalogUpdate, parseDeltaUpdate } from './delta.js';
import { isTrackPackagingSupported, locmafVersionOf } from './selection.js';
import type { CatalogState, CatalogTrack, Msf01Delta } from './types.js';

const INIT = [{ id: 'i', type: 'inline', data: 'AAAB' }];
const locmaf = (extra: Record<string, unknown> = {}) => ({ name: 'vl', packaging: 'locmaf', packagingMetadata: 'version=0.4',
    isLive: true, role: 'video', codec: 'avc1.640028', bitrate: 1_000_000, initRef: 'i', ...extra });
const named = (state: CatalogState, name: string): CatalogTrack => {
    const track = state.tracks.find((t) => t.name === name);
    if (!track) throw new Error(`no track ${name}`);
    return track;
};
const summary = (t: CatalogTrack) => [t.packaging, locmafVersionOf(t), isTrackPackagingSupported(t)];

describe('MSF-02 deltas carry the version key', () => {
    const base = () => {
        const cat = parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks: [locmaf()], initDataList: INIT }), ['ns']);
        return { ...cat, tracks: [...cat.tracks] };
    };
    const apply = (ops: unknown[]) => applyMsf02Delta(base(), parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: ops })), ['ns']);

    it('a clone to cmaf of a version-key track applies, and the clone has no LOCMAF version', () => {
        const st = apply([{ op: 'clone', tracks: [{ parentName: 'vl', name: 'vc', packaging: 'cmaf' }] }]);
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', '0.4', true]);
        expect(summary(named(st, 'vc'))).toEqual(['cmaf', undefined, true]);
    });

    it('an update that changes only the version key changes the version', () => {
        const st = apply([{ op: 'update', tracks: [{ parentName: 'vl', packagingMetadata: 'version=0.9' }] }]);
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', '0.9', false]);
    });

    it('a clone that changes only the version key gets its own version', () => {
        const st = apply([{ op: 'clone', tracks: [{ parentName: 'vl', name: 'v3', packagingMetadata: 'version=0.3' }] }]);
        expect(summary(named(st, 'v3'))).toEqual(['locmaf', '0.3', true]);
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', '0.4', true]);
    });

    it('an update whose packagingMetadata has no version key leaves the track without one', () => {
        const st = apply([{ op: 'update', tracks: [{ parentName: 'vl', packagingMetadata: 'other=1' }] }]);
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', undefined, false]);
    });
});

describe('MSF-01 deltas carry the version key', () => {
    const base = (): CatalogState => {
        const cat = parseCatalogAuto(JSON.stringify({ version: '1', tracks: [locmaf()], initDataList: INIT }));
        return { ...cat, tracks: [...cat.tracks] };
    };
    const apply = (ops: unknown[]) => applyMsf01Delta(base(), parseMsf01Delta(JSON.stringify({ deltaUpdate: ops })) as Msf01Delta);

    it('a clone to cmaf of a version-key track applies, and the clone has no LOCMAF version', () => {
        const st = apply([{ op: 'clone', tracks: [{ parentName: 'vl', name: 'vc', packaging: 'cmaf' }] }]);
        expect(summary(named(st, 'vc'))).toEqual(['cmaf', undefined, true]);
    });

    it('a clone that changes only the version key gets its own version', () => {
        const st = apply([{ op: 'clone', tracks: [{ parentName: 'vl', name: 'v9', packagingMetadata: 'version=0.9' }] }]);
        expect(summary(named(st, 'v9'))).toEqual(['locmaf', '0.9', false]);
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', '0.4', true]);
    });

    it('a clone to cmaf still rejects an inherited draft-01 locmafVersion field', () => {
        const cat = parseCatalogAuto(JSON.stringify({ version: '1', tracks: [locmaf({ packagingMetadata: undefined, locmafVersion: '0.3' })], initDataList: INIT }));
        expect(() => applyMsf01Delta(cat, parseMsf01Delta(JSON.stringify({ deltaUpdate: [
            { op: 'clone', tracks: [{ parentName: 'vl', name: 'vc', packaging: 'cmaf' }] }] })) as Msf01Delta)).toThrow(/locmafVersion MUST NOT/);
    });
});

describe('the version key in MSF-00 deltas and catalogformat-01', () => {
    it('an MSF-00 delta adding a locmaf track with the version key gives a supported track', () => {
        const base: CatalogState = { version: 1, tracks: [] };
        const st = applyCatalogUpdate(base, parseDeltaUpdate(JSON.stringify({ deltaUpdate: true,
            addTracks: [{ name: 'vl', packaging: 'locmaf', packagingMetadata: 'version=0.4', isLive: true, role: 'video' }] })));
        expect(summary(named(st, 'vl'))).toEqual(['locmaf', '0.4', true]);
    });

    it('an MSF-00 clone that overrides the version key gets its own version', () => {
        const base: CatalogState = { version: 1, tracks: [{ name: 'vl', packaging: 'locmaf', isLive: true, role: 'video', packagingMetadata: { version: '0.4' } }] };
        const st = applyCatalogUpdate(base, parseDeltaUpdate(JSON.stringify({ deltaUpdate: true,
            cloneTracks: [{ parentName: 'vl', name: 'v9', packaging: 'locmaf', packagingMetadata: 'version=0.9' }] })));
        expect(summary(named(st, 'v9'))).toEqual(['locmaf', '0.9', false]);
    });

    it('a catalogformat-01 locmaf track with the version key is supported', () => {
        const t = parseCatalogFormat01(JSON.stringify({ version: 1, streamingFormat: 1,
            tracks: [{ name: 'v', packaging: 'locmaf', packagingMetadata: 'version=0.4', selectionParams: { codec: 'avc1.640028' } }] })).catalog.tracks[0]!;
        expect(summary(t)).toEqual(['locmaf', '0.4', true]);
    });
});

describe('locmafVersionOf', () => {
    it('prefers the version key, falls back to the draft-01 field, and ignores other packagings', () => {
        expect(locmafVersionOf({ packaging: 'locmaf', packagingMetadata: { version: '0.4' }, locmafVersion: '0.3' })).toBe('0.4');
        expect(locmafVersionOf({ packaging: 'locmaf', locmafVersion: '0.3' })).toBe('0.3');
        expect(locmafVersionOf({ packaging: 'locmaf', packagingMetadata: {} })).toBeUndefined();
        expect(locmafVersionOf({ packaging: 'cmaf', packagingMetadata: { version: '0.4' } })).toBeUndefined();
    });
});
