import { expect, it, vi } from 'vitest';
import { encodeFetchEndOfRange, encodeFetchHeader, encodeFetchObject, varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

for (const draft of [16, 18, 22, 23] as const) {
  const markers = draft === 23 ? ['range', 'end-of-group', 'end-of-track'] as const : ['range'] as const;
  for (const marker of markers) for (const size of [0, 2]) {
    it(`excludes ${marker} from FETCH counts and time after a ${size}-byte Object, draft ${draft}`, async () => {
      const f = await connectedPair(draft);
      f.server.onFetch = () => {};
      const delivered = vi.fn();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
      try {
        const id = await f.client.fetch(ns('history'), nm('video'), {
          startGroup: varint(7n), startObject: varint(0n), endGroup: varint(9n), endObject: varint(9n),
          receiver: { onObject: delivered },
        });
        await flush(128);
        await f.server.acceptFetch(id, { endLocation: { group: 9n, object: 9n } });
        const payload = new Uint8Array(size);
        const writer = draft === 16 ? (await f.b.createUnidirectionalStream()).getWriter() : undefined;
        const sid = writer ? 0n : await f.server.openFetchStream(id);
        if (writer) {
          await writer.write(encodeFetchHeader({ requestId: id }));
          await writer.write(encodeFetchObject({ flags: varint(0x1c), groupId: 7n, subgroupId: 0n,
            objectId: 0n, publisherPriority: 128, isDatagram: false, extensions: undefined, payload }));
        } else await f.server.sendFetchObject(sid, { groupId: 7n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, payload });
        await flush(128);
        expect(delivered).toHaveBeenCalledOnce();
        expect(f.client.getStats!().totals).toMatchObject({ objectsReceived: 1, payloadBytesReceived: size, lastObjectReceivedMs: 100 });
        clock.mockReturnValue(200);
        if (writer) await writer.write(encodeFetchEndOfRange({ flags: varint(0x8c), groupId: 7n, objectId: 2n, nonExistent: true }));
        else if (marker === 'range') await f.server.sendFetchEndOfRange(sid, true, 7n, 2n);
        else await f.server.sendFetchEndMarker(sid, marker);
        await flush(128);
        expect(f.client.getStats!().totals).toMatchObject({ objectsReceived: 1, payloadBytesReceived: size, lastObjectReceivedMs: 100 });
        expect(f.errors).toEqual([]);
        if (writer) await writer.close(); else await f.server.closeFetchStream(sid);
      } finally { clock.mockRestore(); await f.client.close(); await f.server.close(); }
    });
  }
}
