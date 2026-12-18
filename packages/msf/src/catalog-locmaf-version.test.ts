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
import type { CatalogDelta, CatalogState, CatalogTrack, Msf01Delta } from './types.js';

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
    const base = (fields: Record<string, unknown> = {}) => {
        const cat = parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks: [locmaf(fields)], initDataList: INIT }), ['ns']);
        return { ...cat, tracks: [...cat.tracks] };
    };
    const apply = (ops: unknown[]) => applyMsf02Delta(base(), parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: ops })), ['ns']);

    it('keeps LOC streamMapping on an MSF-02 clone', () => {
        const state = base({ packaging: 'loc', packagingMetadata: 'streamMapping=group', framerate: 30 });
        const delta = parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: [
            { op: 'clone', tracks: [{ parentName: 'vl', name: 'copy', packagingMetadata: 'streamMapping=object' }] },
        ] }));
        const result = applyMsf02Delta(state, structuredClone(delta), ['ns']);
        expect(named(result, 'vl').packagingMetadata).toEqual({ streamMapping: 'group' });
        expect(named(result, 'copy').packagingMetadata).toEqual({ streamMapping: 'object' });
    });

    it.each([
        ['0.4', undefined, undefined, false],
        ['0.3', undefined, '0.3', true],
        [undefined, 'version=0.4', '0.4', true],
        ['0.3', 'version=0.4', '0.4', true],
        ['0.3', 'other=1', '0.3', true],
        ['0.3', 'version=', undefined, false],
        ['0.3', 'version=0 4', undefined, false],
        ['0.3', 'version=0.9', '0.9', false],
        ['0.3', 'version=;version=0.4', undefined, false],
        ['0.3', 'version==1;version=0.4', undefined, false],
        ['0.3', 'version=0.4;version=0.3', '0.4', true],
    ] as const)('resolves raw %s with metadata %s across full, clone and update', (locmafVersion, packagingMetadata, version, supported) => {
        const fields = { locmafVersion, packagingMetadata };
        const full = parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks: [locmaf(fields)], initDataList: INIT }), ['ns']);
        const delta = parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: [
            { op: 'clone', tracks: [{ parentName: 'vl', name: 'copy', ...fields }] },
            { op: 'update', tracks: [{ parentName: 'vl', ...fields }] },
        ] }));
        const parent = base({
            locmafVersion: locmafVersion === undefined ? undefined : locmafVersion === '0.3' ? '0.4' : '0.3',
            packagingMetadata: packagingMetadata === undefined ? undefined : version === '0.4' ? 'version=0.3' : 'version=0.4',
        });
        const state = applyMsf02Delta(parent, delta, ['ns']);
        for (const track of [full.tracks[0]!, named(state, 'copy'), named(state, 'vl')]) {
            expect(track.locmafVersion).toBe(locmafVersion);
            expect(summary(track)).toEqual(['locmaf', version, supported]);
        }
    });

    it('inherits the invalid first version on a clone and a label-only update', () => {
        const parent = base({ locmafVersion: '0.3', packagingMetadata: 'version=;version=0.4' });
        const delta = parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: [
            { op: 'clone', tracks: [{ parentName: 'vl', name: 'copy' }] },
            { op: 'update', tracks: [{ parentName: 'vl', label: 'updated' }] },
        ] }));
        const state = applyMsf02Delta(parent, delta, ['ns']);
        expect(named(state, 'vl').label).toBe('updated');
        for (const track of [named(state, 'copy'), named(state, 'vl')]) {
            expect(track.locmafVersion).toBe('0.3');
            expect(summary(track)).toEqual(['locmaf', undefined, false]);
        }
    });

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

    it.each([
        ['locmaf', {}, 'locmaf', '0.4', true],
        ['locmaf', { packagingMetadata: 'version=0.9' }, 'locmaf', '0.9', false],
        ['locmaf', { packagingMetadata: 'version=;version=0.4' }, 'locmaf', undefined, false, '0.3'],
        ['cmaf', {}, 'cmaf', undefined, true],
        ['locmaf', { packaging: 'loc', isLive: true }, 'loc', undefined, true],
    ] as const)('an MSF-00 clone inherits omitted fields from %s with overrides %j', (packaging, fields, expected, version, supported, locmafVersion) => {
        const parent = { name: 'p', packaging, isLive: false, role: 'video', codec: 'avc1.42e01e',
            ...(packaging === 'locmaf' ? { packagingMetadata: 'version=0.4' } : {}),
            locmafVersion };
        const base = parseCatalogAuto(JSON.stringify({ version: 1, tracks: [parent] }));
        const clone = { parentName: 'p', name: 'q' } satisfies NonNullable<CatalogDelta['cloneTracks']>[number];
        const delta = parseDeltaUpdate(JSON.stringify({ deltaUpdate: true, cloneTracks: [{ ...clone, ...fields }] }));
        const track = named(applyCatalogUpdate({ version: 1, tracks: [...base.tracks] }, structuredClone(delta)), 'q');
        expect(summary(track)).toEqual([expected, version, supported]);
        expect(track.isLive).toBe('isLive' in fields);
        expect(track.codec).toBe(parent.codec);
        if (expected !== 'locmaf') expect(track.packagingMetadata).toBeUndefined();
    });

    it.each([undefined, 'loc'])('ignores LOC streamMapping on an MSF-00 clone with packaging %s', (packaging) => {
        const full = parseMsfCatalog(JSON.stringify({ version: 1, tracks: [
            { name: 'q', packaging: 'loc', isLive: true, packagingMetadata: 'streamMapping=object' },
        ] })).tracks[0]!;
        expect(full).not.toHaveProperty('packagingMetadata');
        const parent = { ...full, name: 'p', packagingMetadata: { streamMapping: 'group' } };
        const state: CatalogState = { version: 1, tracks: [structuredClone(parent)] };
        const delta = structuredClone(parseDeltaUpdate(JSON.stringify({ deltaUpdate: true, cloneTracks: [
            { name: 'q', parentName: 'p', packaging, packagingMetadata: 'streamMapping=object' },
        ] })));
        expect.soft(delta.cloneTracks![0]!.packagingMetadata).toEqual(packaging === undefined ? {} : undefined);
        expect(applyCatalogUpdate(state, delta).tracks).toEqual([parent, full]);
    });

    it.each([
        [undefined, undefined, { version: '0.4' }, '0.4'],
        ['other=value', {}, undefined, undefined],
        ['version=;version=0.4', { version: '' }, { version: '' }, undefined],
        ['streamMapping=object;version=0.9', { version: '0.9' }, { version: '0.9' }, '0.9'],
    ] as const)('projects MSF-00 clone metadata %s to the LOCMAF version alone', (packagingMetadata, descriptor, applied, version) => {
        const parent = { name: 'p', packaging: 'locmaf', isLive: true, packagingMetadata: { version: '0.4' } } as const;
        const delta = structuredClone(parseDeltaUpdate(JSON.stringify({ deltaUpdate: true, cloneTracks: [
            { name: 'q', parentName: 'p', packagingMetadata },
        ] })));
        expect.soft(delta.cloneTracks![0]!.packagingMetadata).toEqual(descriptor);
        const result = applyCatalogUpdate({ version: 1, tracks: [structuredClone(parent)] }, delta);
        expect(result.tracks[0]).toEqual(parent);
        const clone = named(result, 'q');
        expect(clone.packagingMetadata).toEqual(applied);
        expect(locmafVersionOf(clone)).toBe(version);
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

describe.each(['constructor', 'toString', '__proto__'])('unknown packaging %s', (packaging) => {
    const odd = locmaf({ packaging, packagingMetadata: 'a=b' });
    const healthy = locmaf({ name: 'ok', packaging: 'cmaf' });
    const catalog = (tracks: unknown[]) => parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks, initDataList: INIT }), ['ns']);

    it('keeps the CMAF track selectable in a full catalog', () => {
        expect(catalog([healthy, odd]).tracks.map(t => isTrackPackagingSupported(t))).toEqual([true, false]);
    });

    it('keeps the CMAF track selectable after a delta add', () => {
        const base = catalog([healthy]);
        const delta = parseMsf02Delta(JSON.stringify({ generatedAt: 2, deltaUpdate: [{ op: 'add', tracks: [odd] }] }));
        const state = applyMsf02Delta({ ...base, tracks: [...base.tracks] }, delta, ['ns']);
        expect(state.tracks.map(t => isTrackPackagingSupported(t))).toEqual([true, false]);
    });
});
