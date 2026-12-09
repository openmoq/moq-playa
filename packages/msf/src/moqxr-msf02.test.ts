import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseCatalogAuto, resolveTrackDependencies } from './index.js';

it.each(['cmaf-av', 'loc-av1', 'loc-avc-aac', 'loc-hevc', 'loc-opus', 'loc-vp9'])('parses moqxr %s as MSF-02', name => {
    const json = readFileSync(new URL(`./fixtures/moqxr-msf02/${name}.catalog.json`, import.meta.url));
    const catalog = parseCatalogAuto(json, ['example.com', 'live']);
    expect(catalog.msfDraft).toBe('draft-02');
    expect(catalog.tracks.every(t => t.resolvedNamespace?.fields.join('/') === 'example.com/live')).toBe(true);
    const timeline = catalog.tracks.find(t => t.packaging === 'mediatimeline')!;
    expect(resolveTrackDependencies(timeline, catalog.tracks, catalog).map(t => t.name)).toEqual(
        catalog.tracks.filter(t => t.renderGroup === 1).map(t => t.name));
});

it('keeps each media timeline dependency separate within one render group', () => {
    const catalog = parseCatalogAuto(JSON.stringify({ version: 'draft-02', tracks: [
        { name: 'vide_1', role: 'video', packaging: 'loc', isLive: true, renderGroup: 1, codec: 'avc1', bitrate: 1, framerate: 30 },
        { name: 'soun_2', role: 'audio', packaging: 'loc', isLive: true, renderGroup: 1, codec: 'opus', bitrate: 32000, samplerate: 48000, channelConfig: '2' },
        ...['vide_1', 'soun_2'].map(name => ({ name: `timeline_${name}`, packaging: 'mediatimeline',
            isLive: true, mimeType: 'application/json', depends: [name] })),
    ] }), ['example.com', 'live']);
    expect(catalog.tracks.filter(t => t.packaging === 'mediatimeline').map(t =>
        resolveTrackDependencies(t, catalog.tracks, catalog).map(dependency => dependency.name))).toEqual([['vide_1'], ['soun_2']]);
});
