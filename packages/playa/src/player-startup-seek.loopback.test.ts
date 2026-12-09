import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeLocHeaders, locWireProfileForDraft } from '../../loc/src/index.js';
import { locSeekFixture } from '../../player/test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player } from './player.js';

let now = 1000;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  now = 1000; vi.spyOn(performance, 'now').mockImplementation(() => now); vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('document', { hidden: true, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {}); vi.stubGlobal('MediaSource', class {});
});
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function fixture(draft: 18 | 22, audio = false, extended = false, hiddenFields = false) {
  let facade!: Player;
  const f = await locSeekFixture(draft, audio, true, { producingOutput: true, isLive: true, alternative: true, catalogVersion: '1',
    ...(extended ? { timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] as const } : {}),
    createPlayer: config => {
      if (hiddenFields) {
        const factory = config.createFrameOutput!;
        config = { ...config, createFrameOutput: context => {
          const output = factory(context), fields = Object.getOwnPropertyDescriptors(output);
          for (const field of Object.values(fields)) field.enumerable = false;
          return Object.create(Object.getPrototypeOf(output), fields) as typeof output;
        } };
      }
      facade = new Player(null, { url: config.url, namespace: 'live/show', audioActivation: 'gesture',
        canvas: {} as HTMLCanvasElement, video: { currentTime: 0 } as HTMLVideoElement, moqtPlayerConfig: config });
      // Package declarations and source fixtures name the same runtime class separately.
      return facade.diagnosticSource as unknown as import('../../player/src/player.js').MoqtPlayer;
    } });
  facade.play(); cleanups.push(async () => { await facade.destroy(); await f.destroy(); });
  return { ...f, facade };
}

async function sendPreparedGroup(f: Awaited<ReturnType<typeof fixture>>, requestIndex: number, targetPoint: bigint, futurePoint?: bigint) {
  const id = f.fetchIds[requestIndex]!;
  const points = futurePoint === undefined ? [1000n, targetPoint] : [1000n, targetPoint, futurePoint];
  await f.server.acceptFetch(id, { endOfTrack: 1, endLocation: { group: 3n, object: BigInt(points.length - (f.draft === 22 ? 1 : 0)) } });
  const stream = await f.server.openFetchStream(id);
  for (const [index, timestamp] of points.entries()) {
    const extensions = encodeLocHeaders({ timestamp, timescale: 1000n,
      videoFrameMarking: { independent: index === 0, startOfFrame: true, endOfFrame: true,
        discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(f.draft), locVersion: 4 });
    await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128,
      extensions, payload: Uint8Array.of(0, 0, 0, 2, index === 0 ? 0x65 : 0x41, 0x88) });
  }
  await f.server.closeFetchStream(stream); await flush(512);
}


async function sendPreparedAvGroup(f: Awaited<ReturnType<typeof fixture>>, index: number, epoch: bigint) {
  const id = f.fetchIds[index]!, name = f.fetches[index]!.name;
  await f.server.acceptFetch(id, { endOfTrack: 1, endLocation: { group: 3n, object: f.draft === 22 ? 2n : 3n } });
  const stream = await f.server.openFetchStream(id);
  for (const [i, offset] of [0n, 1_100_000n, 1_300_000n].entries()) {
    await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(i), publisherPriority: 128,
      extensions: encodeLocHeaders({ captureTimestamp: epoch + offset,
        ...(name === 'video' ? { videoFrameMarking: { independent: i === 0, startOfFrame: true, endOfFrame: true,
          discardable: false, baseLayerSync: false, temporalId: 0 } } : {}) }, { wireProfile: locWireProfileForDraft(f.draft), locVersion: 1 }),
      payload: name === 'video' ? Uint8Array.of(0, 0, 0, 2, i === 0 ? 0x65 : 0x41, 0x88) : Uint8Array.of(0xf8, 0xff, 0xfe) });
  }
  await f.server.closeFetchStream(stream); await flush(512);
}

it.each([18, 22] as const)('control: paused preview, replacement and cancellation keep seek precedence on draft %i', async draft => {
  const f = await fixture(draft); f.facade.pause();
  await f.facade.seek(2000); await flush(128);
  expect(f.facade.currentTime).toBe(2000);
  await sendPreparedGroup(f, 0, 2100n);
  expect(f.outputs[0]!.draw).toHaveBeenCalledOnce(); expect(f.facade.currentTime).toBe(2100);
  now += 1000; expect(f.facade.currentTime).toBe(2100);
  await f.facade.seek(2200); await flush(128); expect(f.facade.currentTime).toBe(2200);
  await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'unavailable'); await flush(512);
  expect(f.player.playbackPositionMs).toBe(2100); expect(f.facade.currentTime).toBe(2100);
});

