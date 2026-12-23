import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { MseMediaSource } from './mse-adapter.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';

// A playhead stopped at readyState 2 inside media both SourceBuffers hold,
// with video frames flat: the video decoder stopped, not the data. Measured
// after a jump landed on a short video fragment followed by a video-only
// hole: audio carried the clock across the hole, video never resumed, and
// the clock stopped about 3 s later with 8 s or more buffered ahead.
// Only a stall the browser reported (`waiting`, past the detection
// threshold) is eligible.

let source: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:stopped-inside', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const init = (role: 'video' | 'audio') => buildInit({ trackId: role === 'video' ? 1 : 2,
  timescale: 1000, handler: role === 'video' ? 'vide' : 'soun' });
const segment = (pts: number) => buildChunk({ trackId: 1, bmdt: BigInt(pts * 1000),
  samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });

// Measured r41 shape at the stop (times rebased so the stream starts at 0).
const VIDEO: [number, number][] = [[0, 0.1], [6, 6.6], [7, 61]];
const AUDIO: [number, number][] = [[6.003, 17.5], [18.013, 61]];
const ELEMENT: [number, number][] = [[6.003, 6.6], [7, 17.5], [18.013, 61]];
const STOP = 9.55;

async function stopped(opts: { audio?: [number, number][]; element?: [number, number][]; firstFrame?: boolean; waiting?: boolean } = {}) {
  const video = new MockVideoElement(); video.buffered = makeTimeRanges([[0, 12]]);
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { maxAheadSec: Infinity });
  const rungs: number[] = [], errors: Error[] = [];
  adapter.onWedge = info => { rungs.push(info.rung); };
  adapter.onError = error => { errors.push(error); };
  expect(adapter.initialize({ video: { codec: 'avc1.640028', initData: init('video') },
    audio: { codec: 'mp4a.40.2', initData: init('audio') } })).toBe(true);
  source.open(); await settle();
  source.videoBuffer.buffered = makeTimeRanges([[0, 12]]); source.audioBuffer.buffered = makeTimeRanges([[0, 12]]);
  adapter.setPlaybackIntent(true); adapter.appendChunk('video', segment(0), 'video', 7n); await settle();
  expect(video.playCalls).toBe(1); video.seekCount = 0; video.modelSeekLifecycle = true;
  (adapter as unknown as { firstFrameFired: boolean }).firstFrameFired = opts.firstFrame ?? true;
  source.videoBuffer.buffered = makeTimeRanges(VIDEO);
  source.audioBuffer.buffered = makeTimeRanges(opts.audio ?? AUDIO);
  video.buffered = makeTimeRanges(opts.element ?? ELEMENT);
  video.advancePlayback(STOP); video.readyState = 2;
  if (opts.waiting ?? true) video.fire('waiting');   // the browser reports the stall
  return { adapter, video, rungs, errors };
}

