import { expect, it } from 'vitest';
import { encodeObjectDatagram18, varint } from '@openmoq/transport';
import type { ReceiveStats, SessionReceiveStats, SubscriptionReceiveStats, SubscriptionEndedBy } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush, createLoopback } from './testkit/loopback.js';
import { MoqtConnection } from './index.js';
import { object, streamHeader } from './testkit/object-reception.js';

it('retains receivers on a session-generated close and ignores later datagrams', async () => {
  const f = await connectedPair(18);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const second = await f.client.subscribe(ns('live'), nm('audio')); await flush(128);
    expect(f.client.session.state).toBe('closed');
    const before: SessionReceiveStats = f.client.getStats!();
    expect(before.endedSubscriptions.map(s => s.requestId)).toEqual([first, second]);
    expect(before.endedSubscriptions.every(s => s.endedBy === 'session-closed')).toBe(true);
    const writer = f.b.datagrams.writable!.getWriter();
    await writer.write(encodeObjectDatagram18({ typeByte: 0, trackAlias: 41n, groupId: 1n, objectId: 0n,
      publisherPriority: 128, payload: new Uint8Array([1]), extensions: undefined, status: undefined, isEndOfGroup: false }));
    writer.releaseLock(); await flush(128);
    expect(f.client.getStats!()).toEqual(before);
  } finally { await f.client.close(); await f.server.close(); }
});

it('returns detached ended values and leaves an ended owner frozen on a shared stream', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video'));
    const second = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const firstOwner = f.client.session.getSubscription(first)!;
    const writer = (await f.b.createUnidirectionalStream()).getWriter();
    await writer.write(streamHeader(22, { trackAlias: 41n }));
    await writer.write(object(22, 0n, new Uint8Array([1]), null)); await flush(128);
    await f.client.unsubscribe(first); await flush(128);
    const ended: SubscriptionReceiveStats = f.client.getStats!().endedSubscriptions[0]!;
    const cause: SubscriptionEndedBy | null = ended.endedBy;
    expect(cause).toBe('unsubscribed');
    Reflect.set(ended.trackName!, '0', 0);
    Reflect.set(ended, 'objectsReceived', 99);
    await writer.write(object(22, 1n, new Uint8Array([2]), 0n)); await flush(128);
    const stats = f.client.getStats!();
    expect(stats.endedSubscriptions[0]).toMatchObject({ requestId: first, objectsReceived: 1, trackName: Array.from(nm('video')) });
    expect(stats.subscriptions[0]).toMatchObject({ requestId: second, objectsReceived: 2 });
    expect(stats.totals.objectsReceived).toBe(2);
    expect(firstOwner.receiveStats.objectsReceived).toBe(1);
    await writer.close();
  } finally { await f.client.close(); await f.server.close(); }
});

for (const draft of [14, 16, 18, 22, 23] as const) it(`counts received publications without retaining the publishing endpoint, draft ${draft}`, async () => {
  const { a, b } = createLoopback();
  const f = { client: new MoqtConnection(draft), server: new MoqtConnection(draft, { role: 'server' }) };
  await Promise.all([f.client.connect(a, { maxRequestId: varint(100n) }), f.server.connect(b, { maxRequestId: varint(100n) })]);
  let delivered = 0;
  f.client.onPublish = pub => { pub.onObject = () => { delivered++; }; void f.client.acceptSubscribe(pub.requestId, pub.trackAlias); };
  try {
    const id = await f.server.publish(ns('live'), nm('video'), 41n); await flush(128);
    const sid = await f.server.openSubgroup(41n, 1n, 0n);
    await f.server.sendObject(sid, 0n, new Uint8Array([1, 2])); await flush(128);
    expect(delivered).toBe(1);
    const counters: ReceiveStats = f.client.session.getIncomingSubscription(id)!.receiveStats;
    expect(counters).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 2 });
    expect(f.server.getStats!().subscriptions).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});

it('does not count a locally discarded subgroup as a peer reset', async () => {
  const f = await connectedPair(18);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  const terminals: string[] = [];
  f.client.onStreamClosed = (_stream, _code, terminal) => { if (terminal) terminals.push(terminal); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const writer = (await f.b.createUnidirectionalStream()).getWriter();
    await writer.write(streamHeader(18, { trackAlias: 41n })); await flush(128);
    await f.client.unsubscribe(id); await flush(128);
    f.b.uniOut.at(-1)!.reset(7); await flush(128); writer.releaseLock();
    expect(terminals).toContain('local-discard');
    expect(f.client.getStats!().totals.subgroupStreamResetsByCode).toEqual({});
    expect(f.client.getStats!().endedSubscriptions[0]!.subgroupStreamResetsByCode).toEqual({});
  } finally { await f.client.close(); await f.server.close(); }
});
