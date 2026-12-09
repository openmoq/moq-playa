import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { MseMediaSource } from './mse-adapter.js';
import { SubscriptionManager } from '../../player/src/subscription-manager.js';
import { buildInit, buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';

let source: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:review', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const segment = (pts: number) => buildChunk({ trackId: 1, bmdt: BigInt(pts * 1000),
  samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
async function ready(gapJumpMs = 2000, options: { reorderWindowMs?: number; maxQueuedChunks?: number } = {}, atPlay?: () => void, callbacks = false, warmup = false) {
  const video = Object.assign(new MockVideoElement(), { duration: Infinity, ended: false }); video.buffered = makeTimeRanges([[0, 7]]);
  let callback: VideoFrameRequestCallback | undefined;
  let presented = 0;
  if (callbacks) Object.assign(video, {
    requestVideoFrameCallback: (cb: VideoFrameRequestCallback) => { callback = cb; return 1; },
    cancelVideoFrameCallback: () => { callback = undefined; },
  });
  const present = (mediaTime: number) => {
    // Only the metadata consumed by the adapter is modeled.
    callback?.(performance.now(), { mediaTime, presentedFrames: ++presented,
      presentationTime: performance.now() } as VideoFrameCallbackMetadata);
  };
  if (atPlay) video.deferPlay = async () => { atPlay(); };
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { gapJumpMs, maxAheadSec: Infinity, ...options });
  const reports: unknown[] = [], jumps: unknown[] = [];
  adapter.onStartupReport = report => { reports.push(report); };
  adapter.onGapJump = report => { jumps.push(report); };
  expect(adapter.initialize({ video: { codec: 'avc1.640028', initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) },
    audio: { codec: 'mp4a.40.2', initData: buildInit({ trackId: 2, timescale: 1000, handler: 'soun' }) } })).toBe(true);
  source.open(); await settle();
  source.videoBuffer.buffered = makeTimeRanges([[0, 7]]); source.audioBuffer.buffered = makeTimeRanges([[0, 7]]);
  adapter.setPlaybackIntent(true); adapter.appendChunk('video', segment(0), 'video', 7n); await settle();
  expect(video.playCalls).toBe(1); expect(reports).toHaveLength(1);
  if (!warmup) { video.fire('playing'); if (callbacks) present(0); }
  video.seekCount = 0;
  const setHole = () => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, 7]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 7]]);
    video.buffered = makeTimeRanges([[0, 1], [2, 7]]);
  };
  return { adapter, video, jumps, setHole, present };
}

it('a frozen native video-only hole with audio coverage eventually seeks', async () => {
  const f = await ready();
  try {
    f.setHole(); f.video.advancePlayback(1.4); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.video.seekCount).toBeGreaterThan(0); expect(f.jumps.length).toBeGreaterThan(0);
  } finally { f.adapter.destroy(); }
});

it('preserves accepted finite gap-fill media while its native append is still in flight', async () => {
  const f = await ready();
  try {
    f.setHole(); f.video.advancePlayback(1.4); source.videoBuffer.autoComplete = false;
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(1), 'video', 7n);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1); expect(source.videoBuffer.updating).toBe(true);
    f.adapter.endOfStream();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
    source.videoBuffer.buffered = makeTimeRanges([[0, 7]]); f.video.buffered = makeTimeRanges([[0, 7]]);
    source.videoBuffer.updating = false; source.videoBuffer.fire('update'); source.videoBuffer.fire('updateend'); await settle();
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
  } finally { f.adapter.destroy(); }
});

