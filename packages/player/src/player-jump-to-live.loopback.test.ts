/** Requested live jumps over the real transport, dispatcher and sync controller. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { buildInit } from '../../locmaf/test-support/cmaf.js';
import { cmafOnly, cmafShapeNames, liveLocFixture, locShapes } from '../test-support/live-loc.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { fixture as mseFixture, landAudioVideoHistory, landHistory, locations, mseShapeNames, mseShapes } from '../test-support/seek-live-mse.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import type { SyncController } from '@openmoq/playback';
import type { PlayerRecoveryAction } from './events.js';
import type { MediaSourceLike } from './interfaces.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
const ORIGIN = 1_000_000_000n;

async function fixture(threshold = 3000, isLive = true) {
  const f = await locSeekFixture(18, true, true, { isLive, audioOnly: true, playerConfig: { liveJumpThresholdMs: threshold } });
  const sync = (f.player as unknown as { syncController: SyncController }).syncController;
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  let group = 10n;
  async function emit(atUs: number, sourceUs: number) {
    f.setNow(atUs);
    const stream = await f.server.openSubgroup(201n, group++, 0n, { publisherPriority: 128, hasExtensions: true, endOfGroup: true });
    await f.server.sendObject(stream, 0n, Uint8Array.of(0xf8, 0xff, 0xfe),
      encodeLocHeaders({ captureTimestamp: ORIGIN + BigInt(sourceUs) }, { wireProfile: locWireProfileForDraft(18), locVersion: 1 }));
    await f.server.closeSubgroup(stream); await flush(128);
    f.advance(atUs);
  }
  const baseline = () => sync.computeAudioRenderTime(ORIGIN)!.renderTimeUs;
  return { f, emit, baseline, jumps, async destroy() { expect(f.errors).toEqual([]); await f.destroy(); } };
}

it('jumps a backlog below the automatic threshold down to the cushion', async () => {
  const t = await fixture();
  try {
    await t.emit(100_000, 0); await t.emit(1_200_000, 3_000_000);
    const before = t.baseline(), actions = t.f.player.stats.recoveryActionCount;
    expect(t.f.player.jumpToLive()).toBe(true);
    expect(t.baseline()).toBe(before - 1_400_000);
    expect.soft(t.jumps).toEqual([]);
    expect.soft(t.f.player.stats.recoveryActionCount).toBe(actions);
  } finally { await t.destroy(); }
});

it('declines without a backlog past the cushion', async () => {
  const t = await fixture();
  try {
    await t.emit(100_000, 0); await t.emit(1_200_000, 1_500_000);
    const before = t.baseline();
    expect(t.f.player.jumpToLive()).toBe(false);
    expect(t.baseline()).toBe(before); expect(t.jumps).toEqual([]);
  } finally { await t.destroy(); }
});

it('declines a jump shorter than the live buffer floor and makes one just past it', async () => {
  const short = await fixture();
  try {
    await short.emit(100_000, 0); await short.emit(1_200_000, 2_090_000);
    const before = short.baseline(), actions = short.f.player.stats.recoveryActionCount;
    expect(short.f.player.jumpToLive()).toBe(false);
    expect(short.baseline()).toBe(before); expect(short.jumps).toEqual([]);
    expect(short.f.player.stats.recoveryActionCount).toBe(actions);
  } finally { await short.destroy(); }
  const past = await fixture();
  try {
    await past.emit(100_000, 0); await past.emit(1_200_000, 2_110_000);
    const before = past.baseline(), actions = past.f.player.stats.recoveryActionCount;
    expect(past.f.player.jumpToLive()).toBe(true);
    expect(past.baseline()).toBe(before - 510_000);
    expect.soft(past.jumps).toEqual([]);
    expect.soft(past.f.player.stats.recoveryActionCount).toBe(actions);
  } finally { await past.destroy(); }
});

it('jumps when the automatic jump is disabled', async () => {
  const t = await fixture(0);
  try {
    const actions = t.f.player.stats.recoveryActionCount;
    await t.emit(100_000, 0); await t.emit(1_200_000, 3_000_000);
    expect(t.f.player.jumpToLive()).toBe(true);
    expect.soft(t.jumps).toEqual([]);
    expect.soft(t.f.player.stats.recoveryActionCount).toBe(actions);
  } finally { await t.destroy(); }
});

it('declines while paused and for media that is not live', async () => {
  const paused = await fixture();
  try {
    await paused.emit(100_000, 0); await paused.emit(1_200_000, 3_000_000);
    paused.f.player.pause();
    expect(paused.f.player.jumpToLive()).toBe(false); expect(paused.jumps).toEqual([]);
  } finally { await paused.destroy(); }
  const vod = await fixture(3000, false);
  try {
    await vod.emit(100_000, 0); await vod.emit(1_200_000, 3_000_000);
    expect(vod.f.player.jumpToLive()).toBe(false); expect(vod.jumps).toEqual([]);
  } finally { await vod.destroy(); }
});

it('keeps the sustain on the automatic jump', async () => {
  const t = await fixture();
  try {
    await t.emit(100_000, 0); await t.emit(1_200_000, 6_000_000);
    expect(t.jumps).toEqual([]);
    await t.emit(2_300_000, 6_020_000);
    expect(t.jumps).toEqual([{ type: 'jump_to_live', trigger: 'latency', byMs: expect.any(Number) }]);
  } finally { await t.destroy(); }
});

it('counts and reports an automatic latency jump once', async () => {
  const t = await fixture();
  try {
    await t.emit(100_000, 0); await t.emit(1_200_000, 6_000_000);
    const actions = t.f.player.stats.recoveryActionCount, before = t.baseline();
    await t.emit(2_300_000, 6_020_000);
    expect(t.jumps).toEqual([{ type: 'jump_to_live', trigger: 'latency', byMs: Math.round((before - t.baseline()) / 1000) }]);
    expect(t.f.player.stats.recoveryActionCount).toBe(actions + 1);
    await t.emit(2_400_000, 6_040_000);
    expect(t.jumps).toHaveLength(1);
    expect(t.f.player.stats.recoveryActionCount).toBe(actions + 1);
  } finally { await t.destroy(); }
});

async function mse(options: { live?: boolean; paused?: boolean; seeks?: boolean; shape?: keyof typeof mseShapes } = {}) {
  const f = await mseFixture(18, options.live ?? true, locations, { receiptClock: true, startPaused: options.paused ?? false,
    ...mseShapes[options.shape ?? 'video without frame factories']() });
  const seekToLiveEdge = vi.fn(() => options.seeks ?? true);
  f.source.seekToLiveEdge = seekToLiveEdge;
  f.source.onFirstFrame?.();
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  return { f, seekToLiveEdge, jumps };
}

it.each(mseShapeNames)('asks an MSE source to seek without reporting recovery: %s', async shape => {
  const { f, seekToLiveEdge, jumps } = await mse({ shape });
  try {
    const actions = f.player.stats.recoveryActionCount;
    expect(f.player.jumpToLive()).toBe(true);
    expect(seekToLiveEdge).toHaveBeenCalledOnce();
    expect.soft(jumps).toEqual([]);
    expect.soft(f.player.stats.recoveryActionCount).toBe(actions);
  } finally { await f.destroy(); }
});

it('forwards an MSE source that declines, without an event', async () => {
  const { f, seekToLiveEdge, jumps } = await mse({ seeks: false });
  try {
    expect(f.player.jumpToLive()).toBe(false);
    expect(seekToLiveEdge).toHaveBeenCalledOnce(); expect(jumps).toEqual([]);
  } finally { await f.destroy(); }
});

it.each((['paused', 'not live', 'seek', 'history'] as const).flatMap(state => mseShapeNames.map(shape => ({ state, shape }))))(
  'leaves an MSE source alone when $state: $shape', async ({ state, shape }) => {
  const { f, seekToLiveEdge, jumps } = await mse({ paused: state === 'paused', live: state !== 'not live', shape });
  try {
    if (state === 'seek') void f.player.seek(5000).catch(() => {});
    if (state === 'history') await (shape === 'video and audio' ? landAudioVideoHistory(f) : landHistory(f));
    expect(f.player.jumpToLive()).toBe(false);
    expect(seekToLiveEdge).not.toHaveBeenCalled(); expect(jumps).toEqual([]);
  } finally { await f.destroy(); }
});

it.each(['video', 'audio'] as const)('declines CMAF %s beside LOC, on request and automatically', async mseRole => {
  const seekToLiveEdge = vi.fn(() => true);
  const source: MediaSourceLike = { initialize: () => true, appendChunk() {}, endOfStream() {}, reset() {}, destroy() {},
    mediaElement: {}, onFirstFrame: null, onError: null, onStall: null, getTimestampOffset: () => 0, setTimestampOffset() {}, seekToLiveEdge };
  const f = await liveLocFixture({ logLevel: 'none', createMediaSource: () => source, createCmafAssembler: callbacks => new CmafAssembler(callbacks),
    catalog: { tracks: mseRole === 'video' ? [
      { name: 'v', role: 'video', packaging: 'cmaf', isLive: true, codec: 'avc1.64001f',
        initData: Buffer.from(buildInit({ trackId: 1, timescale: 48000, handler: 'vide' })).toString('base64') },
      { name: 'a', role: 'audio', packaging: 'loc', isLive: true, codec: 'opus', samplerate: 48000, channelConfig: '2' },
    ] : [
      { name: 'v', role: 'video', packaging: 'loc', isLive: true, codec: 'avc1.4D4028' },
      { name: 'a', role: 'audio', packaging: 'cmaf', isLive: true, codec: 'mp4a.40.2', samplerate: 48000, channelConfig: '2',
        initData: Buffer.from(buildInit({ trackId: 1, timescale: 48000, handler: 'soun' })).toString('base64') },
    ] } });
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  try {
    f.player.play(); source.onFirstFrame?.(); f.tick(200);
    const loc = mseRole === 'video' ? 'a' : 'v';
    await f.send(loc, 0n); f.tick(1); await f.send(loc, 1n, 0n, 6_000_000n); f.tick(100);
    expect(jumps).toEqual([]);
    expect(f.player.jumpToLive()).toBe(false); expect(seekToLiveEdge).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(cmafShapeNames)('asks the MSE source of CMAF %s to seek, beside unused frame factories', async shape => {
  const { source, seekToLiveEdge, config } = cmafOnly(shape);
  const f = await liveLocFixture(config);
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  try {
    f.player.play(); source.onFirstFrame?.(); f.tick(200);
    expect(f.player.jumpToLive()).toBe(true); expect(seekToLiveEdge).toHaveBeenCalledOnce();
    expect(jumps).toEqual([]); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it.each(Object.entries(locShapes))('jumps a LOC %s backlog on request', async (_shape, { config, tracks }) => {
  const f = await liveLocFixture({ logLevel: 'none', liveJumpThresholdMs: 0, ...config });
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  try {
    f.player.play();
    for (const name of tracks) await f.send(name, 0n);
    f.tick(1);
    for (const name of tracks) await f.send(name, 1n, 0n, 3_000_000n);
    f.tick(1);
    const sync = (f.player as unknown as { syncController: SyncController }).syncController;
    const baseline = () => sync.computeAudioRenderTime(0n)!.renderTimeUs, before = baseline();
    expect(f.player.jumpToLive()).toBe(true);
    expect(baseline()).toBeLessThan(before - 2_000_000);
    expect(jumps).toEqual([]); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});

it.each(Object.entries(locShapes))('jumps a sustained LOC %s backlog automatically', async (_shape, { config, tracks }) => {
  const f = await liveLocFixture({ logLevel: 'none', ...config });
  const jumps: PlayerRecoveryAction[] = [];
  f.player.on('recovery_action', event => { jumps.push(event.action); });
  try {
    f.player.play();
    for (const name of tracks) await f.send(name, 0n);
    f.tick(1);
    for (const name of tracks) await f.send(name, 1n, 0n, 6_000_000n);
    f.tick(1);
    expect(jumps).toEqual([]);
    f.tick(60);
    expect(jumps).toEqual([{ type: 'jump_to_live', trigger: 'latency', byMs: expect.any(Number) }]); expect(f.errors).toEqual([]);
  } finally { await f.close(); }
});
