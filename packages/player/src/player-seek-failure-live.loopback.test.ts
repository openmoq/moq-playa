import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MessageParam, createControlCodec, decodeFillParameters, decodeSubscriptionFilter, varint } from '@openmoq/transport';
import { LocmafFrameReader, serializeLocmafObject } from '@openmoq/locmaf';
import { buildChunk, videoInit, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MseSeekPlayback } from './mse-seek-playback.js';
import { LocSeekPlayback } from './loc-seek-playback.js';
import { MoqtConnection } from '@openmoq/webtransport';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { fixture, landHistory, locations, acknowledgeLive, mdat, expectedPayloads, init, soundPayloads, payloads } from '../test-support/seek-live-mse.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function reconnect(draft: 18 | 22) {
  const candidate = new MoqtConnection(draft);
  vi.spyOn(candidate, 'connect').mockImplementation(() => new Promise(() => {}));
  return candidate;
}

async function actionOutcome(f: Pick<Awaited<ReturnType<typeof fixture>>, 'player' | 'server' | 'client'>,
  action: 'selection' | 'migration' | 'goaway', draft: 18 | 22) {
  if (action === 'goaway') {
    const notice = vi.fn(); f.player.on('session_goaway', notice);
    await f.server.sendGoaway({ newSessionUri: '', requestId: 100n, timeout: 0n }); await flush(512);
    return { notices: notice.mock.calls.length, state: f.client.session.state };
  }
  const candidate = new MoqtConnection(draft);
  const connect = vi.spyOn(candidate, 'connect').mockImplementation(() => new Promise(() => {}));
  let outcome = 'pending';
  const pending = action === 'migration' ? f.player.migrate(candidate)
    : f.player.selectMedia({ videoTrack: { name: 'video', namespaceFields: ['live', 'show'] } });
  void pending.then(() => { outcome = 'done'; }, error => { outcome = error.message; });
  await flush(512);
  return { outcome, connects: connect.mock.calls.length };
}

async function endCatalog(f: { server: Awaited<ReturnType<typeof fixture>>['server'] }, media: boolean) {
  const stream = await f.server.openSubgroup(100n, 1n, 0n);
  const track = media
    ? { name: 'video', packaging: 'locmaf', locmafVersion: '0.3', role: 'video', isLive: false,
        codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000, initRef: 'video-init' }
    : { name: 'video', packaging: 'loc', role: 'video', isLive: false, renderGroup: 1,
        codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000 };
  await f.server.sendObject(stream, 0n, new TextEncoder().encode(JSON.stringify({ version: media ? '1' : 1,
    ...(media ? { initDataList: [{ id: 'video-init', type: 'inline', data: Buffer.from(init).toString('base64') }] } : {}),
    tracks: [track, { name: 'timeline', packaging: 'mediatimeline', isLive: false, mimeType: 'application/json', depends: ['video'] }] })));
  await f.server.closeSubgroup(stream); await flush(512);
}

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