it('does not seek a healthy advancing video merely because it crosses an old buffered hole', async () => {
  const f = await ready();
  try {
    f.setHole(); f.video.advancePlayback(0.9); f.video.frames = 100; await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); f.video.frames = 130; f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.video.getVideoPlaybackQuality().totalVideoFrames).toBe(130);
    f.video.advancePlayback(3.1); f.video.frames = 135; await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['continuous', 'paused', 'disabled'] as const)('does not recover an ineligible hole: %s', async mode => {
  const f = await ready(mode === 'disabled' ? 0 : 2000);
  try {
    if (mode !== 'continuous') f.setHole();
    f.video.advancePlayback(1.4); if (mode === 'paused') f.adapter.setPlaybackIntent(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it('advancing native quality counters veto a video-hole recovery even if the playhead sample is frozen', async () => {
  const f = await ready();
  try {
    f.setHole(); f.video.advancePlayback(1.4); f.video.readyState = 2;
    expect(f.adapter.getVideoPlaybackQuality()?.totalVideoFrames).toBe(100);
    for (let i = 0; i < 8; i++) { f.video.frames += 5; await vi.advanceTimersByTimeAsync(1000); }
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each([true, false])('symmetric holes use combined recovery only with a shared successor: %s', async shared => {
  const f = await ready();
  try {
    f.setHole(); source.audioBuffer.buffered = makeTimeRanges(shared ? [[0, 1], [2, 7]] : [[0, 1]]);
    f.video.advancePlayback(1.4); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.video.seekCount).toBe(shared ? 1 : 0); expect(f.jumps).toHaveLength(shared ? 1 : 0);
  } finally { f.adapter.destroy(); }
});

it('a receiving predecessor uses one bounded append deadline then rejects late old media', async () => {
  const f = await ready();
  try {
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(1500);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before);
    f.adapter.endOfStream();
    await vi.advanceTimersByTimeAsync(501);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
    expect(f.adapter.getCommittedGroupFloor('video', 'video')).toBe(8n);
    expect(source.readyState).toBe('ended');
    f.adapter.appendChunk('video', segment(1), 'video', 7n);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
    release(); release();
  } finally { f.adapter.destroy(); }
});

it.each(['release', 'retired'] as const)('%s predecessor evidence returns to the original gap deadline', async mode => {
  const f = await ready();
  try {
    let current = true;
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => current);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(300);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before);
    if (mode === 'release') release();
    else { current = false; f.adapter.appendChunk('video', segment(4), 'video', 9n); }
    await settle();
    expect(source.videoBuffer.appendedPayloads.length).toBeGreaterThan(before);
    expect(f.adapter.getCommittedGroupFloor('video', 'video')).toBeGreaterThanOrEqual(8n);
  } finally { f.adapter.destroy(); }
});

it('clearing a timeline keeps accepted media and floors but cancels old receiving evidence', async () => {
  const f = await ready();
  try {
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(300);
    f.adapter.clearTimeline('video', 'video'); await settle();
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
    expect(f.adapter.getCommittedGroupFloor('video', 'video')).toBe(8n);
    release();
    await vi.advanceTimersByTimeAsync(2500);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
  } finally { f.adapter.destroy(); }
});

it('accepted finite gap fill still queued for timestamp order prevents hole recovery', async () => {
  const f = await ready(2000, { reorderWindowMs: 6000 });
  try {
    f.setHole(); f.video.advancePlayback(1.4); f.video.readyState = 2;
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(2), 'video', 8n);
    f.adapter.endOfStream();
    await vi.advanceTimersByTimeAsync(5000);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before);
    expect(source.readyState).toBe('open');
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['reset', 'retype', 'destroy'] as const)('%s retires receiving evidence and the held timer before late releases', async mode => {
  const f = await ready();
  try {
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(300);
    const before = source.videoBuffer.appendedPayloads.length;
    if (mode === 'destroy') f.adapter.destroy();
    else if (mode === 'retype') await f.adapter.changeType('video', 'avc1.640028', buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
    else f.adapter.reset();
    const after = source.videoBuffer.appendedPayloads.length;
    expect(after).toBe(before + (mode === 'retype' ? 1 : 0));
    release(); release();
    await vi.advanceTimersByTimeAsync(3000);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(after);
  } finally { f.adapter.destroy(); }
});

it('receiving metadata admission is bounded independently of accepted native media', async () => {
  const f = await ready(2000, { maxQueuedChunks: 1 });
  try {
    const irrelevant = f.adapter.retainReceivingGroup('video', 'other', 1n, () => true);
    const declined = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(300);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
    irrelevant(); declined();
  } finally { f.adapter.destroy(); }
});

it('the wedge ladder also preserves an accepted finite append still updating', async () => {
  const f = await ready();
  try {
    f.video.advancePlayback(1.4);
    source.videoBuffer.autoComplete = false;
    f.adapter.appendChunk('video', segment(1), 'video', 7n);
    expect(source.videoBuffer.updating).toBe(true);
    f.adapter.endOfStream();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it('an expired older stream cannot hold later gaps after its group is below the committed floor', async () => {
  const f = await ready();
  try {
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, () => true);
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(2100);
    expect(f.adapter.getCommittedGroupFloor('video', 'video')).toBe(8n);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(5), 'video', 9n);
    await vi.advanceTimersByTimeAsync(300);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
    release();
  } finally { f.adapter.destroy(); }
});

it.each(['single hop', 'sampled inside hole', 'advances after crossing', 'healthy output', 'disabled', 'disabled ordinary wedge'] as const)(
  'observed post-hole freeze recovery: %s', async mode => {
    const f = await ready(mode.startsWith('disabled') ? 0 : 2000);
    const rungs: number[] = [];
    f.adapter.onWedge = info => { rungs.push(info.rung); };
    try {
      f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'sampled inside hole') {
        f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
      }
      f.video.advancePlayback(2.6); f.video.readyState = mode === 'disabled ordinary wedge' ? 3 : 2;
      await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'sampled inside hole') {
        // The sample inside the hole saw the clock playing with frames flat,
        // a frameless carry, so rung 1 fires on the sample that sees the
        // slowing clock at readyState 2. Rung 2 waits from the frozen sample.
        expect(rungs).toEqual([1]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(rungs).toEqual([1]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(rungs).toEqual([1]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(rungs).toEqual([1, 2]); expect(f.jumps).toHaveLength(0);
        return;
      }
      if (mode === 'advances after crossing' || mode === 'healthy output') {
        if (mode === 'healthy output') f.video.frames += 8;
        f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(rungs).toEqual(mode === 'healthy output' || mode === 'disabled' ? [] : [1]);
      expect(f.jumps).toHaveLength(0);
    } finally { f.adapter.destroy(); }
  });

it.each(['entry only', 'entry and crossing', 'later successor progress'] as const)(
  'counter progress during entry/crossing stays potential until a later successor interval: %s', async progress => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.frames += 5; f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
    if (progress !== 'entry only') f.video.frames += 5;
    f.video.advancePlayback(2.6); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
    if (progress === 'later successor progress') {
      f.video.frames += 5; f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(rungs).toEqual(progress === 'later successor progress' ? [] : [1]); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['one-hop', 'inside-then-cross', 'healthy-upper-progress', 'retired-remains-retired'] as const)(
  'crossing-interval counter progress keeps only potential traversal: %s', async mode => {
    const f = await ready(), rungs: number[] = [];
    f.adapter.onWedge = info => { rungs.push(info.rung); };
    try {
      f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'inside-then-cross') {
        f.video.frames = 102; f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
      }
      f.video.frames = 105; f.video.advancePlayback(2.6); f.video.readyState = 2;
      await vi.advanceTimersByTimeAsync(1000);
      expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
      if (mode === 'healthy-upper-progress' || mode === 'retired-remains-retired') f.video.frames = 110;
      f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'retired-remains-retired') {
        f.video.advancePlayback(3.5); await vi.advanceTimersByTimeAsync(1000);
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(rungs).toEqual(mode === 'one-hop' || mode === 'inside-then-cross' ? [1] : []);
      expect(f.jumps).toHaveLength(0);
    } finally { f.adapter.destroy(); }
  });

it.each(['counter reset', 'no observed entry'] as const)('%s cannot inherit a crossing-interval witness', async boundary => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(boundary === 'counter reset' ? 0.9 : 2.4);
    await vi.advanceTimersByTimeAsync(1000);
    f.video.frames = 105; f.video.advancePlayback(2.6); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000);
    if (boundary === 'counter reset') f.video.frames = 95;
    f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(3.5); await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['on entry', 'before entry'] as const)('a quality-counter reset %s invalidates the prior crossing sample', async when => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.frames = 95;
    if (when === 'on entry') f.video.advancePlayback(1.4);
    await vi.advanceTimersByTimeAsync(1000);
    if (when === 'before entry') {
      f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
    }
    f.video.advancePlayback(2.6); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['none', 'audio', 'video'] as const)('completed %s appends preserve an unchanged post-hole witness', async role => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    if (role !== 'none') {
      const buffer = role === 'audio' ? source.audioBuffer : source.videoBuffer;
      const before = buffer.appendedPayloads.length;
      const chunk = role === 'video' ? segment(7) : buildChunk({ trackId: 2, bmdt: 3000n,
        samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
      f.adapter.appendChunk(role, chunk, role, 7n);
      await vi.advanceTimersByTimeAsync(300); await settle();
      expect(buffer.appendedPayloads).toHaveLength(before + 1);
      expect(buffer.updating).toBe(false);
      if (role === 'video') {
        source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, 8]]);
        f.video.buffered = makeTimeRanges([[0, 1], [2, 8]]);
      }
    }
    f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rungs).toEqual([1]); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['audio', 'video'] as const)('pending %s appends veto recovery until settlement without erasing an unchanged hole', async role => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    const buffer = role === 'audio' ? source.audioBuffer : source.videoBuffer;
    buffer.autoComplete = false;
    const before = buffer.appendedPayloads.length;
    const chunk = role === 'video' ? segment(7) : buildChunk({ trackId: 2, bmdt: 3000n,
      samples: [{ duration: 1000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
    f.adapter.appendChunk(role, chunk, role, 7n);
    await vi.advanceTimersByTimeAsync(300);
    expect(buffer.appendedPayloads).toHaveLength(before + 1); expect(buffer.updating).toBe(true);
    f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(6000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
    if (role === 'video') {
      source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, 8]]);
      f.video.buffered = makeTimeRanges([[0, 1], [2, 8]]);
    }
    buffer.updating = false; buffer.fire('update'); buffer.fire('updateend'); await settle();
    await vi.advanceTimersByTimeAsync(5000);
    expect(rungs).toEqual([1]); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['frames', 'pause/resume', 'filled hole', 'changed hole', 'clear', 'reset'] as const)(
  '%s retires an observed post-hole witness before a later freeze', async boundary => {
    const f = await ready(), rungs: number[] = [];
    f.adapter.onWedge = info => { rungs.push(info.rung); };
    try {
      // The sample inside the hole is at readyState 2, so it is not a carry,
      // and the freeze waits the normal deadline for the boundary to retire it.
      f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
      f.video.readyState = 2; f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
      f.video.advancePlayback(2.6); await vi.advanceTimersByTimeAsync(1000);
      if (boundary === 'frames') {
        f.video.frames += 5;
        f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
      } else if (boundary === 'pause/resume') {
        const before = f.video.playCalls;
        f.adapter.setPlaybackIntent(false); expect(f.video.paused).toBe(true);
        f.adapter.setPlaybackIntent(true); await settle();
        expect(f.video.playCalls).toBe(before + 1); expect(f.video.paused).toBe(false);
      } else if (boundary === 'filled hole') {
        const before = source.videoBuffer.appendedPayloads.length;
        f.adapter.appendChunk('video', segment(1), 'video', 7n); await settle();
        expect(source.videoBuffer.appendedPayloads).toHaveLength(before + 1);
        expect(source.videoBuffer.updating).toBe(false);
        source.videoBuffer.buffered = makeTimeRanges([[0, 7]]);
        f.video.buffered = makeTimeRanges([[0, 7]]);
      } else if (boundary === 'changed hole') {
        source.videoBuffer.buffered = makeTimeRanges([[0, 1.5], [2, 7]]);
        f.video.buffered = makeTimeRanges([[0, 1.5], [2, 7]]);
      } else if (boundary === 'clear') f.adapter.clearTimeline('video', 'video');
      else {
        const oldBuffer = source.videoBuffer;
        f.adapter.reset();
        expect(f.adapter.initialize({
          video: { codec: 'avc1.640028', initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) },
          audio: { codec: 'mp4a.40.2', initData: buildInit({ trackId: 2, timescale: 1000, handler: 'soun' }) },
        })).toBe(true);
        await settle(); expect(source.videoBuffer).not.toBe(oldBuffer);
        f.setHole();
      }
      await vi.advanceTimersByTimeAsync(6000);
      expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
    } finally { f.adapter.destroy(); }
  });

// Consecutive downshifts: the first switch leaves a narrow video-only hole
// that the audio clock carries the playhead through, video stays frozen just
// past it at readyState 2, and the next switch retypes to another H.264
// profile. The retype keeps the buffered frames, so the witnessed narrow hole
// still stands and the frozen playhead is still recovered.
it.each(['avc1.640028', 'avc1.4d401e'])('a video retype to %s keeps an observed narrow post-hole witness', async codec => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    await f.adapter.changeType('video', codec, buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs[0]).toBe(1);
    expect(f.video.seekCount).toBeGreaterThan(0);
  } finally { f.adapter.destroy(); }
});

// The audio clock carries the playhead to the end of the buffered video before
// it freezes, so the first frozen sample sees less than a second ahead. Thin
// coverage holds recovery off without retiring the witness; recovery arms once
// the live range grows past the threshold.
it('a narrow post-hole witness survives a frozen sample with thin forward video', async () => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const ranges = (videoEnd: number, audioEnd: number) => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, videoEnd]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, audioEnd]]);
    f.video.buffered = makeTimeRanges([[0, 1], [2, Math.min(videoEnd, audioEnd)]]);
  };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); await vi.advanceTimersByTimeAsync(1000);
    ranges(6.6, 7); f.video.advancePlayback(6.3); await vi.advanceTimersByTimeAsync(1000);
    f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]);
    ranges(9, 9.5);
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs[0]).toBe(1);
    expect(f.video.seekCount).toBeGreaterThan(0);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// After a narrow video-only hole, Chrome keeps the clock running on audio at
