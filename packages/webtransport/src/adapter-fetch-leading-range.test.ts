/**
 * A FETCH response may open with an End of Range marker, when the start of the
 * requested range is not available (a relay whose cache has dropped it).
 *
 * draft-16 §10.4.4.2 covers Locations from "the last serialized Object, if any"
 * up to the marker, and §10.4.4.1 forbids only the first *Object* from
 * referencing a prior Object. The Object after a leading marker is that first
 * Object.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { encodeFetchEndOfRange, encodeFetchHeader, encodeFetchObject, FetchFlags, varint, type MoqtObject } from '@openmoq/transport';
import type { MoqtConnection } from './adapter.js';
import { connectedPair, nm, ns } from './testkit/pair.js';
import { flush } from './testkit/stream-sim.js';

const connections: MoqtConnection[] = [];
afterEach(async () => {
  for (const conn of connections.splice(0)) await conn.close();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await flush();
}

describe('FETCH response opening with an End of Range', () => {
  it.each([[16, true], [16, false], [18, true], [18, false]] as const)(
    'draft-%s: nonExistent=%s is a gap and the Objects after it are delivered', async (draft, nonExistent) => {
      const p = await connectedPair(draft);
      connections.push(p.client, p.server);
      const recv: MoqtObject[] = [];
      p.client.onObject = (_sid, o) => recv.push(o);
      let fetchReqId = -1n;
      p.server.onFetch = (rid) => { fetchReqId = rid; };
      await p.client.fetch(ns('live'), nm('vid'), {
        startGroup: varint(0n), startObject: varint(0n), endGroup: varint(9n), endObject: varint(0n),
      });
      await settle();
      const objects = [[4n, 0xaa], [5n, 0xbb]] as const;
      if (draft === 16) {
        // The draft-16 server convenience methods do not write FETCH responses;
        // send the wire form over its transport.
        const writer = (await p.b.createUnidirectionalStream()).getWriter();
        await writer.write(encodeFetchHeader({ requestId: fetchReqId }));
        await writer.write(encodeFetchEndOfRange({ flags: varint(nonExistent ? 0x8c : 0x10c), groupId: 1n, objectId: 3n, nonExistent }));
        for (const [objectId, byte] of objects) {
          await writer.write(encodeFetchObject({
            flags: varint(FetchFlags.GROUP_ID | FetchFlags.OBJECT_ID | FetchFlags.PRIORITY),
            groupId: 1n, subgroupId: 0n, objectId, publisherPriority: 5,
            isDatagram: false, extensions: undefined, payload: Uint8Array.of(byte),
          }));
        }
        await writer.close();
      } else {
        await p.server.acceptFetch(fetchReqId, { endLocation: { group: 9n, object: 0n } });
        const sid = await p.server.openFetchStream(fetchReqId);
        await p.server.sendFetchEndOfRange(sid, nonExistent, 1n, 3n);
        for (const [objectId, byte] of objects) {
          await p.server.sendFetchObject(sid, { groupId: 1n, subgroupId: 0n, objectId, publisherPriority: 5, payload: Uint8Array.of(byte) });
        }
        await p.server.closeFetchStream(sid);
      }
      await settle();

      expect(p.errors).toEqual([]);
      expect(recv.map(o => [o.kind, o.groupId, o.objectId])).toEqual([
        ['gap', 1n, 3n], ['data', 1n, 4n], ['data', 1n, 5n],
      ]);
    });
});
