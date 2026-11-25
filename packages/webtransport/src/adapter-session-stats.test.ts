import { expect, it } from 'vitest';
import { varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import { object, streamHeader } from './testkit/object-reception.js';

it('counts a shared object once per session and once per subscription, with detached repeatable reads', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video'));
    const second = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const stream = await f.server.openSubgroup(41n, 1n, 0n, { requestId: first });
    await f.server.sendObject(stream, 0n, new Uint8Array([1, 2, 3])); await flush(128);
    f.b.uniOut.at(-1)!.reset(7); await flush(128);
    const a = f.client.getStats!();
    expect(a.totals).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 3, subgroupStreamResetsByCode: { 7: 1 } });
    expect(a.subscriptions.map(s => s.requestId)).toEqual([first, second]);
    for (const sub of a.subscriptions) {
      expect(sub).toMatchObject({ trackAlias: 41n, trackNamespace: [[108, 105, 118, 101]], trackName: [118, 105, 100, 101, 111],
        objectsReceived: 1, payloadBytesReceived: 3, subgroupStreamResetsByCode: { 7: 1 }, endedBy: null });
    }
    expect(f.client.getStats!()).toEqual(a);
    // Runtime mutation of detached values cannot reach the owner's storage.
    Reflect.set(a.subscriptions[0]!.trackNamespace![0]!, '0', 0);
    Reflect.set(a.subscriptions[0]!.subgroupStreamResetsByCode, '7', 99);
    expect(f.client.getStats!().subscriptions[0]!.trackNamespace).toEqual([[108, 105, 118, 101]]);
    expect(f.client.getStats!().subscriptions[0]!.subgroupStreamResetsByCode).toEqual({ 7: 1 });
    await f.client.unsubscribe(first); await flush(128);
    const ended = f.client.getStats!();
    expect(ended.subscriptions.map(s => s.requestId)).toEqual([second]);
    expect(ended.endedSubscriptions[0]).toMatchObject({ requestId: first, objectsReceived: 1, endedBy: 'unsubscribed' });
    expect(ended.totals).toEqual(a.totals);
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});

it('retains the last 32 ended subscriptions at removal without decreasing totals', async () => {
  const f = await connectedPair(22);
  let alias = 40n;
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, ++alias); };
  try {
    const ids: bigint[] = [];
    for (let i = 0; i < 33; i++) {
      const id = await f.client.subscribe(ns('live'), nm(`video${i}`)); await flush(128); ids.push(id);
      const stream = await f.server.openSubgroup(alias, 1n, 0n);
      await f.server.sendObject(stream, 0n, new Uint8Array([i]));
      await f.server.closeSubgroup(stream); await flush(128);
      await f.client.unsubscribe(id);
      // Check before reading again or allowing asynchronous request-stream cleanup.
      const stats = f.client.getStats!();
      expect(stats.totals.objectsReceived).toBe(i + 1);
      expect(stats.totals.payloadBytesReceived).toBe(i + 1);
      expect(stats.subscriptions).toEqual([]);
      expect(stats.endedSubscriptions.map(s => s.requestId)).toEqual(ids.slice(-32));
      expect(stats.endedSubscriptions.at(-1)).toMatchObject({ requestId: id, objectsReceived: 1 });
      expect(f.client.getStats!()).toEqual(stats);
      await flush(128);
    }
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});

for (const remote of [false, true]) it(`retains close information after ${remote ? 'peer' : 'local'} close`, async () => {
  const f = await connectedPair(18);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    expect(f.client.getStats!().close).toBeNull();
    if (remote) f.a.close({ closeCode: 3, reason: 'finished' }); // Model the peer's transport close notification.
    else await f.client.close(varint(3n), 'finished');
    await flush(128);
    const stats = f.client.getStats!();
    expect(stats.close).toEqual({ code: 3, reason: 'finished' });
    expect(stats.subscriptions).toEqual([]);
    expect(stats.endedSubscriptions).toHaveLength(1);
    expect(stats.endedSubscriptions[0]).toMatchObject({ requestId: id, endedBy: 'session-closed' });
    expect(f.client.getStats!()).toEqual(stats);
  } finally { await f.client.close(); await f.server.close(); }
});