// readyState 4 for about 3 s with video frames flat, before it stops at
// readyState 2. The freeze is timed from the first frameless post-hole
// sample, and rung 1 fires on the second.
type AdvancingMode = 'stall' | 'frames' | 'hidden' | 'continuous' | 'wide' | 'creeping';
it.each(['stall', 'frames', 'hidden', 'continuous', 'wide', 'creeping'] as AdvancingMode[])(
  'an advancing clock with flat video frames after a crossed narrow hole: %s', async mode => {
    const f = await ready(), rungs: number[] = [];
    f.adapter.onWedge = info => { rungs.push(info.rung); };
    // A whole stand-in document: the adapter also registers document listeners.
    if (mode === 'hidden') {
      vi.stubGlobal('document', { visibilityState: 'hidden', hidden: true, addEventListener() {}, removeEventListener() {} });
    }
    const lowerEnd = mode === 'continuous' ? 2 : 1, upperStart = mode === 'wide' ? 3.5 : 2;
    source.videoBuffer.buffered = makeTimeRanges(mode === 'continuous' ? [[0, 14]] : [[0, lowerEnd], [upperStart, 14]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 14]]);
    f.video.buffered = makeTimeRanges(mode === 'continuous' ? [[0, 14]] : [[0, lowerEnd], [upperStart, 14]]);
    try {
      f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
      let ct = mode === 'wide' ? 3.6 : 2.1, firedAt = -1;
      for (let i = 0; i < 5; i++) {
        f.video.advancePlayback(ct); if (mode === 'frames') f.video.frames += 30;
        await vi.advanceTimersByTimeAsync(1000);
        if (firedAt < 0 && rungs.length > 0) firedAt = i;
        ct += mode === 'creeping' ? 0.2 : 1;
      }
      if (mode === 'stall') {
        expect(firedAt).toBe(1); expect(rungs[0]).toBe(1);
        // Clock movement permits only one nudge for this hole.
        expect(rungs).toEqual([1]);
      } else {
        expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
      }
      expect(f.jumps).toHaveLength(0);
    } finally { f.adapter.destroy(); }
  });

