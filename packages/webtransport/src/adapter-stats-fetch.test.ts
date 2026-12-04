import { expect, it } from 'vitest';
import { varint, encodeFetchHeader, encodeFetchObject } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

for (const draft of [14, 16, 18, 22, 23] as const) {
  for (const joined of draft < 22 ? [false, true] : [false]) {
    it(`counts decoded FETCH objects only in session totals, draft ${draft}, joined=${joined}`, async () => {
      const f = await connectedPair(draft);
      f.server.onFetch = () => {};
      f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n, { parameters: new Map([[9n, [draft < 18 ? new Uint8Array([1, 1]) : { group: 1n, object: 1n }]]]) }); };
      try {
        const sub = await f.client.subscribe(ns('live'), nm('video'), { subscriptionFilter: { type: 'LargestObject' } }); await flush(128);
        const id = joined ? await f.client.joiningFetch({ joiningRequestId: sub, joiningFetchType: 'relative', joiningStart: 0n })
          : await f.client.fetch(ns('live'), nm('video'), { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(2n), endObject: varint(0n) });
        await flush(128);
        const publications = f.server.getStats!().publications;
        await f.server.acceptFetch(id, { endLocation: { group: 1n, object: 2n } });
        if (draft < 18) {
          const writer = (await f.b.createUnidirectionalStream()).getWriter();
          await writer.write(encodeFetchHeader({ requestId: id }));
          await writer.write(draft === 14 ? new Uint8Array([1, 0, 0, 128, 0, 3, 1, 2, 3]) : encodeFetchObject({ flags: varint(0x1c), groupId: 1n, subgroupId: 0n, objectId: 0n,
            publisherPriority: 128, isDatagram: false, extensions: undefined, payload: new Uint8Array([1, 2, 3]) }));
          writer.releaseLock();
        } else {
          const sid = await f.server.openFetchStream(id);
          await f.server.sendFetchObject(sid, { groupId: 1n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, extensions: Uint8Array.of(6, 20), payload: new Uint8Array([1, 2, 3]) });
        }
        await flush(128);
        const sent = f.server.getStats!();
        if (draft < 18) {
          expect(sent.sendTotals).not.toHaveProperty('fetchObjectsSent');
          expect(sent.sendTotals).not.toHaveProperty('fetchPayloadBytesSent');
        } else {
          expect(sent.sendTotals).toMatchObject({ fetchObjectsSent: 1, fetchPayloadBytesSent: 3 });
        }
        expect(sent.publications).toEqual(publications);
        expect(f.client.getStats!().totals).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 3 });
        expect(f.client.session.getSubscription(sub)!.receiveStats.objectsReceived).toBe(0);
        f.b.uniOut.at(-1)!.reset(7); await flush(128);
        expect(f.client.getStats!().totals.subgroupStreamResetsByCode).toEqual({});
        expect(f.errors).toEqual([]);
      } finally { await f.client.close(); await f.server.close(); }
    });
  }
}
for (const draft of [22, 23] as const) for (const reset of [false, true]) {
  it(`counts fill objects in totals without subgroup resets, draft ${draft}, reset=${reset}`, async () => {
    const f = await connectedPair(draft);
    f.server.setLargestLocationProvider(() => ({ group: 5n, object: 1n }));
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n, { parameters: new Map([[9n, [{ group: 5n, object: 1n }]]]) }); };
    try {
      const id = await f.client.subscribe(ns('live'), nm('video'), { fill: {} }); await flush(128);
      const publications = f.server.getStats!().publications;
      const sid = await f.server.openFillStream(id);
      await f.server.sendFetchObject(sid, { groupId: 5n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, payload: new Uint8Array([1, 2]) });
      await flush(128);
      const sent = f.server.getStats!().sendTotals;
      if (reset) { f.b.uniOut.at(-1)!.reset(7); await flush(128); }
      else await f.server.closeFetchStream(sid);
      expect(f.server.getStats!().sendTotals).toMatchObject({ fetchObjectsSent: 1, fetchPayloadBytesSent: 2 });
      expect(f.server.getStats!().sendTotals).toEqual(sent);
      expect(f.server.getStats!().publications).toEqual(publications);
      const stats = f.client.getStats!();
      expect(stats.totals.objectsReceived).toBe(1);
      expect(stats.totals.subgroupStreamResetsByCode).toEqual({});
      expect(stats.subscriptions[0]).toMatchObject({ objectsReceived: 0, subgroupStreamResetsByCode: {} });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

// A transport double rejects the Object write after accepting its stream header.
it('counts no FETCH Object or payload bytes when its write fails', async () => {
  const f = await connectedPair(18);
  try {
    const id = await f.client.fetch(ns('live'), nm('video'), {
      startGroup: varint(0), startObject: varint(0), endGroup: varint(2), endObject: varint(0),
    });
    await flush(128);
    await f.server.acceptFetch(id, { endLocation: { group: 1n, object: 0n } });
    let fail = false;
    const failure = new Error('write failed');
    f.b.createUnidirectionalStream = async () => new WritableStream({ write() { if (fail) throw failure; } });
    const stream = await f.server.openFetchStream(id);
    fail = true;
    await expect(f.server.sendFetchObject(stream, { groupId: 1n, subgroupId: 0n, objectId: 0n,
      publisherPriority: 128, payload: new Uint8Array(3) })).rejects.toBe(failure);
    expect(f.server.getStats!().sendTotals).toMatchObject({ fetchObjectsSent: 0, fetchPayloadBytesSent: 0 });
    expect(f.server.getStats!().publications).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});