it('holds the last reported value when a newer seek fails while the previous audio owner has no sample', async () => {
  const f = await fixture(18, true);
  await f.facade.seek(2000); await flush(128);
  await sendPreparedAvGroup(f, 0, 1_000_000n); await sendPreparedAvGroup(f, 1, 1_000_000n);
  const audio = f.audioOutputs[0]!, timing = vi.mocked(audio.output.schedule).mock.calls[0]![3]!;
  audio.head.value = { epoch: timing.context.epoch, sourceTimestampUs: timing.context.sourceTimestampUs, sourceOffsetUs: 20_000 };
  expect(f.facade.currentTime).toBe(2120);
  await f.facade.seek(2200); await flush(128); expect(f.facade.currentTime).toBe(2200);
  audio.head.value = null;
  await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'unavailable'); await flush(512);
  expect(f.player.playbackPositionMs).toBeNull();
  expect(f.player.state).toBe('playing');
  now += 5000; expect(f.facade.currentTime).toBe(2200);
  expect(f.player.hasApplicableMediaTimeline).toBe(true);
});

async function landFrame(f: Awaited<ReturnType<typeof locSeekFixture>>, index: number) {
  const draft = f.draft;
        await f.server.acceptFetch(f.fetchIds[index]!, { endOfTrack: 0,
          endLocation: draft === 22 ? { group: 4n, object: 0n } : { group: 4n, object: 1n } });
        const stream = await f.server.openFetchStream(f.fetchIds[index]!);
        for (const [sample, timestamp] of [1000n, 2100n, 3000n].entries()) {
          await f.server.sendFetchObject(stream, { groupId: sample === 2 ? 4n : 3n, subgroupId: 0n,
            objectId: sample === 2 ? 0n : BigInt(sample), publisherPriority: 128,
            extensions: encodeLocHeaders({ timestamp, timescale: 1000n,
              videoFrameMarking: { independent: sample !== 1, startOfFrame: true, endOfFrame: true,
                discardable: false, baseLayerSync: false, temporalId: 0 } },
              { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }),
            payload: Uint8Array.of(0, 0, 0, 2, sample !== 1 ? 0x65 : 0x41, 0x88) });
        }
        await f.server.closeFetchStream(stream); await flush(512);
}


it('control: an admitted historical target wins while a one-shot live return is waiting', async () => {
  const f = await fixture(18, false, true);
  await f.facade.seek(2000); await flush(128); await landFrame(f, 0);
  expect(f.fetchIds).toHaveLength(2); expect(f.facade.currentTime).toBe(2100);
  await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'unavailable'); await flush(512);
  expect(f.requests.filter(request => request.name === 'video')).toHaveLength(2);
  expect(f.player.playbackPositionMs).toBe(2100);
  now += 1000; expect(f.facade.currentTime).toBe(2100);
});


it('control: held position wins through paused quality preparation and output adoption', async () => {
  const f = await fixture(18); f.facade.pause();
  await f.facade.seek(2000); await flush(128); await sendPreparedGroup(f, 0, 2100n);
  expect(f.facade.currentTime).toBe(2100);
  const changing = f.player.selectVideoTrack('alternate-video', 'manual'); void changing.catch(() => {});
  await flush(256); expect(f.facade.currentTime).toBe(2100);
  await sendPreparedGroup(f, 1, 2100n); await changing;
  expect(f.outputs).toHaveLength(2); expect(f.outputs[1]!.draw).toHaveBeenCalledOnce();
  now += 1000; expect(f.player.playbackPositionMs).toBe(2100); expect(f.facade.currentTime).toBe(2100);
});

it('control: a live jump cannot replace a seek-owned frame position', async () => {
  const f = await fixture(18);
  await f.facade.seek(2000); await flush(128); await sendPreparedGroup(f, 0, 2100n);
  expect(f.player.playbackPositionMs).toBe(2100);
  expect(f.facade.jumpToLive()).toBe(false);
  now += 1000; expect(f.facade.currentTime).toBe(2100);
});


it('adopts a prepared output whose adapters are non-enumerable data properties', async () => {
  const f = await fixture(18, false, false, true); f.facade.pause();
  await f.facade.seek(2000); await flush(128); await sendPreparedGroup(f, 0, 2100n);
  expect(f.outputs[0]!.draw).toHaveBeenCalledOnce();
  expect(f.player.playbackPositionMs).toBe(2100); expect(f.facade.currentTime).toBe(2100);
});