it('an advancing video stall escalates only while frames stay flat', async () => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, 30]]);
  source.audioBuffer.buffered = makeTimeRanges([[0, 30]]);
  f.video.buffered = makeTimeRanges([[0, 1], [2, 30]]);
  try {
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    let ct = 2.1;
    for (let i = 0; i < 2; i++) { f.video.advancePlayback(ct); ct += 1; await vi.advanceTimersByTimeAsync(1000); }
    expect(rungs).toEqual([1]);
    // The nudge restarts video: frames advance and the episode resets.
    for (let i = 0; i < 6; i++) {
      f.video.advancePlayback(ct); ct += 1; f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
  } finally { f.adapter.destroy(); }
});

// Lab shape: the carry lasts only about 3 s, then the clock stops at
// readyState 2. A deadline started during the carry continues into the
// stopped freeze instead of restarting there: a due rung fires on the sample
// where the clock stops, or (with thin coverage there) on the next frozen
// sample. Near the live edge, the carry runs under a second behind the
// newest video.
it.each(['deep', 'live edge', 'thin at stop'] as const)('an advancing stall keeps its deadline when the clock stops (%s)', async mode => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const set = (videoEnd: number, audioEnd: number) => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, videoEnd]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, audioEnd]]);
    f.video.buffered = makeTimeRanges([[0, 1], [2, Math.min(videoEnd, audioEnd)]]);
  };
  const edge = (ct: number) => mode === 'deep' ? set(14, 14) : set(ct + 0.8, ct + 0.85);
  try {
    edge(0.9); f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    edge(2.1); f.video.advancePlayback(2.1); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000); // crossed
    edge(3.1); f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000); // first frameless sample
    if (mode === 'thin at stop') set(3.6, 3.65); else edge(3.3);
    f.video.advancePlayback(3.3); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual(mode === 'thin at stop' ? [] : [1]);
    set(14, 14); await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// Lab shape: after a downshift the new rung's video can arrive at about real
// time, so the carry runs only 0.2-0.5 s behind the newest video, too little
// to call it an advancing stall. When the clock then stops, the frameless
// carry is the evidence: half a second ahead is enough coverage. The sample
// that sees the clock stopped at readyState 2 fires rung 1 itself, since the
// clock stopped some time since the last sample. Without a carry
// (frames advancing, or a clock that only moved below readyState 3) the stop
// still needs over a second ahead and the normal deadline.
it.each(['carry', 'frames', 'not playing'] as const)('a stop after a thin post-hole carry (%s)', async mode => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const set = (videoEnd: number) => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, videoEnd]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, videoEnd + 0.5]]);
    f.video.buffered = makeTimeRanges([[0, 1], [2, videoEnd]]);
  };
  try {
    set(2.4); f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    if (mode === 'not playing') f.video.readyState = 2;
    for (const ct of [2.1, 3.1]) {
      set(ct + 0.3); f.video.advancePlayback(ct); if (mode === 'frames') f.video.frames += 30;
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([]);
    set(3.9); f.video.advancePlayback(3.3); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000); // stopped
    expect(rungs).toEqual(mode === 'carry' ? [1] : []);
    set(4.1); await vi.advanceTimersByTimeAsync(1000); // first frozen sample
    expect(rungs).toEqual(mode === 'carry' ? [1] : []);
    set(4.2); await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual(mode === 'carry' ? [1] : []);
    expect(f.video.seekCount).toBe(mode === 'carry' ? 1 : 0);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// Lab shape: a second downshift about a second after the first leaves a
// second narrow hole. The clock carries past the first hole with frames flat,
// then crosses the second between samples and is already stopping (readyState
// 2) on the sample that sees it. The carry continues across the second hole,
// so the stop gets the same timing. Frames moving between the two holes end
// the carry, and the stop waits the normal deadline.
it.each(['chained', 'frames between'] as const)('a stop after a thin carry across two holes (%s)', async mode => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const set = (midEnd: number, videoEnd: number) => {
    const video: Array<[number, number]> = [[0, 1], [2, midEnd], ...(videoEnd > 0 ? [[3.5, videoEnd] as [number, number]] : [])];
    source.videoBuffer.buffered = makeTimeRanges(video);
    source.audioBuffer.buffered = makeTimeRanges([[0, Math.max(midEnd, videoEnd) + 0.5]]);
    f.video.buffered = makeTimeRanges(video);
  };
  try {
    set(2.4, 0); f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    set(2.4, 0); f.video.advancePlayback(2.1); await vi.advanceTimersByTimeAsync(1000); // carry past the first hole
    set(3.1, 0); f.video.advancePlayback(2.8); if (mode === 'frames between') f.video.frames += 30;
    await vi.advanceTimersByTimeAsync(1000);
    set(3.1, 4.1); f.video.advancePlayback(3.6); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000); // second hole, stopping
    expect(rungs).toEqual([]);
    set(3.1, 4.3); await vi.advanceTimersByTimeAsync(1000); // first frozen sample
    expect(rungs).toEqual(mode === 'chained' ? [1] : []);
    set(3.1, 4.5); await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual(mode === 'chained' ? [1] : []);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// Lab shape: video arriving slower than real time leaves the playhead past all
// buffered video at every sample while audio carries the clock, so no sample
// sees it inside the post-hole range. The hole is first witnessed on the
// sample where the clock stops, at readyState 2, after moving only 0.1 s. The
// frameless run before it is the carry. Frames advancing during the run, or a
// run that never saw readyState 3, still wait the normal deadline.
it.each(['run', 'frames', 'not playing'] as const)('a stop that first witnesses the hole after a frameless run (%s)', async mode => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const set = (upperEnd: number) => {
    const video: Array<[number, number]> = [[0, 1], ...(upperEnd > 0 ? [[2, upperEnd] as [number, number]] : [])];
    source.videoBuffer.buffered = makeTimeRanges(video);
    source.audioBuffer.buffered = makeTimeRanges([[0, Math.max(upperEnd, 1.6) + 0.6]]);
    f.video.buffered = makeTimeRanges(video);
  };
  try {
    set(0); f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    if (mode === 'not playing') f.video.readyState = 2;
    set(0); f.video.advancePlayback(1.6); if (mode === 'frames') f.video.frames += 30; // past all video
    await vi.advanceTimersByTimeAsync(1000);
    set(2.3); f.video.advancePlayback(2.5); if (mode === 'frames') f.video.frames += 30; // past the upper range
    await vi.advanceTimersByTimeAsync(1000);
    set(3.0); f.video.advancePlayback(2.6); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000); // stops; hole seen
    expect(rungs).toEqual([]);
    set(3.2); await vi.advanceTimersByTimeAsync(1000); // first frozen sample
    expect(rungs).toEqual(mode === 'run' ? [1] : []);
    set(3.3); await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual(mode === 'run' ? [1] : []);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// Lab shape: after a second downshift, the clock outruns the video, carries
// past the first switch hole on audio with frames flat, and stops at the end of
// its range, at the second switch hole's edge. That edge belongs to the
// gap-jump. After the carry it jumps one check after it arms, not after the
// full wait. Frames advancing during the run leave the full wait.
it.each(['carry', 'frames'] as const)('a gap-jump at a hole edge after a frameless carry (%s)', async mode => {
  const f = await ready();
  const set = (video: Array<[number, number]>) => {
    source.videoBuffer.buffered = makeTimeRanges(video);
    source.audioBuffer.buffered = makeTimeRanges([[0, 4.5]]);
    f.video.buffered = makeTimeRanges(video);
  };
  try {
    set([[0, 1]]); f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    set([[0, 1]]); f.video.advancePlayback(1.6); if (mode === 'frames') f.video.frames += 30; // past all video
    await vi.advanceTimersByTimeAsync(1000);
    set([[0, 1], [2, 2.3]]); f.video.advancePlayback(2.4); if (mode === 'frames') f.video.frames += 30; // past the upper range
    await vi.advanceTimersByTimeAsync(1000);
    set([[0, 1], [2, 2.6]]); f.video.advancePlayback(2.55); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000); // stops at the edge
    set([[0, 1], [2, 2.6], [3, 4]]); await vi.advanceTimersByTimeAsync(1000); // the next range lands: armed
    expect(f.jumps).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.jumps).toHaveLength(mode === 'carry' ? 1 : 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.jumps).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

// Lab shape: the gap-jump arms on a check, and its 2 s wait is two check
// intervals. A check that runs a millisecond early still jumps, instead of a
// full interval later.
it('a gap-jump check a millisecond early still jumps on time', async () => {
  const f = await ready();
  const now = performance.now.bind(performance);
  let earlyMs = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() - earlyMs);
  try {
    f.setHole(); f.video.advancePlayback(1.4); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000); // armed
    earlyMs = 1;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.jumps).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000); // 1999 ms after arming by the clock
    expect(f.jumps).toHaveLength(1); expect(f.video.seekCount).toBe(1);
  } finally { clock.mockRestore(); f.adapter.destroy(); }
});

