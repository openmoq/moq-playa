import { expect, it, vi } from 'vitest';
import { WebAudioOutput } from './webaudio-output.js';
import { DeferredAudioOutput } from './deferred-audio-output.js';

function fixture() {
  const values = { underrunDuration: 0.25, underrunEvents: 2, totalDuration: 12,
    averageLatency: 0.03, minimumLatency: 0.01, maximumLatency: 0.05 };
  const resetLatency = vi.fn();
  // Model prototype attributes: spreading the native object would lose them.
  const native = Object.create(values) as typeof values & { resetLatency: () => void };
  native.resetLatency = resetLatency;
  const read = vi.fn(() => native);
  const context = { destination: {}, get playbackStats() { return read(); } };
  const output = new WebAudioOutput(context as unknown as AudioContext);
  return { values, native, read, resetLatency, context, output };
}

it('copies all six context attributes only on read without resetting latency', () => {
  const f = fixture();
  expect(f.read).not.toHaveBeenCalled();
  const copy = f.output.audioContextPlaybackStats;
  expect(copy).toEqual(f.values);
  expect(copy).not.toBe(f.native);
  expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  f.values.underrunEvents = 3;
  expect(copy?.underrunEvents).toBe(2);
  expect(f.output.audioContextPlaybackStats?.underrunEvents).toBe(3);
  const shared = new WebAudioOutput(f.context as unknown as AudioContext);
  expect(shared.audioContextPlaybackStats).toEqual(f.values);
  expect(f.read).toHaveBeenCalledTimes(3);
  expect(f.resetLatency).not.toHaveBeenCalled();
});

it('omits unavailable or throwing context statistics instead of retaining a previous read', () => {
  const f = fixture();
  expect(f.output.audioContextPlaybackStats).toEqual(f.values);
  for (const key of Object.keys(f.values) as (keyof typeof f.values)[]) f.values[key] = 0;
  expect(f.output.audioContextPlaybackStats).toEqual(f.values);
  Object.defineProperty(f.native, 'totalDuration', { get() { throw new Error('unavailable'); } });
  expect(f.output.audioContextPlaybackStats).toBeUndefined();
  Object.defineProperty(f.context, 'playbackStats', { configurable: true, value: undefined });
  expect(f.output.audioContextPlaybackStats).toBeUndefined();
  Object.defineProperty(f.context, 'playbackStats', { get() { throw new Error('unavailable'); } });
  expect(f.output.audioContextPlaybackStats).toBeUndefined();
  expect(f.resetLatency).not.toHaveBeenCalled();
});

it('forwards only the current context values through deferred activation', () => {
  const deferred = new DeferredAudioOutput();
  expect(deferred.audioContextPlaybackStats).toBeUndefined();
  const first = fixture(), next = fixture();
  deferred.activate(first.output);
  expect(first.read).not.toHaveBeenCalled();
  expect(deferred.audioContextPlaybackStats).toEqual(first.values);
  next.values.underrunEvents = 1;
  deferred.activate(next.output);
  expect(deferred.audioContextPlaybackStats).toEqual(next.values);
  deferred.destroy();
  expect(deferred.audioContextPlaybackStats).toBeUndefined();
});

for (const field of ['underrunDuration', 'underrunEvents', 'totalDuration', 'averageLatency', 'minimumLatency', 'maximumLatency']) {
  it.each([undefined, '1', {}, NaN, Infinity, -Infinity, () => 1])('omits invalid ' + field + ' (%s)', value => {
    const f = fixture();
    Object.defineProperty(f.native, field, { value });
    expect(f.output.audioContextPlaybackStats).toBeUndefined();
  });
}

it('omits an empty context statistics object', () => {
  const f = fixture();
  f.read.mockReturnValue({} as typeof f.native);
  expect(f.output.audioContextPlaybackStats).toBeUndefined();
});