for (const draft of [18, 22] as const) {
  for (const refusal of [true, false]) {
    for (const action of ['live', 'fatal', 'pause', 'seek', 'destroy', 'newer', 'newer-fails', 'newer-lands', 'empty', 'deadline', 'partial', 'observer', 'unsupported', 'position-timeout', 'position-ended', 'nonlive', 'ended', 'selection', 'migration', 'goaway'] as const) {
    if (action !== 'unsupported' && action !== 'position-timeout' && action !== 'position-ended') it(`draft ${draft} resumes frame output at live after a landed page ${refusal ? 'refusal' : 'timeout'} (${action})`, async () => {
      vi.useFakeTimers();
      const recovered = vi.fn();
      const returning = action === 'live' && refusal;
      let now = 1000;
      if (returning) vi.spyOn(performance, 'now').mockImplementation(() => now);
      let releaseLate!: () => void, holdLate = false;
      const late = new Promise<void>(resolve => { releaseLate = resolve; });
      const transform = async <T>(object: T): Promise<T> => { if (holdLate) await late; return object; };
      const f = await locSeekFixture(draft, false, true, { isLive: true, producingOutput: true, connectionTimeoutMs: 100, reconnect: () => reconnect(draft), objectTransform: transform,
        timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
      const errors = vi.fn(); f.player.on('error', errors);
      try {
        await f.player.seek(2000); await flush(256);
        if (returning) f.player.on('stall_recovered', recovered);
        await landFrame(f, 0);
        if (returning) {
          now += 700;
          f.outputs[0]!.renderer.renderTick?.(100_000);
          expect(f.player.stats.stallCount).toBe(1);
        }
        expect(f.seeked).toHaveBeenCalledOnce(); expect(f.fetchIds).toHaveLength(2);
        const continuity = vi.spyOn(f.outputs[0]!.renderer, 'breakVideoContinuity');
        if (action.startsWith('newer')) { await vi.advanceTimersByTimeAsync(50); await f.player.seek(2000); await flush(512); }
        if (action === 'nonlive') await endCatalog(f, false);
        if (action === 'partial') {
          const partial = await f.server.openFetchStream(f.fetchIds[1]!);
          await f.server.sendFetchObject(partial, { groupId: 4n, subgroupId: 0n, objectId: 1n,
            publisherPriority: 128, payload: Uint8Array.of(0) }); await flush(512);
        }
        if (action === 'observer') f.player.on('error', () => f.player.pause());
        if (refusal) await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'history unavailable').catch(error => {
          // A partial stream can close the request before its refusal is written.
          if (action !== 'partial') throw error;
        });
        else await vi.advanceTimersByTimeAsync(action.startsWith('newer') ? 50 : 100);
        await flush(512);
        expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
        expect(errors.mock.calls[0]![0].error.cause.message).toMatch(refusal ? action === 'partial' ? /history unavailable|reset/ : /history unavailable/ : /timed out/);
        expect(f.player.stats).toMatchObject({ seeksStarted: action.startsWith('newer') ? 2 : 1, seeksLanded: 1, seeksFailed: 1 });
        if (action === 'observer') { expect(f.player.state).toBe('paused'); return; }
        expect(f.player.state).toBe('playing');
        if (action.startsWith('newer')) {
          expect(f.requests.filter(request => request.name === 'video')).toHaveLength(1);
          expect(f.client.session.getFetch(f.fetchIds[2]!)).toBeDefined();
          expect(f.player.playbackPositionMs).toBe(2000);
          if (action === 'newer-lands') {
            await landFrame(f, 2); expect(f.seeked).toHaveBeenCalledTimes(2);
            expect(f.player.stats).toMatchObject({ seeksLanded: 2, seeksFailed: 1 });
          } else if (action === 'newer-fails') {
            await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'new seek unavailable'); await flush(512);
            f.player.tick(); await flush(512);
            expect(errors).toHaveBeenCalledTimes(2);
            expect(f.requests.filter(request => request.name === 'video')).toHaveLength(2);
          }
          return;
        }
        if (action === 'nonlive') {
          expect(f.requests.filter(request => request.name === 'video')).toHaveLength(1);
          expect(f.outputs[0]!.draw).toHaveBeenCalledOnce(); return;
        }
        expect(f.requests.filter(request => request.name === 'video')).toHaveLength(2);
        const sub = f.requests.filter(request => request.name === 'video').at(-1)!;
        if (action === 'selection' || action === 'migration' || action === 'goaway') {
          const control = await locSeekFixture(draft, false, true, { isLive: true, producingOutput: true, connectionTimeoutMs: 100, reconnect: () => reconnect(draft),
            timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [3100, [4, 1], 0]] });
          try {
            await control.player.seek(2000); await flush(512); await landFrame(control, 0);
            expect(control.requests.filter(request => request.name === 'video')).toHaveLength(2);
            const ordinary = await actionOutcome(control, action, draft);
            expect(await actionOutcome(f, action, draft)).toEqual(ordinary);
          } finally { await control.destroy(); }
          return;
        }
        if (action === 'fatal' || action === 'deadline') {
          if (action === 'fatal') await f.server.rejectSubscribe(sub.id, 3n, 'live unavailable');
          else await vi.advanceTimersByTimeAsync(100);
          await flush(512);
          expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'fatal']);
          expect(f.player.state).toBe('error');
          await vi.advanceTimersByTimeAsync(200); expect(errors).toHaveBeenCalledTimes(2);
          return;
        }
        if (action === 'empty') {
          await f.server.acceptSubscribe(sub.id, 202n); await flush(512);
          await vi.advanceTimersByTimeAsync(200);
          expect(f.player.state).toBe('playing'); expect(errors).toHaveBeenCalledOnce(); return;
        }
        holdLate = action === 'destroy';
        if (action === 'seek') { await f.player.seek(2000); await flush(512); }
        if (action === 'pause') {
          const draws = f.outputs[0]!.draw.mock.calls.length;
          f.player.pause(); await vi.advanceTimersByTimeAsync(200); await flush(512);
          expect(f.player.state).toBe('paused'); expect(f.outputs[0]!.draw).toHaveBeenCalledTimes(draws);
          expect(errors).toHaveBeenCalledOnce(); return;
        }
        if (action === 'seek') {
          await f.server.rejectSubscribe(sub.id, 3n, 'live unavailable'); await flush(512);
          expect(errors).toHaveBeenCalledOnce(); expect(f.client.session.getFetch(f.fetchIds[2]!)).toBeDefined();
          expect(f.player.playbackPositionMs).toBe(2000); return;
        }
        f.publishHead('video', { group: 6n, object: 2n });
        await f.server.acceptSubscribe(sub.id, 202n, { parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: 6n, object: 2n }]]]) }); await flush(512);
        let prefix: bigint;
        if (draft === 22) {
          const message = f.wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === sub.id)!;
          if (message.type !== 'SUBSCRIBE') throw new Error('Missing subscription');
          const filter = message.parameters.get(MessageParam.SUBSCRIPTION_FILTER)![0] as Uint8Array;
          const fill = message.parameters.get(0x23n)![0] as Uint8Array;
          expect(decodeSubscriptionFilter(filter, draft)).toEqual({ type: 'LargestObject' });
          expect(decodeFillParameters(fill)).toMatchObject({ filter: { type: 'RelativeStart', groups: 1n }, groupOrder: 'ascending' });
          prefix = await f.server.openFillStream(sub.id);
        }
        else {
          const join = f.joins.at(-1)!;
          expect(join.message).toMatchObject({ type: 'FETCH', fetch: { fetchType: 3, joiningRequestId: sub.id, joiningStart: 6n } });
          await f.server.acceptFetch(join.id, { endOfTrack: action === 'ended' ? 1 : 0, endLocation: f.server.resolveJoiningFetch(join.id).endLocation });
          prefix = await f.server.openFetchStream(join.id);
        }
        for (const objectId of [0n, 1n, 2n]) {
          await f.server.sendFetchObject(prefix, { groupId: 6n, subgroupId: 0n, objectId, publisherPriority: 128,
            extensions: encodeLocHeaders({ timestamp: 9000n + objectId * 100n, timescale: 1000n,
              videoFrameMarking: { independent: objectId === 0n, startOfFrame: true, endOfFrame: true,
                discardable: false, baseLayerSync: false, temporalId: 0 } },
              { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }),
            payload: Uint8Array.of(0, 0, 0, 2, objectId === 0n ? 0x65 : 0x41, 0x88) });
        }
        await f.server.closeFetchStream(prefix);
        if (action === 'ended' && draft === 22) await f.server.publishDone(sub.id, varint(2n), 'ended');
        await flush(512);
        if (action === 'destroy') {
          const draws = f.outputs[0]!.draw.mock.calls.length; await f.player.destroy(); releaseLate(); await flush(512);
          expect(f.outputs[0]!.draw).toHaveBeenCalledTimes(draws); expect(errors).toHaveBeenCalledOnce(); return;
        }
        if (returning) {
          expect(f.player.stats.totalStallDurationMs).toBe(0);
          expect(recovered).not.toHaveBeenCalled();
          now += 200;
        }
        f.advance(200_000); await flush(512);
        if (returning) {
          expect(recovered).toHaveBeenCalledExactlyOnceWith({ type: 'stall_recovered', durationMs: 900 });
          expect(f.player.stats.totalStallDurationMs).toBe(900);
        }
        expect(errors).toHaveBeenCalledOnce();
        if (action === 'ended') { expect(f.player.state).toBe('playing'); return; }
        expect(f.outputs[0]!.draw.mock.calls.length).toBeGreaterThan(1);
        expect(f.player.playbackPositionMs).toBeGreaterThanOrEqual(9000);
        if (action === 'live') {
          expect(continuity).not.toHaveBeenCalled();
          await f.player.seek(2000); await flush(512);
          await f.server.rejectFetch(f.fetchIds.at(-1)!, 3n, 'new seek unavailable'); await flush(512);
          expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'degraded']);
          expect(f.client.session.getSubscription(sub.id)).toBeDefined(); expect(f.player.state).toBe('playing');
        }
      } finally { releaseLate(); await f.destroy(); }
    });

    if (refusal || !['unsupported', 'nonlive', 'newer', 'newer-lands'].includes(action)) it(`draft ${draft} resumes media output at live after a landed page ${refusal ? 'refusal' : 'timeout'} (${action})`, async () => {
      vi.useFakeTimers();
      let releaseLate!: () => void, holdLate = false;
      const late = new Promise<void>(resolve => { releaseLate = resolve; });
      const transform = async <T>(object: T): Promise<T> => { if (holdLate) await late; return object; };
      const f = await fixture(draft, true, locations, { connectionTimeoutMs: 100, reconnect: () => reconnect(draft), startPaused: false, playerConfig: { objectTransform: transform } });
      const errors = vi.fn(); f.player.on('error', errors);
      const continuity = vi.fn(); f.source.breakVideoContinuity = continuity;
      if (action !== 'unsupported') f.source.seekToLiveEdge = vi.fn(() => false);
      try {
        await landHistory(f); continuity.mockClear();
        await f.updateIndex([...locations, [12000, [4, 0], 0]]); await flush(512);
        expect(f.fetches).toHaveLength(2);
        const before = f.subscriptions.filter(request => request.name === 'video').length;
        if (action.startsWith('newer')) { await vi.advanceTimersByTimeAsync(50); await f.player.seek(6000); await flush(512); }
        if (action === 'nonlive') await endCatalog(f, true);
        if (action === 'partial') { const partial = await f.begin(1); await f.object(partial, 2); await flush(512); }
        if (action === 'observer') f.player.on('error', () => f.player.pause());
        if (refusal) await f.server.rejectFetch(f.fetches[1]!.id, 3n, 'history unavailable').catch(error => {
          // A partial stream can close the request before its refusal is written.
          if (action !== 'partial') throw error;
        });
        else await vi.advanceTimersByTimeAsync(action.startsWith('newer') ? 50 : 100);
        await flush(512);
        expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
        expect(errors.mock.calls[0]![0].error.cause.message).toMatch(refusal ? action === 'partial' ? /history unavailable|reset/ : /history unavailable/ : /timed out/);
        expect(f.player.stats).toMatchObject({ seeksStarted: action.startsWith('newer') ? 2 : 1, seeksLanded: 1, seeksFailed: 1 });
        if (action === 'observer') { expect(f.player.state).toBe('paused'); expect(f.subscriptions.filter(request => request.name === 'video')).toHaveLength(before + 1); return; }
        expect(f.player.state).toBe('playing');
        if (action.startsWith('newer')) {
          expect(f.subscriptions.filter(request => request.name === 'video')).toHaveLength(before);
          expect(f.client.session.getFetch(f.fetches[2]!.id)).toBeDefined();
          expect(f.player.playbackPositionMs).toBe(6000);
          if (action === 'newer-lands') {
            const next = await f.open(2, 2n, 0);
            await f.object(next, 0); await f.object(next, 1); await f.close(next); await flush(512);
            f.complete(2); await flush(512); f.complete(3); await flush(512); f.land(6.125); await flush(512);
            expect(f.seeked).toHaveBeenCalledTimes(2);
            expect(f.player.stats).toMatchObject({ seeksLanded: 2, seeksFailed: 1 });
          } else if (action === 'newer-fails') {
            await f.server.rejectFetch(f.fetches[2]!.id, 3n, 'new seek unavailable'); await flush(512);
            f.player.tick(); await flush(512);
            expect(errors).toHaveBeenCalledTimes(2);
            expect(f.subscriptions.filter(request => request.name === 'video')).toHaveLength(before + 1);
          }
          return;
        }
        if (action === 'unsupported' || action === 'nonlive') {
          expect(f.subscriptions.filter(request => request.name === 'video')).toHaveLength(before);
          expect(f.resources[0]!.current).toBe(true); return;
        }
        expect(f.subscriptions.filter(request => request.name === 'video')).toHaveLength(before + 1);
        const jump = vi.fn(() => { if (f.player.state === 'paused' || (action === 'position-timeout' || action === 'position-ended')) return false; f.advance(8.125); return true; });
        f.source.seekToLiveEdge = jump;
        const sub = f.subscriptions.filter(request => request.name === 'video').at(-1)!;
        if (action === 'selection' || action === 'migration' || action === 'goaway') {
          const control = await fixture(draft, true, locations, { connectionTimeoutMs: 100, reconnect: () => reconnect(draft), startPaused: false });
          try {
            await landHistory(control);
            expect(control.subscriptions.filter(request => request.name === 'video')).toHaveLength(2);
            const ordinary = await actionOutcome(control, action, draft);
            expect(await actionOutcome(f, action, draft)).toEqual(ordinary);
          } finally { await control.destroy(); }
          return;
        }
        if (action === 'fatal' || action === 'deadline') {
          if (action === 'fatal') await f.server.rejectSubscribe(sub.id, 3n, 'live unavailable');
          else await vi.advanceTimersByTimeAsync(100);
          await flush(512);
          expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'fatal']);
          expect(f.player.state).toBe('error');
          await vi.advanceTimersByTimeAsync(200); expect(errors).toHaveBeenCalledTimes(2); return;
        }
        if (action === 'empty') {
          await f.server.acceptSubscribe(sub.id, 202n); await flush(512);
          await vi.advanceTimersByTimeAsync(200);
          expect(f.player.state).toBe('playing'); expect(errors).toHaveBeenCalledOnce(); return;
        }
        holdLate = action === 'destroy';
        if (action === 'seek') {
          await f.player.seek(6000); await flush(512);
          await f.server.rejectSubscribe(sub.id, 3n, 'live unavailable'); await flush(512);
          expect(errors).toHaveBeenCalledOnce(); expect(f.client.session.getFetch(f.fetches[2]!.id)).toBeDefined();
          expect(f.player.playbackPositionMs).toBe(6000); return;
        }
        if (action === 'pause' || action === 'ended') f.player.pause();
        await acknowledgeLive(f, sub);
        let prefix: bigint;
        if (draft === 22) {
          const message = f.wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === sub.id)!;
          if (message.type !== 'SUBSCRIBE') throw new Error('Missing subscription');
          const filter = message.parameters.get(MessageParam.SUBSCRIPTION_FILTER)![0] as Uint8Array;
          const fill = message.parameters.get(0x23n)![0] as Uint8Array;
          expect(decodeSubscriptionFilter(filter, draft)).toEqual({ type: 'LargestObject' });
          expect(decodeFillParameters(fill)).toMatchObject({ filter: { type: 'RelativeStart', groups: 1n }, groupOrder: 'ascending' });
          prefix = await f.server.openFillStream(sub.id);
        }
        else {
          const join = f.joins.at(-1)!;
          expect(join.message).toMatchObject({ type: 'FETCH', fetch: { fetchType: 3, joiningRequestId: sub.id, joiningStart: 3n } });
          await f.server.acceptFetch(join.id, { endOfTrack: action === 'ended' ? 1 : 0, endLocation: f.server.resolveJoiningFetch(join.id).endLocation });
          prefix = await f.server.openFetchStream(join.id);
        }
        await f.object(prefix, 0); await f.object(prefix, 1); await f.object(prefix, 2);
        await f.close(prefix);
        if (action === 'ended' && draft === 22) await f.server.publishDone(sub.id, varint(2n), 'ended');
        await flush(512);
        if (action === 'destroy') {
          await f.player.destroy(); releaseLate(); await flush(512);
          expect(f.nativeBytes).toHaveLength(2); expect(f.submissions).toHaveLength(2); expect(errors).toHaveBeenCalledOnce(); return;
        }
        for (let i = 2; i < f.submissions.length; i++) { f.complete(i); await flush(512); }
        expect(errors).toHaveBeenCalledOnce();
        expect(f.nativeBytes.map(mdat)).toContainEqual(expectedPayloads[2]);
        f.player.tick(); await flush(512);
        if (action === 'ended') { f.player.play(); f.player.tick(); await flush(512); expect(jump).not.toHaveBeenCalled(); expect(f.player.state).toBe('playing'); return; }
        if (action === 'pause') {
          expect(jump).not.toHaveBeenCalled();
          expect(f.player.state).toBe('paused'); expect(f.player.playbackPositionMs).toBe(5125);
          f.player.play(); f.player.tick(); await flush(512);
        }
        if (action === 'position-ended') {
          await f.server.publishDone(sub.id, varint(2n), 'ended'); await flush(512);
          await vi.advanceTimersByTimeAsync(100); f.player.tick(); await flush(512);
          expect(errors).toHaveBeenCalledOnce(); expect(f.player.state).toBe('playing');
          expect(f.player.playbackPositionMs).toBe(5125); return;
        }
        if (action === 'position-timeout') {
          await vi.advanceTimersByTimeAsync(100); f.player.tick(); await flush(512);
          expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'fatal']);
          expect(f.player.state).toBe('error'); return;
        }
        expect(jump).toHaveBeenCalledOnce();
        expect(f.player.playbackPositionMs).toBe(8125);
        if (action === 'live') {
          expect(continuity).not.toHaveBeenCalled();
          await f.player.seek(6000); await flush(512);
          await f.server.rejectFetch(f.fetches.at(-1)!.id, 3n, 'new seek unavailable'); await flush(512);
          expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'degraded']);
          expect(f.client.session.getSubscription(sub.id)).toBeDefined(); expect(f.player.state).toBe('playing');
        }
      } finally { releaseLate(); await f.destroy(); }
    });
  }
}

}

