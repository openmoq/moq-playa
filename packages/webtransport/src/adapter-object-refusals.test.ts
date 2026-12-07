import { expect, it, vi } from 'vitest';
import { varint } from '@openmoq/transport';
import { MoqtConnectionError } from './adapter-error.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over deterministic in-memory streams.
for (const draft of [18, 22, 23] as const) {
  for (const delivery of ['stream', 'datagram'] as const) {
    for (const reason of draft === 18 ? ['ended', 'paused'] as const : ['ended', 'paused', 'outside-filter'] as const) {
      for (const terminating of reason === 'ended' ? [false, true] : [false]) {
        it(`counts ${reason} Object refusals for ${delivery}, draft ${draft}, terminating=${terminating}, without counting stream opens`, async () => {
          const f = await connectedPair(draft);
          f.server.setLargestLocationProvider(() => ({ group: 2n, object: 2n }));
          f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
          try {
            const id = await f.client.subscribe(ns('live'), nm('video'), draft === 18 ? {} : {
              subscriptionFilter: { type: 'AbsoluteRange', startGroup: 2n, startObject: 1n, endGroup: 2n, endObject: 3n },
            });
            await flush(128);
            const stream = await f.server.openSubgroup(41n, 2n, 0n);
            const send = (objectId: bigint) => delivery === 'stream'
              ? f.server.sendObject(stream, objectId, Uint8Array.of(1))
              : f.server.sendDatagram(41n, 2n, objectId, Uint8Array.of(1));
            await send(1n);
            const initial = f.server.getStats!();
            if (reason === 'paused') {
              await f.client.requestUpdate(id, { forward: 0 }); await flush(128);
            } else if (reason === 'ended') {
              if (terminating) {
                // Model the termination latch before subgroup cleanup reaches this stream.
                (f.server as unknown as { terminatingPublisherRequests: Set<bigint> }).terminatingPublisherRequests.add(id);
              } else {
                // Model the interval after session termination and before binding cleanup.
                f.server.session.publishDone(id, varint(0), 'finished');
              }
            }
            if (reason !== 'outside-filter') {
              const beforeOpen = f.server.getStats!();
              await expect(f.server.openSubgroup(41n, 2n, 1n)).rejects.toThrow(reason === 'paused' ? 'Forward State 0' : 'subscription');
              expect(f.server.getStats!()).toEqual(beforeOpen);
            }
            const message = reason === 'outside-filter' ? 'Object 2/0 is outside the subscription Location Filter'
              : delivery === 'stream'
                ? reason === 'ended'
                  ? `sendObject: stream ${stream} belongs to a ${terminating ? 'terminating' : 'terminated'} subscription — no further ${terminating ? 'objects' : 'Objects'} (§10.11)`
                  : `sendObject: stream ${stream} belongs to a subscription with Forward State 0 — no Objects may be sent (§5.1)`
                : reason === 'ended'
                  ? `sendDatagram: the subscription for track alias 41 is ${terminating ? 'terminating' : 'terminated'} — no further objects (§10.11)`
                  : 'sendDatagram: the subscription for track alias 41 has Forward State 0 — no Objects may be sent (§5.1)';
            await expect(send(reason === 'outside-filter' ? 0n : 2n)).rejects.toMatchObject({
              constructor: MoqtConnectionError, message, errorSource: 'data', isFatal: false,
            });
            const stats = f.server.getStats!();
            const publication = [...stats.publications, ...stats.endedPublications].find(p => p.requestId === id)!;
            expect(stats.sendTotals).toMatchObject({ objectsRefusedByReason: { [reason]: 1 }, objectsRefusedOverflow: 0 });
            expect(publication).toMatchObject({ objectsRefusedByReason: { [reason]: 1 }, objectsRefusedOverflow: 0 });
            expect(initial.sendTotals).toMatchObject({ objectsRefusedByReason: {}, objectsRefusedOverflow: 0 });
            expect(initial.publications[0]).toMatchObject({ objectsRefusedByReason: {}, objectsRefusedOverflow: 0 });
            Reflect.set(stats.sendTotals.objectsRefusedByReason, reason, 99);
            Reflect.set(publication.objectsRefusedByReason, reason, 99);
            expect(f.server.getStats!().sendTotals.objectsRefusedByReason).toEqual({ [reason]: 1 });
            expect([...f.server.getStats!().publications, ...f.server.getStats!().endedPublications]
              .find(p => p.requestId === id)!.objectsRefusedByReason).toEqual({ [reason]: 1 });
          } finally { await f.client.close(); await f.server.close(); }
        });
      }
    }
  }
}

