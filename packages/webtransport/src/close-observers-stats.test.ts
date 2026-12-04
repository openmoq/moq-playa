import { expect, it, vi } from 'vitest';
import { connectedPair } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { createConnectionStatsSource } from './stats.js';

it.each(['local', 'remote'] as const)('notifies once after cleanup and the statistics freeze on %s close without changing application callbacks', async mode => {
  const p = await connectedPair(18), events: string[] = [];
  let value = 1;
  const source = createConnectionStatsSource(p.client, { entries: () => {
    events.push('freeze'); return [{ id: 'app', type: 'app', timestamp: 1, value }];
  } });
  const app = vi.fn(); p.client.onClose = app;
  const removed = vi.fn(), late = vi.fn();
  const off = p.client.observeClose(removed); off(); off();
  p.client.observeClose(() => { events.push('throw'); throw new Error('observer'); });
  p.client.observeClose(() => { events.push('close'); value = 2; p.client.observeClose(late); });
  try {
    if (mode === 'local') {
      const closing = p.client.close();
      expect(events).toEqual(['freeze', 'throw', 'close']); await closing;
    } else { p.a.close({ closeCode: 7, reason: 'remote' }); await flush(128); }
    expect(events).toEqual(['freeze', 'throw', 'close']);
    expect((await source.getStats()).get('app')?.value).toBe(1);
    expect(removed).not.toHaveBeenCalled(); expect(late).not.toHaveBeenCalled();
    if (mode === 'remote') expect(app.mock.calls).toEqual([[7, 'remote']]);
    else expect(app).not.toHaveBeenCalled();
    p.client.observeClose(late); await p.client.close(); await flush(128);
    expect(events).toEqual(['freeze', 'throw', 'close']); expect(late).not.toHaveBeenCalled();
    expect(p.client.onClose).toBe(app);
  } finally { await p.client.close(); await p.server.close(); }
});
