import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildInit } from '../../locmaf/test-support/cmaf.js';
import { MseMediaSource } from './mse-adapter.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../test-support/mse-native.js';
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('MediaSource', MockMediaSource);
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
async function fixture(supported = true) {
  const document = Object.assign(new EventTarget(), { hidden: false }); vi.stubGlobal('document', document);
  const video = new MockVideoElement(); video.paused = true; video.modelPlayEvents = true;
  let next = 0; const callbacks = new Map<number, VideoFrameRequestCallback>();
  if (supported) Object.assign(video, {
    requestVideoFrameCallback: (cb: VideoFrameRequestCallback) => { callbacks.set(++next, cb); return next; },
    cancelVideoFrameCallback: (id: number) => callbacks.delete(id),
  });
  const sources: MockMediaSource[] = [];
  vi.stubGlobal('MediaSource', class extends MockMediaSource { constructor() { super(); sources.push(this); } });
  const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
  video.buffered = makeTimeRanges([[0, 5]]); adapter.resumePlayback();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  let time = 0, frames = 0;
  const draw = (gap = 1000 / 30, count = 1) => {
    time += gap; frames += count;
    const cb = callbacks.values().next().value; callbacks.clear();
    expect(cb).toBeTypeOf('function');
    cb!(999999, { presentationTime: time, presentedFrames: frames } as VideoFrameCallbackMetadata);
  };
  const warm = () => { for (let i = 0; i < 31; i++) draw(); };
  return { adapter, video, document, callbacks, draw, warm, sources };
}
it.each([600, 100])('accounts for a coalesced %i ms span without estimating duration', async gap => {
  const f = await fixture(); f.warm(); f.draw(gap, 2);
  expect(f.adapter.freezeCount).toBe(gap === 600 ? 1 : 0);
  expect(f.adapter.totalFreezesDuration).toBe(0);
  f.draw(250); expect(f.adapter.freezeCount).toBe(gap === 600 ? 2 : 1);
  expect(f.adapter.totalFreezesDuration).toBeCloseTo(.25); f.adapter.destroy();
});
it('reanchors falling frame counts and preserves totals when the frame count falls', async () => {
  const f = await fixture(); f.warm(); f.draw(250); f.draw(6000, -30); f.draw(250);
  expect(f.adapter.freezeCount).toBe(1); expect(f.adapter.pauseCount).toBe(0);
  expect(f.adapter.totalFreezesDuration).toBeCloseTo(.25); f.adapter.destroy();
});
it('counts exact long gaps as pauses and modeled element pause and play as continuity', async () => {
  const f = await fixture(); f.warm(); f.video.pause(); await f.video.play(); f.draw(250); f.draw(5001);
  expect(f.adapter.freezeCount).toBe(1); expect(f.adapter.pauseCount).toBe(1);
  expect(f.adapter.totalPausesDuration).toBeCloseTo(5.001); f.adapter.destroy();
});
it.each(['explicit', 'visibility'])('restarts on %s breaks and cancels callbacks on destruction', async cause => {
  const f = await fixture(); f.warm();
  if (cause === 'explicit') f.adapter.breakVideoContinuity();
  else {
    f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
    expect(f.callbacks.size).toBe(0);
    f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange'));
  }
  f.draw(6000); f.draw(250);
  expect(f.adapter.freezeCount).toBe(0); expect(f.adapter.pauseCount).toBe(0);
  f.adapter.destroy(); expect(f.callbacks.size).toBe(0);
});
it('leaves measurements unavailable without frame callbacks', async () => {
  const f = await fixture(false);
  expect(f.adapter.freezeCount).toBeUndefined(); expect(f.adapter.pauseCount).toBeUndefined();
  expect(f.adapter.totalFreezesDuration).toBeUndefined(); expect(f.adapter.totalPausesDuration).toBeUndefined();
  expect(f.callbacks.size).toBe(0); f.adapter.destroy();
});