it('keeps a shared guard error unchanged when counting the Object refusal', async () => {
  const f = await connectedPair(22);
  f.server.setLargestLocationProvider(() => ({ group: 0n, object: 0n }));
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    await f.client.requestUpdate(id, { forward: 0 }); await flush(128);
    // Observe the exact existing guard exception before the Object caller receives it.
    const guards = f.server as unknown as { beginPublishOp(...args: unknown[]): unknown };
    const original = guards.beginPublishOp.bind(f.server);
    let thrown: unknown;
    vi.spyOn(guards, 'beginPublishOp').mockImplementation((...args) => {
      try { return original(...args); } catch (error) { thrown = error; throw error; }
    });
    const error = await f.server.sendDatagram(41n, 0n, 0n, Uint8Array.of(1)).catch(error => error);
    expect(error).toBe(thrown);
    expect(error).toBeInstanceOf(MoqtConnectionError);
    expect(f.server.getStats!().sendTotals.objectsRefusedByReason).toEqual({ paused: 1 });
  } finally { vi.restoreAllMocks(); await f.client.close(); await f.server.close(); }
});

it('counts an ended publication missing from retained history in totals only', async () => {
  const f = await connectedPair(22);
  let alias = 41n;
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, alias++); };
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    await f.server.publishDone(id, varint(0), 'finished'); await flush(128);
    for (let i = 0; i < 32; i++) {
      const next = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      // Leave the first retired alias untouched while evicting its retained history.
      await f.server.publishDone(next, varint(0), 'finished'); await flush(128);
    }
    const before = f.server.getStats!();
    await expect(f.server.sendDatagram(41n, 0n, 0n, Uint8Array.of(1), { requestId: id })).rejects.toThrow(
      'sendDatagram: the subscription for track alias 41 is terminated — no further objects (§10.11)');
    expect(f.server.getStats!().sendTotals.objectsRefusedByReason).toEqual({ ended: 1 });
    expect(f.server.getStats!().publications).toEqual(before.publications);
    expect(f.server.getStats!().endedPublications).toEqual(before.endedPublications);
  } finally { await f.client.close(); await f.server.close(); }
});

it('attributes an ended request on a still-shared alias without counting caller errors', async () => {
  const f = await connectedPair(22);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const second = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const before = f.server.getStats!();
    await expect(f.server.sendObject(999n, 0n, Uint8Array.of(1))).rejects.toThrow('Unknown outgoing stream 999');
    await expect(f.server.sendDatagram(99n, 0n, 0n, Uint8Array.of(1))).rejects.toThrow('unknown track alias 99');
    await expect(f.server.sendDatagram(41n, 0n, 0n, Uint8Array.of(1))).rejects.toThrow('is shared; specify requestId');
    await expect(f.server.sendDatagram(99n, 0n, 0n, Uint8Array.of(1), { requestId: first })).rejects.toThrow('is terminated');
    expect(f.server.getStats!()).toEqual(before);
    await f.server.publishDone(first, varint(0), 'finished'); await flush(128);
    await expect(f.server.sendDatagram(41n, 0n, 0n, Uint8Array.of(1), { requestId: first })).rejects.toThrow('is terminated');
    const stats = f.server.getStats!();
    expect(stats.sendTotals.objectsRefusedByReason).toEqual({ ended: 1 });
    expect(stats.endedPublications.find(p => p.requestId === first)!.objectsRefusedByReason).toEqual({ ended: 1 });
    expect(stats.publications.find(p => p.requestId === second)!.objectsRefusedByReason).toEqual({});
  } finally { await f.client.close(); await f.server.close(); }
});

for (const delivery of ['stream', 'datagram'] as const) for (const reason of ['paused', 'outside-filter'] as const) {
  it(`attributes a live shared-alias ${reason} refusal to the selected ${delivery} publication`, async () => {
    const f = await connectedPair(22);
    f.server.setLargestLocationProvider(() => ({ group: 2n, object: 2n }));
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      const first = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const second = await f.client.subscribe(ns('live'), nm('video'), {
        subscriptionFilter: { type: 'AbsoluteRange', startGroup: 2n, startObject: 1n, endGroup: 2n, endObject: 3n },
      });
      await flush(128);
      const stream = await f.server.openSubgroup(41n, 2n, 0n, { requestId: second });
      if (reason === 'paused') {
        await f.client.requestUpdate(second, { forward: 0 }); await flush(128);
      }
      await expect(delivery === 'stream' ? f.server.sendObject(stream, 0n, Uint8Array.of(1))
        : f.server.sendDatagram(41n, 2n, 0n, Uint8Array.of(1), { requestId: second }))
        .rejects.toThrow(reason === 'paused' ? 'Forward State 0' : 'Location Filter');
      const stats = f.server.getStats!();
      expect(stats.sendTotals.objectsRefusedByReason).toEqual({ [reason]: 1 });
      expect(stats.publications.find(p => p.requestId === first)!.objectsRefusedByReason).toEqual({});
      expect(stats.publications.find(p => p.requestId === second)!.objectsRefusedByReason).toEqual({ [reason]: 1 });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}