for (const draft of [18, 22] as const) for (const refusal of [true, false]) {
  it(`draft ${draft} abandons both frame roles once after ${refusal ? 'refusal' : 'timeout'}`, async () => {
    vi.useFakeTimers();
    const f = await locSeekFixture(draft, true, true, { isLive: true, producingOutput: true, connectionTimeoutMs: 100,
      timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
    const errors = vi.fn(); f.player.on('error', errors);
    try {
      await f.player.seek(2000); await flush(512); await landFrame(f, 0);
      await f.server.acceptFetch(f.fetchIds[1]!, { endOfTrack: 0,
        endLocation: { group: 4n, object: draft === 22 ? 0n : 1n } });
      const audio = await f.server.openFetchStream(f.fetchIds[1]!);
      for (const [i, timestamp] of [1000n, 2100n, 3000n].entries()) {
        await f.server.sendFetchObject(audio, { groupId: i === 2 ? 4n : 3n, subgroupId: 0n,
          objectId: i === 2 ? 0n : BigInt(i), publisherPriority: 128, payload: Uint8Array.of(0xf8, 0xff, 0xfe),
          extensions: encodeLocHeaders({ timestamp, timescale: 1000n }, { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }) });
      }
      await f.server.closeFetchStream(audio); await flush(512);
      expect(f.seeked).toHaveBeenCalledOnce(); expect(f.fetchIds).toHaveLength(4);
      if (refusal) await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'history unavailable');
      else await vi.advanceTimersByTimeAsync(100);
      await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
      expect(f.player.stats).toMatchObject({ seeksStarted: 1, seeksLanded: 1, seeksFailed: 1 });
      for (const name of ['video', 'audio']) expect(f.requests.filter(request => request.name === name)).toHaveLength(2);
      expect(f.client.session.getFetch(f.fetchIds[3]!)).toBeUndefined();
    } finally { await f.destroy(); }
  });

  it(`draft ${draft} abandons both media roles once after ${refusal ? 'refusal' : 'timeout'}`, async () => {
    vi.useFakeTimers();
    const f = await fixture(draft, true, locations, { audio: true, connectionTimeoutMs: 100, startPaused: false });
    const errors = vi.fn(); f.player.on('error', errors); f.source.seekToLiveEdge = () => true;
    try {
      await f.player.seek(5000); await flush(512); expect(f.fetches).toHaveLength(2);
      for (const index of [0, 1]) {
        const stream = await f.open(index, 2n, 0);
        for (const objectId of [0, 1]) await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n,
          objectId: BigInt(objectId), publisherPriority: 128,
          payload: (f.fetches[index]!.name === 'audio' ? soundPayloads : payloads)[objectId]! });
        await f.close(stream); await flush(512);
      }
      for (let index = 0; index < f.submissions.length; index++) { f.complete(index); await flush(512); }
      f.land(); await flush(512); expect(f.seeked).toHaveBeenCalledOnce();
      await f.updateIndex([...locations, [12000, [4, 0], 0]]); await flush(512);
      expect(f.fetches).toHaveLength(4);
      const before = f.subscriptions.filter(request => request.name === 'video' || request.name === 'audio').length;
      if (refusal) await f.server.rejectFetch(f.fetches[2]!.id, 3n, 'history unavailable');
      else await vi.advanceTimersByTimeAsync(100);
      await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
      expect(f.player.stats).toMatchObject({ seeksStarted: 1, seeksLanded: 1, seeksFailed: 1 });
      expect(f.subscriptions.slice(-2).map(request => request.name).sort()).toEqual(['audio', 'video']);
      expect(f.subscriptions.filter(request => request.name === 'video' || request.name === 'audio')).toHaveLength(before + 2);
      expect(f.client.session.getFetch(f.fetches[3]!.id)).toBeUndefined();
    } finally { await f.destroy(); }
  });
}

