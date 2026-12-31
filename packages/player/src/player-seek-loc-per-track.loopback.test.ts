// Real SDK loopback; decoder, renderer and audio output are the LOC seek harness doubles.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { MAX_VI64, type MoqtObject } from '@openmoq/transport';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { locSeekFixture as fixture } from '../test-support/loc-seek.js';
import type { LocSeekPlayback } from './loc-seek-playback.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Entries = readonly (readonly [number, readonly [number, number], number])[];
const loc = (draft: Fixture['draft'], video: boolean, id: bigint, timestamp: bigint, timescale = 1_000_000n) => ({
  payload: video ? Uint8Array.of(0, 0, 0, 2, id === 0n ? 0x65 : 0x41, 0x88) : Uint8Array.of(0xf8, 0xff, 0xfe),
  extensions: encodeLocHeaders({ timestamp, timescale, ...(video ? { videoFrameMarking: { independent: id === 0n, startOfFrame: true,
    endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } } : {}) }, { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }) });
/** Answer one role's FETCH with one Group whose Objects carry exact LOC media timestamps. */
async function respond(f: Fixture, name: string, group: bigint, ticks: readonly bigint[], timescale = 1_000_000n,
  index = f.fetches.findIndex(item => item.name === name), endOfTrack: 0 | 1 = 1) {
  const id = f.fetchIds[index]!;
  await f.server.acceptFetch(id, { endOfTrack, endLocation: { group, object: BigInt(ticks.length - (f.draft === 22 ? 1 : 0)) } });
  const stream = await f.server.openFetchStream(id);
  for (const [i, timestamp] of ticks.entries()) {
    await f.server.sendFetchObject(stream, { groupId: group, subgroupId: 0n, objectId: BigInt(i), publisherPriority: 128,
      ...loc(f.draft, name !== 'audio', BigInt(i), timestamp, timescale) });
  }
  await f.server.closeFetchStream(stream); await flush(512);
}
const starts = (f: Fixture, from = 0) => f.fetches.slice(from).map(item => [item.name, item.group, item.object]);
/** Standalone FETCH ranges as the publisher decoded them: track, start, end. */
const ranges = (f: Fixture, from = 0) => f.wire.mock.calls.flatMap(([message]) => message.type === 'FETCH' && message.fetch.fetchType === 1
  ? [[new TextDecoder().decode(message.fetch.trackName), [message.fetch.startLocation.group, message.fetch.startLocation.object],
    [message.fetch.endLocation.group, message.fetch.endLocation.object]]] : []).slice(from);

// V and A are the media times of the two roles' entries; the target is 30 000 ms.
const Sv = 100_000_000n, Sa = 500_000_000n, video = [Sv, Sv + 1_000_000n, Sv + 2_000_000n, Sv + 2_040_000n];
const own = [[28000, [3, 0], 0], [40000, [4, 0], 0]] as const, audioOwn = [[29980, [7, 0], 0], [40000, [8, 0], 0]] as const;
// 90 000 and 48 000 ticks per second, each anchor one tick past a whole second:
// Sv = 100 000 011.1 us, the chosen picture Sv + 2 000 011.1 us, Sa = 50 000 020.8 us.
const video90k = [9_000_001n, 9_090_001n, 9_180_002n], scales = [90_000n, 48_000n] as const;
const alignments: readonly { name: string; timeline: Entries; audioTimeline?: Entries; video: readonly bigint[]; audio: readonly bigint[];
  scales?: readonly [bigint, bigint]; picture: number; expected: { buffer: bigint; boundary: bigint; lagUs: number } }[] = [
  { name: 'V 28000 before A 29980', timeline: own, audioTimeline: audioOwn, video, audio: [Sa, Sa + 20_000n, Sa + 40_000n], picture: 2,
    expected: { buffer: Sa, boundary: Sa + 20_000n, lagUs: 0 } },
  { name: 'V 29000 after A 28020', timeline: [[29000, [3, 0], 0], [40000, [4, 0], 0]], audioTimeline: [[28020, [7, 0], 0], [40000, [8, 0], 0]],
    video: [Sv, Sv + 1_000_000n, Sv + 1_040_000n], audio: [Sa, Sa + 1_000_000n, Sa + 1_900_000n, Sa + 2_000_000n], picture: 1,
    expected: { buffer: Sa + 1_900_000n, boundary: Sa + 1_980_000n, lagUs: 0 } },
  { name: 'the chosen picture at the audio entry, A 30000', timeline: own, audioTimeline: [[30000, [7, 0], 0], [40000, [8, 0], 0]],
    video, audio: [Sa, Sa + 20_000n], picture: 2, expected: { buffer: Sa, boundary: Sa, lagUs: 0 } },
  // ceil(50 000 020.8 + 2 000 011.1 - 1 980 000) and, in whole microseconds, 50 020 032 + (100 000 011 - 50 000 020 + 1 980 000) - 102 000 022.
  { name: 'V 28000 before A 29980 at 90 kHz and 48 kHz', timeline: own, audioTimeline: audioOwn, video: video90k,
    audio: [2_400_001n, 2_400_961n, 2_401_921n], scales, picture: 2, expected: { buffer: 50_000_020n, boundary: 50_020_032n, lagUs: 1 } },
  { name: 'control: one shared index, V = A = 28000', timeline: own, video, audio: [Sa, Sa + 1_000_000n, Sa + 1_900_000n, Sa + 2_000_000n], picture: 2,
    expected: { buffer: Sa + 1_900_000n, boundary: Sa + 2_000_000n, lagUs: 0 } },
  { name: 'control: one shared index at 90 kHz and 48 kHz', timeline: own, video: video90k, audio: [2_400_001n, 2_448_001n, 2_491_201n, 2_496_001n],
    scales, picture: 2, expected: { buffer: 51_900_020n, boundary: 52_000_032n, lagUs: 1 } },
];

