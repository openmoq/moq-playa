// Real SDK loopback and format consumers; native append and landing are the media-element seek harness doubles.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_VI64 } from '@openmoq/transport';
import { readFirstSamplePresentationTime } from '../../browser/src/mp4-box.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { fixture, locations, payloads, soundGroup } from '../test-support/seek-live-mse.js';

afterEach(() => vi.restoreAllMocks());

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Options = NonNullable<Parameters<typeof fixture>[3]>;
// The video index is the harness's: 4000 ms at [3,0], 6000 at [3,1], 8000 at [3,2]. Audio's own Group 7 starts 500 ms later.
const audioIndex = [[4500, [7, 0], 0], [6500, [7, 1], 0], [8500, [7, 2], 0]] as const;
/** Standalone FETCH ranges as the publisher decoded them: track, start, end. */
const ranges = (f: Fixture, from = 0) => f.fetches.slice(from).map(item => [item.name, [item.start.group, item.start.object], [item.end.group, item.end.object]]);
const subscribes = (f: Fixture, name: string) => f.subscriptions.filter(request => request.name === name).length;
/** Answer one FETCH with the first Objects of one Group. */
async function respond(f: Fixture, index: number, group: bigint, objects: readonly Uint8Array[], endOfTrack: 0 | 1 = 0) {
  const id = f.fetches[index]!.id;
  await f.server.acceptFetch(id, { endOfTrack, endLocation: { group, object: BigInt(objects.length - (f.draft === 22 ? 1 : 0)) } });
  const stream = await f.server.openFetchStream(id);
  for (const [objectId, payload] of objects.entries()) {
    await f.server.sendFetchObject(stream, { groupId: group, subgroupId: 0n, objectId: BigInt(objectId), publisherPriority: 128, payload });
  }
  await f.server.closeFetchStream(stream); await flush(512);
}
async function append(f: Fixture) {
  for (let index = 0; index < f.submissions.length; index++) { if (!f.submissions[index]!.completed) f.complete(index); await flush(512); }
}
/** Both roles' first pages, native appends and the landing at 5125 ms. */
async function land(f: Fixture, audioGroup: bigint, audioFirst: bigint, audioEnds: 0 | 1 = 0) {
  await respond(f, 0, 3n, payloads.slice(0, 2)); await respond(f, 1, audioGroup, soundGroup(audioFirst).slice(0, 2), audioEnds);
  await append(f); f.land(); await flush(512);
}

