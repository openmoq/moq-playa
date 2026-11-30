import { expect, it, vi } from 'vitest';
import { fixture } from '../test-support/seek-live-mse.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
it.each([18, 22] as const)('breaks display history at pause and native seek adoption on draft %i', async draft => {
  const f = await fixture(draft, true, undefined, { startPaused: false });
  const continuity = vi.fn(); f.source.breakVideoContinuity = continuity;
  try {
    f.player.pause(); expect(continuity).toHaveBeenCalledOnce(); continuity.mockClear();
    await f.player.seek(5000); await flush(512);
    expect(continuity).not.toHaveBeenCalled();
    const stream = await f.open(0, 2n, 0);
    await f.object(stream, 0); await f.object(stream, 1); await f.close(stream); await flush(256);
    expect(f.resources).toHaveLength(1); expect(continuity).toHaveBeenCalledOnce();
  } finally { await f.destroy(); }
});

it.each(['source', 'renderer'] as const)('completes pause when the optional %s measurement throws', async owner => {
  const f = await fixture(18, true, undefined, { startPaused: false });
  // Inject a diagnostic-only renderer alongside the native output to test independent containment.
  const graph = f.player as unknown as { statsRenderer: { breakVideoContinuity(): void } | null;
    playbackIntent: boolean; tickInterval: unknown };
  const failure = vi.fn(() => { throw new Error('measurement unavailable'); });
  const continuity = vi.fn();
  if (owner === 'source') f.source.breakVideoContinuity = failure;
  else { graph.statsRenderer = { breakVideoContinuity: failure }; f.source.breakVideoContinuity = continuity; }
  f.source.setPlaybackIntent.mockClear();
  try {
    expect(() => f.player.pause()).not.toThrow();
    expect(f.player.state).toBe('paused'); expect(graph.playbackIntent).toBe(false);
    expect(graph.tickInterval).toBeNull();
    expect(f.source.setPlaybackIntent).toHaveBeenCalledWith(false);
    expect(failure).toHaveBeenCalledOnce();
    if (owner === 'renderer') expect(continuity).toHaveBeenCalledOnce();
  } finally { graph.statsRenderer = null; await f.destroy(); }
});
it('adopts native seek output when optional measurement throws', async () => {
  const f = await fixture(18, true, undefined, { startPaused: false });
  f.source.breakVideoContinuity = vi.fn(() => { throw new Error('measurement unavailable'); });
  try {
    await f.player.seek(5000); await flush(512);
    const stream = await f.open(0, 2n, 0);
    await f.object(stream, 0); await f.object(stream, 1); await f.close(stream); await flush(256);
    expect(f.source.breakVideoContinuity).toHaveBeenCalledOnce();
    expect(f.resources).toHaveLength(1);
  } finally { await f.destroy(); }
});

it.each([false, true])('breaks legacy seek continuity before reset, with a throwing hook=%s', async throws => {
  const f = await fixture(18, true, undefined, { startPaused: false });
  // Exercise the fallback for a native output whose assembler is not initialized yet.
  const graph = f.player as unknown as { cmafInitialized: boolean; resetMediaClock(): void };
  graph.cmafInitialized = false;
  const order: string[] = [];
  const reset = vi.spyOn(graph, 'resetMediaClock').mockImplementation(() => { order.push('reset'); });
  f.source.breakVideoContinuity = () => { order.push('break'); if (throws) throw new Error('measurement unavailable'); };
  const seeked = vi.fn(); f.player.on('seeked', seeked);
  try {
    await f.player.seek(5000);
    expect(order).toEqual(['break', 'reset']); expect(seeked).toHaveBeenCalledOnce();
  } finally { reset.mockRestore(); await f.destroy(); }
});
