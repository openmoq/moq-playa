/**
 * A live wide hole while video media is still arriving: the playhead stops at
 * the end of real media, the group behind the hole is still being received, and
 * only short pieces of later groups are buffered ahead while audio is continuous.
 * Real MseMediaSource, modeled native buffers (as mse-exhausted-hole.test.ts).
 * Not a browser claim.
 */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { MseMediaSource } from './mse-adapter.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';

let source: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:probe', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const init = (role: 'video' | 'audio') => buildInit({ trackId: role === 'video' ? 1 : 2, timescale: 1000, handler: role === 'video' ? 'vide' : 'soun' });
const segment = (pts: number) => buildChunk({ trackId: 1, bmdt: BigInt(pts * 1000), samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });

type Ranges = [number, number][];

async function stoppedAtWideHole(liveWait: boolean) {
  const video = new MockVideoElement(); video.buffered = makeTimeRanges([[0, 2]]);
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { maxAheadSec: Infinity });
  const jumps: { to: number }[] = [], errors: Error[] = [];
  adapter.onGapJump = info => { jumps.push(info); };
  adapter.onError = error => { if (!adapter.tryRecoverBufferedGap?.(error)) errors.push(error); };
  expect(adapter.initialize({ video: { codec: 'avc1.640028', initData: init('video') }, audio: { codec: 'mp4a.40.2', initData: init('audio') } })).toBe(true);
  source.open(); await settle();
  adapter.setLiveHoleWait(liveWait);
  source.videoBuffer.buffered = makeTimeRanges([[0, 2]]);
  source.audioBuffer.buffered = makeTimeRanges([[0, 30]]);
  adapter.setPlaybackIntent(true); adapter.appendChunk('video', segment(0), 'video', 7n); await settle();
  // Group 7 is still arriving, so the hole after it is not known lost.
  const release = adapter.retainReceivingGroup('video', 'video', 7n, () => true);
  video.seekCount = 0; video.modelSeekLifecycle = true;
  const setVideo = (ranges: Ranges) => {
    source.videoBuffer.buffered = makeTimeRanges(ranges);
    video.buffered = makeTimeRanges(ranges.filter(([start]) => start < 30));
  };
  setVideo([[0, 2], [8, 8.1], [9, 9.1]]);
  video.advancePlayback(1.8); video.readyState = 2;
  let pts = 10;
  /** Advance in 1 s steps, appending a piece of video each step while `feeding`. */
  const run = async (ms: number, feeding = true) => {
    for (let t = 0; t < ms; t += 1_000) {
      if (feeding) { adapter.appendChunk('video', segment(pts++), 'video', 7n); await settle(); }
      await vi.advanceTimersByTimeAsync(1_000);
    }
  };
  return { adapter, video, jumps, errors, release, setVideo, run };
}

it('control: without the live wait, the hole escalates at the bound while video still arrives', async () => {
  const f = await stoppedAtWideHole(false);
  try {
    // The checks find appends in flight for the first steps, so the hole arms at about 3 s.
    await f.run(12_000);
    expect(f.errors).toEqual([]);
    await f.run(2_000);
    expect(f.jumps).toEqual([]);
    expect(f.errors.map(e => e.name)).toEqual(['MediaGapUnrecoverableError']);
  } finally { f.release(); f.adapter.destroy(); }
});

