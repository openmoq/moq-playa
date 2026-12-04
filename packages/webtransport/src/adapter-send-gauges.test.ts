import { expect, it } from 'vitest';
import { varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over deterministic in-memory byte streams.
for (const draft of [16, 23] as const) {
  it(`reads current publication state and omits ended gauges on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.setLargestLocationProvider(() => null);
    try {
      f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const established = f.server.getStats!();
      expect(established.publications[0]).toMatchObject({ state: 'established', forwardState: 1 });
      await f.client.requestUpdate(id, { forward: 0, subscriberPriority: varint(9n) }); await flush(128);
      const paused = f.server.getStats!();
      expect(paused.publications[0]).toMatchObject({ state: 'established', forwardState: 0, subscriberPriority: 9n });
      expect(f.server.getStats!()).toEqual(paused);
      Object.assign(paused.publications[0]!, { state: 'pending', forwardState: 1, subscriberPriority: 99n });
      expect(f.server.getStats!().publications[0]).toMatchObject({ state: 'established', forwardState: 0, subscriberPriority: 9n });
      expect(established.publications[0]!.forwardState).toBe(1);
      await f.server.publishDone(id, varint(0n), 'finished'); await flush(128);
      const ended = f.server.getStats!();
      expect(ended.publications).toEqual([]);
      expect(ended.endedPublications).toHaveLength(1);
      for (const key of ['state', 'forwardState', 'subscriberPriority', 'openSubgroupStreams', 'objectsInFlight']) {
        expect(ended.endedPublications[0]).not.toHaveProperty(key);
      }
      expect(f.server.getStats!()).toEqual(ended);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}