// Lab shape: a buffer append is often in flight at the check where rung 1
// falls due. Rung 1 is retried once that work completes, not a second later.
it('a due advancing-stall rung held by an in-flight append fires once it completes', async () => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  source.videoBuffer.buffered = makeTimeRanges([[0, 1], [2, 30]]);
  source.audioBuffer.buffered = makeTimeRanges([[0, 30]]);
  f.video.buffered = makeTimeRanges([[0, 1], [2, 30]]);
  try {
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.1); await vi.advanceTimersByTimeAsync(1000); // first frameless sample
    source.videoBuffer.autoComplete = false;
    f.adapter.appendChunk('video', segment(1), 'video', 7n);
    expect(source.videoBuffer.updating).toBe(true);
    f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000); // due, but held
    expect(rungs).toEqual([]);
    source.videoBuffer.updating = false; source.videoBuffer.fire('update'); source.videoBuffer.fire('updateend');
    await settle();
    await vi.advanceTimersByTimeAsync(300);
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// Two downshifts in quick succession leave two narrow video holes back to
// back. The audio clock carries the playhead across both at full readiness,
// and the short range between them can pass between two samples, so no
// sample sees the playhead in the range just below the later hole. The
// crossing is still witnessed from the last covered point before the first
// hole, when every hole crossed since is narrow and audio covered the span.
it.each([
  ['narrow then narrow', [[0, 1], [1.3, 1.9]], true],
  ['wide then narrow', [[0, 1], [3.3, 3.9]], false],
] as const)('a crossing of chained holes (%s) is witnessed from the last covered point', async (_name, lower, acts) => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const top = lower[1][1] + 0.3;
  const ranges = (videoEnd: number) => {
    const video: Array<[number, number]> = [[lower[0][0], lower[0][1]], [lower[1][0], lower[1][1]], [top, videoEnd]];
    source.videoBuffer.buffered = makeTimeRanges(video);
    source.audioBuffer.buffered = makeTimeRanges([[0, videoEnd + 0.5]]);
    f.video.buffered = makeTimeRanges(video);
  };
  try {
    ranges(top + 1); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(lower[1][1] + 0.1); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(top + 0.6); await vi.advanceTimersByTimeAsync(1000);
    f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]);
    ranges(top + 4);
    await vi.advanceTimersByTimeAsync(6000);
    if (acts) { expect(rungs[0]).toBe(1); expect(f.video.seekCount).toBeGreaterThan(0); }
    else expect(rungs).toEqual([]);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// A switch during startup can leave one hole wider than the jump bound. The
// audio clock carries the playhead across it and on into the upper range,
// where it freezes with under a second of video ahead. Thin coverage holds
// recovery off without retiring the witness, as for a narrow hole.
it('a witnessed wide-hole crossing survives a frozen sample with thin forward video', async () => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const actions: unknown[] = [], positions: number[] = [];
  (f.adapter as any).onPlayheadRecovery = (info: unknown) => {
    actions.push(info); positions.push(f.video.currentTime);
  };
  const ranges = (videoEnd: number) => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [3.4, videoEnd]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, videoEnd + 0.5]]);
    f.video.buffered = makeTimeRanges([[0, 1], [3.4, videoEnd]]);
  };
  try {
    ranges(4.4); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(1.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(3.8); await vi.advanceTimersByTimeAsync(1000);
    f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]);
    ranges(9);
    await vi.advanceTimersByTimeAsync(8000);
    expect(rungs[0]).toBe(1);
    expect(actions).toEqual([{ rung: 1, method: 'seek' }]);
    expect(positions).toEqual([3.8]);
    expect(f.video.seekCount).toBeGreaterThan(0);
  } finally { f.adapter.destroy(); }
});