for (const end of ['rollback', 'request-closed', 'publish-done', 'request-error'] as const) {
  it(`retains a subscription removed by ${end}`, async () => {
    const f = await connectedPair(18);
    f.server.onSubscribe = id => { if (end !== 'request-error') void f.server.acceptSubscribe(id, 41n); };
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const owner = f.client.session.getSubscription(id)!;
      if (end === 'rollback') f.client.session.rollbackRequest(id);
      if (end === 'request-closed') f.client.session.handleOutboundRequestClosed(id);
      if (end === 'publish-done') await f.server.publishDone(id, varint(0n), 'finished');
      if (end === 'request-error') await f.server.rejectSubscribe(id, 1n, 'refused');
      await flush(128);
      expect(f.client.session.getSubscription(id)).toBeUndefined();
      const stats = f.client.getStats!();
      expect(stats.endedSubscriptions).toHaveLength(1);
      expect(stats.endedSubscriptions[0]).toMatchObject({ requestId: id, endedBy: end, ...owner.receiveStats });
      expect(f.client.getStats!()).toEqual(stats);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const end of ['request-closed', 'publish-done', 'request-error'] as const) {
  it(`retains an incoming publication removed by ${end}`, async () => {
    const f = await connectedPair(18);
    f.client.onPublish = pub => { if (end !== 'request-error') void f.client.acceptSubscribe(pub.requestId, pub.trackAlias); };
    try {
      const id = await f.server.publish(ns('live'), nm('video'), 41n); await flush(128);
      expect(f.client.session.getIncomingSubscription(id)).toBeDefined();
      if (end === 'request-closed') f.client.session.handleInboundRequestClosed(id);
      if (end === 'publish-done') await f.server.publishDone(id, varint(0n), 'finished');
      if (end === 'request-error') await f.client.rejectSubscribe(id, 1n, 'refused');
      await flush(128);
      expect(f.client.session.getIncomingSubscription(id)).toBeUndefined();
      expect(f.client.getStats!().endedSubscriptions).toHaveLength(1);
      expect(f.client.getStats!().endedSubscriptions[0]).toMatchObject({ requestId: id, endedBy: end });
      if (end !== 'request-closed') {
        expect(f.server.session.getOutgoingPublish(id)).toBeUndefined();
        expect(f.server.getStats!().endedSubscriptions).toEqual([]);
      }
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const end of ['rollback', 'request-closed'] as const) {
  it(`excludes an outgoing publication removed by ${end}`, async () => {
    const f = await connectedPair(18);
    f.client.onPublish = pub => { void f.client.acceptSubscribe(pub.requestId, pub.trackAlias); };
    try {
      const id = await f.server.publish(ns('live'), nm('video'), 41n); await flush(128);
      expect(f.server.session.getOutgoingPublish(id)).toBeDefined();
      if (end === 'rollback') f.server.session.rollbackRequest(id);
      else f.server.session.handleOutboundRequestClosed(id);
      expect(f.server.session.getOutgoingPublish(id)).toBeUndefined();
      expect(f.server.getStats!().endedSubscriptions).toHaveLength(0);
      expect(f.server.getStats!().endedSubscriptions).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('counts owners present when a fragmented object completes', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const writer = (await f.b.createUnidirectionalStream()).getWriter();
    await writer.write(streamHeader(22, { trackAlias: 41n }));
    const bytes = object(22, 0n, new Uint8Array([1, 2, 3]), null);
    await writer.write(bytes.subarray(0, bytes.length - 1)); await flush(128);
    let delivered = 0;
    const second = await f.client.subscribeTrack(ns('live'), nm('video'), { onObject: () => { delivered++; } });
    await writer.write(bytes.subarray(bytes.length - 1)); await flush(128);
    expect(delivered).toBe(1);
    const stats = f.client.getStats!();
    expect(stats.totals.objectsReceived).toBe(1);
    expect(stats.subscriptions.find(s => s.requestId === first)?.objectsReceived).toBe(1);
    expect(stats.subscriptions.find(s => s.requestId === second.requestId)?.objectsReceived).toBe(1);
    await writer.close();
  } finally { await f.client.close(); await f.server.close(); }
});

for (const draft of [14, 16, 18, 22, 23] as const) it(`excludes publisher records after peer unsubscribe in draft ${draft}`, async () => {
  const f = await connectedPair(draft);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    await f.client.unsubscribe(id); await flush(128);
    expect(f.server.getStats!().endedSubscriptions).toEqual([]);
    expect(f.client.getStats!().endedSubscriptions[0]?.endedBy).toBe('unsubscribed');
  } finally { await f.client.close(); await f.server.close(); }
});
