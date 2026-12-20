import type { PublicationOwner } from '../../shared/publication-state.js';
import { describe, expect, it, vi } from 'vitest';
import { parseCatalogAuto, parseMsf01Delta, applyMsf01Delta } from '@openmoq/msf';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { LoadedFixture } from './fixture.js';
import { buildFixtureCatalog, buildFixtureDelta, publishFixture } from './publisher.js';
import { videoInit, audioInit, buildInit, buildChunk, SYNC_FLAGS, NON_SYNC_FLAGS } from '../../../packages/locmaf/test-support/cmaf.js';

const fixture = (tracks: LoadedFixture['tracks']): LoadedFixture => ({
  manifest: {
    namespace: ['demo'],
    renderGroup: 1,
    chunkDurationMs: 500,
    tracks: tracks.map((t) => t.meta),
  },
  tracks,
});

it.each([
  ['msf-00', 'cmaf'], ['cmsf-01', 'cmaf'], ['cmsf-01', 'locmaf'],
] as const)('preserves per-track programs in the %s %s catalog, including group zero', (format, packaging) => {
  const source = videoFixture().tracks[0]!;
  const f = fixture([0, 2, undefined].map((renderGroup, i) => ({ ...source,
    meta: { ...source.meta, name: `video-${i}`, ...(renderGroup === undefined ? {} : { renderGroup }) },
  })));
  const catalog = parseCatalogAuto(buildFixtureCatalog(f, format, packaging));
  expect(catalog.tracks.map(track => [track.name, track.renderGroup])).toEqual([
    ['video-0', 0], ['video-1', 2], ['video-2', 1],
  ]);
});

function connection() {
  const sent: { stream: number; alias: bigint; group: bigint; object: bigint; time: number; payload: Uint8Array }[] = [];
  const streams = new Map<number, { alias: bigint; group: bigint; subgroup: bigint }>();
  const opens: { stream: number; alias: bigint; group: bigint; subgroup: bigint; firstObject: boolean; endOfGroup: boolean }[] = [];
  const closed: number[] = [];
  const publications = new Map<bigint, PublicationOwner>();
  let request = 0n;
  const conn = {
    setLargestLocationProvider() {},
    session: { draftVersion: 18, getOutgoingPublish: (id: bigint) => publications.get(id), getIncomingSubscription: () => undefined },
    onMessage: undefined as ((m: { type: string; requestId: bigint }) => void) | undefined,
    async publish(trackNamespace: Uint8Array[], trackName: Uint8Array, trackAlias: bigint) { const id = request++; publications.set(id, { isTerminated: false, trackNamespace, trackName, trackAlias }); setTimeout(() => conn.onMessage?.({ type: 'REQUEST_OK', requestId: id }), 0); return id; },
    async openSubgroup(alias: bigint, group: bigint, subgroup: bigint, options: { firstObject?: boolean; endOfGroup?: boolean }) {
      const stream = streams.size + 1; streams.set(stream, { alias, group, subgroup });
      opens.push({ stream, alias, group, subgroup, firstObject: !!options.firstObject, endOfGroup: !!options.endOfGroup });
      return stream;
    },
    async sendObject(stream: number, object: bigint, payload: Uint8Array) {
      const identity = streams.get(stream)!;
      sent.push({ stream, alias: identity.alias, group: identity.group, object, time: performance.now(), payload });
    },
    async closeSubgroup(stream: number) { closed.push(stream); },
  };
  return { conn: conn as unknown as MoqtConnection, sent, opens, closed };
}

