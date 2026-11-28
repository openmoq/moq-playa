import { describe, expect, it } from 'vitest';
import { DeferredAudioOutput } from './deferred-audio-output.js';
import { WebAudioOutput } from './webaudio-output.js';

// A context-clock model; suspension freezes time, independently of wall time.
function fixture() {
  const starts: number[] = [];
  const context = {
    currentTime: 0, state: 'running', destination: {},
    createBuffer: (_channels: number, frames: number, rate: number) => ({
      duration: frames / rate, getChannelData: () => new Float32Array(frames),
    }),
    createBufferSource: () => ({ buffer: null, playbackRate: { value: 1 }, onended: null,
      connect() {}, disconnect() {}, stop() {}, start(time: number) { starts.push(time); } }),
  };
  const output = new WebAudioOutput(context as unknown as AudioContext, undefined, 0,
    { now: () => context.currentTime * 1_000_000 });
  const schedule = (renderTimeUs = 0) => output.schedule({ numberOfChannels: 1,
    numberOfFrames: 960, sampleRate: 48_000, timestamp: 0, copyTo() {}, close() {},
  }, renderTimeUs);
  return { context, output, schedule, starts };
}

describe('audio run-dry context totals', () => {
  it('counts a late buffer through its actual sync-aligned start', () => {
    const f = fixture(); f.schedule(); f.context.currentTime = 0.05; f.schedule(80_000);
    expect(f.output.runDryCount).toBe(1);
    expect(f.output.runDrySilenceMs).toBeCloseTo(60);
    expect(f.output.scheduledDurationMs).toBeCloseTo(40);
    expect(f.starts).toEqual([0, 0.08]);
  });
  it('does not count the first buffer or chained buffers', () => {
    const f = fixture(); f.context.currentTime = 10; f.schedule(); f.schedule();
    expect(f.output.runDryCount).toBe(0);
    expect(f.output.runDrySilenceMs).toBe(0);
    expect(f.output.scheduledDurationMs).toBeCloseTo(40);
    expect(f.starts).toEqual([10, 10.02]);
  });
  it('preserves totals but forgets continuity on flush', () => {
    const f = fixture(); f.schedule(); f.context.currentTime = 0.05; f.schedule();
    f.output.flush(); f.context.currentTime = 1; f.schedule();
    expect(f.output.runDryCount).toBe(1);
    expect(f.output.runDrySilenceMs).toBeCloseTo(30);
    expect(f.output.scheduledDurationMs).toBeCloseTo(60);
  });
  it('does not count scheduling in a suspended context', () => {
    const f = fixture(); f.schedule(); f.context.currentTime = 0.05; f.context.state = 'suspended'; f.schedule();
    expect(f.output.runDryCount).toBe(0);
    expect(f.output.runDrySilenceMs).toBe(0);
    expect(f.output.scheduledDurationMs).toBeCloseTo(40);
  });
  it('counts a gap after a buffer scheduled during suspension', () => {
    const f = fixture(); f.schedule(); f.context.currentTime = 0.01;
    f.context.state = 'suspended'; f.schedule();
    f.context.state = 'running'; f.context.currentTime = 1; f.schedule();
    expect(f.output.runDryCount).toBe(1);
    expect(f.output.runDrySilenceMs).toBeCloseTo(960);
    expect(f.starts).toEqual([0, 0.02, 1]);
  });
  it.each(['position', 'playhead'] as const)('retains a dry end after %s pruning and a rate change', sample => {
    const f = fixture(); f.schedule(); f.context.currentTime = 0.05;
    if (sample === 'position') f.output.sampleSourcePosition({});
    else f.output.playheadCaptureUs();
    f.output.setPlaybackRate(1.25); f.schedule();
    expect(f.output.runDryCount).toBe(1);
    expect(f.output.runDrySilenceMs).toBeCloseTo(30);
    expect(f.starts).toEqual([0, 0.05]);
  });
  it('does not count a gap when queued audio is retimed as catch-up ends', () => {
    const f = fixture(), epoch = {};
    const schedule = () => f.output.schedule({ numberOfChannels: 1,
      numberOfFrames: 960, sampleRate: 48_000, timestamp: 0, copyTo() {}, close() {},
    }, 0, undefined, { context: { epoch, sourceTimestampUs: 0n, presentFromSourceUs: 0n,
      recomputeRenderTimeUs: () => f.context.currentTime * 1_000_000 }, sourceOffsetUs: 0 });
    f.output.setPlaybackRate(1.25); schedule(); schedule(); schedule();
    f.context.currentTime = 0.01; f.output.setPlaybackRate(1); schedule();
    expect.soft(f.output.runDryCount).toBe(0);
    expect.soft(f.output.runDrySilenceMs).toBe(0);
  });
  it('records duration at each scheduling rate without retroactive changes', () => {
    const f = fixture(); f.schedule(); f.output.setPlaybackRate(1.25); f.schedule();
    expect(f.output.scheduledDurationMs).toBeCloseTo(36);
    f.output.setPlaybackRate(1); expect(f.output.scheduledDurationMs).toBeCloseTo(36);
  });
});

describe('deferred audio run-dry totals', () => {
  it('omits unavailable totals and drops unactivated data', () => {
    const output = new DeferredAudioOutput(); let closed = 0;
    output.schedule({ close() { closed++; } }, 0);
    expect(closed).toBe(1); expect(output.runDryCount).toBeUndefined();
    const f = fixture(); output.activate(f.output); f.context.currentTime = 1;
    output.schedule({ numberOfChannels: 1, numberOfFrames: 960, sampleRate: 48000,
      timestamp: 0, copyTo() {}, close() {} }, 0);
    expect(output.runDryCount).toBe(0); expect(output.scheduledDurationMs).toBeCloseTo(20);
  });
  it('ignores muted gaps without flushing queued audio', () => {
    const f = fixture(), output = new DeferredAudioOutput(); output.activate(f.output);
    f.schedule(100_000); output.enabled = false; output.enabled = true; f.schedule();
    expect(f.starts[1]).toBeCloseTo(0.12);
    output.enabled = false; f.context.currentTime = 1;
    output.schedule({ close() {} }, 0); expect(f.starts).toHaveLength(2);
    output.enabled = true; f.schedule();
    expect(output.runDryCount).toBe(0); expect(output.scheduledDurationMs).toBeCloseTo(60);
    f.context.currentTime = 2; f.schedule(); expect(output.runDryCount).toBe(1);
  });
  it('retains replaced totals without double counting restored outputs', () => {
    const a = fixture(), b = fixture(), output = new DeferredAudioOutput(); output.activate(a.output);
    a.schedule(); a.context.currentTime = 0.05; a.schedule();
    b.context.currentTime = 1; output.activate(b.output); b.schedule();
    expect(output.runDryCount).toBe(1); expect(output.runDrySilenceMs).toBeCloseTo(30);
    expect(output.scheduledDurationMs).toBeCloseTo(60);
    output.activate(a.output); expect(output.scheduledDurationMs).toBeCloseTo(60);
    output.destroy(); expect(output.runDryCount).toBe(1); expect(output.scheduledDurationMs).toBeCloseTo(60);
  });
});
