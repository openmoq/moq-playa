/** Real adapter with modeled native buffers and seek events. */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { MseMediaSource } from './mse-adapter.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';

let source: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:resume', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const segment = (pts: number) => buildChunk({ trackId: 1, bmdt: BigInt(pts * 1000), samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
async function ready() {
  const video = new MockVideoElement(); video.removeAttribute = () => { video.src = ''; }; video.buffered = makeTimeRanges([[0, 2]]);
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { maxAheadSec: Infinity, reorderWindowMs: 0 });
  const jumps = vi.fn(), resyncs = vi.fn(), errors = vi.fn();
  adapter.onGapJump = jumps; adapter.onLiveEdgeResync = resyncs; adapter.onError = errors;
  adapter.initialize({ video: { codec: 'avc1.640028', initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) } });
  source.open(); await settle();
  adapter.setPlaybackIntent(true);
  adapter.appendChunk('video', segment(0), 'v', 1n); await settle();
  video.advancePlayback(2.07); video.seekCount = 0; video.modelSeekLifecycle = true;
  const resume = () => {
    adapter.setPlaybackIntent(false); adapter.setPlaybackIntent(true);
    // Optional capability: omission retains the previous resume behavior.
    (adapter as MseMediaSource & { setLiveResumePending?(pending: boolean): void }).setLiveResumePending?.(true);
  };
  const append = async (start: number, evicted = false) => {
    const ranges: Array<[number, number]> = start === 2 ? [[0, 3]] : evicted ? [[start, start + 1]] : [[0, 2], [start, start + 1]];
    source.videoBuffer.buffered = makeTimeRanges(ranges); video.buffered = makeTimeRanges(ranges);
    adapter.appendChunk('video', segment(start), 'v', BigInt(start + 2)); await settle();
  };
  return { adapter, video, jumps, resyncs, errors, resume, append };
}
it('lands at the first resumed range on append without waiting or reporting recovery', async () => {
  const f = await ready();
  try {
    f.resume(); await f.append(15);
    expect(f.video.currentTime).toBe(15); expect(f.video.seekCount).toBe(1);
    expect(f.jumps).not.toHaveBeenCalled(); expect(f.resyncs).not.toHaveBeenCalled(); expect(f.errors).not.toHaveBeenCalled();
  } finally { f.adapter.destroy(); }
});
it('consumes a contiguous resume without seeking across a later unrelated hole', async () => {
  const f = await ready();
  try {
    f.resume(); await f.append(2); await f.append(15);
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});
it.each(['pause', 'native seek', 'owned seek'] as const)('cancels a pending crossing on %s', async action => {
  const f = await ready();
  try {
    f.resume();
    if (action === 'pause') { f.adapter.setPlaybackIntent(false); f.adapter.setPlaybackIntent(true); }
    else if (action === 'native seek') { f.video.currentTime = 1; await settle(); }
    else f.adapter.beginSeek({});
    const seeks = f.video.seekCount;
    await f.append(15); expect(f.video.seekCount).toBe(seeks);
  } finally { f.adapter.destroy(); }
});

it('cancels a pending crossing on a native pause before playback resumes', async () => {
  const f = await ready();
  try {
    f.resume(); await settle(); f.video.pause(); f.video.fire('pause');
    f.adapter.resumePlayback(); await settle(); await f.append(15);
    expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});
it.each(['contiguous', 'hole'] as const)('consumes the first %s append during deferred play', async kind => {
  const f = await ready();
  let release!: () => void;
  try {
    f.video.deferPlay = () => new Promise<void>(resolve => { release = resolve; });
    f.resume(); await f.append(kind === 'contiguous' ? 2 : 15);
    expect(f.video.paused).toBe(true);
    release(); await settle(); f.video.fire('playing');
    if (kind === 'contiguous') {
      f.video.advancePlayback(3); await f.append(15, true);
      expect(f.video.seekCount).toBe(0);
    } else {
      expect(f.video.currentTime).toBe(15); expect(f.video.seekCount).toBe(1);
    }
  } finally { release?.(); f.adapter.destroy(); }
});
it('does not arm during a native seek', async () => {
  const f = await ready();
  try {
    f.video.autoFireSeeked = false; f.video.currentTime = 1; await settle();
    f.resume(); await settle();
    f.video.seeking = false; f.video.fire('seeked');
    const seeks = f.video.seekCount;
    await f.append(15); expect(f.video.seekCount).toBe(seeks);
  } finally { f.adapter.destroy(); }
});
it('leaves an empty buffer unarmed and contains an unavailable buffer at arming', async () => {
  const f = await ready();
  try {
    f.video.buffered = makeTimeRanges([]); f.resume(); await f.append(15);
    expect(f.video.seekCount).toBe(0);
    const ranges = f.video.buffered;
    Object.defineProperty(f.video, 'buffered', { configurable: true, get() { throw new Error('detached'); } });
    expect(() => f.adapter.setLiveResumePending(true)).not.toThrow();
    Object.defineProperty(f.video, 'buffered', { configurable: true, writable: true, value: ranges });
  } finally { f.adapter.destroy(); }
});
it('contains an unavailable buffer during the append observation', async () => {
  const f = await ready();
  try {
    f.resume();
    source.videoBuffer.autoComplete = false;
    f.adapter.appendChunk('video', segment(15), 'v', 17n); await settle();
    const ranges = f.video.buffered;
    let reads = 0;
    Object.defineProperty(f.video, 'buffered', { configurable: true, get() {
      // Only the resume observation fails; the existing chase can still read.
      if (++reads === 1) throw new Error('detached');
      return ranges;
    } });
    source.videoBuffer.updating = false; source.videoBuffer.fire('update');
    expect(() => source.videoBuffer.fire('updateend')).not.toThrow();
    await settle();
    expect(reads).toBeGreaterThan(0);
    expect(f.video.seekCount).toBe(0);
    Object.defineProperty(f.video, 'buffered', { configurable: true, writable: true, value: ranges });
  } finally { f.adapter.destroy(); }
});
it('a buffer reset disarms a pending crossing before replacement media arrives', async () => {
  const f = await ready();
  try {
    f.resume(); f.adapter.reset();
    f.video.advancePlayback(1);
    f.adapter.initialize({ video: { codec: 'avc1.64001f', initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) } });
    await settle(); f.adapter.setPlaybackIntent(true); await settle();
    f.video.seekCount = 0;
    await f.append(15); expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});
