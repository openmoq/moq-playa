import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import type { MediaSourceLike } from './interfaces.js';
import { LivePosition } from './live-position.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());

// Real loopback and renderer, with modeled native decoding and drawing.
it.each([18, 22] as const)('retains the last indexed draw without intermediate reads on draft %i', async draft => {
  let now = 100_000;
  const draw = vi.fn();
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage: draw, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement,
    { clock: { now: () => now } });
  const states: string[] = [];
  renderer.observeFrames(event => { states.push(event.state); });
  const f = await locSeekFixture(draft, false, true, { isLive: true, timeline: [[20_000, [3, 0], 0]],
    playerConfig: { createRenderer: () => renderer } });
  f.decoder.decode = vi.fn((chunk, time, input, timing) => f.decoder.onFrame?.(
    { timestamp: chunk.timestamp, close() {} }, time, chunk.sourceTimestamp, input, timing));
  try {
    for (const [group, object, offset] of [[3n, 0n, 0n], [3n, 1n, 100_000n], [4n, 0n, 1_000_000n]] as const) {
      const stream = await f.server.openSubgroup(200n, group, object, { publisherPriority: 128, hasExtensions: true, endOfGroup: object === 1n || group === 4n });
      await f.server.sendObject(stream, object, Uint8Array.of(0, 0, 0, 2, object === 0n ? 0x65 : 0x41, 0x88),
        encodeLocHeaders({ captureTimestamp: 1_700_000_000_000_000n + offset,
          videoFrameMarking: { independent: object === 0n, startOfFrame: true, endOfFrame: true,
            discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(draft) }));
      await f.server.closeSubgroup(stream); await flush(256);
      for (let tick = 0; tick < 12; tick++) { now += 20_000; f.advance(now); renderer.renderTick(now); }
    }
    now = 2_000_000; renderer.renderTick(now); f.advance(now);
    expect(draw).toHaveBeenCalledTimes(3);
    expect(states).toEqual([]);
    expect(f.player.playbackPositionMs).toBe(20_100);
    await f.updateTimeline([[21_000, [4, 0], 0]]);
    expect(f.player.playbackPositionMs).toBe(21_000);
    // Control: a paused preview may draw, but cannot advance the retained clock.
    f.player.pause();
    renderer.enqueue({ timestamp: 1_700_000_000_000_000, close() {} }, now);
    renderer.renderTick(now);
    expect(draw).toHaveBeenCalledTimes(4);
    expect(f.player.stats.framesRendered).toBe(4);
    expect(states).toEqual([]);
    expect(f.player.playbackPositionMs).toBe(21_000);
  } finally { await f.destroy(); }
});


// Controls: callback delivery is modeled to exercise delayed and hostile adapters.
it('control: paused, retired and failing presentation reads preserve callback accounting', async () => {
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage() {}, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement);
  const f = await locSeekFixture(18, false, true, { isLive: true, timeline: [[20_000, [3, 0], 0]],
    playerConfig: { createRenderer: () => renderer } });
  const callback = renderer.onFrameRendered!;
  const read = vi.spyOn(f.player, 'videoPresentation', 'get').mockImplementation(() => { throw new Error('Unavailable presentation'); });
  try {
    const before = f.player.stats.framesRendered;
    callback(0n, 0);
    expect(read).toHaveBeenCalledOnce();
    expect(f.player.stats.framesRendered).toBe(before + 1);
    f.player.pause(); read.mockClear();
    callback(0n, 0);
    expect(read).not.toHaveBeenCalled();
    expect(f.player.stats.framesRendered).toBe(before + 2);
    await f.destroy(); read.mockClear();
    const retired = f.player.stats.framesRendered;
    callback(0n, 0);
    expect(read).not.toHaveBeenCalled();
    expect(f.player.stats.framesRendered).toBe(retired);
  } finally { read.mockRestore(); await f.destroy(); }
});