it('counts a coalesced long outage as a pause without inventing duration or history', async () => {
  const f = await fixture(); f.warm(); f.draw(6000, 2);
  expect(f.adapter.pauseCount).toBe(1); expect(f.adapter.freezeCount).toBe(0);
  expect(f.adapter.totalPausesDuration).toBe(0); expect(f.adapter.totalFreezesDuration).toBe(0);
  f.draw(250); expect(f.adapter.freezeCount).toBe(1);
  f.adapter.destroy();
});
it('ignores a late coalesced callback when frames kept playing', async () => {
  const f = await fixture(); f.warm(); f.draw(6000, 180);
  expect(f.adapter.pauseCount).toBe(0); expect(f.adapter.freezeCount).toBe(0);
  expect(f.adapter.totalPausesDuration).toBe(0); expect(f.adapter.totalFreezesDuration).toBe(0);
  f.adapter.destroy();
});
it('counts a coalesced long span before warm-up as a pause without duration', async () => {
  const f = await fixture(); f.draw(); f.draw(6000, 180);
  expect(f.adapter.pauseCount).toBe(1); expect(f.adapter.freezeCount).toBe(0);
  expect(f.adapter.totalPausesDuration).toBe(0); expect(f.adapter.totalFreezesDuration).toBe(0);
  f.adapter.destroy();
});
it('requires warm-up before judging a coalesced freeze', async () => {
  const f = await fixture(); f.draw(); f.draw(); f.draw(600, 2);
  expect(f.adapter.freezeCount).toBe(0);
  for (let i = 0; i < 4; i++) f.draw();
  f.draw(600, 2); expect(f.adapter.freezeCount).toBe(1);
  expect(f.adapter.totalFreezesDuration).toBe(0); f.adapter.destroy();
});
it('cancels the pending callback on the pause event and registers again on playing', async () => {
  const f = await fixture(); f.warm();
  expect(f.callbacks.size).toBe(1);
  f.video.pause(); f.video.fire('pause'); expect(f.callbacks.size).toBe(0);
  await f.video.play(); expect(f.callbacks.size).toBe(1);
  f.draw(250); expect(f.adapter.freezeCount).toBe(1); f.adapter.destroy();
});
it.each(['pause', 'seek preparation'] as const)('ignores a paused callback after %s without setting an anchor', async cause => {
  const f = await fixture(); f.warm();
  f.adapter.breakVideoContinuity();
  let resume = () => f.adapter.setPlaybackIntent(true);
  if (cause === 'seek preparation') {
    // Model load removing the queued pause event while retaining the frame callback.
    f.video.removeAttribute = name => { if (name === 'src') f.video.src = ''; };
    const load = vi.spyOn(f.video, 'load');
    const resource = f.adapter.beginSeek({}); expect(load).toHaveBeenCalledOnce();
    resource.initialize({ video: { codec: 'avc1.640028',
      initData: buildInit({ trackId: 1, timescale: 1000, handler: 'vide' }) } });
    const native = f.sources.at(-1)!; native.open();
    for (let i = 0; i < 12; i++) await Promise.resolve();
    f.video.buffered = native.videoBuffer.buffered = makeTimeRanges([[0, 5]]);
    f.video.readyState = 2; await resource.position(0);
    resume = () => resource.setPlaybackIntent(true);
    f.adapter.breakVideoContinuity(); f.adapter.setPlaybackIntent(false);
  } else f.video.pause();
  expect(f.video.paused).toBe(true);
  f.draw(6000, cause === 'seek preparation' ? -30 : 1);
  expect(f.adapter.freezeCount).toBe(0); expect(f.adapter.pauseCount).toBe(0);
  expect(f.callbacks.size).toBe(0);
  resume(); await f.video.play(); f.draw(6000);
  expect(f.adapter.pauseCount).toBe(0); expect(f.adapter.freezeCount).toBe(0);
  f.adapter.destroy();
});
