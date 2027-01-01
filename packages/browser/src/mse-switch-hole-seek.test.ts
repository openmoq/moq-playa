/**
 * The hole a live video switch leaves when the old rendition ran out first.
 * Real MseMediaSource, modeled native buffers. Not a browser claim.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MseMediaSource } from './mse-adapter.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';

type Ranges = [number, number][];
let source: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:hole', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const init = (id: number, handler: 'vide' | 'soun') => buildInit({ trackId: id, timescale: 1000, handler });
const segment = (sec: number) => buildChunk({ trackId: 1, bmdt: BigInt(Math.round(sec * 1000)),
  samples: [{ duration: 100, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });

async function ready(enabled = true, options: { gapJumpMs?: number } = {}) {
  const video = new MockVideoElement();
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { maxAheadSec: Infinity, ...options });
  const jumps: { from: number; to: number }[] = [], recoveries: string[] = [], stalls: (string | undefined)[] = [], errors: string[] = [];
  adapter.onGapJump = i => { jumps.push({ from: i.from, to: i.to }); };
  adapter.onPlayheadRecovery = i => { recoveries.push(i.method); };
  adapter.onStall = (_ms, reason) => { stalls.push(reason); };
  adapter.onError = e => { errors.push(e.message); };
  expect(adapter.initialize({ video: { codec: 'avc1.640028', initData: init(1, 'vide') }, audio: { codec: 'mp4a.40.2', initData: init(2, 'soun') } })).toBe(true);
  source.open(); await settle();
  adapter.setSwitchHoleSeek(enabled);
  const ranges = (v: Ranges, a: Ranges = [[0, 9]]) => {
    source.videoBuffer.buffered = makeTimeRanges(v); source.audioBuffer.buffered = makeTimeRanges(a);
    video.buffered = makeTimeRanges(v.flatMap(([s, e]) => a.map(([t, f]) => [Math.max(s, t), Math.min(e, f)] as [number, number])).filter(([s, e]) => e > s));
  };
  ranges([[0, 3]]);
  adapter.setPlaybackIntent(true); adapter.appendChunk('video', segment(0), 'high', 1n); await settle();
  video.advancePlayback(2); video.fire('timeupdate'); video.seekCount = 0;
  let sec = 4;
  /** One new-rendition append completing with the given ranges, `ms` after the last. */
  const append = async (at: number, v: Ranges, { ms = 100, a = [[0, 9]] as Ranges, track = 'low' } = {}) => {
    await vi.advanceTimersByTimeAsync(ms); video.advancePlayback(at); ranges(v, a);
    adapter.appendChunk('video', segment(sec), track, 9n); sec += 0.1; await settle();
  };
  return { adapter, video, jumps, recoveries, stalls, errors, append };
}

it('seeks in place once the new rendition can play on, while audio still moves the clock', async () => {
  const f = await ready();
  try {
    await f.append(4.2, [[0, 3], [4, 4.3]]); await f.append(4.3, [[0, 3], [4, 4.4]]); await f.append(4.4, [[0, 3], [4, 4.6]]);
    expect(f.video.seekCount, 'under a quarter second ahead').toBe(0);
    await f.append(4.5, [[0, 3], [4, 4.8]]);
    expect(f.video.seekCount).toBe(1); expect(f.video.currentTime).toBe(4.5);
    expect(f.recoveries).toEqual(['seek']); expect(f.jumps).toEqual([]); expect(f.errors).toEqual([]);
    await f.append(4.6, [[0, 3], [4, 5.4]]); await f.append(4.7, [[0, 3], [4, 5.6]]); await f.append(4.8, [[0, 3], [4, 5.8]]);
    expect(f.video.seekCount, 'once per switch').toBe(1);
  } finally { f.adapter.destroy(); }
});

it('lands past the hole when the playhead is short of the new video', async () => {
  const f = await ready();
  try {
    for (const at of [3.3, 3.4, 3.5]) await f.append(at, [[0, 3], [4, 5]]);
    expect(f.video.currentTime).toBeCloseTo(4.01, 5);
    expect(f.jumps).toEqual([{ from: 3.5, to: f.video.currentTime }]); expect(f.stalls).toEqual([]);
  } finally { f.adapter.destroy(); }
});