for (const draft of [18, 22] as const) for (const media of [false, true]) {
  for (const action of ['hook', 'return-newer-fails', 'return-newer-lands', 'cleanup', 'reset', 'reset-newer'] as const) {
    it(`${action === 'return-newer-lands' ? 'control: ' : ''}draft ${draft} ${media ? 'media' : 'frame'} settles return ownership (${action})`, async () => {
      vi.useFakeTimers();
      const f = media ? await fixture(draft, true, locations, { startPaused: false, connectionTimeoutMs: 100 })
        : await locSeekFixture(draft, false, true, { isLive: true, producingOutput: true, connectionTimeoutMs: 100,
          timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
      const errors = vi.fn(); f.player.on('error', errors);
      // Read the private owner only to verify fatal cleanup, not to drive playback.
      type Owner = { playback: LocSeekPlayback | MseSeekPlayback; retired: boolean; bridges: Set<{ cancel(): void }>; retrievals: Map<string, unknown> };
      const state = f.player as unknown as { activeLocSeek: Owner | null; activeMseSeek: Owner | null };
      try {
        if ('source' in f) {
          f.source.seekToLiveEdge = vi.fn(() => false);
          await landHistory(f); await f.updateIndex([...locations, [12000, [4, 0], 0]]); await flush(512);
        } else { await f.player.seek(2000); await flush(256); await landFrame(f, 0); }
        const owner = (media ? state.activeMseSeek : state.activeLocSeek)!;
        const fetchId = (index: number) => 'source' in f ? f.fetches[index]!.id : f.fetchIds[index]!;
        if (action === 'hook') f.player.hooks.beforeSubscribe.add(() => null);
        if (action.startsWith('reset')) vi.spyOn(owner.playback, 'restartInput').mockImplementationOnce(() => {
          if (action === 'reset-newer') void f.player.seek(media ? 6000 : 2000);
          throw new Error('Input restart failed');
        });
        await f.server.rejectFetch(fetchId(1), 3n, 'history unavailable'); await flush(512);
        if (action.startsWith('reset')) {
          if (action === 'reset-newer') {
            await f.server.rejectFetch(fetchId(2), 3n, 'newer unavailable'); await flush(512); f.player.tick();
          }
        } else if (action !== 'hook') {
          const subscriptions = 'subscriptions' in f ? f.subscriptions : f.requests;
          const sub = subscriptions.filter(value => value.name === 'video').at(-1)!;
          if (action.startsWith('return-newer')) { await f.player.seek(media ? 6000 : 2000); await flush(512); }
          await f.server.rejectSubscribe(sub.id, 3n, 'live unavailable'); await flush(512);
          if (action === 'return-newer-lands') {
            if ('source' in f) {
              await f.server.acceptFetch(fetchId(2), { endOfTrack: 0, endLocation: { group: 3n, object: draft === 22 ? 2n : 3n } });
              const stream = await f.server.openFetchStream(fetchId(2));
              for (const [i, payload] of payloads.entries()) await f.server.sendFetchObject(stream,
                { groupId: 3n, objectId: BigInt(i), subgroupId: 0n, publisherPriority: 128, payload });
              await f.server.closeFetchStream(stream); await flush(512);
              for (let i = 2; i < f.submissions.length; i++) { if (!f.submissions[i]!.completed) f.complete(i); await flush(512); }
              f.land(6.125); await flush(512);
            } else await landFrame(f, 2);
            expect(errors.mock.calls.filter(([event]) => event.error.severity === 'fatal')).toHaveLength(0);
            expect(owner.retired).toBe(true); return;
          }
          if (action === 'return-newer-fails') {
            expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
            await f.server.rejectFetch(fetchId(2), 3n, 'newer unavailable'); await flush(512); f.player.tick();
          }
        }
        await flush(512); await vi.advanceTimersByTimeAsync(500); f.player.tick();
        expect(f.player.state).toBe('error');
        expect(errors.mock.calls.filter(([event]) => event.error.severity === 'fatal')).toHaveLength(1);
        if (action === 'cleanup') {
          const failure = errors.mock.calls.at(-1)![0].error;
          expect(failure).toMatchObject({ severity: 'fatal', source: 'player', code: 0x1300,
            message: 'Could not return to live: Subscribe failed: live unavailable (3)' });
          expect(failure.cause.message).toBe('Subscribe failed: live unavailable (3)');
        }
        if (action === 'hook') expect(errors.mock.calls.at(-1)![0].error.cause.message).toMatch(/beforeSubscribe.*declined|declined.*beforeSubscribe/);
        expect(owner.retired).toBe(true); expect(owner.bridges.size).toBe(0);
        expect(media ? state.activeMseSeek : state.activeLocSeek).toBeNull();
      } finally { await f.destroy(); }
    });
  }
}

it.each([false, true])('live return preserves a detected stall and respects decoder reset veto=%s', async veto => {
  let restarting = false;
  const f = await locSeekFixture(18, false, true, { isLive: true, producingOutput: true,
    commandTransform: command => restarting && veto && command.type === 'reset' ? null : command,
    timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
  try {
    await f.player.seek(2000); await flush(256); await landFrame(f, 0);
    const { renderer, decoder } = f.outputs[0]!;
    const cancel = vi.spyOn(renderer, 'cancelStallEpisode');
    const purge = vi.spyOn(renderer, 'flush');
    vi.mocked(decoder.reset).mockClear();
    renderer.onStall?.(600);
    restarting = true;
    await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'history unavailable'); await flush(512);
    expect(f.requests.filter(r => r.name === 'video')).toHaveLength(2);
    expect(purge).toHaveBeenCalled();
    expect(decoder.reset).toHaveBeenCalledTimes(veto ? 0 : 1);
    expect(cancel).not.toHaveBeenCalled();
    expect(f.player.stats.totalStallDurationMs).toBe(0);
  } finally { await f.destroy(); }
});

it('control: audio-only input restart clears its historical sync reference', async () => {
  const f = await locSeekFixture(18, true, true, { audioOnly: true, producingOutput: true });
  try {
    await f.player.seek(2000); await flush(128);
    await f.server.acceptFetch(f.fetchIds[0]!, { endOfTrack: 0, endLocation: { group: 4n, object: 1n } });
    const stream = await f.server.openFetchStream(f.fetchIds[0]!);
    for (const [i, timestamp] of [1000n, 1900n, 3000n].entries()) await f.server.sendFetchObject(stream, {
      groupId: i === 2 ? 4n : 3n, objectId: i === 2 ? 0n : BigInt(i), subgroupId: 0n, publisherPriority: 128,
      extensions: encodeLocHeaders({ timestamp, timescale: 1000n }, { wireProfile: locWireProfileForDraft(18), locVersion: 4 }),
      payload: Uint8Array.of(0xf8, 0xff, 0xfe) });
    await f.server.closeFetchStream(stream); await flush(512);
    const timing = vi.mocked(f.audioOutputs[0]!.output.schedule).mock.calls[0]![3]!;
    f.audioOutputs[0]!.head.value = { epoch: timing.context.epoch, sourceTimestampUs: timing.context.sourceTimestampUs, sourceOffsetUs: 100_500 };
    f.player.tick(); await flush(128);
    // Inspect the consumer's sync because audio scheduling is modeled by this fixture.
    const state = f.player as unknown as { activeLocSeek: { playback: { restartInput(): void; graph: {
      pipelines: { syncController: { hasReference: boolean; reset(): void; computeAudioRenderTime(raw: bigint): { renderTimeUs: number } | null } } } } } };
    const playback = state.activeLocSeek.playback, sync = playback.graph.pipelines.syncController;
    const reset = vi.spyOn(sync, 'reset'); playback.restartInput();
    expect(reset).toHaveBeenCalledOnce();
    f.setNow(2_000_000);
    const fresh = (playback as unknown as LocSeekPlayback).beginLive('audio', {}, new Map());
    await fresh.onObject({ kind: 'data', trackAlias: 201n, groupId: 6n, objectId: 0n, subgroupId: 0n,
      publisherPriority: 128, payload: Uint8Array.of(0xf8, 0xff, 0xfe),
      extensions: encodeLocHeaders({ timestamp: 9000n, timescale: 1000n }, { wireProfile: locWireProfileForDraft(18), locVersion: 4 }) });
    expect(sync.computeAudioRenderTime(9_000_000n)?.renderTimeUs).toBe(2_000_000);
    expect(vi.mocked(f.audioOutputs[0]!.output.schedule).mock.calls.at(-1)![3]!.context.sourceTimestampUs).toBe(9_000_000n);
  } finally { await f.destroy(); }
});

for (const mode of ['candidate', 'partial'] as const) it(`verify-first: frame restart releases abandoned ${mode} input`, async () => {
  const f = await locSeekFixture(18, false, true, { producingOutput: true,
    timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
  try {
    await f.player.seek(2000); await flush(256); await landFrame(f, 0);
    // Isolate retained consumer state at the reset boundary; requests stay real.
    const state = f.player as unknown as { activeLocSeek: { playback: LocSeekPlayback } };
    const playback = state.activeLocSeek.playback;
    const retained = playback as unknown as { videoCandidate: { cancel(): void } | null;
      roles: Map<string, { frameReader: LocmafFrameReader | null }> };
    const cancel = vi.fn(() => { retained.videoCandidate = null; });
    const role = retained.roles.get('video')!;
    if (mode === 'candidate') retained.videoCandidate = { cancel };
    else {
      const reader = new LocmafFrameReader(videoInit(), { maxGroups: 8, maxSamples: 512, maxEntries: 65536, maxBytes: 8 * 1024 * 1024 });
      const chunk = buildChunk({ bmdt: 90000n, samples: [{ duration: 9000, size: 6, flags: SYNC_FLAGS }], mdat: Uint8Array.of(0, 0, 0, 2, 0x65, 0x88) });
      const moof = new DataView(chunk.buffer, chunk.byteOffset).getUint32(0);
      expect(() => reader.push(4n, 0n, serializeLocmafObject({ kind: 'rawBoxes', boxes: chunk.slice(0, moof) }))).toThrow(/Split moof/);
      expect(reader.retainedUsage.groups).toBe(0); role.frameReader = reader;
    }
    playback.restartInput();
    if (mode === 'candidate') expect(cancel).toHaveBeenCalledOnce();
    else { expect(role.frameReader!.hasHeader).toBe(true); expect(role.frameReader!.retainedUsage.groups).toBe(0); }
  } finally { await f.destroy(); }
});

for (const draft of [18, 22] as const) for (const media of [false, true]) for (const requestError of [false, true]) {
  it(`verify-first: draft ${draft} ${media ? 'media' : 'frame'} consumer terminates once after ${requestError ? 'reset and refusal' : 'reset alone'}`, async () => {
    vi.useFakeTimers();
    const f = media ? await fixture(draft, true, locations, { startPaused: false, connectionTimeoutMs: 100 })
      : await locSeekFixture(draft, false, true, { producingOutput: true, connectionTimeoutMs: 100 });
    const errors = vi.fn(), closed = vi.fn(); f.player.on('error', errors);
    const prototype = media ? MseSeekPlayback.prototype : LocSeekPlayback.prototype;
    const begin = prototype.beginPage;
    vi.spyOn(prototype, 'beginPage').mockImplementation(function (this: MseSeekPlayback | LocSeekPlayback, role, identity) {
      const page = begin.call(this, role, identity);
      return { ...page, onClosed: terminal => { closed(terminal); page.onClosed(terminal); } };
    });
    try {
      await f.player.seek(media ? 5000 : 2000); await flush(256);
      const id = 'source' in f ? f.fetches[0]!.id : f.fetchIds[0]!;
      if (!requestError) await f.server.acceptFetch(id, { endOfTrack: 0, endLocation: { group: 3n, object: draft === 22 ? 1n : 2n } });
      const stream = await f.server.openFetchStream(id);
      if (requestError) await f.server.sendFetchObject(stream, { groupId: 3n, objectId: 0n, subgroupId: 0n, publisherPriority: 128,
        payload: media ? payloads[0]! : Uint8Array.of(0, 0, 0, 2, 0x65, 0x88),
        ...(!media ? { extensions: encodeLocHeaders({ timestamp: 1000n, timescale: 1000n,
          videoFrameMarking: { independent: true, startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } },
          { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }) } : {}) });
      await flush(256);
      if (requestError) f.a.bidiOut.at(-1)!.in.injectRead(createControlCodec(draft).encode({ type: 'REQUEST_ERROR', requestId: id, errorCode: varint(3n), retryInterval: varint(0n), errorReason: 'original refusal' }));
      else f.b.uniOut.at(-1)!.reset(7);
      await flush(512); await vi.advanceTimersByTimeAsync(500);
      expect(errors).toHaveBeenCalledOnce(); expect(closed).toHaveBeenCalledExactlyOnceWith('error');
      expect(errors.mock.calls[0]![0].error.cause.message).toMatch(requestError ? /original refusal/ : /reset|error/);
      expect(f.seeked).not.toHaveBeenCalled();
    } finally { await f.destroy(); }
  });
}

for (const draft of [18, 22] as const) for (const ended of [false, true]) {
  it(`draft ${draft} preserves ${ended ? 'ended' : 'live'} frame audio while video returns, then retires every role on fatal`, async () => {
    const f = await locSeekFixture(draft, true, true, { isLive: true, producingOutput: true,
      timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [4200, [4, 2], 0]] });
    const errors = vi.fn(); f.player.on('error', errors);
    async function sound(stream: bigint, groupId: bigint, objectId: bigint, timestamp: bigint) {
      await f.server.sendFetchObject(stream, { groupId, objectId, subgroupId: 0n, publisherPriority: 128,
        payload: Uint8Array.of(0xf8, 0xff, 0xfe), extensions: encodeLocHeaders({ timestamp, timescale: 1000n },
          { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }) });
    }
    try {
      await f.player.seek(2000); await flush(256); await landFrame(f, 0);
      await f.server.acceptFetch(f.fetchIds[1]!, { endOfTrack: 0, endLocation: { group: 4n, object: draft === 22 ? 0n : 1n } });
      let stream = await f.server.openFetchStream(f.fetchIds[1]!);
      await sound(stream, 3n, 0n, 1000n); await sound(stream, 3n, 1n, 2100n); await sound(stream, 4n, 0n, 3000n);
      await f.server.closeFetchStream(stream); await flush(512); expect(f.seeked).toHaveBeenCalledOnce();
      await f.server.acceptFetch(f.fetchIds[3]!, { endOfTrack: ended ? 1 : 0,
        endLocation: { group: 4n, object: draft === 22 ? 1n : 2n } });
      stream = await f.server.openFetchStream(f.fetchIds[3]!); await sound(stream, 4n, 1n, 4100n);
      await f.server.closeFetchStream(stream); await flush(512);
      let audioSubscription: bigint | undefined;
      if (!ended) {
        audioSubscription = f.requests.filter(value => value.name === 'audio').at(-1)!.id;
        await f.server.acceptSubscribe(audioSubscription, 203n, { parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: 4n, object: 3n }]]]) }); await flush(512);
        if (draft === 18) { const join = f.joins.at(-1)!; await f.server.acceptFetch(join.id, { endLocation: f.server.resolveJoiningFetch(join.id).endLocation }); stream = await f.server.openFetchStream(join.id); }
        else stream = await f.server.openFillStream(audioSubscription);
        await sound(stream, 4n, 2n, 4200n); await sound(stream, 4n, 3n, 4300n);
        await f.server.closeFetchStream(stream); await flush(512);
      }
      // Check graph/bridge lifetime because a fatal state alone does not prove retirement.
      const owner = (f.player as unknown as { activeLocSeek: { retired: boolean; bridges: Set<{ role: string; input: unknown }> } }).activeLocSeek;
      if (!ended) expect([...owner.bridges].some(value => value.role === 'audio' && value.input)).toBe(true);
      const reset = vi.mocked(f.audioOutputs[0]!.decoder.reset!), stop = vi.mocked(f.audioOutputs[0]!.output.flush);
      reset.mockClear(); stop.mockClear(); const count = f.requests.filter(value => value.name === 'audio').length;
      expect(errors.mock.calls.map(([event]) => event.error)).toEqual([]);
      await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'video history unavailable'); await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
      expect(f.requests.filter(value => value.name === 'audio')).toHaveLength(count);
      expect(reset).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
      const video = f.requests.filter(value => value.name === 'video').at(-1)!;
      await f.server.rejectSubscribe(video.id, 3n, 'live unavailable'); await flush(512);
      expect(owner.retired).toBe(true); expect(owner.bridges.size).toBe(0);
      if (audioSubscription !== undefined) expect(f.client.session.getSubscription(audioSubscription)).toBeUndefined();
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'fatal']);
    } finally { await f.destroy(); }
  });
}

