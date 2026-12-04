import { expect, it, vi } from 'vitest';
import type { DraftVersion } from '@openmoq/transport';
import { varint } from '@openmoq/transport';
import { connectedPair } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { createConnectionStatsSource } from './stats.js';

type Path = 'local' | 'remote' | 'fatal' | 'session';
async function closePath(draft: DraftVersion, path: Path, reenter: boolean) {
  const p = await connectedPair(draft), app = vi.fn(); p.client.onClose = app;
  const wire = vi.spyOn(p.a, 'close');
  // Observe the cleanup boundary without replacing its implementation.
  const cleanup = vi.spyOn(p.client as unknown as { clearTerminalState(graceful?: boolean): void }, 'clearTerminalState');
  const freeze: number[] = [], seen: string[] = [];
  let value = 1;
  const source = createConnectionStatsSource(p.client, { entries: () => {
    freeze.push(cleanup.mock.calls.length); return [{ id: 'app', type: 'app', timestamp: 1, value }];
  } });
  const sibling = vi.fn(), late = vi.fn();
  let removeSibling = () => {};
  if (reenter) {
    p.client.observeClose(() => {
      seen.push(p.client.session.state); value = 2;
      removeSibling(); p.client.observeClose(late); void p.client.close();
    });
    removeSibling = p.client.observeClose(sibling);
  }
  try {
    if (path === 'local') await p.client.close(varint(7n), 'local');
    else if (path === 'remote') p.a.close({ closeCode: 7, reason: 'remote' });
    else if (path === 'fatal') {
      const stream = await p.b.createUnidirectionalStream(), writer = stream.getWriter();
      await writer.write(new Uint8Array([0x08, 0, 0])); writer.releaseLock();
    } else if (draft === 14) {
      // Non-increasing MAX_REQUEST_ID: type, uint16 length, value zero.
      p.a.bidiOut[0]!.in.injectRead(new Uint8Array([0x15, 0, 1, 0]));
    } else {
      await p.server.sendGoaway({ requestId: 0n }); await flush(128);
      await p.server.sendGoaway({ requestId: 0n });
    }
    await flush(256);
    expect(p.client.session.state).toBe('closed');
    const frozen = (await source.getStats()).get('app')?.value;
    const result = { wire: wire.mock.calls, app: app.mock.calls, cleanup: cleanup.mock.calls };
    if (reenter) {
      expect.soft(seen).toEqual(['closed']);
      expect.soft(sibling).not.toHaveBeenCalled(); expect.soft(late).not.toHaveBeenCalled();
    }
    expect.soft(freeze).toEqual([0]); expect.soft(frozen).toBe(1);
    return result;
  } finally { await p.client.close(); await p.server.close(); }
}
for (const draft of [14, 16, 18, 22, 23] as const) {
  it.each(['local', 'remote', 'fatal', 'session'] as const)(`preserves %s terminal ownership during reentrant close on draft ${draft}`, async path => {
    const control = await closePath(draft, path, false);
    expect(control.wire).toHaveLength(1); expect(control.cleanup).toHaveLength(1);
    if (path === 'local') expect(control.app).toEqual([]);
    else if (path === 'remote') expect(control.app).toEqual([[7, 'remote']]);
    else { expect(control.wire[0]?.[0]?.closeCode).toBeGreaterThan(0); expect(control.app).toHaveLength(1); }
    expect(await closePath(draft, path, true)).toEqual(control);
  });
}
