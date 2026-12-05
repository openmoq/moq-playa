import { expect, it } from 'vitest';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

for (const path of ['subgroup', 'datagram'] as const) {
  it(`counts encoded payload bytes after a pending ${path} buffer is transferred`, async () => {
    const f = await connectedPair(23);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const stream = path === 'subgroup' ? await f.server.openSubgroup(41n, 0n, 0n) : undefined;
      const payload = new Uint8Array([1, 2, 3]);
      const sending = path === 'datagram' ? f.server.sendDatagram(41n, 0n, 0n, payload)
        : f.server.sendObject(stream!, 0n, payload);
      structuredClone(payload.buffer, { transfer: [payload.buffer] });
      expect(payload.byteLength).toBe(0);
      await sending; await flush(128);
      expect(f.client.getStats!().totals.payloadBytesReceived).toBe(3);
      expect(f.server.getStats!().sendTotals.payloadBytesSent).toBe(3);
      expect(f.server.getStats!().publications[0]!.payloadBytesSent).toBe(3);
    } finally { await f.client.close(); await f.server.close(); }
  });
}
