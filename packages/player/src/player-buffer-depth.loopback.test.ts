import { createStatsSource } from './media-diagnostics.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liveLocFixture } from '../test-support/live-loc.js';
import type { LocGroupCadence } from './loc-group-cadence.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function bufferedVideo() {
  let now = 1_000_000;
  const f = await liveLocFixture({ disableAudio: true, clock: { now: () => now } });
  try {
    f.player.play();
    for (let group = 0n; group < 3n; group++) {
      now = 1_000_000 + Number(group) * 500_000;
      await f.send('v', group, 0n, group * 500_000n);
    }
    expect(f.errors).toEqual([]);
    // Read-only access to the adaptation estimate and measurement verifies isolation.
    const state = f.player as unknown as {
      readonly estimatedGopDurationUs: number;
      readonly videoGroupCadence: { cadence: LocGroupCadence } | null;
      readonly videoPipeline: { bufferedGroupCount: number };
    };
    expect(state.videoPipeline.bufferedGroupCount).toBe(3);
    expect(state.estimatedGopDurationUs).toBe(500_000);
    return { ...f, state };
  } catch (error) { await f.close(); throw error; }
}

it('keeps the measured buffer depth across pause without changing cadence', async () => {
  const f = await bufferedVideo();
  try {
    const measurement = f.state.videoGroupCadence;
    const observe = vi.spyOn(measurement!.cadence, 'observe');
    const reset = vi.spyOn(measurement!.cadence, 'reset');
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
    f.player.pause();
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
    expect(f.state.videoGroupCadence).toBe(measurement);
    expect(measurement!.cadence.durationUs).toBe(500_000);
    expect(observe).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('retains measured buffer depth when adaptation retires its paused measurement', async () => {
  const f = await bufferedVideo();
  try {
    f.player.pause();
    expect(f.state.estimatedGopDurationUs).toBe(2_000_000);
    expect(f.state.videoGroupCadence).toBeNull();
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
    expect(f.state.estimatedGopDurationUs).toBe(2_000_000);
    expect(f.state.videoGroupCadence).toBeNull();
  } finally { await f.close(); }
});

it.each(['pipeline', 'connection'] as const)('keeps the measured track duration after replacing its %s', async carrier => {
  const f = await bufferedVideo();
  // Model carrier replacement without changing the selected track or buffered group count.
  const state = f.player as unknown as { videoPipeline: { bufferedGroupCount: number }; connection: object };
  const pipeline = state.videoPipeline, connection = state.connection;
  try {
    if (carrier === 'pipeline') state.videoPipeline = { bufferedGroupCount: 3 };
    else state.connection = {};
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
  } finally { state.videoPipeline = pipeline; state.connection = connection; await f.close(); }
});

it('does not use another track\'s measured duration', async () => {
  const f = await bufferedVideo();
  // Change only selected track identity; the same pipeline still holds three groups.
  const state = f.player as unknown as { _selection: { video: { name: string; namespaceFields: string[] } } };
  const selection = state._selection;
  try {
    expect(f.player.stats.videoBufferDepth).toBe(1.5);
    state._selection = { ...selection, video: { ...selection.video, name: 'v2' } };
    expect(f.player.stats.videoBufferDepth).toBe(0);
    expect((await createStatsSource(f.player).getStats()).get('playback')).not.toHaveProperty('videoBufferDepth');
    state._selection = { ...selection, video: { ...selection.video, namespaceFields: ['other'] } };
    expect(f.player.stats.videoBufferDepth).toBe(0);
    expect((await createStatsSource(f.player).getStats()).get('playback')).not.toHaveProperty('videoBufferDepth');
  } finally { state._selection = selection; await f.close(); }
});

it('reports zero buffer depth until a Group duration is measured', async () => {
  const f = await liveLocFixture({ disableAudio: true });
  try {
    f.player.play();
    await f.send('v', 0n, 0n, 0n);
    expect(f.player.stats.videoBufferDepth).toBe(0);
    expect((await createStatsSource(f.player).getStats()).get('playback')).not.toHaveProperty('videoBufferDepth');
    await f.send('v', 1n, 0n, 500_000n);
    expect(f.player.stats.videoBufferDepth).toBe(1);
    expect((await createStatsSource(f.player).getStats()).get('playback')).toHaveProperty('videoBufferDepth', 1);
  } finally { await f.close(); }
});