for (const draft of [18, 22] as const) for (const ended of [false, true]) {
  it(`draft ${draft} preserves ${ended ? 'ended' : 'live'} media audio while video returns`, async () => {
    const f = await fixture(draft, true, locations, { audio: true, startPaused: false });
    const errors = vi.fn(); f.player.on('error', errors); f.source.seekToLiveEdge = () => true;
    async function complete() {
      for (let i = 0; i < f.submissions.length; i++) { if (!f.submissions[i]!.completed) f.complete(i); await flush(512); }
    }
    try {
      await f.player.seek(5000); await flush(256);
      for (const index of [0, 1]) {
        const stream = await f.open(index, 2n, 0);
        for (const objectId of [0, 1]) await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n,
          objectId: BigInt(objectId), publisherPriority: 128, payload: (f.fetches[index]!.name === 'audio' ? soundPayloads : payloads)[objectId]! });
        await f.close(stream); await flush(512);
      }
      await complete(); f.land(); await flush(512); expect(f.seeked).toHaveBeenCalledOnce();
      await f.updateIndex([...locations, [10000, [3, 3], 0]]); await flush(512);
      let stream = await f.open(3, 3n, ended ? 1 : 0);
      await f.server.sendFetchObject(stream, { groupId: 3n, objectId: 2n, subgroupId: 0n, publisherPriority: 128, payload: soundPayloads[2]! });
      await f.close(stream); await flush(512); await complete();
      let audioSubscription: bigint | undefined;
      if (!ended) {
        audioSubscription = f.subscriptions.filter(value => value.name === 'audio').at(-1)!.id;
        await f.server.acceptSubscribe(audioSubscription, 204n, { parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: 4n, object: 0n }]]]) }); await flush(512);
        if (draft === 18) { const join = f.joins.at(-1)!; await f.server.acceptFetch(join.id, { endLocation: f.server.resolveJoiningFetch(join.id).endLocation }); stream = await f.server.openFetchStream(join.id); }
        else stream = await f.server.openFillStream(audioSubscription);
        const chunk = buildChunk({ trackId: 2, bmdt: 10000n, samples: [{ duration: 2000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
        await f.server.sendFetchObject(stream, { groupId: 4n, objectId: 0n, subgroupId: 0n, publisherPriority: 128,
          payload: serializeLocmafObject({ kind: 'rawBoxes', boxes: chunk }) });
        await f.close(stream); await flush(512); f.advance(10.125); f.player.tick(); await flush(512); await complete();
      }
      const owner = (f.player as unknown as { activeMseSeek: { retired: boolean; bridges: Set<{ role: string; input: unknown }> } }).activeMseSeek;
      if (!ended) expect([...owner.bridges].some(value => value.role === 'audio' && value.input)).toBe(true);
      const count = f.subscriptions.filter(value => value.name === 'audio').length;
      expect(errors).not.toHaveBeenCalled();
      await f.server.rejectFetch(f.fetches[2]!.id, 3n, 'video history unavailable'); await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded']);
      expect(f.subscriptions.filter(value => value.name === 'audio')).toHaveLength(count);
      if (audioSubscription !== undefined) expect(f.client.session.getSubscription(audioSubscription)).toBeDefined();
      const video = f.subscriptions.filter(value => value.name === 'video').at(-1)!;
      await f.server.rejectSubscribe(video.id, 3n, 'live unavailable'); await flush(512);
      expect(owner.retired).toBe(true); expect(owner.bridges.size).toBe(0);
      if (audioSubscription !== undefined) expect(f.client.session.getSubscription(audioSubscription)).toBeUndefined();
    } finally { await f.destroy(); }
  });
}

