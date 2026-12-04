import { afterEach, expect, it, vi } from 'vitest';
import { varint } from '@openmoq/transport';
import { createConnectionStatsSource } from './stats.js';
import { statsTeardown } from './stats-teardown.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

afterEach(() => vi.restoreAllMocks());

for (const draft of [16, 23] as const) {
  for (const metadataFirst of [false, true]) {
    it(`isolates metadata with metadataFirst=${metadataFirst} on draft ${draft}`, async () => {
      const f = await connectedPair(draft);
      try {
        const metadata = vi.fn(() => ({ codecId: 'codec', encoderId: 'encoder' }));
        const options = { publicationMetadata: metadata };
        const first = createConnectionStatsSource(f.client, metadataFirst ? options : undefined);
        const second = createConnectionStatsSource(f.client, metadataFirst ? undefined : options);
        expect(first).not.toBe(second);
        const plain = metadataFirst ? second : first, annotated = metadataFirst ? first : second;
        expect(createConnectionStatsSource(f.client)).toBe(plain);
        const id = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
        const key = `connection-1-publication-${id}`;
        expect((await annotated.getStats()).get(key)).toMatchObject({ codecId: 'codec', encoderId: 'encoder' });
        metadata.mockClear();
        expect((await plain.getStats()).get(key)).not.toHaveProperty('codecId');
        expect(metadata).not.toHaveBeenCalled();
      } finally { await f.client.close(); await f.server.close(); }
    });
  }

  it(`captures a session-decided close before transport close on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      let value = 1;
      const entries = vi.fn(() => [{ id: 'app', type: 'app', timestamp: 1, value }]);
      const source = createConnectionStatsSource(f.client, { entries });
      const close = f.a.close.bind(f.a);
      let capturesAtClose = -1;
      vi.spyOn(f.a, 'close').mockImplementation(info => {
        capturesAtClose = entries.mock.calls.length;
        value = 2;
        close(info);
      });
      await f.server.sendGoaway(); await flush(128);
      expect(f.client.session.state).not.toBe('closed');
      await f.server.sendGoaway(); await flush(128);
      expect(f.client.session.state).toBe('closed');
      expect(capturesAtClose).toBe(1);
      expect(entries).toHaveBeenCalledTimes(1);
      expect((await source.getStats()).get('app')).toHaveProperty('value', 1);
      expect((await source.getStats()).get('connection-1-session')).toHaveProperty('close');
    } finally { await f.client.close(); await f.server.close(); }
  });

  for (const kind of ['publication', 'subscription'] as const) {
    it(`retires all 33 ${kind} entries on draft ${draft}`, async () => {
      const f = await connectedPair(draft);
      try {
        f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, id + 100n); };
        const source = createConnectionStatsSource(f.client);
        for (let i = 0; i < 33; i++) {
          if (kind === 'publication') await f.client.publish(ns('live'), nm(`track${i}`), BigInt(i));
          else await f.client.subscribe(ns('live'), nm(`track${i}`));
          await flush(64);
        }
        const before = await source.getStats();
        expect([...before.values()].filter(e => e.type === `moq-${kind}`)).toHaveLength(33);
        await f.client.close();
        const report = await source.getStats(), native = f.client.getStats!();
        const ended = kind === 'publication' ? native.endedPublications : native.endedSubscriptions;
        expect(ended).toHaveLength(32);
        const entries = [...report.values()].filter(e => e.type === `moq-${kind}`);
        expect(entries).toHaveLength(33);
        for (const entry of entries) {
          if (kind === 'publication') {
            for (const key of ['state', 'forwardState', 'subscriberPriority', 'openSubgroupStreams', 'objectsInFlight']) {
              expect(entry).not.toHaveProperty(key);
            }
          } else expect(entry).toHaveProperty('state', 'terminated');
          const end = ended.find(e => e.requestId === entry.requestId);
          if (end) expect(entry).toHaveProperty('endedBy', end.endedBy);
          else for (const key of ['endedBy', 'terminationCode', 'errorCode', 'errorReason']) expect(entry).not.toHaveProperty(key);
        }
        expect(report.get('connection-1-session')!.openSubgroupStreams).toBe(before.get('connection-1-session')!.openSubgroupStreams);
      } finally { await f.client.close(); await f.server.close(); }
    });
  }

  for (const failure of ['entries', 'metadata', 'clone'] as const) {
    it(`keeps the terminal cutoff after ${failure} capture failure on draft ${draft}`, async () => {
      const f = await connectedPair(draft);
      try {
        let resolve!: (value: { estimatedSendRate: number }) => void;
        const pending = new Promise<{ estimatedSendRate: number }>(yes => { resolve = yes; });
        const browser = vi.fn(() => pending);
        // Modeled browser reader; protocol endpoints and teardown are real.
        Object.defineProperty(f.client, 'getConnectionStats', { value: browser });
        await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
        let failing = false, calls = 0, value = 1;
        let cause: unknown = new Error('capture failed');
        const clone = globalThis.structuredClone;
        vi.spyOn(globalThis, 'structuredClone').mockImplementation(input => {
          try { return clone(input); } catch (error) { cause = error; throw error; }
        });
        const bad = createConnectionStatsSource(f.client, {
          entries: () => {
            calls++;
            if (failing && failure === 'entries') throw cause;
            return [{ id: 'bad', type: 'app', timestamp: 1, value,
              ...(failing && failure === 'clone' ? { uncloneable: () => {} } : {}) }];
          },
          publicationMetadata: () => { if (failing && failure === 'metadata') throw cause; return {}; },
        });
        const good = createConnectionStatsSource(f.client, { entries: () => [{ id: 'good', type: 'app', timestamp: 1, value }] });
        await bad.getStats(); await good.getStats(); await flush(32);
        expect(browser).toHaveBeenCalledTimes(2);
        failing = true;
        await expect(f.client.close()).resolves.toBeUndefined();
        const capturedCause = cause, callsAtClose = calls;
        let accepted = 0;
        resolve({ get estimatedSendRate() { accepted++; return 999; } }); await flush(32);
        failing = false; value = 2;
        await expect(bad.getStats()).rejects.toHaveProperty('cause', capturedCause);
        await expect(bad.getStats()).rejects.toHaveProperty('cause', capturedCause);
        expect(calls).toBe(callsAtClose);
        expect(accepted).toBe(0);
        expect(browser).toHaveBeenCalledTimes(2);
        expect((await good.getStats()).get('good')).toHaveProperty('value', 1);
        expect((await good.getStats()).get('connection-1-transport')).not.toHaveProperty('estimatedSendRate');
      } finally { await f.client.close(); await f.server.close(); }
    });
  }

  it(`does not register sources attached after close on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      await f.client.close();
      const source = createConnectionStatsSource(f.client, { entries: () => [] });
      expect(statsTeardown.has(f.client)).toBe(false);
      expect((await source.getStats()).get('connection-1-session')).toMatchObject({ state: 'closed', close: { code: 0, reason: '' } });
      expect(statsTeardown.has(f.client)).toBe(false);
    } finally { await f.client.close(); await f.server.close(); }
  });

  it(`removes its registration on a post-close read on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      const source = createConnectionStatsSource(f.client);
      expect(statsTeardown.get(f.client)?.size).toBe(1);
      // Model a session closing without the adapter's synchronous capture seam.
      f.client.session.handleTransportClosed();
      expect((await source.getStats()).get('connection-1-session')).toHaveProperty('state', 'closed');
      expect(statsTeardown.has(f.client)).toBe(false);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('reports sent resets, refusals, datagrams and served FETCH deltas on draft 23', async () => {
  const f = await connectedPair(23);
  f.server.setLargestLocationProvider(() => ({ group: 0n, object: 0n }));
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  Object.assign(f.b, { createStreamError: (code: number) => Object.assign(new Error('reset'), { streamErrorCode: code }) });
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const source = createConnectionStatsSource(f.server);
    const before = await source.getStats();
    const stream = await f.server.openSubgroup(41n, 0n, 0n);
    await f.server.sendObject(stream, 0n, new Uint8Array(3));
    await f.server.sendDatagram(41n, 1n, 0n, new Uint8Array(5)); await flush(128);
    await f.client.requestUpdate(id, { forward: 0 }); await flush(128);
    await expect(f.server.sendDatagram(41n, 1n, 1n, new Uint8Array(7))).rejects.toThrow('Forward State 0');
    const fetch = await f.client.fetch(ns('live'), nm('video'), {
      startGroup: varint(0), startObject: varint(0), endGroup: varint(2), endObject: varint(0),
    }); await flush(128);
    await f.server.acceptFetch(fetch, { endLocation: { group: 1n, object: 0n } });
    const fetching = await f.server.openFetchStream(fetch);
    await f.server.sendFetchObject(fetching, { groupId: 1n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, payload: new Uint8Array(11) });
    await f.server.closeFetchStream(fetching); await flush(128);
    await f.server.resetSubgroup(stream); await flush(128);
    const after = await source.getStats();
    for (const key of ['connection-1-session', `connection-1-publication-${id}`]) {
      expect(before.get(key)).toMatchObject({ subgroupStreamResetsSentByCode: {}, objectsRefusedByReason: {}, datagramsSent: 0 });
      expect(after.get(key)).toMatchObject({ subgroupStreamResetsSentByCode: f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode,
        objectsRefusedByReason: { paused: 1 }, datagramsSent: 1, objectsSent: 2, payloadBytesSent: 8 });
      expect(Object.values(after.get(key)!.subgroupStreamResetsSentByCode as Record<string, number>)).toEqual([1]);
    }
    expect(before.get('connection-1-session')).toMatchObject({ fetchObjectsSent: 0, fetchPayloadBytesSent: 0 });
    expect(after.get('connection-1-session')).toMatchObject({ fetchObjectsSent: 1, fetchPayloadBytesSent: 11 });
    expect(after.get(`connection-1-publication-${id}`)).not.toHaveProperty('fetchObjectsSent');
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});