it('control: active timeline input and draw retention stay bounded across 1100 frames', async () => {
  let now = 100_000, draws = 0;
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage() { draws++; }, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement,
    { clock: { now: () => now } });
  const events: string[] = []; renderer.observeFrames(event => { events.push(event.state); });
  const timeline = Array.from({ length: 55 }, (_, i) => [20_000 + i * 200, [3 + i, 0], 0] as const);
  const f = await locSeekFixture(22, false, true, { isLive: true, timeline,
    playerConfig: { createRenderer: () => renderer } });
  f.decoder.decode = vi.fn((chunk, time, input, timing) => f.decoder.onFrame?.(
    { timestamp: chunk.timestamp, close() {} }, time, chunk.sourceTimestamp, input, timing));
  const timings: number[] = [];
  try {
    let start = performance.now();
    for (let i = 0; i < 1100; i++) {
      const group = BigInt(3 + Math.floor(i / 20)), object = BigInt(i % 20);
      const stream = await f.server.openSubgroup(200n, group, object, { publisherPriority: 128, hasExtensions: true, endOfGroup: object === 19n });
      await f.server.sendObject(stream, object, Uint8Array.of(0, 0, 0, 2, object === 0n ? 0x65 : 0x41, 0x88),
        encodeLocHeaders({ captureTimestamp: 1_700_000_000_000_000n + BigInt(i) * 10_000n,
          videoFrameMarking: { independent: object === 0n, startOfFrame: true, endOfFrame: true,
            discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(22) }));
      await f.server.closeSubgroup(stream); await flush(64);
      for (let tick = 0; tick < 12; tick++) { now += 20_000; f.advance(now); renderer.renderTick(now); }
      if ((i + 1) % 220 === 0) { timings.push(performance.now() - start); start = performance.now(); }
    }
    expect(draws).toBe(1100);
    expect(f.player.stats.framesRendered).toBe(1100);
    expect(events).toEqual([]);
    expect(f.player.playbackPositionMs).toBe(30_990);
    // Inspect storage only for the explicit bound; behavior above uses real input/draw wiring.
    const { livePosition } = f.player as unknown as { livePosition: LivePosition };
    expect(storage(livePosition).anchors).toHaveLength(512);
    expect(storage(livePosition).placements).toHaveLength(0);
    console.info('frame batches of 220 ms (first warms, remaining measured)', timings);
  } finally { await f.destroy(); }
});

const chunk = (pts: bigint, scale = 1000) => buildChunk({ trackId: 1, bmdt: pts * BigInt(scale) / 1000n,
  samples: [{ duration: scale, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });

it('control: placement history survives a distinct init and overlapping old and new output', () => {
  const assembler = new CmafAssembler({ onSegment() {} });
  assembler.setInitSegment('video', buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
  const source = { mediaElement: { currentTime: 0.5 } } as MediaSourceLike;
  const position = new LivePosition();
  position.appended(assembler, source, assembler.push('video', 'v', 1n, chunk(4000n), undefined, true));
  expect(position.element(source)).toBe(4500);
  assembler.setInitSegment('video', buildInit({ trackId: 1, timescale: 2000, handler: 'vide' }));
  expect(assembler.capturePresentationPlacement('video')).toBeNull();
  Object.assign(source.mediaElement!, { currentTime: 0.75 });
  expect(position.element(source)).toBe(4750);
  assembler.setPresentationPlacement('video', { sourceTimeUs: 10_000_000n, rebasedTimeUs: { numerator: 2_000_000n, denominator: 1n } });
  position.appended(assembler, source, assembler.push('video', 'v', 2n, chunk(10_000n, 2000), undefined, true));
  expect(position.element(source)).toBe(4750);
  Object.assign(source.mediaElement!, { currentTime: 2.5 });
  expect(position.element(source)).toBe(10_500);
});

it('control: placement retention stays bounded across 1100 objects and 69 revisions', () => {
  const assembler = new CmafAssembler({ onSegment() {} });
  const source = { mediaElement: { currentTime: 0 } } as MediaSourceLike;
  const position = new LivePosition(), timings: number[] = [];
  let start = performance.now();
  for (let i = 0; i < 1100; i++) {
    const revision = Math.floor(i / 16), scale = revision % 2 ? 2000 : 1000;
    const mediaStart = 4000 + revision * 32_000, nativeStart = revision * 16_000;
    if (i % 16 === 0) {
      assembler.setInitSegment('video', buildInit({ trackId: 1, timescale: scale, handler: 'vide' }));
      assembler.setPresentationPlacement('video', { sourceTimeUs: BigInt(mediaStart) * 1000n,
        rebasedTimeUs: { numerator: BigInt(nativeStart) * 1000n, denominator: 1n } });
    }
    const pts = mediaStart + i % 16 * 1000;
    position.appended(assembler, source, assembler.push('video', 'v', BigInt(revision), chunk(BigInt(pts), scale), undefined, true));
    Object.assign(source.mediaElement!, { currentTime: (nativeStart + i % 16 * 1000 + 500) / 1000 });
    expect(position.element(source)).toBe(pts + 500);
    if ((i + 1) % 220 === 0) { timings.push(performance.now() - start); start = performance.now(); }
  }
  expect(storage(position).placements).toHaveLength(64);
  position.resetElement();
  expect(storage(position).placements).toHaveLength(0);
  console.info('object batches of 220 ms (first warms, remaining measured)', timings);
});

// Narrow inspection for the deterministic retained-storage bound only.
function storage(position: LivePosition): { anchors: readonly unknown[]; placements: readonly unknown[] } {
  return position as unknown as { anchors: readonly unknown[]; placements: readonly unknown[] };
}
