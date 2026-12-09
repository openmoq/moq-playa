import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { fixture, payloads } from '../test-support/seek-live-mse.js';
import type { MediaSourceLike } from './interfaces.js';
import { LivePosition } from './live-position.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());

// Real loopback and renderer, with modeled native decoding and drawing.
it('live reporting preserves the events seen by a plain renderer observer', async () => {
  let now = 100_000;
  const draw = vi.fn();
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage: draw, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement,
    { clock: { now: () => now } });
  const states: string[] = [];
  renderer.observeFrames(event => { states.push(event.state); });
  const f = await locSeekFixture(18, false, true, { isLive: true, timeline: [[20_000, [3, 0], 0]],
    playerConfig: { createRenderer: () => renderer } });
  f.decoder.decode = vi.fn((chunk, time, input, timing) => f.decoder.onFrame?.(
    { timestamp: chunk.timestamp, close() {} }, time, chunk.sourceTimestamp, input, timing));
  try {
    for (const object of [0n, 1n]) {
      const stream = await f.server.openSubgroup(200n, 3n, object, { publisherPriority: 128, hasExtensions: true, endOfGroup: object === 1n });
      await f.server.sendObject(stream, object, Uint8Array.of(0, 0, 0, 2, object === 0n ? 0x65 : 0x41, 0x88),
        encodeLocHeaders({ captureTimestamp: 1_700_000_000_000_000n + object * 100_000n,
          videoFrameMarking: { independent: object === 0n, startOfFrame: true, endOfFrame: true,
            discardable: false, baseLayerSync: false, temporalId: 0 } }, { wireProfile: locWireProfileForDraft(18) }));
      await f.server.closeSubgroup(stream); await flush(256);
      for (let tick = 0; tick < 12; tick++) { now += 20_000; f.advance(now); renderer.renderTick(now); }
    }
    expect(draw).toHaveBeenCalledTimes(2);
    expect(states).toEqual([]);
    expect(f.player.playbackPositionMs).toBe(20_100);
  } finally { await f.destroy(); }
});

const chunk = (pts: bigint, trackId = 1) => buildChunk({ trackId, bmdt: pts,
  samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });

it('maps the beginning of a multi-fragment object without changing its receipt', () => {
  const assembler = new CmafAssembler({ onSegment() {} });
  assembler.setInitSegment('video', buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
  const first = chunk(4000n), second = chunk(5000n), bytes = new Uint8Array(first.length + second.length);
  bytes.set(first); bytes.set(second, first.length);
  const receipt = assembler.push('video', 'video', 1n, bytes, undefined, true);
  expect(receipt).toMatchObject({ state: 'emitted', sourcePresentationTimeUs: 5_000_000n });
  // Only element time is read from this modeled output.
  const source = { mediaElement: { currentTime: 0 } } as MediaSourceLike;
  const position = new LivePosition(); position.appended(assembler, source, receipt);
  expect(position.element(source)).toBe(4000);
});

it('uses the shared epoch before the first video sample', () => {
  const assembler = new CmafAssembler({ onSegment() {} });
  assembler.setInitSegment('audio', buildInit({ trackId: 2, timescale: 1000, handler: 'soun' }));
  assembler.setInitSegment('video', buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
  assembler.push('audio', 'audio', 1n, chunk(4000n, 2));
  const receipt = assembler.push('video', 'video', 1n, chunk(5000n), undefined, true);
  const source = { mediaElement: { currentTime: 0 } } as MediaSourceLike;
  const position = new LivePosition(); position.appended(assembler, source, receipt);
  expect(position.element(source)).toBe(4000);
});

it.each([false, true])('samples native position on pause without a recent read; earlier read=%s', async earlierRead => {
  const f = await fixture(18, true, undefined, { startPaused: false });
  const element = f.source.mediaElement as { currentTime: number }; element.currentTime = 0;
  try {
    const stream = await f.server.openSubgroup(200n, 3n, 0n, { publisherPriority: 128 });
    await f.server.sendObject(stream, 0n, payloads[0]!); await f.server.closeSubgroup(stream); await flush(256);
    if (earlierRead) expect(f.player.playbackPositionMs).toBe(4000);
    element.currentTime = 1.25; f.player.pause();
    expect(f.player.playbackPositionMs).toBe(5250);
    element.currentTime = 8;
    expect(f.player.playbackPositionMs).toBe(5250);
  } finally { await f.destroy(); }
});

it('maps the first timeline entry while native playback is paused', async () => {
  const f = await fixture(18, true, [], { startPaused: false });
  const element = f.source.mediaElement as { currentTime: number }; element.currentTime = 0.75;
  try {
    const stream = await f.server.openSubgroup(200n, 3n, 0n, { publisherPriority: 128 });
    await f.server.sendObject(stream, 0n, payloads[0]!); await f.server.closeSubgroup(stream); await flush(256);
    const timeline = await f.server.openSubgroup(300n, 1n, 0n, { publisherPriority: 128 });
    const pipe = f.b.uniOut.at(-1)!; pipe.faults.hold = true;
    await f.server.sendObject(timeline, 0n, new TextEncoder().encode(JSON.stringify([[4000, [3, 0], 0]])));
    f.player.pause(); expect(f.player.playbackPositionMs).toBeNull();
    pipe.releaseHeld(); await flush(256); await f.server.closeSubgroup(timeline);
    expect(f.player.playbackPositionMs).toBe(4750);
    element.currentTime = 8;
    expect(f.player.playbackPositionMs).toBe(4750);
  } finally { await f.destroy(); }
});
