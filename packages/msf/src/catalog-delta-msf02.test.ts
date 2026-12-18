import { describe, expect, it } from 'vitest';
import { parseMsfCatalog, parseMsf02Delta, applyMsf02Delta, parseMsf01Delta, applyMsf01Delta } from './index.js';
import { isTrackPackagingSupported, locmafVersionOf, type CatalogState, type CatalogTrack } from './index.js';
import { CatalogManager } from '../../player/src/catalog-manager.js';
const video = { name: 'v', packaging: 'loc', isLive: true, role: 'video', codec: 'avc1', bitrate: 1, framerate: 30 };
const base = () => { const cat = parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks: [video] }), ['live/show', 'one']); return { ...cat, tracks: [...cat.tracks] }; };
const delta = (op: string, tracks: unknown[], extra = {}) => JSON.stringify({ generatedAt: 2, deltaUpdate: [{ op, tracks }], ...extra });
const apply = (json: string) => applyMsf02Delta(base(), parseMsf02Delta(json), ['live/show', 'one']);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('MSF-02 ordered catalog deltas', () => {
    it('updates the addressed track and applies subsequent add and clone operations in order', () => {
        const result = apply(JSON.stringify({ generatedAt: 2, custom: true, deltaUpdate: [
            { op: 'update', tracks: [{ parentName: 'v', bitrate: 4000000, keyframeSpacing: 15 }] },
            { op: 'add', tracks: [{ name: 'e', packaging: 'eventtimeline', eventType: 'custom', isLive: true }] },
            { op: 'clone', tracks: [{ parentName: 'v', name: 'v2', bitrate: 2000000 }] },
        ] }));
        expect(result).toMatchObject({ msfDraft: 'draft-02', generatedAt: 2 });
        expect(result.tracks.map(t => t.name)).toEqual(['v', 'e', 'v2']);
        expect(result.tracks[2]).toMatchObject({ bitrate: 2000000, framerate: 30, keyframeSpacing: 15,
            resolvedNamespace: { fields: ['live/show', 'one'], source: 'inherited' } });
        expect(result.tracks[0]).not.toHaveProperty('parentName');
        expect(base().tracks[0]!.bitrate).toBe(1);
    });
    it.each(['version', 'tracks', 'isComplete', 'publishTracks', 'initDataList'])('rejects root field %s', field => {
        expect(() => parseMsf02Delta(delta('remove', [{ name: 'v' }], { [field]: [] }))).toThrow(/root|field/);
    });
    it('requires generatedAt and an operation array', () => {
        for (const json of [{ deltaUpdate: [{ op: 'remove', tracks: [{ name: 'v' }] }] },
            { generatedAt: 2, deltaUpdate: true }, { generatedAt: 2, deltaUpdate: [] },
            { generatedAt: 2, deltaUpdate: [{ op: 'future', tracks: [] }] }]) {
            expect(() => parseMsf02Delta(JSON.stringify(json))).toThrow(/generatedAt|deltaUpdate|operation/);
        }
        expect(() => parseMsf01Delta(delta('update', [{ parentName: 'v', bitrate: 2 }]))).toThrow(/unknown/);
    });
    it.each(['', 'a//b', Array(33).fill('a').join('/'), 5, '\uDEAD', '\0'])('checks namespace in every operation: %j', namespace => {
        for (const [op, fields] of [['add', { ...video, name: 'new', namespace }],
            ['remove', { name: 'v', namespace }], ['clone', { name: 'new', parentName: 'v', parentNamespace: namespace }],
            ['update', { parentName: 'v', parentNamespace: namespace }]] as const) {
            expect(() => parseMsf02Delta(delta(op, [fields]))).toThrow(/namespace|surrogate|NUL/i);
        }
    });
    it('requires complete additions and exact remove fields', () => {
        expect(() => apply(delta('add', [{ name: 'new' }]))).toThrow(/packaging|isLive/);
        expect(() => parseMsf02Delta(delta('remove', [{ name: 'v', bitrate: 3 }]))).toThrow(/remove/);
        expect(() => apply(delta('add', [video]))).toThrow(/exists/);
        const legacy = applyMsf01Delta({ version: 1, tracks: [] }, parseMsf01Delta(delta('add', [{ name: 'new' }])));
        expect(legacy.tracks[0]).toMatchObject({ packaging: 'loc', isLive: true });
    });
    it('rejects unknown parents, renames, and returning to live', () => {
        for (const fields of [{ parentName: 'missing' }, { parentName: '' }, { parentName: '\uDEAD' },
            { parentName: 'v', name: 'other' }, { parentName: 'v', namespace: 'other' }]) {
            expect(() => apply(delta('update', [fields]))).toThrow();
        }
        const stopped = apply(delta('update', [{ parentName: 'v', isLive: false, targetLatency: 99 }]));
        expect(stopped.tracks[0]).not.toHaveProperty('targetLatency');
        expect(() => applyMsf02Delta(stopped, parseMsf02Delta(delta('update', [{ parentName: 'v', isLive: true }])), ['live/show', 'one'])).toThrow(/isLive/);
        expect(apply(delta('update', [{ parentName: 'v', name: 'v' }])).tracks).toHaveLength(1);
    });
    it('validates dependencies after all operations and leaves the base unchanged on failure', () => {
        const manager = new CatalogManager(['live/show', 'one']);
        const previous = manager.processCatalogObject(encode({ version: 'draft-02', tracks: [video,
            { name: 'timeline', packaging: 'mediatimeline', isLive: true, depends: ['v'] }] }));
        expect(() => manager.processCatalogObject(new TextEncoder().encode(delta('remove', [{ name: 'v' }])))).toThrow(/depend/);
        expect(manager.currentState).toBe(previous);
        expect(() => manager.processCatalogObject(encode({ deltaUpdate: true, removeTracks: [{ name: 'v' }] }))).toThrow();
        const next = manager.processCatalogObject(encode({ generatedAt: 2, deltaUpdate: [
            { op: 'remove', tracks: [{ name: 'v' }] }, { op: 'add', tracks: [{ ...video, name: 'v2' }] },
            { op: 'update', tracks: [{ parentName: 'timeline', depends: ['v2'] }] },
        ] }));
        expect(next.tracks.map(t => t.name)).toEqual(['timeline', 'v2']);
        expect(next.msfDraft).toBe('draft-02');
    });
    it('rejects invalid bytes in deltas against a draft-02 base', () => {
        const manager = new CatalogManager(undefined);
        manager.processCatalogObject(encode({ version: 'draft-02', tracks: [video] }));
        const bytes = new TextEncoder().encode(delta('remove', [{ name: 'v' }]));
        expect(() => manager.processCatalogObject(new Uint8Array([239, 187, 191, ...bytes]))).toThrow(/BOM/);
    });
});

