/** Resume policy over the real transport with an observable media source. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture, landAudioVideoHistory, landHistory, locations, mseShapeNames, mseShapes } from '../test-support/seek-live-mse.js';
import { cmafOnly, cmafShapeNames, liveLocFixture, locShapes, mixedOutput } from '../test-support/live-loc.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import type { SyncController } from '@openmoq/playback';
import type { MediaSourceLike } from './interfaces.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
it.each((['live', 'not live', 'history', 'seek'] as const).flatMap(kind => mseShapeNames.map(shape => ({ kind, shape }))))(
  'resumes $kind at its intended position: $shape', async ({ kind, shape }) => {
  const f = await fixture(18, kind !== 'not live', locations, { receiptClock: true, startPaused: false, ...mseShapes[shape]() });
  const resume = vi.fn(), recovery = vi.fn();
  (f.source as MediaSourceLike & { setLiveResumePending?(pending: boolean): void }).setLiveResumePending = resume;
  f.player.on('recovery_action', recovery); f.source.onFirstFrame?.();
  try {
    if (kind === 'history') await (shape === 'video and audio' ? landAudioVideoHistory(f) : landHistory(f));
    if (kind === 'seek') void f.player.seek(5000).catch(() => {});
    if (f.player.state !== 'paused') f.player.pause();
    const count = f.player.stats.recoveryActionCount;
    resume.mockClear();
    f.player.play();
    expect(resume).toHaveBeenCalledTimes(kind === 'live' ? 1 : 0);
    if (kind === 'live') expect(resume).toHaveBeenCalledWith(true);
    expect(f.player.stats.recoveryActionCount).toBe(count); expect(recovery).not.toHaveBeenCalled();
  } finally { await f.destroy(); }
});
it('resumes live decoded output without a media source crossing', async () => {
  const f = await locSeekFixture(18, true, true, { isLive: true, audioOnly: true });
  try {
    f.player.pause(); f.player.play();
    expect(f.player.state).toBe('playing'); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each(cmafShapeNames)('resumes CMAF %s at live beside unused frame factories', async shape => {
  const { source, setLiveResumePending, config } = cmafOnly(shape);
  const f = await liveLocFixture(config);
  try {
    f.player.play(); source.onFirstFrame?.();
    f.player.pause(); f.player.play();
    expect(setLiveResumePending).toHaveBeenCalledExactlyOnceWith(true); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it.each(Object.entries(locShapes))('re-anchors live LOC %s on the first object after a pause', async (_shape, { config, tracks }) => {
  const f = await liveLocFixture({ logLevel: 'none', ...config });
  const sync = () => (f.player as unknown as { syncController: SyncController }).syncController;
  try {
    f.player.play();
    for (const name of tracks) await f.send(name, 0n);
    f.tick(1);
    expect(sync().hasReference).toBe(true);
    f.player.pause(); f.player.play();
    expect(sync().hasReference).toBe(false);
    await flush(128);
    for (const name of tracks) await f.send(name, 1n);
    f.tick(1);
    expect(sync().hasReference).toBe(true); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it.each(['video', 'audio'] as const)('resumes mixed CMAF %s and LOC at live after a pause', async mseRole => {
  const { source, setLiveResumePending, config, loc } = mixedOutput(mseRole);
  const f = await liveLocFixture(config);
  const sync = () => (f.player as unknown as { syncController: SyncController }).syncController;
  try {
    f.player.play(); source.onFirstFrame?.();
    await f.send(loc, 0n); f.tick(1);
    expect(sync().hasReference).toBe(true);
    f.player.pause(); f.player.play();
    expect(setLiveResumePending).toHaveBeenCalledExactlyOnceWith(true);
    expect(sync().hasReference).toBe(false);
    await flush(128); await f.send(loc, 1n); f.tick(1);
    expect(sync().hasReference).toBe(true); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it.each((['not live', 'only CMAF live', 'caller range'] as const).flatMap(kind => (['video', 'audio'] as const).map(mseRole => ({ kind, mseRole }))))(
  'leaves the media source of mixed CMAF $mseRole and LOC alone when $kind', async ({ kind, mseRole }) => {
  const { source, setLiveResumePending, config } = mixedOutput(mseRole, kind === 'not live' ? [] : kind === 'only CMAF live' ? [mseRole] : undefined);
  const f = await liveLocFixture({ ...config,
    ...(kind === 'caller range' ? { subscriptionFilter: { type: 'AbsoluteStart' as const, startGroup: 0, startObject: 0 } } : {}) });
  try {
    f.player.play(); source.onFirstFrame?.();
    f.player.pause(); f.player.play();
    expect(f.player.state).toBe('playing');
    expect(setLiveResumePending).not.toHaveBeenCalled(); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it('resumes landed live LOC history at its seek position, with no live jump', async () => {
  const f = await locSeekFixture(18, false, true, { isLive: true, producingOutput: true });
  const answer = async (id: bigint) => {
    await f.server.acceptFetch(id, { endOfTrack: 1, endLocation: { group: 3n, object: 3n } });
    const stream = await f.server.openFetchStream(id);
    for (const [index, timestamp] of [1000n, 2100n, 2300n].entries()) {
      await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128,
        extensions: encodeLocHeaders({ timestamp, timescale: 1000n, videoFrameMarking: { independent: index === 0, startOfFrame: true,
          endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(18), locVersion: 4 }),
        payload: Uint8Array.of(0, 0, 0, 2, index === 0 ? 0x65 : 0x41, 0x88) });
    }
    await f.server.closeFetchStream(stream); await flush(512);
  };
  const live = async (atUs: number, captureTimestamp: bigint) => {
    f.setNow(atUs);
    const stream = await f.server.openSubgroup(200n, captureTimestamp, 0n, { publisherPriority: 128, hasExtensions: true, endOfGroup: true });
    await f.server.sendObject(stream, 0n, Uint8Array.of(0, 0, 0, 2, 0x65, 0x88), encodeLocHeaders({ captureTimestamp, videoFrameMarking: { independent: true,
      startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(18), locVersion: 1 }));
    await f.server.closeSubgroup(stream); await flush(128); f.advance(atUs);
  };
  try {
    await live(100_000, 1_000_000_000n); await live(1_200_000, 1_003_000_000n);
    expect(f.player.jumpToLive()).toBe(true);
    await f.player.seek(2000); await flush(128); await answer(f.fetchIds[0]!);
    expect(f.seeked).toHaveBeenCalledOnce(); expect(f.player.playbackPositionMs).toBe(2100);
    expect(f.player.jumpToLive()).toBe(false);
    f.player.pause(); await flush(256); f.advance(150_000);
    f.player.play(); await flush(128);
    for (const id of f.fetchIds.slice(1)) await answer(id);
    expect(f.player.state).toBe('playing'); expect(f.player.playbackPositionMs).toBe(2100);
    expect(f.player.jumpToLive()).toBe(false); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('cancels a pending live resume when a historical seek is admitted', async () => {
  const f = await fixture(18, true, locations, { receiptClock: true, startPaused: false });
  const pending: boolean[] = [];
  (f.source as MediaSourceLike & { setLiveResumePending?(pending: boolean): void }).setLiveResumePending = value => { pending.push(value); };
  f.source.onFirstFrame?.();
  try {
    f.player.pause(); f.player.play();
    await f.player.seek(5000);
    expect(pending).toEqual([true, false]);
  } finally { await f.destroy(); }
});
