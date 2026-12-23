import { MessageParam } from '@openmoq/transport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocmafEncoder, LocmafGroupState, parseLocmafTrackContext, serializeLocmafObject } from '@openmoq/locmaf';
import { buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { Player } from '../../playa/src/player.js';
import type { MoqtPlayerConfig } from './config.js';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { fixture as mseFixture, payloads, retainedHandoff, init, locations } from '../test-support/seek-live-mse.js';

// Real transport, assembly and rendering decisions; native decoding and drawing are modeled.
const facades: Player[] = [];
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('MediaSource', class {});
});
afterEach(async () => { for (const player of facades.splice(0)) await player.destroy(); vi.unstubAllGlobals(); });
function facade(config: MoqtPlayerConfig) {
  const player = new Player(null, { url: config.url, namespace: config.namespace,
    canvas: {} as HTMLCanvasElement, video: (config.createMediaSource?.().mediaElement ?? { currentTime: 0 }) as HTMLVideoElement,
    audioActivation: 'gesture', moqtPlayerConfig: config });
  facades.push(player); return player.diagnosticSource;
}

describe.each([18, 22] as const)('live media position draft %i', draft => {
  it('inverts live rebasing before a seek and retains the media axis after landing', async () => {
    const f = await mseFixture(draft, true, undefined, { startPaused: false, createPlayer: facade });
    const element = { currentTime: 0 };
    facades.at(-1)!.play();
    Object.assign(f.source.mediaElement as object, element);
    try {
      const stream = await f.server.openSubgroup(200n, 3n, 0n, { publisherPriority: 128 });
      await f.server.sendObject(stream, 0n, payloads[0]!);
      await f.server.closeSubgroup(stream); await flush(512);
      expect(f.source.appendChunk).toHaveBeenCalled();
      expect(facades.at(-1)!.currentTime).toBe(4000);
      facades.at(-1)!.play();
    Object.assign(f.source.mediaElement as object, { currentTime: 1.125 });
      expect(f.player.playbackPositionMs).toBe(5125);
      f.player.pause();
      await retainedHandoff(f, false);
      expect(f.player.playbackPositionMs).toBe(5125);
      f.complete(3); await flush(512); f.advance(10.125);
      expect(facades.at(-1)!.currentTime).toBe(10_125);
    } finally { await f.destroy(); }
  });

  it('seeks ten seconds back from live element time without a prior seek', async () => {
    const f = await mseFixture(draft, true, [...locations, [15_000, [10, 0], 0]], { startPaused: false, createPlayer: facade });
    facades.at(-1)!.play();
    Object.assign(f.source.mediaElement as object, { currentTime: 0 });
    try {
      const chunk = buildChunk({ trackId: 1, bmdt: 15_000n,
        samples: [{ duration: 2000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
      const encoded = new LocmafEncoder({ version: '0.3' }).encode(chunk, new LocmafGroupState(), parseLocmafTrackContext(init), false, 0n);
      const stream = await f.server.openSubgroup(200n, 10n, 0n, { publisherPriority: 128 });
      await f.server.sendObject(stream, 0n, serializeLocmafObject(encoded));
      await f.server.closeSubgroup(stream); await flush(256);
      const before = facades.at(-1)!.currentTime;
      await facades.at(-1)!.seek(before - 10_000); await flush(512);
      const history = await f.open(0, 2n, 0);
      await f.object(history, 0); await f.object(history, 1); await f.close(history); await flush(256);
      f.complete(0); await flush(512); f.complete(1); await flush(512);
      f.land(5); await flush(512);
      expect(f.seeked).toHaveBeenCalledOnce();
      expect(before - facades.at(-1)!.currentTime).toBe(10_000);
    } finally { await f.destroy(); }
  });

  it('retains buffered placement across an init replacement, a jump and an attachment epoch', async () => {
    const pushes = vi.spyOn(CmafAssembler.prototype, 'push');
    const f = await mseFixture(draft, true, [...locations, [15_000, [10, 0], 0]], { startPaused: false, createPlayer: facade });
    const element = f.source.mediaElement as { currentTime: number };
    element.currentTime = 0; facades.at(-1)!.play();
    const send = async (group: bigint, object: bigint, bytes: Uint8Array) => {
      const stream = await f.server.openSubgroup(200n, group, object, { publisherPriority: 128 });
      await f.server.sendObject(stream, object, bytes); await f.server.closeSubgroup(stream); await flush(256);
    };
    try {
      expect(f.player.playbackPositionMs).toBeNull();
      await send(3n, 0n, payloads[0]!);
      expect(facades.at(-1)!.currentTime).toBe(4000);
      const assembler = pushes.mock.contexts.at(-1)!;
      assembler.setInitSegment('video', init);
      element.currentTime = 1.5;
      expect(facades.at(-1)!.currentTime).toBe(5500);
      await send(3n, 1n, payloads[1]!);
      expect(facades.at(-1)!.currentTime).toBe(5500);
      f.source.seekToLiveEdge = () => { element.currentTime = 3.5; return true; };
      expect(facades.at(-1)!.jumpToLive()).toBe(true);
      expect(facades.at(-1)!.currentTime).toBe(7500);
      Object.assign(f.source, { attached: false });
      await send(3n, 2n, payloads[2]!);
      Object.assign(f.source, { attached: true });
      f.source.onAttached?.(); element.currentTime = 0;
      expect(facades.at(-1)!.currentTime).toBe(7500);
      const chunk = buildChunk({ trackId: 1, bmdt: 15_000n,
        samples: [{ duration: 2000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
      const encoded = new LocmafEncoder({ version: '0.3' }).encode(chunk, new LocmafGroupState(), parseLocmafTrackContext(init), false, 0n);
      await send(10n, 0n, serializeLocmafObject(encoded));
      expect(facades.at(-1)!.currentTime).toBe(15_000);
    } finally { pushes.mockRestore(); await f.destroy(); }
  });

  it('switches from unavailable position only when the first timeline entry can date live output', async () => {
    const f = await mseFixture(draft, true, [], { startPaused: false, createPlayer: facade });
    facades.at(-1)!.play();
    Object.assign(f.source.mediaElement as object, { currentTime: 0.5 });
    try {
      const stream = await f.server.openSubgroup(200n, 3n, 0n, { publisherPriority: 128 });
      await f.server.sendObject(stream, 0n, payloads[0]!);
      await f.server.closeSubgroup(stream); await flush(512);
      expect(f.player.playbackPositionMs).toBeNull();
      await f.updateIndex([[4000, [3, 0], 0]]);
      expect(f.player.playbackPositionMs).toBe(4500);
    } finally { await f.destroy(); }
  });

  it.each(['position', 'relative', 'late'] as const)('dates presented frames: %s', async mode => {
    vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {});
    let now = 100_000;
    const draw = vi.fn();
    const renderer = new CanvasRenderer({ getContext: () => ({ drawImage: draw, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement, { clock: { now: () => now } });
    const f = await locSeekFixture(draft, false, true, { isLive: true, producingOutput: true,
      timeline: mode === 'late' ? [] : [[10_000, [2, 0], 0], [20_000, [3, 0], 0]], createPlayer: facade, playerConfig: { createRenderer: () => renderer } });
    facades.at(-1)!.play();
    f.decoder.decode = vi.fn((chunk, time, input, timing) => f.decoder.onFrame?.(
      { timestamp: chunk.timestamp, close() {} }, time, chunk.sourceTimestamp, input, timing));
    const send = async (group: bigint, object: bigint, capture: bigint) => {
      const stream = await f.server.openSubgroup(200n, group, object, { publisherPriority: 128, hasExtensions: true, endOfGroup: object === 1n || group === 4n });
      await f.server.sendObject(stream, object, Uint8Array.of(0, 0, 0, 2, object === 0n ? 0x65 : 0x41, 0x88),
        encodeLocHeaders({ captureTimestamp: capture, videoFrameMarking: { independent: object === 0n,
          startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } },
        { wireProfile: locWireProfileForDraft(draft) }));
      await f.server.closeSubgroup(stream); await flush(256);
      for (let i = 0; i < 12; i++) { now += 20_000; f.advance(now); renderer.renderTick(now); }
    };
    try {
      expect(f.player.playbackPositionMs).toBeNull();
      await send(3n, 0n, 1_700_000_000_000_000n);
      expect(draw).toHaveBeenCalled();
      if (mode === 'position') expect(facades.at(-1)!.currentTime).toBe(20_000);
      await send(3n, 1n, 1_700_000_000_100_000n);
      if (mode === 'late') {
        expect(f.player.playbackPositionMs).toBeNull();
        const stats = vi.spyOn(f.player, 'stats', 'get').mockReturnValue({ ...f.player.stats, playbackDurationMs: 4321 });
        expect(facades.at(-1)!.currentTime).toBe(0); stats.mockRestore();
        await f.updateTimeline([[0, [3, 0], 0]]);
        // A declared index holds startup until the first mapped media position.
        expect(facades.at(-1)!.currentTime).toBe(100);
        return;
      }
      if (mode === 'relative') {
        const before = facades.at(-1)!.currentTime;
        await facades.at(-1)!.seek(before - 10_000); await flush(256);
        const request = f.fetchIds[0]!;
        expect(f.fetches[0]).toMatchObject({ group: 2n, object: 0n });
        await f.server.acceptFetch(request, { endOfTrack: 1, endLocation: { group: 2n, object: draft === 22 ? 1n : 2n } });
        const stream = await f.server.openFetchStream(request);
        for (const [index, offset] of [0n, 101_000n].entries()) {
          await f.server.sendFetchObject(stream, { groupId: 2n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128,
            extensions: encodeLocHeaders({ captureTimestamp: 1_699_999_990_000_000n + offset,
              videoFrameMarking: { independent: index === 0, startOfFrame: true, endOfFrame: true,
                discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(draft) }),
            payload: Uint8Array.of(0, 0, 0, 2, index === 0 ? 0x65 : 0x41, 0x88) });
        }
        await f.server.closeFetchStream(stream); await flush(512);
        expect(f.errors).toEqual([]);
        expect(f.seeked).toHaveBeenCalledOnce();
        expect(Math.abs(before - facades.at(-1)!.currentTime - 10_000)).toBeLessThanOrEqual(1);
        return;
      }
      expect(f.player.playbackPositionMs).toBe(20_100);
      await send(4n, 0n, 1_700_000_001_000_000n);
      now = 2_000_000; renderer.renderTick(now); f.advance(now);
      expect(draw).toHaveBeenCalledTimes(3);
      expect(f.player.playbackPositionMs).toBe(20_100);
      await f.updateTimeline([[21_000, [4, 0], 0]]);
      expect(f.player.playbackPositionMs).toBe(21_000);
      f.player.pause(); now += 30_000_000; renderer.renderTick(now);
      expect(f.player.playbackPositionMs).toBe(21_000);
    } finally { await f.destroy(); }
  });
});

it('pairs facade stall and unstall on the live bridge after seek(duration)', async () => {
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {});
  let now = 1000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const f = await locSeekFixture(18, false, true, { isLive: true, producingOutput: true, createPlayer: facade });
  const player = facades.at(-1)!;
  const stall = vi.fn(), unstall = vi.fn();
  player.on('stall', stall); player.on('unstall', unstall);
  const frame = (timestamp: bigint) => ({
    payload: Uint8Array.of(0, 0, 0, 2, 0x65, 0x88),
    extensions: encodeLocHeaders({ timestamp, timescale: 1000n, videoFrameMarking: { independent: true,
      startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } },
    { wireProfile: locWireProfileForDraft(18), locVersion: 4 }),
  });
  try {
    player.play(); await player.seek(player.duration!); await flush(512);
    const id = f.fetchIds[0]!;
    await f.server.acceptFetch(id, { endOfTrack: 0, endLocation: { group: 4n, object: 0n } });
    const stream = await f.server.openFetchStream(id);
    await f.server.sendFetchObject(stream, { groupId: 4n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, ...frame(3000n) });
    await f.server.closeFetchStream(stream); await flush(512);
    // Advance the index beyond the seek group so preparation can prove its boundary.
    const entries = [[1000, [3, 0], 0], [3000, [4, 0], 0], [3200, [5, 0], 0], [3300, [5, 1], 0]] as const;
    await f.updateTimeline(entries);
    const next = f.fetchIds[1]!;
    await f.server.acceptFetch(next, { endOfTrack: 0, endLocation: { group: 5n, object: 0n } });
    const page = await f.server.openFetchStream(next);
    await f.server.sendFetchObject(page, { groupId: 5n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, ...frame(3200n) });
    await f.server.closeFetchStream(page); await flush(512);
    expect(f.seeked).toHaveBeenCalledOnce();
    now += 300; f.advance(400_000); await flush(512);
    await f.updateTimeline([...entries, [4100, [6, 0], 0]]);
    const subs = f.requests.filter(r => r.name === 'video');
    expect(subs).toHaveLength(2);
    const head = { group: 6n, object: 0n }; f.publishHead('video', head);
    await f.server.acceptSubscribe(subs[1]!.id, 401n, { parameters: new Map([[MessageParam.LARGEST_OBJECT, [head]]]) }); await flush(512);
    const join = f.joins.at(-1)!;
    await f.server.acceptFetch(join.id, { endOfTrack: 0, endLocation: f.server.resolveJoiningFetch(join.id).endLocation });
    const prefix = await f.server.openFetchStream(join.id);
    await f.server.sendFetchObject(prefix, { groupId: 6n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, ...frame(4100n) });
    await f.server.closeFetchStream(prefix); await flush(512);
    now += 800; f.advance(1_200_000); await flush(512);
    expect(f.outputs[0]!.draw).toHaveBeenCalledTimes(2);
    now += 700; f.advance(1_900_000);
    expect(stall).toHaveBeenCalledExactlyOnceWith({ durationMs: 700 });
    const live = await f.server.openSubgroup(401n, 7n, 0n, { publisherPriority: 128, hasExtensions: true, endOfGroup: true });
    const { payload, extensions } = frame(5000n);
    await f.server.sendObject(live, 0n, payload, extensions); await f.server.closeSubgroup(live); await flush(512);
    now += 200; f.advance(2_100_000);
    expect(f.outputs[0]!.draw).toHaveBeenCalledTimes(3);
    expect(unstall).toHaveBeenCalledExactlyOnceWith({ durationMs: 900 });
    expect(f.player.stats).toMatchObject({ stallCount: 1, totalStallDurationMs: 900 });
  } finally { clock.mockRestore(); await f.destroy(); }
});

it('jumps and resumes video-only CMAF at live with the facade\'s WebCodecs factories', async () => {
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {});
  const f = await mseFixture(18, true, locations, { receiptClock: true, startPaused: false, createPlayer: facade });
  const seekToLiveEdge = vi.fn(() => true), setLiveResumePending = vi.fn();
  Object.assign(f.source, { seekToLiveEdge, setLiveResumePending }); f.source.onFirstFrame?.();
  try {
    expect(f.player.jumpToLive()).toBe(true); expect(seekToLiveEdge).toHaveBeenCalledOnce();
    f.player.pause(); f.player.play();
    expect(setLiveResumePending).toHaveBeenCalledExactlyOnceWith(true); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});