describe.each([18, 22] as const)('media-element seek with a media timeline per track, draft %i', draft => {
  const perTrack = (audioTimeline: Options['audioTimeline'] = audioIndex, options: Options = {}) =>
    fixture(draft, true, locations, { audio: true, audioTimeline, startPaused: false, ...options });

  it('fetches each role from its own Location, checks each first sample against its own entry and reports the video Location', async () => {
    const f = await perTrack();
    try {
      expect(f.player.seekable).toBe(true);
      await f.player.seek(5000); await flush(512);
      expect(ranges(f)).toEqual([['video', [3n, 0n], [3n, 2n]], ['audio', [7n, 0n], [7n, 2n]]]);
      await land(f, 7n, 4500n);
      expect(f.errors).toEqual([]); expect(f.player.playbackPositionMs).toBe(5125);
      expect(f.seeked.mock.calls).toEqual([[{ type: 'seeked', actualTimeMs: 5125, groupId: 3, objectId: 0 }]]);
      // Each role keeps the media time of its own indexed Object; nothing is re-based onto the other role's entry.
      expect(f.placements.flatMap(spy => spy.mock.calls)).toEqual([
        ['video', { sourceTimeUs: 4_000_000n, rebasedTimeUs: { numerator: 4_000_000n, denominator: 1n } }],
        ['audio', { sourceTimeUs: 4_500_000n, rebasedTimeUs: { numerator: 4_500_000n, denominator: 1n } }]]);
      expect(f.nativeBytes.map(readFirstSamplePresentationTime).sort()).toEqual([4000n, 4500n, 6000n, 6500n]);
      // Only the audio index grows, so only audio asks for another page: the rest of its Group 7.
      await f.updateIndex([...audioIndex, [10500, [8, 0], 0]], 1n, 301n); await flush(512);
      expect(ranges(f, 2)).toEqual([['audio', [7n, 2n], [7n, 0n]]]); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  // Per track, the audio Object at [7,0] starts at 4000 ms, video's entry time, where audio's own entry says 4500.
  it.each([['its own index', audioIndex, 7n, 4000n], ['control: the one shared index', undefined, 3n, 4500n]] as const)(
    'fails the seek and keeps playing when the audio Object does not start at its entry in %s', async (_name, audioTimeline, group, first) => {
    const f = audioTimeline ? await perTrack(audioTimeline) : await fixture(draft, true, locations, { audio: true, startPaused: false });
    const severities: string[] = []; f.player.on('error', event => { severities.push(event.error.severity); });
    try {
      await f.player.seek(5000); await flush(512);
      await respond(f, 0, 3n, payloads.slice(0, 2)); await respond(f, 1, group, soundGroup(first).slice(0, 2)); await append(f);
      expect(f.errors).toEqual(['Seek media preparation failed: CMAF first sample does not match its media timeline index']);
      expect(severities).toEqual(['degraded']); expect(f.seeked).not.toHaveBeenCalled(); expect(f.player.state).toBe('playing');
      expect(f.player.stats).toMatchObject({ seeksStarted: 1, seeksLanded: 0, seeksFailed: 1 });
      for (const name of ['video', 'audio']) expect(f.client.session.getSubscription(f.subscriptions.find(request => request.name === name)!.id)).toBeDefined();
    } finally { await f.destroy(); }
  });

  it('refuses a target before the audio index, then seeks once both indexes reach it', async () => {
    const f = await perTrack([[5500, [7, 0], 0], [7500, [7, 1], 0], [9500, [7, 2], 0]]);
    const seeking = vi.fn(); f.player.on('seeking', seeking);
    try {
      expect(f.player.seekable).toBe(true);
      const refused = f.player.seek(5000);
      await expect(refused).rejects.toThrow(RangeError); await expect(refused).rejects.toThrow('Seek target 5000ms is before the first timeline sample');
      await flush(512); expect(f.fetches).toEqual([]); expect(seeking).not.toHaveBeenCalled();
      await f.player.seek(6000); await flush(512);
      expect(ranges(f)).toEqual([['video', [3n, 0n], [3n, 2n]], ['audio', [7n, 0n], [7n, 2n]]]);
      expect(seeking).toHaveBeenCalledOnce(); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('refuses until the audio index has entries, then fetches each role from its own Location', async () => {
    const f = await perTrack([]);
    try {
      expect(f.player.seekable).toBe(false);
      await expect(f.player.seek(5000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered by the media timeline');
      expect(f.fetches).toEqual([]);
      await f.updateIndex(audioIndex, 1n, 301n);
      expect(f.player.seekable).toBe(true);
      await f.player.seek(5000); await flush(512);
      expect(ranges(f)).toEqual([['video', [3n, 0n], [3n, 2n]], ['audio', [7n, 0n], [7n, 2n]]]); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('checks each role\'s Location against its own index, with the smallest accessible window', async () => {
    // Window 300 s; both indexes end at 400 s, so entries through 100 s have expired.
    // Group 3 has expired in the video index and is fresh in the audio index; Group 8 is fresh in the video index.
    const f = await fixture(draft, true, [[0, [3, 0], 0], [250000, [8, 0], 0], [400000, [9, 0], 0]], { audio: true, startPaused: false,
      audioTimeline: [[0, [1, 0], 0], [250000, [3, 0], 0], [252000, [3, 1], 0], [400000, [4, 0], 0]], catalog: document => {
        document.version = 'draft-02';
        for (const track of document.tracks) {
          if (track.role) Object.assign(track, track.role === 'video' ? { accessibleWindowTime: 300000 } : { bitrate: 32000, accessibleWindowTime: 600000 });
        }
      } });
    try {
      expect(f.player.seekable).toBe(true);
      // Video's own entry for 1 s, [3,0] at 0 s, is outside the window.
      await expect(f.player.seek(1000)).rejects.toThrow('Timeline target is outside accessibleWindowTime (MSF-02 §7)');
      expect(f.fetches).toEqual([]);
      // Audio's own Group 3 is inside it, and each first page ends before its role's own next entry: Group 9, and [3,1].
      await f.player.seek(251000); await flush(512);
      expect(ranges(f)).toEqual([['video', [8n, 0n], [8n, 0n]], ['audio', [3n, 0n], [3n, 1n]]]); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each([[true, false], [false, false], [false, true]] as const)(
    'plans each role\'s first page and the return to live by its own index; audio index live=%s, audio ended=%s', async (audioLive, audioEnded) => {
    const f = await perTrack(audioIndex, { catalog: document => {
      document.tracks.find(track => track.name === 'audio-timeline')!.isLive = audioLive;
      document.tracks.find(track => track.name === 'audio')!.isLive = !audioEnded;
    } });
    f.source.seekToLiveEdge = () => true;
    try {
      await f.player.seek(5000); await flush(512);
      // A live index bounds the first page at its newest entry; a finite one is read as one published snapshot.
      expect(ranges(f)).toEqual([['video', [3n, 0n], [3n, 2n]], ['audio', [7n, 0n], audioLive ? [7n, 2n] : [MAX_VI64, 0n]]]);
      await land(f, 7n, 4500n, audioEnded ? 1 : 0);
      expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
      // Only the video index grows, so only video asks for another page: the rest of Group 3.
      await f.updateIndex([...locations, [12000, [4, 0], 0]]); await flush(512);
      expect(ranges(f, 2)).toEqual([['video', [3n, 2n], [3n, 0n]]]);
      // At the newest entry of a live index of its own, each role has already asked for live media once.
      const before = [subscribes(f, 'video'), subscribes(f, 'audio')];
      expect(before).toEqual([2, audioLive ? 2 : 1]);
      await f.server.rejectFetch(f.fetches[2]!.id, 3n, 'history unavailable'); await flush(512);
      expect(f.errors).toHaveLength(1); expect(f.errors[0]).toMatch(/Historical retrieval stopped: .*history unavailable/);
      // A role that still needs a live return gets one only when its own index is live, and then every such role must.
      // Audio that has ended needs none, so its finite index does not hold video back.
      expect([subscribes(f, 'video') - before[0]!, subscribes(f, 'audio') - before[1]!]).toEqual(audioLive ? [1, 1] : audioEnded ? [1, 0] : [0, 0]);
    } finally { await f.destroy(); }
  });
});