it('a playhead stopped at readyState 2 inside media both tracks hold, frames flat, is nudged', async () => {
  const f = await stopped();
  try {
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.rungs).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
    expect(f.video.currentTime).toBeCloseTo(STOP + 0.1, 6);
    expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

// The same shape is an element waiting for a key during a rotation, so the
// later rungs (pulse, forward seek, rebuild error) never follow the nudge here.
it('stops at the nudge while it stays stopped inside: no pulse, no forward seek, no error', async () => {
  const f = await stopped();
  try {
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      f.video.readyState = 2;
    }
    expect(f.rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
    expect(f.video.pauseCalls).toBe(0);
    expect(f.video.currentTime).toBeCloseTo(STOP + 0.1, 6);
    expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

// One nudge until playback has resumed. The nudge itself moves the clock and
// can decode a frame; neither is playback, so the stop that follows must not be
// nudged again or escalated, whatever shape it then shows.
it.each([
  ['the nudge decodes one frame and the clock stops again at readyState 2', (f: Awaited<ReturnType<typeof stopped>>, i: number) => {
    if (i === 0) f.video.frames += 1;
    f.video.readyState = 2;
  }],
  ['the element then claims readyState 3 with frames flat', (f: Awaited<ReturnType<typeof stopped>>) => {
    f.video.readyState = 3;
  }],
  ['the clock creeps under half a second with one frame', (f: Awaited<ReturnType<typeof stopped>>, i: number) => {
    if (i === 0) { f.video.frames += 1; f.video.advancePlayback(STOP + 0.3); f.video.readyState = 3; }
    else f.video.readyState = 2;
  }],
] as const)('after the nudge, no second action when %s', async (_label, after) => {
  const f = await stopped();
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.rungs).toEqual([1]);
    for (let i = 0; i < 20; i++) { after(f, i); await vi.advanceTimersByTimeAsync(1000); }
    expect(f.rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
    expect(f.video.pauseCalls).toBe(0); expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

it('CONTROL: once frames advance with the clock past the nudge, a later stop inside is nudged again', async () => {
  const f = await stopped();
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.rungs).toEqual([1]);
    // Playback resumes for two seconds.
    for (let i = 1; i <= 2; i++) {
      f.video.readyState = 4; f.video.frames += 30; f.video.advancePlayback(STOP + 0.1 + i);
      await vi.advanceTimersByTimeAsync(1000);
    }
    // And stops inside again.
    f.video.readyState = 2; f.video.fire('waiting');
    await vi.advanceTimersByTimeAsync(8000);
    expect(f.rungs).toEqual([1, 1]); expect(f.video.seekCount).toBe(2);
    expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

it.each([
  ['frames still advance', async (f: Awaited<ReturnType<typeof stopped>>) => { f.video.frames += 1; }],
  ['the page is hidden', async () => { vi.stubGlobal('document', { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} }); }],
  ['it is paused', async (f: Awaited<ReturnType<typeof stopped>>) => { f.video.paused = true; }],
  ['readyState is 1', async (f: Awaited<ReturnType<typeof stopped>>) => { f.video.readyState = 1; }],
] as const)('CONTROL: no recovery when %s', async (_label, each) => {
  const f = await stopped();
  try {
    for (let i = 0; i < 8; i++) { await each(f); await vi.advanceTimersByTimeAsync(1000); }
    expect(f.rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

it.each([
  ['audio runs out under 1 s ahead', { audio: [[6.003, 10.3]] as [number, number][], element: [[6.003, 6.6], [7, 10.3]] as [number, number][] }],
  ['the element holds under 1 s ahead', { element: [[6.003, 6.6], [7, 10.3]] as [number, number][] }],
  ['no frame has been shown yet', { firstFrame: false }],
  ['the browser has not reported a stall', { waiting: false }],
] as const)('CONTROL: no recovery when %s', async (_label, opts) => {
  const f = await stopped(opts);
  try {
    await vi.advanceTimersByTimeAsync(8000);
    expect(f.rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});

it('pending native work defers the first rung, which fires once it drains', async () => {
  const f = await stopped();
  let pending = true;
  (f.adapter as unknown as { hasPendingNativeWork(): boolean }).hasPendingNativeWork = () => pending;
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(f.rungs).toEqual([]);
    pending = false;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.rungs).toEqual([1]);
  } finally { f.adapter.destroy(); }
});

// Lab shape (Chrome): the playhead stopped 0.75 s before the end of its range,
// with video continuing past narrow holes (0.2 s) and audio continuous. The stop
// is not at a range end, so no gap path owns it; the edge window inside the
// range is enough when the media continues. A wide hole after the range does not
// count as continuing.
it.each([
  ['continues past narrow holes', [[0, 0.1], [6, 6.6], [7, 10.3], [10.5, 11.3], [11.5, 61]], [1]],
  ['ends at a wide hole', [[0, 0.1], [6, 6.6], [7, 10.3], [13, 61]], []],
] as const)('a stop under 1 s before its range end when the media %s', async (_label, video, expected) => {
  const element = video.filter(([, end]) => end > 6.003).map(([start, end]) => [Math.max(start, 6.003), end] as [number, number]);
  const f = await stopped({ audio: [[6.003, 61]], element });
  source.videoBuffer.buffered = makeTimeRanges(video.map(([s, e]) => [s, e] as [number, number]));
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.rungs).toEqual(expected); expect(f.video.seekCount).toBe(expected.length);
    expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});
