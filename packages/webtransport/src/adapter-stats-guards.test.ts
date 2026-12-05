import { expect, it, vi } from 'vitest';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { object, streamHeader } from './testkit/object-reception.js';

it('rejects a stale binding receipt after the owner terminates before removal', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const owner = f.client.session.getSubscription(id)!;
    owner.recordObjectReceived(2, 100);
    // Isolate the owner's guard before session removal adds its independent freeze.
    owner.sendUnsubscribe();
    owner.recordObjectReceived(3, 200);
    expect(owner.receiveStats).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 2, lastObjectReceivedMs: 100 });
  } finally { await f.client.close(); await f.server.close(); }
});

it('rejects binding accounting after session closure independently of reader cancellation', async () => {
  const f = await connectedPair(18);
  try {
    f.client.session.recordFetchedObjectReceived(2, 100);
    await f.client.close();
    const before = f.client.getStats!();
    // Exercise the session boundary directly: adapter reader guards are independent.
    f.client.session.recordFetchedObjectReceived(3, 200);
    f.client.session.recordObjectReceived(4, 300);
    expect(f.client.getStats!()).toEqual(before);
  } finally { await f.client.close(); await f.server.close(); }
});

it('keeps the latest receipt time when a binding supplies an earlier timestamp', async () => {
  const f = await connectedPair(18);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const owner = f.client.session.getSubscription(id)!;
    owner.recordObjectReceived(2, 200);
    owner.recordObjectReceived(3, 100);
    expect(owner.receiveStats).toMatchObject({ objectsReceived: 2, payloadBytesReceived: 5, lastObjectReceivedMs: 200 });
  } finally { await f.client.close(); await f.server.close(); }
});

it('counts a shared-alias delivery for both receivers and a duplicate only in totals on draft 22', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  const first = vi.fn(), second = vi.fn();
  try {
    await f.client.subscribeTrack(ns('live'), nm('video'), { onObject: first });
    await f.client.subscribeTrack(ns('live'), nm('video'), { onObject: second });
    for (let i = 0; i < 2; i++) {
      const writer = (await f.b.createUnidirectionalStream()).getWriter();
      await writer.write(streamHeader(22, { trackAlias: 41n }));
      await writer.write(object(22, 0n, new Uint8Array([1, 2]), null));
      await flush(128);
      expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
      const stats = f.client.getStats!();
      expect(stats.totals.objectsReceived).toBe(i + 1);
      expect(stats.subscriptions.map(s => [s.objectsReceived, s.payloadBytesReceived])).toEqual([[1, 2], [1, 2]]);
      await writer.close();
    }
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});