for (const draft of [18, 22] as const) it(`draft ${draft} settles an interrupted two-role frame return after newer intent fails`, async () => {
    vi.useFakeTimers();
    const f = await locSeekFixture(draft, true, true, { isLive: true, producingOutput: true, connectionTimeoutMs: 100,
      timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
    const errors = vi.fn(); f.player.on('error', errors);
    try {
      await f.player.seek(2000); await flush(512); await landFrame(f, 0);
      await f.server.acceptFetch(f.fetchIds[1]!, { endOfTrack: 0,
        endLocation: { group: 4n, object: draft === 22 ? 0n : 1n } });
      const audio = await f.server.openFetchStream(f.fetchIds[1]!);
      for (const [i, timestamp] of [1000n, 2100n, 3000n].entries()) {
        await f.server.sendFetchObject(audio, { groupId: i === 2 ? 4n : 3n, subgroupId: 0n,
          objectId: i === 2 ? 0n : BigInt(i), publisherPriority: 128, payload: Uint8Array.of(0xf8, 0xff, 0xfe),
          extensions: encodeLocHeaders({ timestamp, timescale: 1000n }, { wireProfile: locWireProfileForDraft(draft), locVersion: 4 }) });
      }
      await f.server.closeFetchStream(audio); await flush(512);
      expect(f.seeked).toHaveBeenCalledOnce(); expect(f.fetchIds).toHaveLength(4);
      let entered = false;
      f.player.hooks.beforeSubscribe.add(request => {
        if (!entered) { entered = true; void f.player.seek(2000); }
        return request;
      });
      await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'history unavailable'); await flush(512);
      expect(entered).toBe(true);
      await f.server.rejectFetch(f.fetchIds[4]!, 3n, 'newer unavailable'); await flush(512); f.player.tick(); await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'degraded', 'fatal']);
      expect(f.player.state).toBe('error');
    } finally { await f.destroy(); }
});

