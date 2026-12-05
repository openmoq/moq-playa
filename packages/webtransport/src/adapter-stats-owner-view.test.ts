import { expect, it, vi } from 'vitest';
import { TrackAliasManager, encodeObjectDatagram, encodeObjectDatagram18 } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { object, streamHeader } from './testkit/object-reception.js';

for (const draft of [14, 16, 18, 22, 23] as const) for (const datagrams of [false, true]) {
  it(`receives three Objects without copying alias owners, draft ${draft}, datagrams=${datagrams}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    const delivered = vi.fn();
    f.client.onObject = delivered; f.client.onDatagram = delivered;
    const copy = vi.spyOn(TrackAliasManager.prototype, 'owners');
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const writer = datagrams ? f.b.datagrams.writable!.getWriter() : (await f.b.createUnidirectionalStream()).getWriter();
      if (!datagrams) { await writer.write(streamHeader(draft, { trackAlias: 41n })); await flush(128); }
      copy.mockClear();
      for (let i = 0; i < 3; i++) {
        const payload = new Uint8Array([i]);
        await writer.write(datagrams ? (draft < 18 ? encodeObjectDatagram : encodeObjectDatagram18)({
          typeByte: 0, trackAlias: 41n, groupId: 1n, objectId: BigInt(i), publisherPriority: 128,
          extensions: undefined, status: undefined, isEndOfGroup: false, payload,
        }) : object(draft, BigInt(i), payload, i === 0 ? null : BigInt(i - 1)));
      }
      await flush(128);
      expect(delivered).toHaveBeenCalledTimes(3);
      expect(f.client.getStats!().totals.objectsReceived).toBe(3);
      expect(f.client.session.getSubscription(id)!.receiveStats.objectsReceived).toBe(3);
      expect(copy).not.toHaveBeenCalled();
      expect(f.errors).toEqual([]);
      writer.releaseLock();
    } finally { copy.mockRestore(); await f.client.close(); await f.server.close(); }
  });
}