it('preserves object stream mapping on added tracks', () => {
    const result = apply(delta('add', [{ ...video, name: 'object-video', packagingMetadata: 'streamMapping=object' }]));
    expect(result.tracks[1]!.packagingMetadata).toEqual({ streamMapping: 'object' });
});

it.each(['[]', '{"version":"draft-02"}', '{"tracks":[]}',
    '{"generatedAt":1e999,"deltaUpdate":[{"op":"remove","tracks":[{"name":"v"}]}]}'])('identifies the draft in delta errors: %s', json => {
    expect(() => parseMsf02Delta(json)).toThrow(/MSF-02/);
});

it('lists update among the draft-02 operation alternatives', () => {
    expect(() => parseMsf02Delta(delta('unknown', []))).toThrow(/expected one of add, remove, clone, update/);
    expect(() => parseMsf01Delta(delta('unknown', []))).toThrow(/expected one of add, remove, clone \(§5.3\)/);
});

describe('packaging metadata inherited through CMAF (MSF-02 §§5.1.6, 5.2.5, 5.3)', () => {
    const ns = ['live/show', 'one'];
    const source = { ...video, packaging: 'locmaf', initData: 'AAAA', packagingMetadata: 'version=0.4' };
    const cmaf = { ...source, name: 'c', packaging: 'cmaf' };
    const clone = { op: 'clone', tracks: [{ parentName: 'v', name: 'c', packaging: 'cmaf' }] };
    const update = { op: 'update', tracks: [{ parentName: 'v', packaging: 'cmaf' }] };
    const back = (parentName: string, packagingMetadata?: string, packaging = 'locmaf') =>
        ({ op: 'clone', tracks: [{ parentName, name: 'copy', packaging, packagingMetadata }] });
    function full(track: object, version = 'draft-02') {
        const catalog = parseMsfCatalog(JSON.stringify({ version, tracks: [track] }), ns);
        return { ...catalog, tracks: [...catalog.tracks] };
    }
    function run(state: CatalogState, ...deltaUpdate: unknown[]) {
        const json = JSON.stringify({ generatedAt: 2, deltaUpdate });
        return state.msfDraft === 'draft-02' ? applyMsf02Delta(state, parseMsf02Delta(json), ns)
            : applyMsf01Delta(state, parseMsf01Delta(json), ns);
    }
    const summary = (t: CatalogTrack) => [t.packaging, t.packagingMetadata, locmafVersionOf(t), isTrackPackagingSupported(t)];
    const supported = ['locmaf', { version: '0.4' }, '0.4', true];

    it.each([
        ['draft-02', 'clone', clone, 'c'], ['draft-02', 'update', update, 'v'], ['draft-01', 'clone', clone, 'c'],
    ] as const)('%s %s then clone agrees with a full catalog in one or two deltas', (draft, _, first, parent) => {
        const start = full(source, draft);
        const expected = summary(full({ ...source, name: 'copy' }, draft).tracks[0]!);
        expect(expected).toEqual(supported);
        const together = run(start, first, back(parent));
        const middle = run(start, first);
        const split = run(middle, back(parent));
        expect(summary(start.tracks[0]!)).toEqual(supported);
        if (draft === 'draft-02') {
            const intermediate = summary(full({ ...cmaf, name: parent }).tracks[0]!);
            expect(intermediate).toEqual(['cmaf', {}, undefined, true]);
            for (const state of [together, middle, split]) {
                expect(summary(state.tracks.find(t => t.name === parent)!)).toEqual(intermediate);
            }
        }
        expect(summary(together.tracks.at(-1)!)).toEqual(expected);
        expect(summary(split.tracks.at(-1)!)).toEqual(expected);
    });

    it.each(['version=9.9', 'streamMapping=object', ''])('replaces the entire attribute with "%s"', packagingMetadata => {
        const expected = summary(full({ ...source, packagingMetadata }).tracks[0]!);
        expect(expected).toEqual(packagingMetadata === 'version=9.9'
            ? ['locmaf', { version: '9.9' }, '9.9', false] : ['locmaf', {}, undefined, false]);
        for (const [first, parent] of [[clone, 'c'], [update, 'v']] as const) {
            expect(summary(run(run(full(source), first), back(parent, packagingMetadata)).tracks.at(-1)!)).toEqual(expected);
        }
    });

    it.each(['full', 'add', 'update'])('inherits a version declared on CMAF via %s', origin => {
        const middle = origin === 'full' ? full(cmaf) : origin === 'add'
            ? run(full(video), { op: 'add', tracks: [cmaf] })
            : run(full(video), { op: 'update', tracks: [{ ...cmaf, name: 'v', parentName: 'v' }] });
        const parent = middle.tracks.at(-1)!;
        expect(summary(parent)).toEqual(['cmaf', {}, undefined, true]);
        expect(summary(run(middle, back(parent.name)).tracks.at(-1)!)).toEqual(supported);
    });

    it.each([
        ['loc', 'streamMapping=object', { streamMapping: 'object' }, undefined, true],
        ['loc', undefined, { streamMapping: 'group' }, undefined, true],
        ['locmaf', 'version=;version=0.4', { version: '' }, undefined, false],
        ['locmaf', 'version=0.4;version=0.3', { version: '0.4' }, '0.4', true],
    ] as const)('restores %s with %s across two deltas', (packaging, packagingMetadata, keys, version, allowed) => {
        const start = full({ ...source, packaging, packagingMetadata });
        const result = run(run(start, clone), back('c', undefined, packaging));
        expect(summary(result.tracks.at(-1)!)).toEqual([packaging, keys, version, allowed]);
    });

    it('preserves the inherited version across catalog manager calls', () => {
        const manager = new CatalogManager(ns);
        manager.processCatalogObject(encode({ version: 'draft-02', tracks: [source] }));
        manager.processCatalogObject(encode({ generatedAt: 2, deltaUpdate: [clone] }));
        const result = manager.processCatalogObject(encode({ generatedAt: 3, deltaUpdate: [back('c')] }));
        expect(summary(result.tracks.at(-1)!)).toEqual(supported);
    });
});
