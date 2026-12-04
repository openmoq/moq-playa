import { expect, it, vi } from 'vitest';
import { varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over deterministic in-memory byte streams.
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`counts subgroup payloads and completed FINs for draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    Object.assign(f.b, { createStreamError: (code: number) => Object.assign(new Error('reset'), { streamErrorCode: code }) });
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const initial = f.server.getStats!();
      expect(initial.publications).toMatchObject([{
        requestId: id, trackAlias: 41n, trackNamespace: [[108, 105, 118, 101]], trackName: [118, 105, 100, 101, 111],
        initiatedBy: 'subscribe', objectsSent: 0, payloadBytesSent: 0, subgroupStreamsOpened: 0, subgroupStreamsClosed: 0,
        ...(draft >= 18 ? { datagramsSent: 0 } : {}),
      }]);
      const stream = await f.server.openSubgroup(41n, 0n, 0n, { hasExtensions: true });
      await f.server.sendObject(stream, 0n, new Uint8Array([1, 2, 3]), new Uint8Array());
      await f.server.sendObject(stream, 1n, new Uint8Array([4, 5]), new Uint8Array());
      expect(f.server.getStats!().publications[0]).toMatchObject({ objectsSent: 2, payloadBytesSent: 5,
        subgroupStreamsOpened: 1, subgroupStreamsClosed: 0 });
      await Promise.all([f.server.closeSubgroup(stream), f.server.closeSubgroup(stream)]);
      const reset = await f.server.openSubgroup(41n, 1n, 0n);
      await f.server.resetSubgroup(reset); await flush(128);
      const stats = f.server.getStats!();
      expect(stats.sendTotals).toMatchObject({ objectsSent: 2, payloadBytesSent: 5, subgroupStreamsOpened: 2, subgroupStreamsClosed: 1,
        subgroupStreamResetsSentByCode: { 1: 1 }, subgroupStreamResetsSentOverflow: 0 });
      const { fetchObjectsSent, fetchPayloadBytesSent, ...publicationTotals } = stats.sendTotals;
      expect(stats.publications[0]).toMatchObject(publicationTotals);
      if (draft < 18) {
        expect(stats.sendTotals).not.toHaveProperty('datagramsSent');
        expect(stats.publications[0]).not.toHaveProperty('datagramsSent');
      }
      expect(f.server.getStats!()).toEqual(stats);
      expect(initial.publications[0]!.objectsSent).toBe(0);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  it(`counts datagram Objects and payload bytes for draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      await f.server.sendDatagram(41n, 0n, 0n, new Uint8Array([1, 2, 3]));
      const stats = f.server.getStats!();
      expect(stats.sendTotals).toMatchObject({ objectsSent: 1, payloadBytesSent: 3, datagramsSent: 1,
        subgroupStreamsOpened: 0, subgroupStreamsClosed: 0 });
      const { fetchObjectsSent, fetchPayloadBytesSent, ...publicationTotals } = stats.sendTotals;
      expect(stats.publications[0]).toMatchObject(publicationTotals);
      expect(f.server.getStats!()).toEqual(stats);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('keeps totals after a publication ends and attributes a shared alias to its request', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const second = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const a = await f.server.openSubgroup(41n, 0n, 0n, { requestId: first });
    const b = await f.server.openSubgroup(41n, 1n, 0n, { requestId: second });
    await f.server.sendObject(a, 0n, new Uint8Array(3));
    await f.server.sendObject(b, 0n, new Uint8Array(5));
    await f.server.sendDatagram(41n, 2n, 0n, new Uint8Array(7), { requestId: second });
    await f.server.closeSubgroup(a); await f.server.closeSubgroup(b);
    const stats = f.server.getStats!();
    expect(stats.publications.map(p => [p.requestId, p.objectsSent, p.payloadBytesSent, p.datagramsSent])).toEqual([
      [first, 1, 3, 0], [second, 2, 12, 1],
    ]);
    expect(stats.sendTotals).toMatchObject({ objectsSent: 3, payloadBytesSent: 15, datagramsSent: 1,
      subgroupStreamsOpened: 2, subgroupStreamsClosed: 2 });
    await f.server.publishDone(first, varint(0n), 'finished'); await flush(128);
    const ended = f.server.getStats!();
    expect(ended.publications.map(p => p.requestId)).toEqual([second]);
    expect(ended.sendTotals).toEqual(stats.sendTotals);
    // Mutating a reader's detached identity cannot change the owner.
    Object.assign(ended.publications[0]!.trackNamespace![0]!, { 0: 0 });
    Object.assign(ended.publications[0]!, { objectsSent: 999 });
    const fresh = f.server.getStats!();
    expect(fresh.publications[0]!.trackNamespace![0]![0]).toBe(108);
    expect(fresh.publications[0]!.objectsSent).toBe(2);
    expect(f.server.getStats!()).toEqual(fresh);
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`identifies an outbound publication for draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onPublish = p => { void f.server.acceptSubscribe(p.requestId, p.trackAlias); };
    try {
      const id = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
      const stream = await f.client.openSubgroup(42n, 0n, 0n);
      await f.client.sendObject(stream, 0n, new Uint8Array(4)); await f.client.closeSubgroup(stream);
      expect(f.client.getStats!().publications[0]).toMatchObject({ requestId: id, trackAlias: 42n,
        trackNamespace: [[108, 105, 118, 101]], trackName: [97, 117, 100, 105, 111], initiatedBy: 'publish',
        objectsSent: 1, payloadBytesSent: 4 });
      expect(f.server.getStats!().publications).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('counts writes and FIN only after fulfillment and excludes failed writes', async () => {
  const f = await connectedPair(23);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const open = f.b.createUnidirectionalStream.bind(f.b);
    let release!: () => void;
    let gate = new Promise<void>(resolve => { release = resolve; });
    let fail = false;
    // A transport wrapper controls promise completion while preserving real peer delivery.
    f.b.createUnidirectionalStream = async () => {
      const writer = (await open()).getWriter();
      return new WritableStream<Uint8Array>({
        async write(bytes) { await gate; if (fail) throw new Error('write failed'); await writer.write(bytes); },
        async close() { await gate; await writer.close(); },
        abort: reason => writer.abort(reason),
      });
    };
    const opening = f.server.openSubgroup(41n, 0n, 0n); await flush(128);
    expect(f.server.getStats!().sendTotals.subgroupStreamsOpened).toBe(0);
    release(); const stream = await opening;
    expect(f.server.getStats!().sendTotals.subgroupStreamsOpened).toBe(1);
    gate = new Promise<void>(resolve => { release = resolve; });
    const sending = f.server.sendObject(stream, 0n, new Uint8Array(3)); await flush(128);
    expect(f.server.getStats!().sendTotals.objectsSent).toBe(0);
    release(); await sending;
    gate = new Promise<void>(resolve => { release = resolve; });
    const closing = f.server.closeSubgroup(stream); await flush(128);
    expect(f.server.getStats!().sendTotals.subgroupStreamsClosed).toBe(0);
    release(); await closing;
    const broken = await f.server.openSubgroup(41n, 1n, 0n);
    fail = true;
    const before = f.server.getStats!();
    await expect(f.server.sendObject(broken, 0n, new Uint8Array(9))).rejects.toThrow('write failed');
    // Observing the failed write ends the stream gauge, without changing counters.
    const failed = { ...before, sendGauges: { ...before.sendGauges, openSubgroupStreams: 0 },
      publications: before.publications.map(p => ({ ...p, openSubgroupStreams: 0 })) };
    expect(f.server.getStats!()).toEqual(failed);
    await expect(f.server.openSubgroup(41n, 2n, 0n)).rejects.toThrow('write failed');
    expect(f.server.getStats!()).toEqual(failed);
  } finally { await f.client.close(); await f.server.close(); }
});

it('records the last fulfilled Object time and leaves it absent before sending', async () => {
  const f = await connectedPair(23);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    expect(f.server.getStats!().sendTotals).not.toHaveProperty('lastObjectSentMs');
    expect(f.server.getStats!().publications[0]).not.toHaveProperty('lastObjectSentMs');
    const stream = await f.server.openSubgroup(41n, 0n, 0n);
    await f.server.sendObject(stream, 0n, new Uint8Array(3));
    expect(f.server.getStats!().sendTotals.lastObjectSentMs).toBe(10);
    expect(f.server.getStats!().publications[0]!.lastObjectSentMs).toBe(10);
    clock.mockReturnValue(20);
    await f.server.sendObject(stream, 1n, new Uint8Array(4));
    expect(f.server.getStats!().publications[0]!.lastObjectSentMs).toBe(20);
    clock.mockReturnValue(15);
    await f.server.sendObject(stream, 2n, new Uint8Array(4));
    expect(f.server.getStats!().sendTotals.lastObjectSentMs).toBe(20);
    expect(f.server.getStats!().publications[0]!.lastObjectSentMs).toBe(20);
    await f.server.closeSubgroup(stream);
    clock.mockReturnValue(30);
    await f.server.sendDatagram(41n, 1n, 0n, new Uint8Array(5));
    expect(f.server.getStats!().sendTotals.lastObjectSentMs).toBe(30);
    expect(f.server.getStats!().publications[0]!.lastObjectSentMs).toBe(30);
  } finally { clock.mockRestore(); await f.client.close(); await f.server.close(); }
});
