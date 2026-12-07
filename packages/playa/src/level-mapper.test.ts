import { describe, expect, it } from 'vitest';
import { buildCatalog, parseCatalogAuto } from '@openmoq/msf';
import { mapAudioTracks, mapLevels } from './level-mapper.js';
import type { CatalogState } from '@openmoq/msf';

describe('catalog audio language mapping', () => {
  for (const version of [1, '1'] as const) {
    it(`maps the wire lang field through the public audio list for version ${JSON.stringify(version)}`, () => {
      const catalog = parseCatalogAuto(buildCatalog({ version, tracks: [
        { name: 'video', packaging: 'cmaf', isLive: true, codec: 'avc1.42c028' },
        { name: 'audio-en', packaging: 'cmaf', isLive: true, codec: 'mp4a.40.2', lang: 'en', label: 'English signal' },
        { name: 'audio-es', packaging: 'cmaf', isLive: true, codec: 'mp4a.40.2', lang: 'es' },
        { name: 'unlabelled', packaging: 'cmaf', isLive: true, codec: 'opus' },
      ] }));
      expect(mapAudioTracks(catalog)).toEqual([
        { index: 0, label: 'English signal', language: 'en', codec: 'mp4a.40.2' },
        { index: 1, label: 'es', language: 'es', codec: 'mp4a.40.2' },
        { index: 2, label: 'Audio 3', language: undefined, codec: 'opus' },
      ]);
    });
  }
});

describe('menu track identity', () => {
  const catalog = { version: 1, tracks: [
    { name: 'audio', codec: 'opus', packaging: 'loc', isLive: true, lang: 'en' },
    { name: 'audio', namespace: 'live/show', codec: 'opus', packaging: 'loc', isLive: true, lang: 'es' },
  ] } as CatalogState;

  it('keeps a configured namespace field containing a slash distinct from catalog text', () => {
    const tracks = mapAudioTracks(catalog, ['live/show']);
    expect(tracks.map(track => track.id)).toEqual([
      JSON.stringify([['live/show'], 'audio']), JSON.stringify([['live', 'show'], 'audio']),
    ]);
    expect(tracks.map(track => track.namespace)).toEqual([['live/show'], ['live', 'show']]);
    expect(tracks.map(track => track.trackName)).toEqual(['audio', 'audio']);
  });

  it('keeps identity stable when a catalog reorders languages or changes labels', () => {
    const before = mapAudioTracks(catalog, ['live/show']);
    const after = mapAudioTracks({ ...catalog, tracks: [...catalog.tracks].reverse()
      .map(track => ({ ...track, label: 'Renamed' })) }, ['live/show']);
    expect(before[0]!.id).toBeDefined();
    expect(after.map(track => track.id)).toEqual(before.map(track => track.id).reverse());
    expect(after.map(track => track.index)).toEqual([0, 1]);
  });

  it('does not borrow an unresolved track namespace to invent a stable id', () => {
    expect(mapAudioTracks(catalog)[0]).toEqual({ index: 0, label: 'en', language: 'en', codec: 'opus' });
  });

  it('copies resolved namespace fields before exposing them to a menu', () => {
    const fields = ['one/field'];
    const tracks = mapAudioTracks({ version: 1, tracks: [{ name: 'a', codec: 'opus', packaging: 'loc', isLive: true,
      resolvedNamespace: { fields, source: 'inherited' } }] } as CatalogState, 'ignored');
    fields[0] = 'changed';
    expect(tracks[0]!.namespace).toEqual(['one/field']);
    expect(tracks[0]!.id).toBe(JSON.stringify([['one/field'], 'a']));
  });

  it('reports rendition identity independently of its sorted index', () => {
    const levels = mapLevels({ version: 1, tracks: [
      { name: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, altGroup: 1, bitrate: 100,
        resolvedNamespace: { fields: ['low'], source: 'declared' } },
      { name: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, altGroup: 1, bitrate: 200,
        resolvedNamespace: { fields: ['high'], source: 'declared' } },
    ] } as CatalogState);
    expect(levels.map(level => level.id)).toEqual([
      JSON.stringify([['high'], 'video']), JSON.stringify([['low'], 'video']),
    ]);
  });
});

describe('catalog frame rates', () => {
  function levels(rates: readonly (number | undefined)[], heights = rates.map(() => 1080)) {
    return mapLevels(parseCatalogAuto(buildCatalog({ version: 1, tracks: rates.map((framerate, i) => ({
      name: `video-${i}`, packaging: 'cmaf', isLive: true, codec: 'avc1.42c028', height: heights[i]!,
      ...(framerate === undefined ? {} : { framerate }),
    })) })));
  }

  it('copies declared rates and omits undeclared rates', () => {
    const mapped = levels([60, undefined]);
    expect(mapped[0]).toHaveProperty('framerate', 60);
    expect(mapped[1]).not.toHaveProperty('framerate');
  });

  it('adds rates only to clashing resolution labels', () => {
    expect(levels([60, 30, 60], [1080, 1080, 720]).map(level => level.label))
      .toEqual(['1080p60', '1080p30', '720p']);
  });

  it('preserves fractional rates in clashing labels', () => {
    expect(levels([59.94, 29.97]).map(level => level.label)).toEqual(['1080p59.94', '1080p29.97']);
  });

  it('keeps equal-rate labels unchanged while retaining their rates', () => {
    expect(levels([30, 30]).map(level => [level.label, level.framerate]))
      .toEqual([['1080p', 30], ['1080p', 30]]);
  });

  it('leaves an unknown rate unsuffixed beside a declared rate', () => {
    expect(levels([60, undefined]).map(level => level.label)).toEqual(['1080p60', '1080p']);
  });

  it('keeps labels without clashes and labels with only unknown rates', () => {
    expect(levels([60, 30], [1080, 720]).map(level => level.label)).toEqual(['1080p', '720p']);
    expect(levels([undefined, undefined]).map(level => level.label)).toEqual(['1080p', '1080p']);
  });
});
