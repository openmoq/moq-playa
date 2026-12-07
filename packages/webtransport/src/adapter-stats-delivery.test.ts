import { expect, it, vi } from 'vitest';
import { encodeObjectDatagram, encodeObjectDatagram18 } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { object, streamHeader } from './testkit/object-reception.js';

for (const draft of [14, 16, 18, 22, 23] as const) for (const parked of [false, true]) {
  it(`counts delivery on an initially unbound stream, draft ${draft}, parked=${parked}`, async () => {
    const f = await connectedPair(draft);
    let id = -1n, delivered = 0;
    f.server.onSubscribe = requestId => { id = requestId; };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const subscribed = f.client.subscribeTrack(ns('live'), nm('video'), { onObject: () => { delivered++; } });
      await flush(128);
      const writer = (await f.b.createUnidirectionalStream()).getWriter();
      await writer.write(streamHeader(draft, { trackAlias: 41n })); await flush(128);
      if (parked) { await writer.write(object(draft, 0n, new Uint8Array([1, 2]), null)); await flush(128); }
      expect(delivered).toBe(0);
      await f.server.acceptSubscribe(id, 41n); await subscribed; await flush(128);
      if (!parked) await writer.write(object(draft, 0n, new Uint8Array([1, 2]), null));
      await vi.advanceTimersByTimeAsync(0); await flush(128);
      expect(delivered).toBe(1);
      expect(f.client.session.getSubscription(id)!.receiveStats.objectsReceived).toBe(1);
      expect(f.client.getStats!().totals.objectsReceived).toBe(1);
      await writer.close();
    } finally { await f.client.close(); await f.server.close(); vi.useRealTimers(); }
  });
}

for (const draft of [14, 16, 18, 22, 23] as const) it(`attributes datagrams only to owners bound at delivery, draft ${draft}`, async () => {
  const f = await connectedPair(draft);
  let delivered = 0;
  f.server.onSubscribe = () => {};
  f.client.onDatagram = () => { delivered++; };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const writer = f.b.datagrams.writable!.getWriter();
    const bytes = (draft < 18 ? encodeObjectDatagram : encodeObjectDatagram18)({ typeByte: 0, trackAlias: 41n,
      groupId: 1n, objectId: 0n, publisherPriority: 128, extensions: undefined, status: undefined,
      isEndOfGroup: false, payload: new Uint8Array([1]) });
    await writer.write(bytes); await flush(128);
    expect(delivered).toBe(1);
    expect(f.client.getStats!().totals.objectsReceived).toBe(1);
    await f.server.acceptSubscribe(id, 41n); await flush(128);
    expect(f.client.session.getSubscription(id)!.receiveStats.objectsReceived).toBe(0);
    await writer.write(bytes); await flush(128); writer.releaseLock();
    expect(delivered).toBe(2);
    expect(f.client.session.getSubscription(id)!.receiveStats.objectsReceived).toBe(1);
    expect(f.client.getStats!().totals.objectsReceived).toBe(2);
  } finally { await f.client.close(); await f.server.close(); }
});

for (const draft of [14, 18, 22] as const) it(`keeps the stream owner token until membership changes, draft ${draft}`, async () => {
  const f = await connectedPair(draft);
  let alias = 40n;
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, ++alias); };
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const writer = (await f.b.createUnidirectionalStream()).getWriter();
    await writer.write(streamHeader(draft, { trackAlias: 41n }));
    await writer.write(object(draft, 0n, new Uint8Array([1]), null)); await flush(128);
    const token = vi.spyOn(f.client.session, 'receiveOwnerToken');
    await writer.write(object(draft, 1n, new Uint8Array([2]), 0n)); await flush(128);
    expect(token).not.toHaveBeenCalled();
    await f.client.subscribe(ns('live'), nm('audio')); await flush(128);
    await writer.write(object(draft, 2n, new Uint8Array([3]), 1n)); await flush(128);
    expect(token).toHaveBeenCalledTimes(1);
    await writer.write(object(draft, 3n, new Uint8Array([4]), 2n)); await flush(128);
    expect(token).toHaveBeenCalledTimes(1);
    await writer.close(); token.mockRestore();
  } finally { await f.client.close(); await f.server.close(); }
});
