import { expect, it } from 'vitest';
import { varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over in-memory loopback; wrappers defer transport completion.
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`exposes accepted subscriptions and retains sends from a refused publication on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      expect(f.server.getStats!().publications).toEqual([]);
      await f.server.acceptSubscribe(id, 41n); await flush(128);
      expect(f.server.getStats!().publications.map(p => p.requestId)).toEqual([id]);
      await f.client.unsubscribe(id); await flush(128);
      expect(f.server.getStats!().publications).toEqual([]);
      const pub = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
      expect(f.client.getStats!().publications).toMatchObject([{ requestId: pub, initiatedBy: 'publish', objectsSent: 0 }]);
      const stream = await f.client.openSubgroup(42n, 0n, 0n);
      await f.client.sendObject(stream, 0n, new Uint8Array(3)); await f.client.closeSubgroup(stream);
      const before = f.client.getStats!();
      expect(before.publications[0]).toMatchObject({ objectsSent: 1, payloadBytesSent: 3 });
      await f.server.rejectSubscribe(pub, 0n, 'refused'); await flush(256);
      expect(f.client.getStats!().publications).toEqual([]);
      expect(f.client.getStats!().sendTotals).toEqual(before.sendTotals);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const end of ['unsubscribe', 'close'] as const) {
  it(`counts a write fulfilling after ${end}`, async () => {
    const f = await connectedPair(23);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    let release!: () => void;
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const open = f.b.createUnidirectionalStream.bind(f.b);
      let hold = false;
      const gate = new Promise<void>(resolve => { release = resolve; });
      f.b.createUnidirectionalStream = async () => {
        const writer = (await open()).getWriter();
        return new WritableStream<Uint8Array>({
          async write(bytes) { await writer.write(bytes); if (hold) await gate; },
          abort: reason => writer.abort(reason),
        });
      };
      const stream = await f.server.openSubgroup(41n, 0n, 0n); hold = true;
      const sending = f.server.sendObject(stream, 0n, new Uint8Array(3)); await flush(128);
      expect(f.server.getStats!().sendTotals.objectsSent).toBe(0);
      if (end === 'close') await f.server.close(); else await f.client.unsubscribe(id);
      await flush(128);
      expect(f.server.getStats!().publications).toEqual([]);
      release(); await sending; await flush(128);
      const stats = f.server.getStats!();
      expect(stats.publications).toEqual([]);
      expect(stats.sendTotals).toMatchObject({ objectsSent: 1, payloadBytesSent: 3,
        subgroupStreamsOpened: 1, subgroupStreamsClosed: 0 });
      expect(stats.endedPublications[0]).toMatchObject({ requestId: id, objectsSent: 1,
        payloadBytesSent: 3, subgroupStreamResetsSentByCode: { 0: 1 } });
      expect(f.server.getStats!()).toEqual(stats);
    } finally { release?.(); await f.client.close(); await f.server.close(); }
  });
}

it('leaves counters and last-send time unchanged after a failed datagram write', async () => {
  const f = await connectedPair(23);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    await f.server.sendDatagram(41n, 0n, 0n, new Uint8Array(3)); await flush(128);
    const before = f.server.getStats!();
    expect(before.sendTotals).toMatchObject({ objectsSent: 1, payloadBytesSent: 3, datagramsSent: 1 });
    f.b.datagrams.writable = new WritableStream({ write() { throw new Error('datagram failed'); } });
    await expect(f.server.sendDatagram(41n, 0n, 1n, new Uint8Array(5))).rejects.toThrow('datagram failed');
    expect(f.server.getStats!()).toEqual(before);
  } finally { await f.client.close(); await f.server.close(); }
});

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`excludes Object properties from payload bytes on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const stream = await f.server.openSubgroup(41n, 0n, 0n, { hasExtensions: true });
      // Even property ID followed by its integer value, valid in both encodings.
      await f.server.sendObject(stream, 0n, new Uint8Array(3), Uint8Array.of(6, 20));
      await f.server.closeSubgroup(stream); await flush(128);
      expect(f.server.getStats!().sendTotals.payloadBytesSent).toBe(3);
      expect(f.server.getStats!().publications[0]!.payloadBytesSent).toBe(3);
      expect(f.client.getStats!().totals.payloadBytesReceived).toBe(3);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  it(`excludes served FETCH Objects from publication counts on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      const id = await f.client.fetch(ns('live'), nm('video'), {
        startGroup: varint(0), startObject: varint(0), endGroup: varint(2), endObject: varint(0),
      });
      await flush(128);
      const before = f.server.getStats!();
      await f.server.acceptFetch(id, { endLocation: { group: 1n, object: 0n } });
      const stream = await f.server.openFetchStream(id);
      await f.server.sendFetchObject(stream, { groupId: 1n, subgroupId: 0n, objectId: 0n,
        publisherPriority: 128, payload: new Uint8Array(3) });
      await f.server.closeFetchStream(stream); await flush(128);
      expect(f.client.getStats!().totals.payloadBytesReceived).toBe(3);
      expect(f.server.getStats!().sendTotals).toEqual({ ...before.sendTotals, fetchObjectsSent: 1, fetchPayloadBytesSent: 3 });
      expect(f.server.getStats!().publications).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}