for (const draft of [18, 22] as const) it(`draft ${draft} settles an interrupted two-role media return after newer intent fails`, async () => {
    vi.useFakeTimers();
    const f = await fixture(draft, true, locations, { audio: true, connectionTimeoutMs: 100, startPaused: false });
    const errors = vi.fn(); f.player.on('error', errors); f.source.seekToLiveEdge = () => true;
    try {
      await f.player.seek(5000); await flush(512); expect(f.fetches).toHaveLength(2);
      for (const index of [0, 1]) {
        const stream = await f.open(index, 2n, 0);
        for (const objectId of [0, 1]) await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n,
          objectId: BigInt(objectId), publisherPriority: 128,
          payload: (f.fetches[index]!.name === 'audio' ? soundPayloads : payloads)[objectId]! });
        await f.close(stream); await flush(512);
      }
      for (let index = 0; index < f.submissions.length; index++) { f.complete(index); await flush(512); }
      f.land(); await flush(512); expect(f.seeked).toHaveBeenCalledOnce();
      await f.updateIndex([...locations, [12000, [4, 0], 0]]); await flush(512);
      expect(f.fetches).toHaveLength(4);
      let entered = false;
      f.player.hooks.beforeSubscribe.add(request => {
        if (!entered) { entered = true; void f.player.seek(5000); }
        return request;
      });
      await f.server.rejectFetch(f.fetches[2]!.id, 3n, 'history unavailable'); await flush(512);
      expect(entered).toBe(true);
      await f.server.rejectFetch(f.fetches[4]!.id, 3n, 'newer unavailable'); await flush(512); f.player.tick(); await flush(512);
      expect(errors.mock.calls.map(([event]) => event.error.severity)).toEqual(['degraded', 'degraded', 'fatal']);
      expect(f.player.state).toBe('error');
    } finally { await f.destroy(); }
});

