import { expect, it } from 'vitest';
import { MessageParam, varint } from '@openmoq/transport';
import { MoqtConnection } from './adapter.js';
import { createLoopback, flush } from './testkit/loopback.js';
import { ns, nm } from './testkit/pair.js';

// Real endpoints; grant both directions credit so the subscriber can update a PUBLISH.
async function pair(draft: 16 | 18 | 23) {
  const { a, b } = createLoopback();
  const publisher = new MoqtConnection(draft);
  const subscriber = new MoqtConnection(draft, { role: 'server' });
  subscriber.onPublish = () => {};
  publisher.setLargestLocationProvider(() => null);
  await Promise.all([publisher.connect(a, { maxRequestId: varint(1000n) }),
    subscriber.connect(b, { maxRequestId: varint(1000n) })]);
  return { publisher, subscriber };
}

for (const draft of [16, 18, 23] as const) {
  it(`reports only known pending publication priority on draft ${draft}`, async () => {
    const { publisher, subscriber } = await pair(draft);
    try {
      const id = await publisher.publish(ns('live'), nm('video'), 41n); await flush(128);
      const pending = publisher.getStats!().publications[0]!;
      expect(pending.state).toBe('pending');
      if (draft === 23) expect(pending.subscriberPriority).toBe(128n);
      else expect(pending).not.toHaveProperty('subscriberPriority');
      await subscriber.acceptSubscribe(id, 41n, draft === 23 ? undefined
        : { parameters: new Map([[MessageParam.SUBSCRIBER_PRIORITY, [varint(9n)]]]) });
      await flush(128);
      expect(publisher.getStats!().publications[0]).toMatchObject({
        state: 'established', subscriberPriority: draft === 23 ? 128n : 9n,
      });
      expect(pending.state).toBe('pending');
    } finally { await publisher.close(); await subscriber.close(); }
  });
}

for (const draft of [16, 23] as const) {
  it(`reads a subscriber update of an outbound publication on draft ${draft}`, async () => {
    const { publisher, subscriber } = await pair(draft);
    try {
      const id = await publisher.publish(ns('live'), nm('video'), 41n); await flush(128);
      await subscriber.acceptSubscribe(id, 41n); await flush(128);
      expect(publisher.getStats!().publications[0]).toMatchObject({ forwardState: 1, subscriberPriority: 128n });
      await subscriber.requestUpdate(id, { forward: 0, subscriberPriority: varint(7n) }); await flush(128);
      expect(publisher.getStats!().publications[0]).toMatchObject({ forwardState: 0, subscriberPriority: 7n });
    } finally { await publisher.close(); await subscriber.close(); }
  });
}