// The first watchdog sample comes a full interval after playback starts. A
// switch during startup can leave a hole the audio clock carries the playhead
// into before that sample, so no sample ever sees it in the lower range. The
// start position is the covered point the crossing is witnessed from.
it.each([
  ['narrow', 1.6, [2.2, 2.5]],
  ['wide', 3.4, [2.4, 3.8]],
] as const)('a %s hole crossed before the first watchdog sample is witnessed from the start position', async (_name, upper, steps) => {
  // Startup plays from inside the first video range.
  const f = await ready(2000, {}, () => { source.videoBuffer.buffered = makeTimeRanges([[0, 1]]); }), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const ranges = (videoEnd: number) => {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1], [upper, videoEnd]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, videoEnd + 0.5]]);
    f.video.buffered = makeTimeRanges([[0, 1], [upper, videoEnd]]);
  };
  try {
    ranges(upper + 1); f.video.advancePlayback(1.2); await vi.advanceTimersByTimeAsync(1000);
    for (const t of steps) { f.video.advancePlayback(t); await vi.advanceTimersByTimeAsync(1000); }
    f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([]);
    ranges(upper + 6);
    await vi.advanceTimersByTimeAsync(8000);
    expect(rungs[0]).toBe(1);
    expect(f.video.seekCount).toBeGreaterThan(0);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

// A later downshift can leave a second narrow video hole just under a second
// past where the clock stopped. The capped range must not hold recovery off
// for good: media past a hole within the jump bound counts as coverage, as
// long as the playhead stays outside the gap-jump edge window. Inside that
// window the gap-jump owns recovery. A wider later hole does not count.
it.each(['narrow', 'no nudge room', 'wide'] as const)('a frozen playhead before a later %s hole', async mode => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  const capEnd = mode === 'no nudge room' ? 3.6 : 4.5, nextStart = mode === 'wide' ? 7 : capEnd + 0.5;
  const ranges: Array<[number, number]> = [[0, 1], [2, capEnd], [nextStart, 14]];
  source.videoBuffer.buffered = makeTimeRanges(ranges);
  source.audioBuffer.buffered = makeTimeRanges([[0, 14]]);
  f.video.buffered = makeTimeRanges(ranges);
  try {
    f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.1); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(3.508); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(6000);
    if (mode === 'narrow') {
      expect(rungs[0]).toBe(1); expect(f.video.seekCount).toBeGreaterThan(0);
      expect(f.video.currentTime).toBeLessThan(capEnd); expect(f.jumps).toHaveLength(0);
    } else if (mode === 'no nudge room') {
      expect(rungs).toEqual([]); expect(f.jumps).toHaveLength(1);
    } else {
      expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
    }
  } finally { f.adapter.destroy(); }
});

// A frozen playhead inside the edge window belongs to the gap-jump even
// when media beyond a narrow hole would otherwise qualify it for a wedge.
it.each([5000, 8000])('a frozen playhead before a combined hole waits for the %d ms gap-jump', async gapJumpMs => {
  const f = await ready(gapJumpMs), rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  try {
    const ranges: Array<[number, number]> = [[0, 4.3], [4.8, 14]];
    source.videoBuffer.buffered = makeTimeRanges(ranges);
    source.audioBuffer.buffered = makeTimeRanges(ranges);
    f.video.buffered = makeTimeRanges(ranges); f.video.modelSeekLifecycle = true;
    f.video.advancePlayback(3); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(4); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 16 && f.jumps.length === 0 && errors.length === 0; i++) await vi.advanceTimersByTimeAsync(1000);
    expect.soft(rungs).toEqual([]); expect.soft(errors).toEqual([]); expect(f.jumps).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

it('a witnessed post-hole freeze before a later hole waits for the gap-jump', async () => {
  const f = await ready(4000), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    const ranges: Array<[number, number]> = [[0, 1], [2, 4.3], [4.8, 14]];
    source.videoBuffer.buffered = makeTimeRanges(ranges);
    source.audioBuffer.buffered = makeTimeRanges([[0, 14]]);
    f.video.buffered = makeTimeRanges(ranges); f.video.modelSeekLifecycle = true;
    f.video.advancePlayback(0.9); f.video.frames += 30; await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(4); f.video.readyState = 2; await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 12 && f.jumps.length === 0; i++) await vi.advanceTimersByTimeAsync(1000);
    expect.soft(rungs).toEqual([]); expect(f.jumps).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

// A switch commit can retype (a prefetched init is applied even for the same
// codec) after the playhead has run past the old video but before the new
// rendition's first range lands. The retype keeps the coded frames, so the
// covered position observed before the hole still anchors the late witness.
it.each(['avc1.640028', 'avc1.4d401e'])('a retype to %s before the upper range lands keeps the covered position', async codec => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    source.videoBuffer.buffered = makeTimeRanges([[0, 1]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 7]]);
    f.video.buffered = makeTimeRanges([[0, 1]]);
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(1.4); await vi.advanceTimersByTimeAsync(1000);
    await f.adapter.changeType('video', codec, buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }));
    f.setHole(); f.video.advancePlayback(2.6); await vi.advanceTimersByTimeAsync(1000);
    f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs[0]).toBe(1);
    expect(f.video.seekCount).toBeGreaterThan(0);
    expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['progress', 'quality', 'historical', 'pending'] as const)('post-hole recovery refuses %s without a continuing frozen crossing witness', async mode => {
  const f = await ready();
  const rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(mode === 'historical' ? 2.4 : 0.9);
    await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.6); f.video.readyState = 2;
    if (mode === 'pending') {
      source.videoBuffer.autoComplete = false;
      f.adapter.appendChunk('video', segment(1), 'video', 7n);
    }
    for (let i = 0; i < 6; i++) {
      if (mode === 'progress') f.video.advancePlayback(2.6 + i * 0.1);
      if (mode === 'quality') f.video.frames += 5;
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.jumps).toHaveLength(0);
  } finally { f.adapter.destroy(); }
});

it.each(['alias reuse', 'connection replacement'] as const)('%s cannot inherit the former receiving registration', async mode => {
  const f = await ready();
  try {
    const manager = new SubscriptionManager(), oldConnection = {}, nextConnection = {};
    manager.registerTrack(10n, 'video', 'video', 'cmaf', { sourceConnection: oldConnection, namespace: ['old', 'camera'] });
    const captured = manager.captureRoute(10n)!;
    const release = f.adapter.retainReceivingGroup('video', 'video', 7n, captured);
    const before = source.videoBuffer.appendedPayloads.length;
    f.adapter.appendChunk('video', segment(3), 'video', 8n);
    await vi.advanceTimersByTimeAsync(300);
    expect(source.videoBuffer.appendedPayloads).toHaveLength(before);
    manager.registerTrack(10n, 'video', 'video', 'cmaf', {
      sourceConnection: mode === 'alias reuse' ? oldConnection : nextConnection, namespace: ['new', 'camera'],
    });
    expect(captured()).toBe(false);
    f.adapter.appendChunk('video', segment(4), 'video', 9n); await settle();
    expect(source.videoBuffer.appendedPayloads.length).toBeGreaterThan(before);
    release();
  } finally { f.adapter.destroy(); }
});