it.each(['preparing', 'rejected', 'adopted', 'pause', 'destroy', 'end', 'fatal'] as const)(
  'keeps only the current seek stall during %s', async action => {
    const f = await locSeekFixture(18, false, true, { isLive: true, producingOutput: true,
      timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
    const stalled = vi.fn(), recovered = vi.fn(), recovery = vi.fn();
    f.player.on('stall', stalled); f.player.on('stall_recovered', recovered); f.player.on('recovery_action', recovery);
    try {
      await f.player.seek(2000); await flush(256); await landFrame(f, 0);
      const { renderer } = f.outputs[0]!;
      const complete = renderer.onStallRecovered;
      if (action === 'pause') delete renderer.cancelStallEpisode;
      renderer.onStall?.(650);
      expect(stalled).toHaveBeenCalledExactlyOnceWith({ type: 'stall', durationMs: 650 });
      expect(recovery).not.toHaveBeenCalled();
      expect(f.player.stats).toMatchObject({ stallCount: 1, totalStallDurationMs: 0 });
      if (action === 'pause') f.player.pause();
      else if (action === 'destroy') await f.player.destroy();
      else if (action === 'end') {
        // End delivery while the renderer still owns the last queued frame.
        const { activeLocSeek } = f.player as unknown as { activeLocSeek: { playback: LocSeekPlayback } };
        activeLocSeek.playback.endInput('video');
        renderer.onStall?.(700);
      } else if (action === 'fatal') {
        await f.server.rejectFetch(f.fetchIds[1]!, 3n, 'history unavailable'); await flush(512);
        await f.server.rejectSubscribe(f.requests.at(-1)!.id, 3n, 'live unavailable'); await flush(512);
        expect(f.player.state).toBe('error');
      } else {
        await f.player.seek(2000); await flush(512);
        expect(f.fetchIds).toHaveLength(3);
        if (action === 'adopted') { await landFrame(f, 2); expect(f.seeked).toHaveBeenCalledTimes(2); }
        if (action === 'rejected') { await f.server.rejectFetch(f.fetchIds[2]!, 3n, 'unavailable'); await flush(512); }
      }
      complete?.(900); complete?.(1000);
      const resumes = action === 'preparing' || action === 'rejected';
      expect(stalled).toHaveBeenCalledOnce();
      expect(recovered).toHaveBeenCalledTimes(resumes ? 1 : 0);
      expect(f.player.stats.totalStallDurationMs).toBe(resumes ? 900 : 0);
    } finally { await f.destroy(); }
  });

it('reports a historical draw after a stall and ignores a paused preview', async () => {
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const f = await locSeekFixture(22, false, true, { isLive: true, producingOutput: true,
    timeline: [[1000, [3, 0], 0], [3000, [4, 0], 0], [5000, [5, 0], 0]] });
  const stall = vi.fn(), recovered = vi.fn();
  f.player.on('stall', stall); f.player.on('stall_recovered', recovered);
  try {
    await f.player.seek(2000); await flush(256); await landFrame(f, 0);
    now += 700; f.advance(800_000);
    expect(stall).toHaveBeenCalledExactlyOnceWith({ type: 'stall', durationMs: 700 });
    now += 200; f.advance(1_000_000);
    expect(f.outputs[0]!.draw).toHaveBeenCalledTimes(2);
    expect(recovered).toHaveBeenCalledExactlyOnceWith({ type: 'stall_recovered', durationMs: 900 });
    f.player.pause(); await f.player.seek(2000); await flush(512);
    await landFrame(f, f.fetchIds.length - 1);
    expect(f.seeked).toHaveBeenCalledTimes(2);
    const preview = f.outputs.at(-1)!.renderer;
    preview.onStall?.(700); preview.onStallRecovered?.(950);
    expect(stall).toHaveBeenCalledOnce(); expect(recovered).toHaveBeenCalledOnce();
    expect(f.player.stats).toMatchObject({ stallCount: 1, totalStallDurationMs: 900 });
  } finally { await f.destroy(); }
});