const timedFixture = (): LoadedFixture => fixture([
  {
    meta: { name: 'video', packaging: 'cmaf', role: 'video', codec: 'avc1.42c01e', init: 'init.mp4', chunks: [] },
    initData: videoInit(),
    chunks: [0, 90000].map((bmdt) => buildChunk({ bmdt, samples: [{ duration: 90000, size: 8, flags: SYNC_FLAGS }], mdat: new Uint8Array(8) })),
  },
  {
    meta: { name: 'audio', packaging: 'cmaf', role: 'audio', codec: 'mp4a.40.2', init: 'init.mp4', chunks: [] },
    initData: audioInit(),
    chunks: [0, 24000, 48000, 72000].map((bmdt) => buildChunk({ trackId: 2, bmdt, samples: [{ duration: 24000, size: 8, flags: SYNC_FLAGS }], mdat: new Uint8Array(8) })),
  },
]);

describe('CMSF-01 media stream mapping and pacing', () => {
  it('sends each object on its own stream and closes every stream', async () => {
    const f = fixture([{ ...videoFixture().tracks[0]!, chunks: [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])] }]);
    const recorded = connection();
    await publishFixture(recorded.conn, f, { catalogFormat: 'cmsf-01', loops: 2 });
    expect(new Set(recorded.sent.map((s) => s.stream)).size).toBe(recorded.sent.length);
    expect(recorded.closed).toEqual(recorded.opens.map((s) => s.stream));
    const media = recorded.opens.slice(1);
    expect(media.map((s) => s.subgroup)).toEqual([0n, 1n, 2n, 0n, 1n, 2n]);
    expect(media.every((s) => s.firstObject)).toBe(true);
    expect(media.map((s) => s.endOfGroup)).toEqual([false, false, true, false, false, true]);
  });

  it('also maps legacy-catalog objects to separate streams as MSF-00 section 6 requires', async () => {
    const f = fixture([{ ...videoFixture().tracks[0]!, chunks: [new Uint8Array([1]), new Uint8Array([2])] }]);
    const recorded = connection(); await publishFixture(recorded.conn, f);
    expect(recorded.opens).toHaveLength(3);
    expect(recorded.sent.slice(1).map((s) => s.stream)).toEqual([2, 3]);
  });

  it('paces unequal track durations from timestamps including the loop seam', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const recorded = connection();
      const publishing = publishFixture(recorded.conn, timedFixture(), { loops: 2, catalogFormat: 'cmsf-01', paceByMediaTime: true } as Parameters<typeof publishFixture>[2]);
      await vi.runAllTimersAsync(); await publishing;
      const video = recorded.sent.filter((s) => s.alias === 11n).map((s) => s.time);
      const audio = recorded.sent.filter((s) => s.alias === 12n).map((s) => s.time);
      expect(video.map((t) => t - video[0]!)).toEqual([0, 1000, 2000, 3000]);
      expect(audio.map((t) => t - audio[0]!)).toEqual([0, 500, 1000, 1500, 2000, 2500, 3000, 3500]);
      expect(performance.now() - video[0]!).toBe(4000);
    } finally { vi.useRealTimers(); }
  });

  it('fails before publishing when timestamp pacing has no valid CMAF timing', async () => {
    const recorded = connection();
    await expect(publishFixture(recorded.conn, videoFixture(), { paceByMediaTime: true } as Parameters<typeof publishFixture>[2]))
      .rejects.toThrow(/timing/);
    expect(recorded.sent).toHaveLength(0);
  });

  it('rejects a trex-only middle fragment before publishing the catalog', async () => {
    const initData = buildInit({ trackId: 1, timescale: 90000, handler: 'vide', trex: { duration: 45000 } });
    const chunks = [0, 45000, 90000].map((bmdt, i) => buildChunk({ bmdt,
      samples: [{ duration: 45000, size: 8, flags: SYNC_FLAGS }], mdat: new Uint8Array(8),
      ...(i === 1 ? { trun: { size: true, flags: true } } : {}),
    }));
    const f = fixture([{ ...timedFixture().tracks[0]!, initData, chunks }]);
    const recorded = connection();
    await expect(publishFixture(recorded.conn, f, { loops: 2, paceByMediaTime: true }))
      .rejects.toThrow(/timing/);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.opens).toHaveLength(0);
  });
});