it('a user seek settled between samples cannot fabricate a post-hole crossing', async () => {
  const f = await ready(); const rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.fire('seeking'); f.video.advancePlayback(2.6); f.video.readyState = 2; f.video.fire('seeked');
    await vi.advanceTimersByTimeAsync(6000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it.each([true, false])('owned asynchronous seeks (settles: %s) retain the post-hole witness through all bounded wedge rungs', async settles => {
  const f = await ready(); const rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.modelSeekLifecycle = true; f.video.autoFireSeeked = settles;
    f.video.advancePlayback(2.6); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(15000);
    expect(rungs).toEqual([1, 2, 3, 4]);
    expect(errors.map(error => error.name)).toEqual(['PlayheadWedgeError']);
  } finally { f.adapter.destroy(); }
});


// Modeled native buffers and presentation callbacks; all timing is virtual.
it.each(['running', 'creeping'] as const)('one nudge survives a %s clock until a stop', async mode => {
  const f = await ready(), rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [2, 60]]);
  source.audioBuffer.buffered = makeTimeRanges([[0, 60]]);
  try {
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 14; i++) {
      f.video.readyState = mode === 'creeping' && i > 0 ? 2 : 4;
      if (mode === 'creeping') source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [2, i === 0 ? 2.4 : 60]]);
      f.video.advancePlayback(2.1 + i * (mode === 'creeping' ? 0.1 : 1));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
    expect(f.video.pauseCalls).toBe(0); expect(errors).toEqual([]);
    f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(10000);
    expect(rungs).toEqual([1, 2, 3, 4]); expect(errors).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

it.each(['past', 'before', 'warmup', 'continuity'] as const)('presented media time governs recovery: %s', async mode => {
  const f = await ready(2000, {}, undefined, true, mode === 'warmup'), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.video.fire('playing');
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    if (mode === 'continuity') f.adapter.breakVideoContinuity();
    for (let i = 0; i < 3; i++) {
      f.video.advancePlayback(2.1 + i);
      if (mode === 'past' || mode === 'before') f.present(mode === 'past' ? 2 : 0.9);
      // Decoded counters can move without any output past the hole.
      if (mode === 'before') f.video.frames += 30;
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual(mode === 'before' ? [1] : []);
    expect(f.video.seekCount).toBe(mode === 'before' ? 1 : 0);
  } finally { f.adapter.destroy(); }
});

it('waits for playback evidence without frame callbacks during warm-up', async () => {
  const f = await ready(2000, {}, undefined, false, true), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    for (const ct of [2.1, 3.1, 4.1]) { f.video.advancePlayback(ct); await vi.advanceTimersByTimeAsync(1000); }
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it.each(['sample', 'retry', 'shown'] as const)('visibility retires a pending episode: %s', async mode => {
  const listeners = new Set<() => void>();
  const doc = { visibilityState: 'visible', hidden: false,
    addEventListener: (name: string, cb: () => void) => { if (name === 'visibilitychange') listeners.add(cb); },
    removeEventListener: (_name: string, cb: () => void) => { listeners.delete(cb); } };
  vi.stubGlobal('document', doc);
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.1); await vi.advanceTimersByTimeAsync(1000);
    source.videoBuffer.autoComplete = false;
    f.adapter.appendChunk('video', segment(1), 'video', 7n);
    f.video.advancePlayback(3.1); await vi.advanceTimersByTimeAsync(1000);
    doc.hidden = true; doc.visibilityState = 'hidden';
    // A queued retry must check visibility even before the event is delivered.
    if (mode !== 'retry') for (const listener of listeners) listener();
    source.videoBuffer.updating = false; source.videoBuffer.fire('updateend'); await settle();
    if (mode === 'shown') {
      doc.hidden = false; doc.visibilityState = 'visible';
      for (const listener of listeners) listener();
    }
    await vi.advanceTimersByTimeAsync(mode === 'retry' ? 300 : 1000);
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0);
  } finally { f.adapter.destroy(); }
});

it.each([false, true])('a distinct hole gets its own nudge (frames between: %s)', async framesBetween => {
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.setHole(); f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    for (const ct of [2.1, 3.1, 3.2, 3.3]) {
      f.video.readyState = ct === 2.1 ? 4 : 2;
      source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [2, ct === 2.1 ? 2.4 : 7]]);
      f.video.advancePlayback(ct); await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([1]);
    if (framesBetween) f.video.frames += 30;
    f.video.readyState = 4;
    f.video.advancePlayback(3.9); await vi.advanceTimersByTimeAsync(1000);
    source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [2, 4], [5, 15]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 15]]);
    for (const ct of [5.1, 6.1]) { f.video.advancePlayback(ct); await vi.advanceTimersByTimeAsync(1000); }
    expect(rungs).toEqual([1, 1]); expect(f.video.seekCount).toBe(2);
  } finally { f.adapter.destroy(); }
});


it.each([false, true])('unshaped healthy playback has no advancing nudges (callbacks: %s)', async callbacks => {
  const f = await ready(2000, {}, undefined, callbacks), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    for (let i = 0; i < 30; i++) {
      source.videoBuffer.buffered = source.audioBuffer.buffered = f.video.buffered = makeTimeRanges([[0, i + 8]]);
      f.video.advancePlayback(i + 0.5); f.video.frames += 30;
      if (callbacks) f.present(i + 0.5);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([]); expect(f.video.seekCount).toBe(0); expect(f.video.pauseCalls).toBe(0);
  } finally { f.adapter.destroy(); }
});


it.each([false, true])('ordinary recovery consumes frame progress once (callbacks: %s)', async callbacks => {
  const f = await ready(2000, {}, undefined, callbacks), rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  try {
    f.video.advancePlayback(1); if (callbacks) f.present(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rungs).toEqual([1]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(rungs).toEqual([1, 2, 3, 4]); expect(errors).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});

it.each([false, true])('an ordinary stopped episode survives hiding and showing (callbacks: %s)', async callbacks => {
  const listeners = new Set<() => void>();
  const doc = { visibilityState: 'visible', hidden: false,
    addEventListener: (name: string, cb: () => void) => { if (name === 'visibilitychange') listeners.add(cb); },
    removeEventListener: (_name: string, cb: () => void) => { listeners.delete(cb); } };
  vi.stubGlobal('document', doc);
  const f = await ready(2000, {}, undefined, callbacks), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    f.video.advancePlayback(1.1); if (callbacks) f.present(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(rungs).toEqual([]);
    doc.hidden = true; doc.visibilityState = 'hidden'; for (const cb of listeners) cb();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    doc.hidden = false; doc.visibilityState = 'visible'; for (const cb of listeners) cb();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rungs).toEqual([1, 2]); expect(f.video.pauseCalls).toBe(1);
  } finally { f.adapter.destroy(); }
});

it.each([false, true])('a stopped clock waits a full deadline after its running-clock nudge (hidden: %s)', async hidden => {
  const doc = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible' });
  vi.stubGlobal('document', doc);
  const f = await ready(), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [2, 30]]);
  source.audioBuffer.buffered = makeTimeRanges([[0, 30]]);
  try {
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    for (const ct of [2.1, 3.1, 4.1, 5.1, 6.1, 7.1]) {
      f.video.advancePlayback(ct); await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rungs).toEqual([1]);
    f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000); // First observation of the stop.
    expect(rungs).toEqual([1]);
    if (hidden) { doc.hidden = true; doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); }
    await vi.advanceTimersByTimeAsync(2499);
    expect(rungs).toEqual([1]); expect(f.video.pauseCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(501); // First scheduled sample after the deadline.
    expect(rungs).toEqual([1, 2]); expect(f.video.pauseCalls).toBe(1);
  } finally { f.adapter.destroy(); }
});

