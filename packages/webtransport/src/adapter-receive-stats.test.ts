import { expect, it, vi } from 'vitest';
import { encodeObjectDatagram, encodeObjectDatagram18 } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { object, streamHeader } from './testkit/object-reception.js';

// Real endpoints over deterministic in-memory byte streams.
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`counts complete subgroup objects and datagrams for draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const sub = f.client.session.getSubscription(id)!;
      expect(sub.receiveStats).toEqual({ objectsReceived: 0, payloadBytesReceived: 0,
        subgroupStreamResetsByCode: {}, subgroupStreamResetsOverflow: 0 });
      const writer = (await f.b.createUnidirectionalStream()).getWriter();
      await writer.write(streamHeader(draft, { trackAlias: 41n }));
      const bytes = object(draft, 0n, new Uint8Array([1, 2, 3]), null);
      await writer.write(bytes.subarray(0, bytes.length - 1)); await flush(128);
      expect(sub.receiveStats.objectsReceived).toBe(0);
      clock.mockReturnValue(20);
      await writer.write(bytes.subarray(bytes.length - 1)); await flush(128);
      expect(sub.receiveStats).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 3, lastObjectReceivedMs: 20 });
      await writer.close();
      clock.mockReturnValue(30);
      const datagrams = f.b.datagrams.writable!.getWriter();
      await datagrams.write((draft < 18 ? encodeObjectDatagram : encodeObjectDatagram18)({
        typeByte: 0, trackAlias: 41n, groupId: 6n, objectId: 0n, publisherPriority: 128,
        payload: new Uint8Array([4, 5]), extensions: undefined, status: undefined, isEndOfGroup: false,
      }));
      datagrams.releaseLock(); await flush(128);
      expect(sub.receiveStats).toEqual({ objectsReceived: 2, payloadBytesReceived: 5,
        lastObjectReceivedMs: 30, subgroupStreamResetsByCode: {}, subgroupStreamResetsOverflow: 0 });
      expect(f.errors).toEqual([]);
    } finally { clock.mockRestore(); await f.client.close(); await f.server.close(); }
  });

  it(`counts peer subgroup resets by code for draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      for (const code of [7, 7, 9]) {
        const writer = (await f.b.createUnidirectionalStream()).getWriter();
        await writer.write(streamHeader(draft, { trackAlias: 41n })); await flush(128);
        f.b.uniOut.at(-1)!.reset(code); await flush(128); writer.releaseLock();
      }
      expect(f.client.session.getSubscription(id)!.receiveStats.subgroupStreamResetsByCode).toEqual({ 7: 2, 9: 1 });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('bounds peer reset codes while preserving overflow and known-code counts', async () => {
  const f = await connectedPair(18);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    for (const code of [...Array.from({ length: 20 }, (_, i) => i), 0, 19]) {
      const writer = (await f.b.createUnidirectionalStream()).getWriter();
      await writer.write(streamHeader(18, { trackAlias: 41n })); await flush(128);
      f.b.uniOut.at(-1)!.reset(code); await flush(128); writer.releaseLock();
    }
    const stats = f.client.session.getSubscription(id)!.receiveStats;
    expect(Object.keys(stats.subgroupStreamResetsByCode)).toHaveLength(16);
    expect(stats.subgroupStreamResetsByCode[0]).toBe(2);
    expect(stats.subgroupStreamResetsOverflow).toBe(5);
  } finally { await f.client.close(); await f.server.close(); }
});
