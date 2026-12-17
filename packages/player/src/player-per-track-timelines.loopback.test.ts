import { parseCatalogAuto } from '@openmoq/msf';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { MoqtPlayer } from './player.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import type { VideoDecoderLike } from './interfaces.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { timelinesFixture, video, audio, timeline } from '../test-support/per-track-timelines.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { MessageParam, decodeSubscriptionFilter } from '@openmoq/transport';
import { fixture as mseFixture, init } from '../test-support/seek-live-mse.js';

const entries = (end: number) => [[1000, [1, 0], 0], [end, [2, 0], 0]];
/** Real renderer decisions over modeled decoder frames. */
const drawnOutput = () => {
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {});
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
  let now = 1_000_000;
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage() {}, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement,
    { clock: { now: () => now } });
  const decoder: VideoDecoderLike = { supportsOutputTiming: true, configure() {}, decode(chunk, at, input, timing) {
    decoder.onFrame?.({ timestamp: chunk.timestamp, close() {} }, at, chunk.sourceTimestamp, input, timing);
  }, reset() {}, destroy() {}, flush: async () => {}, queueDepth: 0, onFrame: null, onError: null };
  return { config: { clock: { now: () => now }, createVideoDecoder: () => decoder, createRenderer: () => renderer },
    render: (player: MoqtPlayer) => { for (let i = 0; i < 20; i++) { now += 20_000; player.tick(); renderer.renderTick(now); } } };
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe.each([18, 22] as const)('per-track timelines draft %s', draft => {
  it.each([false, true])('loads both indexes independently, with audio first=%s', async audioFirst => {
    const indexes = [timeline('video-index', ['video']), timeline('audio-index', ['audio'])];
    const f = await timelinesFixture(draft, [video, audio, ...(audioFirst ? indexes.reverse() : indexes)]);
    try {
      expect(f.requests.filter(r => r.name.endsWith('-index')).map(r => r.name).sort()).toEqual(['audio-index', 'video-index']);
      await f.send('audio-index', entries(9000));
      expect(f.loaded).toEqual(['audio-index']); expect(f.player.duration).toBeUndefined(); expect(f.durations).toEqual([]);
      await f.send('video-index', entries(3000));
      expect(f.loaded).toEqual(['audio-index', 'video-index']); expect(f.player.duration).toBe(3000);
      expect(f.player.hasApplicableMediaTimeline).toBe(true); expect(f.durations).toEqual([3000]);
      expect(f.player.seekable).toBe(true);
      // Each role's own index admits the seek; this fixture has no frame output to prepare it with.
      await expect(f.player.seek(2000)).rejects.toThrow('Frame-mode seek requires createFrameOutput');
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('seekableStart is the latest first entry across role timelines', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('video-index', ['video']), timeline('audio-index', ['audio'])]);
    try {
      await f.send('video-index', [[1000, [1, 0], 0], [3000, [2, 0], 0]]);
      expect(f.player.seekableStart).toBeUndefined();
      await f.send('audio-index', [[2000, [1, 0], 0], [9000, [2, 0], 0]]);
      expect(f.player.seekable).toBe(true);
      expect(f.player.seekableStart).toBe(2000);
    } finally { await f.close(); }
  });

  it('picks the narrow audio index beside the shared video index', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio']), timeline('audio-index', ['audio'])]);
    try {
      expect(f.requests.map(r => r.name)).toEqual(['catalog', 'video', 'audio', 'shared', 'audio-index']);
      await f.send('shared', entries(3000)); expect(f.player.seekable).toBe(false);
      await f.send('audio-index', entries(9000));
      expect(f.player.duration).toBe(3000); expect(f.durations).toEqual([3000]);
      expect(f.player.seekable).toBe(true);
    } finally { await f.close(); }
  });

  it('seeks tracks played through MSE with each role\'s own index', async () => {
    const f = await mseFixture(draft, false, undefined, { audio: true, audioTimeline: true });
    try {
      expect(f.subscriptions.map(sub => sub.name)).toEqual(['catalog', 'video', 'audio', 'timeline', 'audio-timeline']);
      expect(f.player.duration).toBe(6000); expect(f.player.seekable).toBe(true);
      await f.player.seek(5000); await flush(256);
      expect(f.fetches.map(fetch => fetch.name)).toEqual(['video', 'audio']); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('control: an MSE track the catalog stops declaring still needs the shared index to seek', async () => {
    const f = await mseFixture(draft, false, undefined, { audio: true, audioTimeline: true });
    try {
      // A complete catalog in a new Group: the audio track is gone, both indexes stay.
      const stream = await f.server.openSubgroup(100n, 1n, 0n, { publisherPriority: 128 }), index = { packaging: 'mediatimeline', isLive: false, mimeType: 'application/json' };
      await f.server.sendObject(stream, 0n, new TextEncoder().encode(JSON.stringify({ version: '1',
        initDataList: [{ id: 'video-init', type: 'inline', data: Buffer.from(init).toString('base64') }], tracks: [
          { name: 'video', packaging: 'locmaf', locmafVersion: '0.3', role: 'video', isLive: false, codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000, initRef: 'video-init' },
          { ...index, name: 'timeline', depends: ['video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] }] })));
      await f.server.closeSubgroup(stream); await flush(512);
      expect(f.player.selection.audio?.name, 'the audio output is still selected').toBe('audio');
      expect(f.player.seekable).toBe(false);
      await expect(f.player.seek(5000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered by the media timeline');
      expect(f.fetches).toEqual([]); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('moves each subscription that is still pending to its own role\'s Location', async () => {
    const f = await timelinesFixture(draft, [{ ...video, name: 'pending-video' }, { ...audio, name: 'pending-audio' },
      timeline('video-index', ['pending-video']), timeline('audio-index', ['pending-audio'])],
    { selection: { videoTrack: { name: 'pending-video' }, audioTrack: { name: 'pending-audio' } } });
    const seeked = vi.fn(); f.player.on('seeked', seeked);
    try {
      await f.send('video-index', entries(3000)); await f.send('audio-index', [[1000, [5, 0], 0], [1900, [6, 3], 0], [9000, [7, 0], 0]]);
      await f.player.seek(2000); await flush(256);
      const filters = f.wire.mock.calls.flatMap(([message]) => message.type === 'REQUEST_UPDATE' ? [message] : []).map(message => {
        const filter = message.parameters.get(MessageParam.SUBSCRIPTION_FILTER)?.[0];
        return [f.requests.find(r => r.id === message.existingRequestId)?.name, filter instanceof Uint8Array && decodeSubscriptionFilter(filter, draft)];
      });
      expect(filters).toEqual([['pending-video', { type: 'AbsoluteStart', startGroup: 1n, startObject: 0n }],
        ['pending-audio', { type: 'AbsoluteStart', startGroup: 6n, startObject: 3n }]]);
      expect(seeked.mock.calls).toEqual([[{ type: 'seeked', actualTimeMs: 2000, groupId: 1, objectId: 0 }]]); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('control: shares one subscription between both roles', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    try {
      await f.send('shared', entries(3000)); expect(f.player.seekable).toBe(true);
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(1); expect(f.loaded).toEqual(['shared']);
    } finally { await f.close(); }
  });

  it.each([false, true])('does not borrow the broader loaded index when narrow is refused=%s', async refused => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio']), timeline('audio-index', ['audio'])]);
    try {
      await f.send('shared', entries(3000));
      if (refused) { await f.server.rejectSubscribe(f.request('audio-index').id, 0x10n, 'unavailable'); await flush(256); }
      expect(f.player.seekable).toBe(false); await expect(f.player.seek(2000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered');
      expect(f.player.duration).toBe(3000); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('control: refuses an uncovered selected role without sending a seek request', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('video-index', ['video'])]);
    try {
      await f.send('video-index', entries(3000)); const count = f.wire.mock.calls.length;
      await expect(f.player.seek(2000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered');
      expect(f.wire.mock.calls).toHaveLength(count);
    } finally { await f.close(); }
  });

  it('subscribes a late declaration and applies coverage removal synchronously', async () => {
    const f = await timelinesFixture(draft, [video, audio]);
    try {
      await f.update('add', [timeline('shared', ['video', 'audio'])]); await f.send('shared', entries(3000));
      expect(f.player.seekable).toBe(true);
      await f.update('update', [{ parentName: 'shared', depends: ['video'] }]);
      expect(f.player.seekable).toBe(false);
      await expect(f.player.seek(2000)).rejects.toThrow('Cannot seek: audio track "audio" is not covered');
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(1);
      await f.update('update', [{ parentName: 'shared', depends: ['unselected'] }]);
      expect(f.player.duration).toBeUndefined(); expect(f.unsubscribed).toContain(f.request('shared').id);
    } finally { await f.close(); }
  });

  it('publishes a catalog duration change without another timeline object', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    try {
      await f.send('shared', entries(3000));
      await f.update('update', [{ parentName: 'shared', trackDuration: 7000 }]);
      expect(f.player.duration).toBe(7000); expect(f.durations).toEqual([3000, 7000]);
      await f.update('update', [{ parentName: 'shared', trackDuration: 7000 }]);
      expect(f.durations).toEqual([3000, 7000]); expect(f.loaded).toEqual(['shared']);
    } finally { await f.close(); }
  });

  it('changes primary to a loaded record and then an unloaded record', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio']), timeline('audio-index', ['audio'])]);
    try {
      await f.send('shared', entries(3000)); await f.send('audio-index', entries(9000));
      await f.update('update', [{ parentName: 'shared', depends: ['unselected'] }]);
      expect(f.player.duration).toBe(9000); expect(f.durations).toEqual([3000, 9000]);
      await f.update('add', [timeline('video-index', ['video'])]);
      expect(f.player.duration).toBeUndefined(); expect(f.durations).toEqual([3000, 9000]);
      await f.send('video-index', entries(5000)); expect(f.durations).toEqual([3000, 9000, 5000]);
    } finally { await f.close(); }
  });

  it('reserves an outstanding subscribe across repeated catalog updates and retires it after removal', async () => {
    const f = await timelinesFixture(draft, [video, audio]);
    const subscribe = f.client.subscribe.bind(f.client); let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(f.client, 'subscribe').mockImplementation(async (...args) => {
      const result = await subscribe(...args);
      if (new TextDecoder().decode(args[1]) === 'shared') await gate;
      return result;
    });
    try {
      await f.update('add', [timeline('shared', ['video', 'audio'])]);
      await f.update('update', [{ parentName: 'shared', trackDuration: 8000 }]);
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(1);
      await f.update('update', [{ parentName: 'shared', depends: ['unselected'] }]);
      release(); await flush(512);
      expect(f.unsubscribed).toContain(f.request('shared').id); expect(f.player.duration).toBeUndefined();
      expect(f.errors).toEqual([]);
    } finally { release(); await f.close(); }
  });
  it.each([false, true])('reconciles a live video switch, shared=%s', async shared => {
    const alternate = { ...video, name: 'video-low', bitrate: 200000 };
    const indexes = shared ? [timeline('shared', ['video', 'video-low', 'audio'])]
      : [timeline('video-index', ['video']), timeline('low-index', ['video-low']), timeline('audio-index', ['audio'])];
    const f = await timelinesFixture(draft, [video, alternate, audio, ...indexes]);
    try {
      await f.send(shared ? 'shared' : 'video-index', entries(3000));
      await f.player.selectVideoTrack('video-low'); await flush(256);
      await f.accept('video-low'); await f.media('video-low');
      expect(f.player.selection.video?.name).toBe('video-low');
      expect(f.requests.filter(r => r.name === (shared ? 'shared' : 'low-index'))).toHaveLength(1);
      if (shared) { expect(f.player.duration).toBe(3000); expect(f.unsubscribed).not.toContain(f.request('shared').id); }
      else {
        expect(f.player.seekable).toBe(false); expect(f.player.duration).toBeUndefined();
        expect(f.unsubscribed).toContain(f.request('video-index').id);
        await f.send('low-index', entries(5000)); expect(f.player.duration).toBe(5000);
      }
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('subscribes the adopted audio language and releases its old index', async () => {
    const f = await timelinesFixture(draft, [video, audio, { ...audio, name: 'spanish', lang: 'es' },
      timeline('video-index', ['video']), timeline('audio-index', ['audio']), timeline('spanish-index', ['spanish'])]);
    try {
      await f.send('video-index', entries(3000)); await f.send('audio-index', entries(9000));
      await f.media('video'); await f.media('audio');
      const selecting = f.player.selectAudioTrack({ name: 'spanish' }); void selecting.catch(() => {});
      await flush(256); await f.accept('spanish'); await f.media('spanish'); await selecting;
      expect(f.player.selection.audio?.name).toBe('spanish');
      expect(f.requests.filter(r => r.name === 'spanish-index')).toHaveLength(1);
      expect(f.unsubscribed).toContain(f.request('audio-index').id); expect(f.player.seekable).toBe(false);
      await f.send('spanish-index', entries(7000)); expect(f.player.duration).toBe(3000); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('does not resurrect cancelled timeline metadata during a catalog refresh', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    try {
      await f.accept('shared', new Map([[0x78n, [2n]]]));
      await f.send('shared', entries(3000));
      expect(f.player.seekable).toBe(false);
      await f.update('update', [{ parentName: 'shared', trackDuration: 8000 }]);
      expect(f.player.duration).toBeUndefined(); expect(f.player.seekable).toBe(false);
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('keeps one subscription per wanted key across video A to B to A and repeated adoption', async () => {
    const f = await timelinesFixture(draft, [video, { ...video, name: 'video-low', bitrate: 200000 }, audio,
      timeline('video-index', ['video']), timeline('low-index', ['video-low']), timeline('audio-index', ['audio'])]);
    const subscribe = f.client.subscribe.bind(f.client); let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(f.client, 'subscribe').mockImplementation(async (...args) => {
      const id = await subscribe(...args); if (new TextDecoder().decode(args[1]) === 'low-index') await gate; return id;
    });
    try {
      await f.player.selectVideoTrack('video-low'); await f.accept('video-low'); await f.media('video-low');
      f.player.setAutoQuality(false); f.player.setAutoQuality(false); await flush(256);
      expect(f.requests.filter(r => r.name === 'low-index')).toHaveLength(1);
      await f.player.selectVideoTrack('video'); await f.accept('video'); await f.media('video', 2n);
      release(); await flush(512);
      expect(f.requests.filter(r => r.name === 'video-index')).toHaveLength(2);
      expect(f.unsubscribed).toContain(f.request('low-index').id);
      expect(f.unsubscribed).not.toContain(f.request('video-index').id);
      await f.send('video-index', entries(3000)); expect(f.player.duration).toBe(3000); expect(f.errors).toEqual([]);
    } finally { release(); await f.close(); }
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])('resets the video mapping on a catalog binding change, paused=%s audio-first=%s', async (paused, audioFirst) => {
    const output = drawnOutput();
    const f = await timelinesFixture(draft, [video, audio, ...(audioFirst ? [timeline('audio-index', ['audio'])] : []), timeline('shared', ['video', 'audio'])], {
      disableAudio: !audioFirst, ...output.config,
    });
    const render = () => output.render(f.player);
    try {
      if (audioFirst) { await f.send('audio-index', entries(9000)); await f.media('audio'); }
      await f.send('shared', entries(3000)); await f.media('video'); render();
      expect(f.player.playbackPositionMs).toBe(1000);
      if (paused) f.player.pause();
      await f.update('add', [timeline('video-index', ['video'])]);
      expect(f.player.playbackPositionMs).toBeNull();
      await f.send('video-index', [[7000, [2, 0], 0]]);
      expect(f.player.playbackPositionMs).toBeNull();
      if (paused) { f.player.play(); await flush(512); }
      if (audioFirst) await f.media('audio', 2n);
      await f.media('video', 2n); render(); expect(f.player.playbackPositionMs).toBe(7000);
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('control: adoption on a replacement connection does not reconcile timelines', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    const next = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    const connection = Reflect.get(f.player, 'connection');
    try {
      const oldCount = f.requests.length, nextCount = next.requests.length;
      // The adoption boundary is controlled; both connections and requests are real SDK peers.
      Reflect.set(f.player, 'connection', next.client); f.player.setAutoQuality(false); await flush(256);
      expect(f.requests).toHaveLength(oldCount); expect(next.requests).toHaveLength(nextCount);
      expect(f.player.seekable).toBe(false);
    } finally { Reflect.set(f.player, 'connection', connection); await f.close(); await next.close(); }
  });

  it('keeps fresh records when an old connection rollback completes after replacement', async () => {
    type Aux = (ns: Uint8Array[], name: Uint8Array, options: unknown, info: { mediaType: string },
      registered?: (id: bigint) => void, rolledBack?: (id: bigint) => void) => Promise<bigint | undefined>;
    const prototype = MoqtPlayer.prototype as unknown as { subscribeAuxTrackOwned: Aux };
    const original = prototype.subscribeAuxTrackOwned, rollbacks: Array<(id: bigint) => void> = [];
    const spy = vi.spyOn(prototype, 'subscribeAuxTrackOwned').mockImplementation(function(this: MoqtPlayer, ...args) {
      if (args[3].mediaType === 'mediatimeline') rollbacks.push(args[5]!);
      return original.apply(this, args);
    });
    const tracks = [video, audio, timeline('video-index', ['video']), timeline('audio-index', ['audio'])];
    const old = await timelinesFixture(draft, tracks); spy.mockRestore();
    const next = await timelinesFixture(draft, tracks);
    const fields = ['connection', 'timelines', 'roleTimeline', 'activeSubscriptions'] as const;
    const saved = fields.map(field => Reflect.get(old.player, field));
    try {
      await next.send('audio-index', entries(9000)); await next.send('video-index', entries(3000));
      expect(rollbacks).toHaveLength(2);
      for (const field of fields) Reflect.set(old.player, field, Reflect.get(next.player, field));
      rollbacks[0]!(old.request('video-index').id); rollbacks[1]!(old.request('audio-index').id);
      expect(old.player.duration).toBe(3000); expect(old.player.hasApplicableMediaTimeline).toBe(true);
      await next.send('audio-index', [[11000, [3, 0], 0]], 1n); await next.send('video-index', [[5000, [3, 0], 0]], 1n);
      expect(old.player.duration).toBe(5000); expect(next.player.duration).toBe(5000);
      expect(next.unsubscribed).toEqual([]); expect(next.errors).toEqual([]);
    } finally {
      fields.forEach((field, index) => Reflect.set(old.player, field, saved[index])); await old.close(); await next.close();
    }
  });

  it('retains an admitted seek record until retirement after coverage removal', async () => {
    const f = await locSeekFixture(draft, false, true, { catalogDocument: { version: 'draft-02', tracks: [
      { ...video, isLive: false }, { ...video, name: 'unselected', bitrate: 100000, isLive: false }, timeline('timeline', ['video']),
    ] }, playerConfig: { autoQuality: false, selection: { videoTrack: { name: 'video' } } } });
    const unsubscribe = vi.spyOn(f.client, 'unsubscribe'), updated = vi.fn();
    f.player.on('timeline_updated', updated);
    try {
      await f.player.seek(2000); await flush(256);
      expect(f.fetches.map(fetch => fetch.name)).toEqual(['video']);
      const id = f.requests.find(request => request.name === 'timeline')!.id;
      await f.updateCatalog([{ parentName: 'timeline', depends: ['unselected'] }]);
      expect(f.player.seekable).toBe(false); expect(f.player.duration).toBeUndefined();
      expect(unsubscribe.mock.calls.map(([id]) => BigInt(id))).not.toContain(id);
      await f.updateTimeline([[5000, [5, 0], 0]]); expect(updated).toHaveBeenCalledOnce();
      expect(f.errors).toEqual([]);
      await f.server.rejectFetch(f.fetchIds[0]!, 3n, 'history unavailable'); await flush(512);
      expect(unsubscribe.mock.calls.map(([id]) => BigInt(id))).toContain(id);
    } finally { await f.destroy(); }
  });

  it('replaces both timelines only after retiring the changed catalog graph', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('video-index', ['video']), timeline('audio-index', ['audio'])]);
    const subscribe = f.client.subscribe.bind(f.client), trace: string[] = [];
    const unsubscribe = f.client.unsubscribe.bind(f.client);
    vi.spyOn(f.client, 'unsubscribe').mockImplementation(async id => { trace.push(`stop:${id}`); return unsubscribe(id); });
    vi.spyOn(f.client, 'subscribe').mockImplementation(async (...args) => {
      await flush(128); trace.push(`start:${new TextDecoder().decode(args[1])}`); return subscribe(...args);
    });
    try {
      const old = [f.request('video-index').id, f.request('audio-index').id];
      await f.update('update', [{ parentName: 'video', codec: 'av01.0.09M.10' }]);
      expect(f.requests.filter(r => r.name.endsWith('-index'))).toHaveLength(4);
      for (const id of old) expect(trace.indexOf(`stop:${id}`)).toBeLessThan(trace.indexOf('start:video-index'));
      expect(trace.filter(event => event === 'start:video-index')).toHaveLength(1);
      expect(trace.filter(event => event === 'start:audio-index')).toHaveLength(1);
      await f.send('audio-index', entries(9000)); await f.send('video-index', entries(3000));
      expect(f.player.duration).toBe(3000); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('reentrant duration observers can destroy reserved records before emission', async () => {
    const f = await timelinesFixture(draft, [video, audio]); let destruction: Promise<void> | undefined;
    f.player.on('duration_changed', () => { destruction = f.player.destroy(); });
    try {
      await f.update('add', [timeline('shared', ['video', 'audio'], 7000)]); await destruction;
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(0);
      expect(f.durations).toEqual([7000]); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('a throwing duration observer cannot strand reserved subscriptions permanently', async () => {
    const f = await timelinesFixture(draft, [video, audio]);
    const off = f.player.on('duration_changed', () => { throw new Error('application observer failure'); });
    const indexes = () => f.requests.filter(r => r.name.endsWith('-index')).map(r => r.name).sort();
    try {
      await f.update('add', [timeline('video-index', ['video'], 7000), timeline('audio-index', ['audio'])]);
      // The reconcile that reserved the records also subscribes them.
      expect(indexes()).toEqual(['audio-index', 'video-index']);
      off();
      // Retry both public triggers: unchanged selection and another catalog revision.
      f.player.setAutoQuality(false);
      await f.update('update', [{ parentName: 'video-index', trackDuration: 8000 }]);
      await flush(512);
      expect(indexes()).toEqual(['audio-index', 'video-index']);
      await f.send('video-index', [[1000, [1, 0], 0]]);
      expect(f.loaded).toContain('video-index'); expect(f.durations).toEqual([7000, 8000]);
    } finally { off(); await f.close(); }
  });

  it('ignores an excluded index whose dependency does not resolve', async () => {
    const catalog = parseCatalogAuto(JSON.stringify({ version: 'draft-02', tracks: [video, audio, timeline('shared', ['video', 'audio'])] }), ['live']);
    // A supplied catalog is not parsed again, so the unresolved template reaches selection.
    const templated = { ...catalog.tracks.at(-1)!, name: 'templated', depends: ['video-%id%'] };
    const f = await timelinesFixture(draft, [], { catalog: { ...catalog, tracks: [templated, ...catalog.tracks] } });
    try {
      expect(f.requests.map(r => r.name)).toEqual(['video', 'audio', 'shared']);
      await f.send('shared', entries(3000));
      expect(f.player.seekable).toBe(true); expect(f.player.hasApplicableMediaTimeline).toBe(true);
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('picks the broader index when the narrower one is excluded', async () => {
    const f = await timelinesFixture(draft, [video, audio,
      { ...timeline('video-index', ['video']), encryptionScheme: 'cenc' }, timeline('shared', ['video', 'audio'])]);
    try {
      expect(f.requests.map(r => r.name)).toEqual(['catalog', 'video', 'audio', 'shared']);
      await f.send('shared', entries(3000));
      expect(f.player.hasApplicableMediaTimeline).toBe(true); expect(f.player.seekable).toBe(true);
      expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it.each([false, true])('reads no live position from an index whose connection closed=%s', async closed => {
    const output = drawnOutput();
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])], { disableAudio: true, ...output.config });
    try {
      // Output is drawn before the index loads, so no position has been mapped yet.
      await f.media('video'); output.render(f.player);
      expect(f.player.playbackPositionMs).toBeNull();
      await f.send('shared', entries(3000));
      if (closed) await f.disconnect();
      expect(f.player.playbackPositionMs).toBe(closed ? null : 1000);
    } finally { await f.close(); }
  });

  it('control: a request GOAWAY on the index keeps its loaded entries usable', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'])]);
    const moved: bigint[] = []; f.player.on('request_goaway', event => moved.push(event.requestId));
    try {
      await f.send('shared', entries(3000));
      const id = f.request('shared').id;
      // The publisher API has no request-stream GOAWAY; write it on the request's own stream.
      const streams = Reflect.get(f.server, 'inboundRequestContexts') as Map<bigint, { writeMessage(message: unknown): Promise<void> }>;
      await streams.get(id)!.writeMessage({ type: 'GOAWAY', newSessionUri: '', timeout: 0n }); await flush(512);
      expect(moved).toEqual([id]);
      expect(f.player.seekable).toBe(true); expect(f.player.hasApplicableMediaTimeline).toBe(true);
      f.player.setAutoQuality(false); await flush(256);
      expect(f.requests.filter(r => r.name === 'shared')).toHaveLength(1); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });

  it('announces a catalog duration once when the first payload repeats it', async () => {
    const f = await timelinesFixture(draft, [video, audio, timeline('shared', ['video', 'audio'], 7000)]);
    try {
      await f.send('shared', entries(3000));
      expect(f.loaded).toEqual(['shared']); expect(f.player.duration).toBe(7000); expect(f.durations).toEqual([7000]);
    } finally { await f.close(); }
  });

  it.each(['coverage removal', 'refusal'] as const)('announces an equal duration once when a loaded record becomes primary by %s', async trigger => {
    const f = await timelinesFixture(draft, [video, audio, timeline('video-index', ['video'], 7000), timeline('audio-index', ['audio'])]);
    try {
      // The video index never delivers, so its catalog duration has not been announced.
      await f.send('audio-index', entries(7000)); expect(f.player.duration).toBe(7000); expect(f.durations).toEqual([]);
      if (trigger === 'refusal') { await f.server.rejectSubscribe(f.request('video-index').id, 0x10n, 'unavailable'); await flush(256); }
      else await f.update('update', [{ parentName: 'video-index', depends: ['unselected'] }]);
      expect(f.player.duration).toBe(7000); expect(f.durations).toEqual([7000]);
      await f.send('audio-index', [[5000, [3, 0], 0]], 1n);
      expect(f.durations).toEqual([7000]); expect(f.errors).toEqual([]);
    } finally { await f.close(); }
  });
});
