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
      const offered = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
      const pending = f.client.getStats!();
      expect(pending.publications[0]!.state).toBe('pending');
      await f.server.acceptSubscribe(offered, 42n); await flush(128);
      expect(f.client.getStats!().publications[0]!.state).toBe('established');
      expect(pending.publications[0]!.state).toBe('pending');
      await f.client.publishDone(offered, varint(0n), 'finished'); await flush(128);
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

for (const draft of [16, 23] as const) {
  it(`reads open subgroup streams through header, FIN and reset on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, id + 41n); };
    Object.assign(f.b, { createStreamError: (code: number) => Object.assign(new Error('reset'), { streamErrorCode: code }) });
    let release = () => {};
    let gate = Promise.resolve();
    const open = f.b.createUnidirectionalStream.bind(f.b);
    // Hold header and FIN completion without replacing the real endpoints.
    f.b.createUnidirectionalStream = async () => {
      const writer = (await open()).getWriter();
      return new WritableStream<Uint8Array>({
        async write(bytes) { await gate; await writer.write(bytes); },
        async close() { await gate; await writer.close(); },
        abort: reason => writer.abort(reason),
      });
    };
    try {
      const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const second = await f.client.subscribe(ns('live'), nm('audio')); await flush(128);
      const check = (a: number, b: number) => {
        const stats = f.server.getStats!();
        expect(stats.sendGauges).toEqual({ openSubgroupStreams: a + b, objectsInFlight: 0 });
        expect(stats.publications.map(p => p.openSubgroupStreams)).toEqual([a, b]);
        expect(f.server.getStats!()).toEqual(stats);
        Object.assign(stats.sendGauges!, { openSubgroupStreams: 999 });
        Object.assign(stats.publications[0]!, { openSubgroupStreams: 999 });
        expect(f.server.getStats!().sendGauges!.openSubgroupStreams).toBe(a + b);
        expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(a);
      };
      check(0, 0);
      gate = new Promise<void>(resolve => { release = resolve; });
      const opening = f.server.openSubgroup(first + 41n, 0n, 0n); await flush(128);
      check(0, 0);
      release(); const a = await opening; check(1, 0);
      const b = await f.server.openSubgroup(second + 41n, 0n, 0n); check(1, 1);
      gate = new Promise<void>(resolve => { release = resolve; });
      const closing = f.server.closeSubgroup(a); await flush(128); check(1, 1);
      release(); await closing; check(0, 1);
      await f.server.resetSubgroup(b); await flush(128); check(0, 0);
      expect(f.server.getStats!().sendTotals).toMatchObject({ subgroupStreamsOpened: 2, subgroupStreamsClosed: 1 });
      expect(f.errors).toEqual([]);
    } finally { release(); await f.client.close(); await f.server.close(); }
  });
}

for (const path of ['subgroup', 'datagram'] as const) {
  for (const rejects of [false, true]) {
    it(`reads unsettled ${path} Objects until the write ${rejects ? 'rejects' : 'fulfills'}`, async () => {
      const f = await connectedPair(23);
      f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, id + 41n); };
      let release = () => {};
      let gate = Promise.resolve();
      let fail = false;
      const wrap = (writer: WritableStreamDefaultWriter<Uint8Array>) => new WritableStream<Uint8Array>({
        async write(bytes) { await gate; if (fail) throw new Error('write failed'); await writer.write(bytes); },
        close: () => writer.close(), abort: reason => writer.abort(reason),
      });
      // Model transport backpressure and rejection, preserving successful peer delivery.
      const open = f.b.createUnidirectionalStream.bind(f.b);
      f.b.createUnidirectionalStream = async () => wrap((await open()).getWriter());
      const datagramWriter = f.b.datagrams.writable.getWriter();
      Object.assign(f.b.datagrams, { writable: wrap(datagramWriter) });
      try {
        const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
        const second = await f.client.subscribe(ns('live'), nm('audio')); await flush(128);
        const a = await f.server.openSubgroup(first + 41n, 0n, 0n);
        const b = await f.server.openSubgroup(second + 41n, 0n, 0n);
        const before = f.server.getStats!();
        gate = new Promise<void>(resolve => { release = resolve; }); fail = rejects;
        const sending = path === 'subgroup' ? f.server.sendObject(a, 0n, new Uint8Array(3))
          : f.server.sendDatagram(first + 41n, 0n, 0n, new Uint8Array(3));
        const other = f.server.sendObject(b, 0n, new Uint8Array(4));
        const settled = Promise.allSettled([sending, other]);
        await flush(128);
        const held = f.server.getStats!();
        expect(held.publications.map(p => p.objectsInFlight)).toEqual([1, 1]);
        expect(held.sendGauges!.objectsInFlight).toBe(2);
        expect(held.sendTotals.objectsSent).toBe(0);
        expect(f.server.getStats!()).toEqual(held);
        Object.assign(held.sendGauges!, { objectsInFlight: 999 });
        Object.assign(held.publications[0]!, { objectsInFlight: 999 });
        expect(f.server.getStats!().sendGauges!.objectsInFlight).toBe(2);
        expect(f.server.getStats!().publications[0]!.objectsInFlight).toBe(1);
        release();
        expect((await settled).map(r => r.status)).toEqual([rejects ? 'rejected' : 'fulfilled', rejects ? 'rejected' : 'fulfilled']);
        const after = f.server.getStats!();
        expect(after.publications.map(p => p.objectsInFlight)).toEqual([0, 0]);
        expect(after.sendGauges!.objectsInFlight).toBe(0);
        expect(after.sendTotals.objectsSent).toBe(rejects ? 0 : 2);
        expect(before.sendGauges!.objectsInFlight).toBe(0);
        expect(f.errors).toEqual([]);
      } finally { release(); await f.client.close(); await f.server.close(); }
    });
  }
}