describe.each([18, 22] as const)('LOC seek with a media timeline per track, draft %i', draft => {
  const perTrack = (timeline: Entries, audioTimeline: Entries, options: Parameters<typeof fixture>[3] = {}) =>
    fixture(draft, true, true, { producingOutput: true, catalogVersion: '1', timeline, audioTimeline, ...options });

  it('fetches each role from its own Location and reports the video picture once', async () => {
    const f = await perTrack(own, audioOwn);
    try {
      expect(f.player.seekable).toBe(true);
      await f.player.seek(30000); await flush(128);
      expect(starts(f)).toEqual([['video', 3n, 0n], ['audio', 7n, 0n]]); expect(f.update).not.toHaveBeenCalled();
      const select = () => f.player.selectMedia({ renderGroup: null }).catch(error => error.code);
      const preparing = await select();
      await respond(f, 'video', 3n, video); await respond(f, 'audio', 7n, [Sa, Sa + 20_000n, Sa + 40_000n]);
      expect(f.errors).toEqual([]); expect(f.seeking).toHaveBeenCalledOnce(); expect(f.player.playbackPositionMs).toBe(30000);
      expect(f.seeked.mock.calls).toEqual([[{ type: 'seeked', actualTimeMs: 30000, groupId: 3, objectId: 2 }]]);
      expect([preparing, await select()]).not.toContain(0x1305);
    } finally { await f.destroy(); }
  });

  it.each(alignments)('starts and schedules audio beside the chosen picture: $name', async row => {
    const f = await fixture(draft, true, true, { producingOutput: true, catalogVersion: '1', timeline: row.timeline,
      ...(row.audioTimeline ? { audioTimeline: row.audioTimeline } : {}) });
    const group = row.audioTimeline ? 7n : 3n;
    try {
      await f.player.seek(30000); await flush(128);
      expect(starts(f)).toEqual([['video', 3n, 0n], ['audio', group, 0n]]);
      await respond(f, 'video', 3n, row.video, row.scales?.[0]); await respond(f, 'audio', group, row.audio, row.scales?.[1]);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ groupId: 3, objectId: row.picture }));
      // The first scheduled buffer, the source time its first audible sample has, and
      // when that sample plays relative to the picture chosen for the target.
      const { context } = vi.mocked(f.audioOutputs[0]!.output.schedule).mock.calls[0]![3]!;
      const picture = vi.mocked(f.outputs[0]!.decoder.decode).mock.calls[row.picture]![3]!;
      const buffer = context.sourceTimestampUs, boundary = context.presentFromSourceUs;
      expect({ buffer, boundary, lagUs: context.recomputeRenderTimeUs(Number(boundary - buffer))! - picture.recomputeRenderTimeUs()! }).toEqual(row.expected);
    } finally { await f.destroy(); }
  });

  // Both tracks use Locations [3,0] and [3,2]/[3,3]; each index gives them its own track's times.
  const videoIndex = [[28000, [3, 0], 0], [30500, [3, 3], 0], [40000, [4, 0], 0]] as const;
  const sameGroup = async (f: Fixture) => {
    await f.player.seek(30000); await flush(128);
    expect(starts(f)).toEqual([['video', 3n, 0n], ['audio', 3n, 0n]]);
    await respond(f, 'video', 3n, [Sv, Sv + 1_000_000n, Sv + 2_000_000n, Sv + 2_500_000n]);
    await respond(f, 'audio', 3n, [Sa, Sa + 20_000n, Sa + 40_000n, Sa + 60_000n]);
  };
  it('dates equal Locations by each role\'s own index, at retrieval and on later updates', async () => {
    const f = await perTrack(videoIndex, [[29980, [3, 0], 0], [30020, [3, 2], 0], [40000, [4, 0], 0]]);
    try {
      await sameGroup(f);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
      expect(vi.mocked(f.audioOutputs[0]!.output.schedule).mock.calls[0]![3]!.context.presentFromSourceUs).toBe(Sa + 20_000n);
      // True for the audio Object at [3,3] (Sa + 60 ms); the video Object there is at 30500.
      await f.updateAudioTimeline([[30040, [3, 3], 0]]);
      // True for the video Object at [3,2] (Sv + 2 s); the audio Object there is at 30020.
      await f.updateTimeline([[30000, [3, 2], 0]]);
      expect(f.errors).toEqual([]); expect(f.outputs[0]!.decoder.destroy).not.toHaveBeenCalled();
      expect(f.audioOutputs[0]!.decoder.destroy).not.toHaveBeenCalled();
    } finally { await f.destroy(); }
  });

  it('control: audio dated by the video index fails on its second indexed Object', async () => {
    const f = await fixture(draft, true, true, { producingOutput: true, catalogVersion: '1', timeline: videoIndex });
    try {
      await sameGroup(f);
      expect(f.errors).toHaveLength(1); expect(f.errors[0]).toMatch(/unit-rate mapping offset intersection is empty/);
      expect(f.seeked).not.toHaveBeenCalled();
    } finally { await f.destroy(); }
  });

  it('keeps an audio index update away from the active, preparing and retiring video actors', async () => {
    const f = await perTrack([[1000, [3, 0], 0], [9000, [9, 0], 0]], [[1000, [3, 0], 0], [9000, [9, 0], 0]], { scopedFrameOutput: true });
    try {
      await f.player.seek(2000); await flush(128);
      await respond(f, 'video', 3n, [1_000_000n, 2_000_000n]); await respond(f, 'audio', 3n, [1_000_000n, 2_000_000n]);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
      // Controlled seam: the actor is adopted through the public seek; its video candidates are prepared directly.
      const actor = (f.player as unknown as { activeLocSeek: { playback: LocSeekPlayback } }).activeLocSeek.playback, errors: Error[] = [];
      const candidate = async (expectedOwner: object, group: number) => {
        const prepared = actor.prepareVideoRole({ expectedOwner, track: { role: 'video', info: { codec: 'avc1.640028', width: 640, height: 360, packaging: 'loc' } },
          location: { groupId: BigInt(group), objectId: 0n }, mediaPts: group * 1000, cutMs: group * 1000,
          getTimelineEntries: () => [{ mediaPts: group * 1000, location: [group, 0], wallclockTime: 0 }], isCurrent: () => true,
          onReady() {}, onPresented() {}, onGraphCreated() {}, onGraphRetiring() {}, onGraphRetired() {}, onCommand() {}, onConfiguration() {}, onPageDrained() {},
          onPageError: (_identity, error) => errors.push(error), onError: error => errors.push(error) });
        const identity = {}, page = prepared.beginPage(identity);
        prepared.acceptPage(identity, false, { start: { groupId: BigInt(group), objectId: 0n }, through: { kind: 'after-group', groupId: BigInt(group) },
          endOfTrack: false, groupOrder: 'ascending', rangeFilters: false });
        for (const id of [0n, 1n]) {
          const object: MoqtObject = { kind: 'data', trackAlias: 900n, groupId: BigInt(group), subgroupId: 0n, objectId: id, publisherPriority: 128,
            ...loc(draft, true, id, BigInt(group) * 10_000_000n + id * 100_000n) };
          await page.onObject(object);
        }
        page.onClosed('fin'); await flush(1024);
        expect(prepared.ready).toBe(true);
        return prepared;
      };
      const retiring = await candidate(actor.videoRoleOwner()!, 5); retiring.commit();
      const active = await candidate(retiring.owner, 6); active.commit();
      const preparing = await candidate(active.owner, 7);
      expect(actor.videoDiagnosticGraphs, 'the first picture\'s graph and three video actors').toHaveLength(4);
      // Audio's entries at the three video Objects' Locations, 400 ms from the video times.
      const entries = [[5400, [5, 0], 0], [6400, [6, 0], 0], [7400, [7, 0], 0]] as const;
      await f.updateAudioTimeline(entries);
      expect(errors).toEqual([]); expect(f.errors).toEqual([]); expect([active.current, preparing.current, preparing.ready]).toEqual([true, true, true]);
      // The same entries on the video index do reach the three actors.
      await f.updateTimeline(entries);
      expect(errors.map(error => error.message).join()).toMatch(/unit-rate mapping offset intersection is empty/);
    } finally { await f.destroy(); }
  });

  it('resumes each role from its own entry at the paused position', async () => {
    const f = await perTrack(own, audioOwn);
    const media = async (index: number) => {
      await respond(f, 'video', 3n, [Sv, Sv + 1_000_000n, Sv + 2_000_000n, Sv + 2_200_000n], undefined, index);
      await respond(f, 'audio', 7n, [Sa, Sa + 20_000n, Sa + 220_000n], undefined, index + 1);
    };
    try {
      await f.player.seek(30000); await flush(128); await media(0);
      const first = vi.mocked(f.audioOutputs[0]!.output.schedule).mock.calls[0]![3]!;
      // 60 ms into the buffer that starts at the audio entry: 29980 + 60.
      f.audioOutputs[0]!.head.value = { epoch: first.context.epoch, sourceTimestampUs: first.context.sourceTimestampUs, sourceOffsetUs: 60_000 };
      expect(f.player.playbackPositionMs).toBe(30040);
      f.player.pause(); await flush(256); f.player.play(); await flush(128);
      expect(starts(f, 2)).toEqual([['video', 3n, 0n], ['audio', 7n, 0n]]);
      await media(2);
      expect(f.errors).toEqual([]); expect(f.player.playbackPositionMs).toBe(30040);
      expect(vi.mocked(f.audioOutputs[1]!.output.schedule).mock.calls[0]![3]!.context.presentFromSourceUs).toBe(Sa + 60_000n);
      expect(f.seeking).toHaveBeenCalledOnce(); expect(f.seeked).toHaveBeenCalledOnce();
    } finally { await f.destroy(); }
  });

  it('checks each role\'s Location against its own index, with the smallest accessible window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const media = { packaging: 'loc', isLive: true, renderGroup: 1 }, index = { packaging: 'mediatimeline', isLive: true, mimeType: 'application/json' };
    // Window 300 s. The video index ends at 400 s, so its entries through 100 s have expired; the audio index ends at 500 s, through 200 s.
    // Group 8 is fresh in the video index and expired in the audio index; Group 3 the reverse.
    const f = await fixture(draft, true, true, { catalogDocument: { version: 'draft-02', tracks: [
      { ...media, name: 'video', role: 'video', codec: 'avc1.640028', bitrate: 100, framerate: 30, accessibleWindowTime: 300000 },
      { ...media, name: 'audio', role: 'audio', codec: 'opus', bitrate: 10, samplerate: 48000, channelConfig: '2', accessibleWindowTime: 600000 },
      { ...index, name: 'timeline', depends: ['video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] },
    ] }, timeline: [[0, [3, 0], 0], [100001, [6, 0], 0], [250000, [8, 0], 0], [400000, [7, 0], 0]],
      audioTimeline: [[0, [8, 0], 0], [250000, [3, 0], 0], [500000, [10, 0], 0]] });
    try {
      // Video's [6,0] is inside the window; audio's own entry for 150 s, [8,0] at 0 s, is not.
      await expect(f.player.seek(150000)).rejects.toThrow(RangeError);
      expect(f.fetches).toEqual([]);
      expect(f.player.seekableStart).toBe(250000);
      await f.player.seek(250000); await flush(128);
      expect(starts(f)).toEqual([['video', 8n, 0n], ['audio', 3n, 0n]]); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); clock.mockRestore(); }
  });

  it.each(['lands', 'fails'] as const)('keeps the admitted audio index after its coverage is removed until the seek %s', async outcome => {
    const media = { packaging: 'loc', isLive: false, renderGroup: 1 }, index = { packaging: 'mediatimeline', isLive: false, mimeType: 'application/json' };
    const f = await perTrack(own, [[29980, [7, 0], 0], [30020, [8, 0], 0], [60000, [9, 0], 0]], { catalogDocument: { version: 'draft-02', tracks: [
      { ...media, name: 'video', role: 'video', codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000, framerate: 30 },
      { ...media, name: 'audio', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000 },
      { ...media, name: 'other', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 16000, renderGroup: 2 },
      { ...index, name: 'timeline', depends: ['video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] },
    ] } });
    const unsubscribe = vi.spyOn(f.client, 'unsubscribe'), unsubscribed = () => unsubscribe.mock.calls.map(([id]) => BigInt(id));
    try {
      await f.player.seek(30000); await flush(256);
      const id = f.requests.find(request => request.name === 'audio-timeline')!.id;
      await f.updateCatalog([{ parentName: 'audio-timeline', depends: ['other'] }]);
      expect(f.player.seekable).toBe(false);
      await expect(f.player.seek(30000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered by the media timeline');
      expect(unsubscribed()).not.toContain(id); expect(starts(f)).toEqual([['video', 3n, 0n], ['audio', 7n, 0n]]);
      await respond(f, 'video', 3n, video);
      if (outcome === 'lands') {
        await respond(f, 'audio', 7n, [Sa, Sa + 20_000n], undefined, 1, 0);
        // The next page is still planned with the coverage the seek was admitted with.
        expect(starts(f, 2)).toEqual([['audio', 7n, 2n]]);
        await respond(f, 'audio', 8n, [Sa + 40_000n], undefined, 2);
        expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce(); expect(unsubscribed()).not.toContain(id);
      } else {
        await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'history unavailable'); await flush(512);
        expect(f.errors).toHaveLength(1); expect(f.seeked).not.toHaveBeenCalled(); expect(unsubscribed()).toContain(id);
      }
    } finally { await f.destroy(); }
  });

  it.each([['audio', 'Cannot seek: audio track "audio" is not covered by the media timeline'],
    ['video', 'Cannot seek: no media timeline loaded']] as const)('refuses until the %s index has entries, then lands', async (late, refusal) => {
    const f = await perTrack(late === 'video' ? [] : own, late === 'audio' ? [] : audioOwn);
    try {
      expect(f.player.seekable).toBe(false);
      await expect(f.player.seek(30000)).rejects.toThrow(refusal);
      expect(f.fetches).toEqual([]); expect(f.seeking).not.toHaveBeenCalled();
      if (late === 'audio') await f.updateAudioTimeline(audioOwn); else await f.updateTimeline(own);
      expect(f.player.seekable).toBe(true);
      await f.player.seek(30000); await flush(128);
      await respond(f, 'video', 3n, video); await respond(f, 'audio', 7n, [Sa, Sa + 20_000n, Sa + 40_000n]);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actualTimeMs: 30000, groupId: 3, objectId: 2 }));
    } finally { await f.destroy(); }
  });

  it.each([[true, false], [false, false], [false, true]] as const)(
    'plans each role\'s first page and the return to live by its own index; audio index live=%s, audio ended=%s', async (audioLive, audioEnded) => {
    const media = { packaging: 'loc', isLive: true, renderGroup: 1 }, index = { packaging: 'mediatimeline', mimeType: 'application/json' };
    const f = await perTrack([[28000, [3, 0], 0], [30500, [4, 0], 0], [33000, [5, 0], 0]], [[29980, [7, 0], 0], [30480, [8, 0], 0]], { catalogDocument: { version: 'draft-02', tracks: [
      { ...media, name: 'video', role: 'video', codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000, framerate: 30 },
      { ...media, isLive: !audioEnded, name: 'audio', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000 },
      { ...index, isLive: true, name: 'timeline', depends: ['video'] }, { ...index, isLive: audioLive, name: 'audio-timeline', depends: ['audio'] },
    ] } });
    // A page through the first Object of the next indexed Group, with more of the track to come unless it ends there.
    const page = async (at: number, objects: readonly (readonly [bigint, bigint, bigint])[], endOfTrack: 0 | 1 = 0) => {
      const [group, object] = objects.at(-1)!;
      await f.server.acceptFetch(f.fetchIds[at]!, { endOfTrack, endLocation: { group, object: draft === 22 ? object : object + 1n } });
      const stream = await f.server.openFetchStream(f.fetchIds[at]!);
      for (const [groupId, objectId, timestamp] of objects) {
        await f.server.sendFetchObject(stream, { groupId, subgroupId: 0n, objectId, publisherPriority: 128, ...loc(draft, at === 0, objectId, timestamp) });
      }
      await f.server.closeFetchStream(stream); await flush(512);
    };
    try {
      await f.player.seek(30000); await flush(128);
      // A live index bounds the first page at its next indexed Group; a finite one is read as one published snapshot.
      expect(ranges(f)).toEqual([['video', [3n, 0n], [4n, 1n]], ['audio', [7n, 0n], audioLive ? [8n, 1n] : [MAX_VI64, 0n]]]);
      await page(0, [[3n, 0n, Sv], [3n, 1n, Sv + 2_000_000n], [4n, 0n, Sv + 2_500_000n]]);
      await page(1, [[7n, 0n, Sa], [7n, 1n, Sa + 20_000n], [8n, 0n, Sa + 500_000n]], audioEnded ? 1 : 0);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce(); expect(starts(f, 2)).toEqual([['video', 4n, 1n]]);
      await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'history unavailable'); await flush(512);
      expect(f.errors).toHaveLength(1); expect(f.errors[0]).toMatch(/Historical retrieval stopped: .*history unavailable/);
      // A role that still needs a live return gets one only when its own index is live, and then every such role must.
      // Audio that has ended needs none, so its finite index does not hold video back.
      const subscribes = (name: string) => f.requests.filter(request => request.name === name).length;
      expect([subscribes('video'), subscribes('audio')]).toEqual(audioLive ? [2, 2] : audioEnded ? [2, 1] : [1, 1]);
    } finally { await f.destroy(); }
  });

  // Group 5 is the cut. The audio index ends at 700 s, so its entry at 0 s is outside the 300 s window; every video entry is inside its own.
  it.each([['video leaves the index and audio\'s has an expired entry at the cut Group', ['alternate-video'], 5],
    ['video leaves the index and audio\'s has an expired entry inside the page', ['alternate-video'], 6],
    ['the target leaves the index', ['video'], 6]] as const)('pages a playing video switch by the index it was admitted with when %s', async (_name, depends, expired) => {
    const media = { packaging: 'loc', isLive: false, renderGroup: 1, accessibleWindowTime: 300000 }, index = { packaging: 'mediatimeline', isLive: false, mimeType: 'application/json' };
    const rendition = { ...media, role: 'video', altGroup: 1, codec: 'avc1.640028', width: 640, height: 360, framerate: 30 };
    const f = await perTrack([[400000, [3, 0], 0], [402000, [5, 0], 0], [404000, [6, 0], 0], [406000, [7, 0], 0]],
      [[0, [expired, 0], 0], [400500, [20, 0], 0], [700000, [21, 0], 0]], { scopedFrameOutput: true,
        playerConfig: { autoQuality: false, selection: { videoTrack: { name: 'video' } } }, catalogDocument: { version: 'draft-02', tracks: [
          { ...rendition, name: 'video', bitrate: 500000 }, { ...rendition, name: 'alternate-video', bitrate: 100000 },
          { ...media, name: 'audio', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000 },
          { ...index, name: 'timeline', depends: ['video', 'alternate-video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] },
        ] } });
    const settled = vi.fn();
    let switching: Promise<void> | undefined;
    try {
      await f.player.seek(401000); await flush(128);
      await respond(f, 'video', 3n, [Sv, Sv + 1_000_000n, Sv + 1_040_000n]); await respond(f, 'audio', 20n, [Sa, Sa + 500_000n, Sa + 700_000n]);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
      switching = f.player.selectVideoTrack({ name: 'alternate-video', namespace: ['live', 'show'] }).then(settled, settled);
      await flush(512);
      expect(ranges(f, 2)).toEqual([['alternate-video', [5n, 0n], [6n, 1n]]]);
      await f.updateCatalog([{ parentName: 'timeline', depends }]);
      // Without the selected video track the video index is unbound, and the audio index becomes the primary one.
      expect(f.player.duration).toBe(depends[0] === 'video' ? 406000 : 700000);
      // One Object of the cut Group leaves the candidate unready, so its next page is planned after the update.
      await respond(f, 'alternate-video', 5n, [Sv + 2_000_000n], undefined, 2, 0);
      expect(f.errors).toEqual([]); expect(settled).not.toHaveBeenCalled();
      expect(ranges(f, 3)).toEqual([['alternate-video', [5n, 1n], [6n, 1n]]]);
    } finally { await f.destroy(); await switching; }
  });

  it('refuses a playing video switch once video is bound to another index than the seek was admitted with', async () => {
    const media = { packaging: 'loc', isLive: false, renderGroup: 1 }, index = { packaging: 'mediatimeline', isLive: false, mimeType: 'application/json' };
    const rendition = { ...media, role: 'video', altGroup: 1, codec: 'avc1.640028', width: 640, height: 360, framerate: 30 };
    // The two indexes date Groups 5 and 6 differently. The seek is admitted with the first for video; the update moves both renditions to the second.
    const f = await perTrack([[1000, [3, 0], 0], [9000, [5, 0], 0], [11000, [6, 0], 0]], [[1000, [3, 0], 0], [3000, [5, 0], 0], [5000, [6, 0], 0]], { scopedFrameOutput: true,
      playerConfig: { autoQuality: false, selection: { videoTrack: { name: 'video' } } }, catalogDocument: { version: 'draft-02', tracks: [
        { ...rendition, name: 'video', bitrate: 500000 }, { ...rendition, name: 'alternate-video', bitrate: 100000 },
        { ...media, name: 'audio', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000 },
        { ...media, name: 'other', role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 16000, renderGroup: 2 },
        { ...index, name: 'timeline', depends: ['video', 'alternate-video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] },
      ] } });
    const unsubscribe = vi.spyOn(f.client, 'unsubscribe'), announced = vi.fn(), updated = vi.fn(), settled = vi.fn();
    f.player.on('quality_switching', announced); f.player.on('timeline_updated', updated);
    let switching: Promise<void> | undefined;
    try {
      await f.player.seek(2000); await flush(128);
      await respond(f, 'video', 3n, [1_000_000n, 2_000_000n, 2_040_000n]); await respond(f, 'audio', 3n, [1_000_000n, 2_000_000n, 2_040_000n]);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
      await f.updateCatalog([{ parentName: 'timeline', depends: ['other'] }, { parentName: 'audio-timeline', depends: ['audio', 'video', 'alternate-video'] }]);
      expect(f.player.seekable).toBe(true);
      switching = f.player.selectVideoTrack({ name: 'alternate-video', namespace: ['live', 'show'] }).then(() => settled('switched'), error => settled(error.message));
      await flush(512);
      expect(settled).toHaveBeenCalledExactlyOnceWith('Playing frame rendition has no current common indexed frontier');
      expect(starts(f, 2)).toEqual([]); expect(announced).not.toHaveBeenCalled(); expect(f.outputs).toHaveLength(1);
      expect(f.player.selection.video?.name).toBe('video');
      // The seek keeps the index it was admitted with: still subscribed, and still the one whose updates date its video.
      expect(unsubscribe.mock.calls.map(([id]) => BigInt(id))).not.toContain(f.requests.find(request => request.name === 'timeline')!.id);
      await f.updateTimeline([[9000, [5, 0], 0]]);
      expect(updated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ trackName: 'timeline' }));
      expect(f.errors).toEqual([]); expect(f.player.playbackPositionMs).toBe(2000); expect(f.outputs[0]!.decoder.destroy).not.toHaveBeenCalled();
    } finally { await f.destroy(); await switching; }
  });
});