it('holds while video arrives, then lands on the first range both tracks play for 2 s', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    await f.run(20_000);
    expect(f.errors).toEqual([]); expect(f.jumps).toEqual([]);
    expect(f.video.seekCount).toBe(0);
    // A 1.5 s range is still too short to land on.
    f.setVideo([[0, 2], [8, 8.1], [9, 9.1], [12, 13.5]]);
    await f.run(3_000);
    expect(f.jumps).toEqual([]);
    f.setVideo([[0, 2], [8, 8.1], [9, 9.1], [12, 13.5], [14, 17]]);
    await f.run(2_000);
    expect(f.errors).toEqual([]);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.seekCount).toBe(1);
    expect(f.video.currentTime).toBeCloseTo(14.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('a piece arriving inside a held hole keeps the hold and its landing', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    await f.run(16_000);
    expect(f.errors).toEqual([]);
    // A late piece of an earlier group re-arms the hole candidate at a new next range.
    f.setVideo([[0, 2], [5, 5.1], [8, 8.1], [9, 9.1]]);
    await f.run(1_000);
    f.setVideo([[0, 2], [5, 5.1], [8, 8.1], [9, 9.1], [14, 17]]);
    await f.run(3_000);
    expect(f.errors).toEqual([]);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(14.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('lands when the playhead drifted past the end of video on audio', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    // Audio carried the clock 0.2 s past the last video frame before it stopped.
    f.video.advancePlayback(2.2);
    expect(f.video.currentTime).toBeCloseTo(2.2, 5);
    await f.run(20_000);
    expect(f.errors).toEqual([]); expect(f.jumps).toEqual([]);
    f.setVideo([[0, 2], [8, 8.1], [9, 9.1], [14, 17]]);
    await f.run(2_000);
    expect(f.errors).toEqual([]);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(14.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('does not land where audio does not cover 2 s from the range start', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    source.audioBuffer.buffered = makeTimeRanges([[0, 15]]);
    f.setVideo([[0, 2], [8, 8.1], [14, 17]]);
    await f.run(14_000);
    expect(f.jumps).toEqual([]); expect(f.errors).toEqual([]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 30]]);
    await f.run(2_000);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(14.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('escalates once video stops arriving', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    await f.run(15_000);
    expect(f.errors).toEqual([]);
    await f.run(3_000, false);
    expect(f.errors).toEqual([]);
    await f.run(4_000, false);
    expect(f.jumps).toEqual([]);
    expect(f.errors.map(e => e.name)).toEqual(['MediaGapUnrecoverableError']);
  } finally { f.release(); f.adapter.destroy(); }
});

it('escalates at the hold bound while video keeps arriving with nothing playable', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    // Held from about 13 s, so the 30 s bound passes at about 43 s.
    await f.run(41_000);
    expect(f.errors).toEqual([]);
    await f.run(4_000);
    expect(f.jumps).toEqual([]);
    expect(f.errors.map(e => e.name)).toEqual(['MediaGapUnrecoverableError']);
  } finally { f.release(); f.adapter.destroy(); }
});

// A short hole whose next range is a single frame: landing there cannot play.
const shortHole: Ranges = [[0, 2], [3, 3.033]];

it('control: without the live wait, a short hole jumps onto a one-frame range', async () => {
  const f = await stoppedAtWideHole(false);
  try {
    f.setVideo(shortHole);
    await f.run(6_000);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(3.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('a live short hole waits instead of landing on a one-frame range, then lands where both tracks play', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    f.setVideo(shortHole);
    await f.run(12_000);
    expect(f.jumps).toEqual([]); expect(f.errors).toEqual([]);
    expect(f.video.seekCount).toBe(0);
    f.setVideo([...shortHole, [5, 8]]);
    await f.run(2_000);
    expect(f.errors).toEqual([]);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(5.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('a live short hole whose next range already plays for 2 s jumps after the normal wait', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    f.setVideo([[0, 2], [3, 6]]);
    await f.run(6_000);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(3.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('a live short hole falls back to the plain jump once video stops arriving', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    f.setVideo(shortHole);
    await f.run(10_000);
    expect(f.jumps).toEqual([]);
    await f.run(8_000, false);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(3.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});

it('a live short hole onto a range of 2 s or more keeps the plain jump, whatever audio covers there', async () => {
  const f = await stoppedAtWideHole(true);
  try {
    source.audioBuffer.buffered = makeTimeRanges([[0, 4]]);
    f.setVideo([[0, 2], [3, 6]]);
    await f.run(6_000);
    expect(f.jumps).toHaveLength(1);
    expect(f.video.currentTime).toBeCloseTo(3.01, 5);
  } finally { f.release(); f.adapter.destroy(); }
});