describe('media timeline and per-chunk group publication', () => {
  const VIDEO = 11n;
  const AUDIO = 12n;
  const TIMELINE = 13n;
  const VIDEO_ONLY_TIMELINE = 12n;
  type Entry = [number, [number, number], number];
  const entriesOf = (payload: Uint8Array) => JSON.parse(new TextDecoder().decode(payload)) as Entry[];
  const locations = (sent: ReturnType<typeof connection>['sent'], alias: bigint) =>
    sent.filter((s) => s.alias === alias).map((s) => [s.group, s.object]);

  async function publishPaced(f: LoadedFixture, opts: Parameters<typeof publishFixture>[2]) {
    vi.useFakeTimers({ now: 1800000000000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    try {
      const recorded = connection();
      const publishing = publishFixture(recorded.conn, f, { paceByMediaTime: true, ...opts });
      await vi.runAllTimersAsync(); await publishing;
      return recorded;
    } finally { vi.useRealTimers(); }
  }

  it.each(['msf-00', 'cmsf-01'] as const)('publishes a %s mediatimeline catalog track that depends on the video tracks', (format) => {
    const catalog = parseCatalogAuto(buildFixtureCatalog(timedFixture(), format, 'cmaf', true));
    expect(catalog.tracks.map((t) => t.name)).toEqual(['video', 'audio', 'timeline']);
    expect(catalog.tracks[2]).toMatchObject({ packaging: 'mediatimeline', mimeType: 'application/json', depends: ['video'] });
  });

  it.each(['msf-00', 'cmsf-01'] as const)('checks track name collisions in the %s catalog', format => {
    const video = timedFixture().tracks[0]!;
    const named = fixture([{ ...video, meta: { ...video.meta, name: 'timeline' } }]);
    expect(parseCatalogAuto(buildFixtureCatalog(named, format)).tracks[0]?.name).toBe('timeline');
    expect(() => buildFixtureCatalog(named, format, 'cmaf', true)).toThrow(/duplicate track name.*timeline/);
  });

  it('rejects a duplicate track name in an in-memory fixture', () => {
    const video = timedFixture().tracks[0]!;
    expect(() => buildFixtureCatalog(fixture([video, video]))).toThrow(/duplicate track name.*video/);
  });

  it('sends one timeline Object per video Object at the same Location, each carrying the window', async () => {
    const recorded = await publishPaced(timedFixture(), { loops: 2, timelineWindowMs: 60_000 });
    expect(locations(recorded.sent, TIMELINE)).toEqual(locations(recorded.sent, VIDEO));
    const timeline = recorded.sent.filter((s) => s.alias === TIMELINE).map((s) => entriesOf(s.payload));
    // Prerecorded samples have no known encoding instant, even when sent live.
    expect(timeline).toEqual([
      [[0, [0, 0], 0]],
      [[0, [0, 0], 0], [1000, [0, 1], 0]],
      [[0, [0, 0], 0], [1000, [0, 1], 0], [2000, [1, 0], 0]],
      [[0, [0, 0], 0], [1000, [0, 1], 0], [2000, [1, 0], 0], [3000, [1, 1], 0]],
    ]);
    const timelineOpens = recorded.opens.filter((o) => o.alias === TIMELINE);
    expect(timelineOpens.map((o) => o.endOfGroup)).toEqual([false, true, false, true]);
  });

  it('drops entries older than the window', async () => {
    const recorded = await publishPaced(timedFixture(), { loops: 2, timelineWindowMs: 1500 });
    const last = recorded.sent.filter((s) => s.alias === TIMELINE).at(-1)!;
    expect(entriesOf(last.payload).map(([pts]) => pts)).toEqual([2000, 3000]);
  });

  it.each([['msf-00', 67], ['cmsf-01', 66]] as const)('writes integral PTS for %s (%i ms for 6000 ticks at 90 kHz)', async (catalogFormat, ms) => {
    const video = timedFixture().tracks[0]!;
    const f = fixture([{ ...video, chunks: [0, 6000].map((bmdt) => buildChunk({
      bmdt, samples: [{ duration: 6000, size: 8, flags: SYNC_FLAGS }], mdat: new Uint8Array(8),
    })) }]);
    const recorded = await publishPaced(f, { loops: 1, catalogFormat, timelineWindowMs: 60_000 });
    const last = recorded.sent.filter((s) => s.alias === VIDEO_ONLY_TIMELINE).at(-1)!;
    expect(entriesOf(last.payload).map(([pts]) => pts)).toEqual([0, ms]);
  });

  it.each([
    ['msf-00', [1, 102, 267, 283, 401, 502, 667, 683]],
    ['cmsf-01', [0, 101, 266, 282, 400, 501, 666, 682]],
  ] as const)('writes the %s PTS of the first sample with composition offsets and B-frames', async (catalogFormat, expected) => {
    const video = timedFixture().tracks[0]!;
    const offsets = [[45, 0, 0], [135, 0, 0], [6000, -3000, 0], [-1550, 0, 0]];
    const f = fixture([{ ...video, chunks: offsets.map((ctos, i) => buildChunk({
      bmdt: i * 9000, samples: ctos.map((cto) => ({ duration: 3000, size: 8, flags: SYNC_FLAGS, cto })), mdat: new Uint8Array(24),
    })) }]);
    const recorded = await publishPaced(f, { loops: 2, catalogFormat, timelineWindowMs: 60_000 });
    const last = recorded.sent.filter((s) => s.alias === VIDEO_ONLY_TIMELINE).at(-1)!;
    expect(entriesOf(last.payload).map(([pts]) => pts)).toEqual(expected);
  });

  it('allows a dependent second chunk only within the original group', async () => {
    const video = timedFixture().tracks[0]!;
    const dependent = buildChunk({ bmdt: 90000,
      samples: [{ duration: 90000, size: 8, flags: NON_SYNC_FLAGS }], mdat: new Uint8Array(8) });
    const f = fixture([{ ...video, chunks: [video.chunks[0]!, dependent] }]);
    const ordinary = await publishPaced(f, { catalogFormat: 'cmsf-01' });
    expect(locations(ordinary.sent, VIDEO)).toEqual([[0n, 0n], [0n, 1n]]);
    const recorded = connection(), publish = vi.spyOn(recorded.conn, 'publish');
    await expect(publishFixture(recorded.conn, f, { catalogFormat: 'cmsf-01', paceByMediaTime: true, groupPerChunk: true }))
      .rejects.toThrow(/sync sample/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('sends each chunk as its own group with group-per-chunk', async () => {
    const recorded = await publishPaced(timedFixture(), { loops: 2, startLoop: 1, groupPerChunk: true, timelineWindowMs: 60_000 });
    expect(locations(recorded.sent, VIDEO)).toEqual([[2n, 0n], [3n, 0n], [4n, 0n], [5n, 0n]]);
    expect(locations(recorded.sent, AUDIO)).toEqual([4n, 5n, 6n, 7n, 8n, 9n, 10n, 11n].map((g) => [g, 0n]));
    expect(locations(recorded.sent, TIMELINE)).toEqual(locations(recorded.sent, VIDEO));
    const media = recorded.opens.filter((o) => o.alias !== 10n);
    expect(media.every((o) => o.subgroup === 0n && o.firstObject && o.endOfGroup)).toBe(true);
    const firstVideo = recorded.sent.find((s) => s.alias === VIDEO)!;
    expect(entriesOf(recorded.sent.find((s) => s.alias === TIMELINE)!.payload)[0]!.slice(0, 2)).toEqual([2000, [2, 0]]);
    expect(recorded.sent.filter((s) => s.alias === VIDEO).map((s) => s.time - firstVideo.time)).toEqual([0, 1000, 2000, 3000]);
  });

  it.each([
    ['a timeline without media-time pacing', { timelineWindowMs: 60_000 }, /media-time pacing/],
    ['per-chunk groups without media-time pacing', { groupPerChunk: true }, /media-time pacing/],
    ['per-chunk groups with locmaf', { paceByMediaTime: true, groupPerChunk: true, packaging: 'locmaf' as const }, /CMAF packaging/],
    ['a timeline with locmaf', { paceByMediaTime: true, timelineWindowMs: 60_000, packaging: 'locmaf' as const }, /CMAF packaging/],
    ['a zero timeline window', { paceByMediaTime: true, timelineWindowMs: 0 }, /timelineWindowMs/],
  ])('refuses %s before publishing anything', async (_, opts, error) => {
    const recorded = connection();
    await expect(publishFixture(recorded.conn, timedFixture(), { loops: 2, ...opts })).rejects.toThrow(error);
    expect(recorded.opens).toHaveLength(0);
  });

  const timedVideo = (name: string, scale: number, origin: bigint, offsets: number[], extraTicks = 0) => ({
    meta: { ...timedFixture().tracks[0]!.meta, name },
    initData: buildInit({ trackId: 1, timescale: scale, handler: 'vide' }),
    chunks: offsets.map((cto, i) => buildChunk({ bmdt: origin + BigInt(i * scale),
      samples: [{ duration: scale + (i === offsets.length - 1 ? extraTicks : 0), size: 8, flags: SYNC_FLAGS, cto }],
      mdat: new Uint8Array(8) })),
  });

  it.each([
    ['per chunk', { paceByMediaTime: true, groupPerChunk: true, timelineWindowMs: 60000 }, 24001, 48000],
    ['per loop', { loops: 2 }, 24000, 48001],
  ] as const)('rejects misaligned audio Groups %s within an altGroup', async (_, opts, cut, end) => {
    const [video, audio] = timedFixture().tracks;
    const rendition = (name: string, boundary: number, span: number) => ({
      ...audio!, meta: { ...audio!.meta, name, altGroup: 3 },
      chunks: [0, boundary].map(bmdt => buildChunk({ trackId: 2, bmdt, mdat: new Uint8Array(8),
        samples: [{ duration: bmdt ? span - boundary : boundary, size: 8, flags: SYNC_FLAGS }] })),
    });
    const f = fixture([video!, rendition('first', 24000, 48000), rendition('second', cut, end)]);
    const { conn } = connection();
    const publish = vi.spyOn(conn, 'publish').mockRejectedValue(new Error('unexpected PUBLISH'));
    await expect(publishFixture(conn, f, { catalogFormat: 'cmsf-01', ...opts })).rejects.toThrow(/^audio track second.*first/);
    expect(publish).not.toHaveBeenCalled();
  });

  describe('Group alignment without a timeline', () => {
    const rendition = (name: string, offsets: number[], extraTicks = 0, altGroup = 0) => {
      const video = timedVideo(name, 90000, 0n, offsets, extraTicks);
      return { ...video, meta: { ...video.meta, altGroup } };
    };
    const first = rendition('first', [0, 0]);
    const shifted = rendition('second', [0, 1]);

    it.each([
      ['untagged ladder', timedVideo('first', 1000, 0n, [0, 0]), timedVideo('second', 1000, 0n, [0, 1]),
        { paceByMediaTime: true, groupPerChunk: true }],
      ['per-chunk Groups', first, shifted, { paceByMediaTime: true, groupPerChunk: true }],
      ['paced loop origin', first, rendition('second', [1, 0]), { paceByMediaTime: true }],
      ['paced loop span', first, rendition('second', [0, 0], 1), { paceByMediaTime: true, loops: 2 }],
      ['fixed-pace loop span', first, rendition('second', [0, 0], 1), { loops: 2 }],
    ] as const)('rejects misaligned %s before publishing', async (_, reference, second, opts) => {
      const { conn } = connection();
      const publish = vi.spyOn(conn, 'publish').mockRejectedValue(new Error('unexpected PUBLISH'));
      await expect(publishFixture(conn, fixture([reference, second]), { catalogFormat: 'cmsf-01', ...opts }))
        .rejects.toThrow(/^video track second.*first/);
      expect(publish).not.toHaveBeenCalled();
    });

    it('allows different internal chunk times and independent switching sets', async () => {
      const loop = await publishPaced(fixture([first, shifted]), { loops: 2 });
      expect(locations(loop.sent, 12n)).toEqual([[0n, 0n], [0n, 1n], [1n, 0n], [1n, 1n]]);
      const separate = await publishPaced(fixture([first, rendition('other', [0, 1], 0, 2)]), { groupPerChunk: true });
      expect(locations(separate.sent, 12n)).toEqual([[0n, 0n], [1n, 0n]]);
    });
  });

  it.each([
    ['first composition offset', timedVideo('second', 90000, 0n, [9000, 0])],
    ['later sub-ms offset', timedVideo('second', 90000, 0n, [0, 1])],
    ['decode origin', timedVideo('second', 90000, 1n, [0, 0])],
    ['loop span', timedVideo('second', 90000, 0n, [0, 0], 1)],
  ] as const)('refuses different %s before publishing the catalog', async (_, second) => {
    const recorded = connection(), publish = vi.spyOn(recorded.conn, 'publish');
    await expect(publishFixture(recorded.conn, fixture([timedFixture().tracks[0]!, second]),
      { paceByMediaTime: true, timelineWindowMs: 60000 })).rejects.toThrow(/second is chunked differently/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('accepts equal absolute presentation times across timescales and loops', async () => {
    const recorded = await publishPaced(fixture([timedFixture().tracks[0]!, timedVideo('second', 1000, 10n, [-10, -10])]),
      { loops: 2, timelineWindowMs: 60000 });
    expect(entriesOf(recorded.sent.filter(o => o.alias === TIMELINE).at(-1)!.payload).map(e => e[0])).toEqual([0, 1000, 2000, 3000]);
  });

  it.each([
    ['cmsf-01', 9007199254741139n, 0, 100079991719345],
    ['msf-00', 9007199254741005n, 0, 100079991719345],
    ['cmsf-01', 0n, -1, -1],
    ['msf-00', 0n, -46, -1],
  ] as const)('converts %s ticks %s with offset %i exactly', async (catalogFormat, origin, cto, expected) => {
    const recorded = await publishPaced(fixture([timedVideo('video', 90000, origin, [cto])]), { catalogFormat, timelineWindowMs: 60000 });
    expect(entriesOf(recorded.sent.find(o => o.alias === VIDEO_ONLY_TIMELINE)!.payload)[0]![0]).toBe(expected);
  });

  it('refuses an unsafe last-loop PTS before publishing', async () => {
    const recorded = connection(), publish = vi.spyOn(recorded.conn, 'publish');
    const video = timedVideo('video', 1000, BigInt(Number.MAX_SAFE_INTEGER), [0]);
    await expect(publishFixture(recorded.conn, fixture([video]), { loops: 2, paceByMediaTime: true, timelineWindowMs: 60000 }))
      .rejects.toThrow(/PTS.*safe integer/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses a timeline over video tracks with different chunking before publishing anything', async () => {
    const recorded = connection();
    const video = timedFixture().tracks[0]!;
    const finer = { ...video, meta: { ...video.meta, name: 'video-fine' },
      chunks: [0, 45000, 90000, 135000].map((bmdt) => buildChunk({ bmdt, samples: [{ duration: 45000, size: 8, flags: SYNC_FLAGS }], mdat: new Uint8Array(8) })) };
    await expect(publishFixture(recorded.conn, fixture([video, finer]), { loops: 2, paceByMediaTime: true, timelineWindowMs: 60_000 }))
      .rejects.toThrow(/video-fine is chunked differently/);
    expect(recorded.opens).toHaveLength(0);
  });

  it('refuses a timeline for a fixture without video before publishing anything', async () => {
    const recorded = connection();
    const audio = timedFixture().tracks[1]!;
    await expect(publishFixture(recorded.conn, fixture([audio]), { loops: 2, paceByMediaTime: true, timelineWindowMs: 60_000 }))
      .rejects.toThrow(/no video track/);
    expect(recorded.opens).toHaveLength(0);
  });
});

const videoFixture = (): LoadedFixture => fixture([
  {
    meta: {
      name: 'video-1080',
      packaging: 'cmaf',
      role: 'video',
      codec: 'avc1.640028',
      init: 'init.mp4',
      chunks: ['chunk-000.m4s'],
      width: 1920,
      height: 1080,
      bitrate: 2_500_000,
    },
    initData: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
    chunks: [new Uint8Array([1, 2, 3])],
  },
]);

const audioOnlyFixture = (): LoadedFixture => fixture([
  {
    meta: {
      name: 'audio-en',
      packaging: 'cmaf',
      role: 'audio',
      codec: 'mp4a.40.2',
      init: 'init.mp4',
      chunks: ['chunk-000.m4s'],
      samplerate: 48_000,
      channelConfig: '2',
    },
    initData: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
    chunks: [new Uint8Array([1, 2, 3])],
  },
]);

describe('node-publisher CMSF-01 catalog helpers', () => {
  it('preserves switching-set and audio-language metadata in both catalog formats', () => {
    const f = fixture(videoFixture().tracks.map((t) => ({ ...t,
      meta: { ...t.meta, altGroup: 7, lang: 'en', label: 'Test signal' } })));
    for (const format of ['msf-00', 'cmsf-01'] as const) {
      expect(parseCatalogAuto(buildFixtureCatalog(f, format)).tracks[0])
        .toMatchObject({ altGroup: 7, lang: 'en', label: 'Test signal' });
    }
  });
  it('emits string version, root initDataList, and per-track initRef without inline initData', () => {
    const bytes = buildFixtureCatalog(videoFixture(), 'cmsf-01');
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    expect(raw.version).toBe('1');
    expect(raw.initDataList).toEqual([
      { id: 'video-1080-init', type: 'inline', data: 'AAAAGGZ0eXA=' },
    ]);
    expect(raw.tracks).toHaveLength(1);
    expect(raw.tracks[0].initRef).toBe('video-1080-init');
    expect('initData' in raw.tracks[0]).toBe(false);

    const parsed = parseCatalogAuto(bytes);
    expect(parsed.tracks[0]!.initRef).toBe('video-1080-init');
    expect(parsed.initDataList).toHaveLength(1);
  });

  it('keeps the default MSF-00 catalog shape inline and root-list free', () => {
    const raw = JSON.parse(new TextDecoder().decode(buildFixtureCatalog(videoFixture())));
    expect(raw.version).toBe(1);
    expect(raw.tracks[0].initData).toBe('AAAAGGZ0eXA=');
    expect('initRef' in raw.tracks[0]).toBe(false);
    expect('initDataList' in raw).toBe(false);
  });

  it('builds a clone delta that applies against the emitted CMSF-01 catalog', () => {
    const base = parseCatalogAuto(buildFixtureCatalog(videoFixture(), 'cmsf-01'));
    const deltaBytes = buildFixtureDelta(videoFixture());
    expect(deltaBytes).not.toBeNull();
    const next = applyMsf01Delta(
      { ...base, tracks: [...base.tracks] },
      parseMsf01Delta(deltaBytes!),
    );
    const cloned = next.tracks.find((t) => t.name === 'video-1080-alt');
    expect(cloned?.initRef).toBe('video-1080-init');
    expect(cloned?.altGroup).toBe(9);
  });

  it('fails before publishing anything when --emit-delta is requested for an audio-only fixture', async () => {
    const conn = {
      publish: vi.fn(async () => 1n),
    } as unknown as MoqtConnection;
    await expect(publishFixture(conn, audioOnlyFixture(), { deltaAfterMs: 0 }))
      .rejects.toThrow(/no video track/i);
    expect(conn.publish).not.toHaveBeenCalled();
  });
});
