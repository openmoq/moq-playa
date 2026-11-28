import { expect, it, vi } from 'vitest';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';
import type { AudioOutputLike } from './interfaces.js';

function fixture() {
  const player = new MoqtPlayer({ url: 'https://relay.invalid', namespace: 'live', createTransport: vi.fn() });
  // Install a modeled output at the same boundary used by output replacement.
  const state = player as unknown as { audioOutput: AudioOutputLike | null };
  const values = { underrunDuration: 0.25, underrunEvents: 2, totalDuration: 12,
    averageLatency: 0.03, minimumLatency: 0.01, maximumLatency: 0.05 };
  const read = vi.fn(() => values);
  const output: AudioOutputLike = { schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0,
    get audioContextPlaybackStats() { return read(); } };
  state.audioOutput = output;
  return { player, state, values, read, output };
}

it('reads only the current output context into detached diagnostic snapshots', async () => {
  const f = fixture();
  try {
    expect(f.player.stats).not.toHaveProperty('audioContextPlaybackStats');
    expect(f.read).not.toHaveBeenCalled();
    const snapshot = f.player.diagnosticSnapshot();
    expect(snapshot.audioContextPlaybackStats).toEqual(f.values);
    f.values.underrunEvents = 3;
    expect(snapshot.audioContextPlaybackStats?.underrunEvents).toBe(2);
    expect(f.player.diagnosticSnapshot().audioContextPlaybackStats?.underrunEvents).toBe(3);
    f.state.audioOutput = { ...f.output, audioContextPlaybackStats: { ...f.values, underrunEvents: 1 } };
    expect(f.player.diagnosticSnapshot().audioContextPlaybackStats?.underrunEvents).toBe(1);
    f.state.audioOutput = null;
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
    f.state.audioOutput = f.output;
    f.read.mockImplementation(() => { throw new Error('unavailable'); });
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
  } finally { f.state.audioOutput = null; await f.player.destroy(); }
});

it('reports context statistics in their own entry only while offered', async () => {
  const f = fixture();
  try {
    const source = createStatsSource(f.player);
    const report = await source.getStats();
    expect(report.get('audio-context')).toEqual({ id: 'audio-context', type: 'audio-context',
      timestamp: expect.any(Number), ...f.values });
    expect(report.get('playback')).not.toHaveProperty('underrunEvents');
    f.state.audioOutput = { schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0 };
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
    expect((await source.getStats()).has('audio-context')).toBe(false);
    expect(report.get('audio-context')).toHaveProperty('underrunEvents', 2);
  } finally { f.state.audioOutput = null; await f.player.destroy(); }
});

for (const field of ['underrunDuration', 'underrunEvents', 'totalDuration', 'averageLatency', 'minimumLatency', 'maximumLatency']) {
  it.each([undefined, '1', {}, NaN, Infinity, -Infinity, () => 1])('omits invalid output ' + field + ' (%s)', async value => {
    const f = fixture();
    try {
      Object.defineProperty(f.values, field, { value });
      expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
      expect((await createStatsSource(f.player).getStats()).has('audio-context')).toBe(false);
    } finally { f.state.audioOutput = null; await f.player.destroy(); }
  });
}

it.each(['empty', 'throwing'])('omits %s output statistics without losing diagnostics', async kind => {
  const f = fixture();
  try {
    if (kind === 'empty') f.read.mockReturnValue({} as typeof f.values);
    else Object.defineProperty(f.values, 'totalDuration', { get() { throw new Error('unavailable'); } });
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
    expect((await createStatsSource(f.player).getStats()).has('audio-context')).toBe(false);
  } finally { f.state.audioOutput = null; await f.player.destroy(); }
});

it('picks inherited output attributes without copying methods', async () => {
  const f = fixture();
  try {
    const native = Object.create(f.values) as typeof f.values & { resetLatency(): void };
    native.resetLatency = () => { throw new Error('must not reset'); };
    f.read.mockReturnValue(native);
    expect(f.player.diagnosticSnapshot().audioContextPlaybackStats).toEqual(f.values);
    expect((await createStatsSource(f.player).getStats()).get('audio-context')).toMatchObject(f.values);
  } finally { f.state.audioOutput = null; await f.player.destroy(); }
});