it.each(['seek', 'reset', 'timeline'] as const)('a %s boundary cannot lend an old presented frame to a lower hole', async boundary => {
  const f = await ready(2000, {}, undefined, true), rungs: number[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  try {
    source.videoBuffer.buffered = source.audioBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 12]]);
    f.video.advancePlayback(8); f.present(8); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(0.9);
    if (boundary === 'seek') { f.video.fire('seeking'); f.video.fire('seeked'); }
    else if (boundary === 'timeline') f.adapter.clearTimeline('video', 'video');
    else {
      f.adapter.reset();
      expect(f.adapter.initialize({ video: { codec: 'avc1.640028', initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) },
        audio: { codec: 'mp4a.40.2', initData: buildInit({ trackId: 2, timescale: 1000, handler: 'soun' }) } })).toBe(true);
      source.open(); await settle();
      source.videoBuffer.buffered = source.audioBuffer.buffered = makeTimeRanges([[0, 7]]);
      f.adapter.appendChunk('video', segment(0), 'video', 7n); await settle();
      f.video.fire('playing'); f.video.seekCount = 0;
    }
    f.setHole(); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(2.1); await vi.advanceTimersByTimeAsync(1000);
    f.present(0.9);
    for (const ct of [3.1, 4.1]) { f.video.advancePlayback(ct); await vi.advanceTimersByTimeAsync(1000); }
    expect(rungs).toEqual([1]); expect(f.video.seekCount).toBe(1);
  } finally { f.adapter.destroy(); }
});

it.each([false, true])('a wide stopped hole retains its bounded ladder while hidden (callbacks: %s)', async callbacks => {
  const doc = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible' });
  vi.stubGlobal('document', doc);
  const f = await ready(2000, {}, undefined, callbacks), rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  try {
    source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [4, 12]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 12]]);
    f.video.advancePlayback(0.9); if (callbacks) f.present(0.9);
    await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(4.1); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(2000);
    doc.hidden = true; doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(13000);
    expect(rungs).toEqual([1, 4]); expect(f.video.seekCount).toBe(1);
    expect(f.video.currentTime).toBe(4.1); expect(f.video.pauseCalls).toBe(0); expect(errors).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});


it.each(['gap', 'nudge', 'long gap', 'long nudge'] as const)('recovery preserves measured presentation outage: %s', async kind => {
  const f = await ready(2000, {}, undefined, true);
  try {
    f.video.modelSeekLifecycle = true;
    f.video.advancePlayback(0.9);
    for (let i = 0; i < 31; i++) {
      await vi.advanceTimersByTimeAsync(33); f.video.frames++; f.present(0.9);
    }
    const began = performance.now();
    if (kind.includes('gap')) { f.setHole(); f.video.readyState = 2; }
    f.video.advancePlayback(1.4);
    for (let i = 0; i < 60 && f.video.seekCount === 0; i++) await vi.advanceTimersByTimeAsync(100);
    expect(f.video.seekCount).toBe(1);
    expect(f.jumps).toHaveLength(kind.includes('gap') ? 1 : 0);
    if (kind.startsWith('long')) await vi.advanceTimersByTimeAsync(6000);
    f.video.frames++; f.present(f.video.currentTime);
    const elapsed = (performance.now() - began) / 1000;
    if (kind.startsWith('long')) {
      expect(f.adapter.pauseCount).toBe(1); expect(f.adapter.totalPausesDuration).toBeCloseTo(elapsed);
    } else {
      expect(f.adapter.freezeCount).toBe(1); expect(f.adapter.totalFreezesDuration).toBeCloseTo(elapsed);
    }
  } finally { f.adapter.destroy(); }
});

it.each(['audio timeline', 'requested live jump'] as const)('%s preserves measured totals and later freeze sensitivity', async boundary => {
  const f = await ready(2000, {}, undefined, true);
  try {
    f.video.modelSeekLifecycle = true;
    f.video.advancePlayback(0.9);
    for (let i = 0; i < 31; i++) {
      await vi.advanceTimersByTimeAsync(33); f.video.frames++; f.present(0.9);
    }
    await vi.advanceTimersByTimeAsync(250); f.present(0.9);
    expect(f.adapter.freezeCount).toBe(1); expect(f.adapter.totalFreezesDuration).toBeCloseTo(0.25);
    if (boundary === 'audio timeline') f.adapter.clearTimeline('audio', 'audio');
    else { expect(f.adapter.seekToLiveEdge()).toBe(true); expect(f.video.seekCount).toBe(1); }
    await settle(); await vi.advanceTimersByTimeAsync(33); f.present(f.video.currentTime);
    expect(f.adapter.freezeCount).toBe(1); expect(f.adapter.totalFreezesDuration).toBeCloseTo(0.25);
    await vi.advanceTimersByTimeAsync(1000); f.present(f.video.currentTime);
    expect(f.adapter.freezeCount).toBe(2); expect(f.adapter.totalFreezesDuration).toBeCloseTo(1.25);
  } finally { f.adapter.destroy(); }
});

it.each([false, true])('a wide hole first crossed while hidden keeps its bounded ladder (callbacks: %s)', async callbacks => {
  const doc = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible' });
  vi.stubGlobal('document', doc);
  const f = await ready(2000, {}, undefined, callbacks), rungs: number[] = [], errors: Error[] = [];
  f.adapter.onWedge = info => { rungs.push(info.rung); };
  f.adapter.onError = error => { errors.push(error); };
  try {
    source.videoBuffer.buffered = f.video.buffered = makeTimeRanges([[0, 1], [4, 12]]);
    source.audioBuffer.buffered = makeTimeRanges([[0, 12]]);
    doc.hidden = true; doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
    f.video.advancePlayback(0.9); await vi.advanceTimersByTimeAsync(1000);
    f.video.advancePlayback(4.1); f.video.readyState = 2;
    await vi.advanceTimersByTimeAsync(15000);
    expect(rungs).toEqual([1, 4]); expect(f.video.seekCount).toBe(1);
    expect(f.video.currentTime).toBe(4.1); expect(f.video.pauseCalls).toBe(0); expect(errors).toHaveLength(1);
  } finally { f.adapter.destroy(); }
});