it('crosses from a clock stopped just short of the hole', async () => {
  const f = await ready();
  try {
    for (let i = 0; i < 3; i++) await f.append(2.9, [[0, 3], [4, 5]]);
    expect(f.jumps).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

const refusals: [string, (f: Awaited<ReturnType<typeof ready>>) => void, Partial<{ v: Ranges; a: Ranges; track: string; at: number }>][] = [
  ['the feature is off', f => f.adapter.setSwitchHoleSeek(false), {}],
  ['frames still advance', f => { f.video.frames += 3; }, {}],
  ['the page is hidden', () => { vi.stubGlobal('document', { hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} }); }, {}],
  ['play intent is withdrawn', f => { f.adapter.setPlaybackIntent(false); f.video.paused = false; }, {}],
  ['the element is paused', f => { f.video.paused = true; }, {}],
  ['the track did not change', () => {}, { track: 'high' }],
  ['the hole is wider than the bound', () => {}, { v: [[0, 1.9], [6, 7]] }],
  ['audio does not reach past the landing', () => {}, { a: [[0, 4.2]] }],
  ['there is no hole', () => {}, { v: [[0, 5]] }],
  ['old video is still playing out', () => {}, { at: 2.8 }],
];
it.each(refusals)('does not seek when %s', async (_name, prepare, o) => {
  const f = await ready();
  try {
    for (let i = 0; i < 6; i++) { prepare(f); await f.append((o.at ?? 3.3) + i * 0.01, o.v ?? [[0, 3], [4, 5]], { ...(o.a ? { a: o.a } : {}), ...(o.track ? { track: o.track } : {}) }); }
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it('a second switch may cross its own hole straight after the first', async () => {
  const f = await ready();
  try {
    for (const at of [3.3, 3.4, 3.5]) await f.append(at, [[0, 3], [4, 5]]);
    expect(f.jumps).toHaveLength(1);
    for (const at of [5.2, 5.3, 5.4]) await f.append(at, [[0, 3], [4, 5], [6, 7]], { track: 'lowest' });
    expect(f.jumps).toHaveLength(2); expect(f.video.currentTime).toBeCloseTo(6.01, 5);
  } finally { f.adapter.destroy(); }
});

it('stays off with gap jumps disabled', async () => {
  const f = await ready(true, { gapJumpMs: 0 });
  try {
    for (const at of [3.3, 3.4, 3.5, 3.6]) await f.append(at, [[0, 3], [4, 5]]);
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it('waits while media of the old track is still queued', async () => {
  const f = await ready();
  try {
    await f.append(3.3, [[0, 3], [4, 5]]); await f.append(3.4, [[0, 3], [4, 5]]);
    source.videoBuffer.autoComplete = false;
    await vi.advanceTimersByTimeAsync(200);
    f.adapter.appendChunk('video', segment(4.2), 'low', 9n);
    f.adapter.appendChunk('video', segment(3), 'high', 2n);
    source.videoBuffer.updating = false; source.videoBuffer.fire('update'); source.videoBuffer.fire('updateend'); await settle();
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it('a hole long after the switch keeps the ordinary wait', async () => {
  const f = await ready();
  try {
    await f.append(2, [[0, 5]]);
    for (let i = 0; i < 16; i++) { await vi.advanceTimersByTimeAsync(1000); f.video.frames += 30; f.video.advancePlayback(2 + i * 0.1); }
    for (const at of [5.3, 5.4, 5.5]) await f.append(at, [[0, 5], [6, 7]]);
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it('crosses the second of two holes when the clock stopped just before it', async () => {
  const f = await ready();
  try {
    f.video.advancePlayback(4.3);
    for (let i = 0; i < 3; i++) await f.append(4.3, [[0, 3], [4, 4.47], [6, 6.6]]);
    expect(f.jumps).toEqual([{ from: 4.3, to: f.video.currentTime }]); expect(f.video.currentTime).toBeCloseTo(6.01, 5);
  } finally { f.adapter.destroy(); }
});

it('plays out the last of a range before crossing the hole after it', async () => {
  const f = await ready();
  try {
    for (const at of [4.3, 4.35, 4.4]) await f.append(at, [[0, 3], [4, 4.47], [6, 6.6]]);
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it.each([2.53, 4])('crosses a %d s switch hole, wider than an ordinary jump may', async width => {
  const f = await ready();
  try {
    for (const at of [3.3, 3.4, 3.5]) await f.append(at, [[0, 3], [3 + width, 4.5 + width]]);
    expect(f.jumps).toHaveLength(1); expect(f.video.currentTime).toBeCloseTo(3.01 + width, 5); expect(f.errors).toEqual([]);
  } finally { f.adapter.destroy(); }
});
