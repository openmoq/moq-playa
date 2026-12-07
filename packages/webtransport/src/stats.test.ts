import { afterEach, expect, it, vi } from 'vitest';
import { varint } from '@openmoq/transport';
import { createConnectionStatsSource } from './stats.js';
import { MoqtConnection } from './adapter.js';
import { connectedPair, ns, nm, withProtocol } from './testkit/pair.js';
import { createLoopback, flush } from './testkit/loopback.js';
import type { WebTransportLike } from './types.js';

afterEach(() => vi.restoreAllMocks());

for (const draft of [16, 23] as const) {
  it(`collects detached bidirectional entries on demand on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      const read = vi.spyOn(f.client, 'getStats');
      const source = createConnectionStatsSource(f.client);
      expect(read).not.toHaveBeenCalled();
      await flush(128);
      expect(read).not.toHaveBeenCalled();
      const initial = await source.getStats();
      expect(read).toHaveBeenCalledTimes(1);
      const sessionId = 'connection-1-session';
      expect(initial.get(sessionId)).not.toHaveProperty('lastObjectSentMs');
      expect(initial.get(sessionId)).not.toHaveProperty('lastObjectReceivedMs');
      expect(initial.get(sessionId)).not.toHaveProperty('close');
      expect(initial.get('connection-1-transport')).not.toHaveProperty('smoothedRtt');
      expect(initial.get('connection-1-transport')).toHaveProperty('connectionStatsStatus', 'unavailable-in-browser');
      if (draft === 16) expect(initial.get(sessionId)).not.toHaveProperty('datagramsSent');
      const pub = await f.client.publish(ns('livé'), nm('audio'), 42n); await flush(128);
      await f.server.acceptSubscribe(pub, 42n); await flush(128);
      f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
      const sub = await f.client.subscribe(ns('livé'), nm('video')); await flush(128);
      const outgoing = await f.client.openSubgroup(42n, 1n, 0n);
      const incoming = await f.server.openSubgroup(41n, 2n, 0n);
      await f.client.sendObject(outgoing, 0n, new Uint8Array(3));
      await f.server.sendObject(incoming, 0n, new Uint8Array(5)); await flush(128);
      const served = await createConnectionStatsSource(f.server).getStats();
      expect(served.get(`connection-1-publication-${sub}`)).toMatchObject({ initiatedBy: 'subscribe', requestId: sub,
        trackAlias: 41n, namespace: ['livé'], name: 'video', objectsSent: 1, payloadBytesSent: 5 });
      const native = f.client.getStats!();
      const report = await source.getStats();
      const publication = report.get(`connection-1-publication-${pub}`)!;
      expect(publication).toMatchObject({ type: 'moq-publication', sessionId, requestId: pub,
        namespace: ['livé'], name: 'audio', trackAlias: 42n, initiatedBy: 'publish',
        objectsSent: 1, payloadBytesSent: 3, openSubgroupStreams: 1, objectsInFlight: 0,
        state: 'established', forwardState: 1 });
      for (const [key, value] of Object.entries(native.publications[0]!)) {
        if (value != null && !['trackNamespace', 'trackName', 'lastObjectSentMs'].includes(key)) {
          expect(publication).toHaveProperty(key, value);
        }
      }
      expect(report.get(sessionId)).toMatchObject({ ...native.totals, ...native.sendTotals,
        ...native.sendGauges, requests: native.requests,
        lastObjectSentMs: performance.timeOrigin + native.sendTotals.lastObjectSentMs!,
        lastObjectReceivedMs: performance.timeOrigin + native.totals.lastObjectReceivedMs! });
      const received = report.get(`connection-1-subscription-${sub}`)!;
      expect(received).toMatchObject({ type: 'moq-subscription', namespace: ['livé'], name: 'video',
        objectsReceived: 1, payloadBytesReceived: 5, state: 'established',
        largestLocation: { groupId: 2n, objectId: 0n } });
      for (const key of ['codecId', 'playoutId', 'jitterEmaMs', 'groupsBehind']) expect(received).not.toHaveProperty(key);
      for (const entry of report.values()) expect(entry.timestamp).toBeGreaterThan(performance.timeOrigin);
      Object.assign(publication, { objectsSent: 999 });
      Object.assign(received, { namespace: ['changed'] });
      const resets = report.get(sessionId)!.subgroupStreamResetsSentByCode as Record<number, number>;
      resets[99] = 1;
      Object.assign(report.get(sessionId)!, { requests: {} });
      (report as Map<string, unknown>).clear();
      const next = await source.getStats();
      expect(next.get(publication.id)).toMatchObject({ objectsSent: 1, namespace: ['livé'] });
      expect(next.get(received.id)).toMatchObject({ namespace: ['livé'] });
      expect(next.get(sessionId)).toHaveProperty('requests', native.requests);
      expect(next.get(sessionId)).toHaveProperty('subgroupStreamResetsSentByCode', {});
      await f.client.closeSubgroup(outgoing);
      await f.client.publishDone(pub, varint(0n), 'finished'); await flush(128);
      await f.server.closeSubgroup(incoming);
      await f.server.publishDone(sub, varint(0n), 'finished'); await flush(128);
      const ended = await source.getStats();
      expect(ended.get(publication.id)).toMatchObject({ endedBy: 'publish-done', terminationCode: 0n, objectsSent: 1 });
      for (const key of ['state', 'forwardState', 'subscriberPriority', 'openSubgroupStreams', 'objectsInFlight']) {
        expect(ended.get(publication.id)).not.toHaveProperty(key);
      }
      expect(ended.get(received.id)).toMatchObject({ endedBy: 'publish-done', terminationCode: 0n, state: 'terminated' });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });

  it(`isolates providers and attaches publication metadata on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    try {
      const a = { id: 'encoder', type: 'video-encoder', timestamp: 1, framesEncoded: 2 };
      const entries = vi.fn(() => [a, { id: 'connection-1-session', type: 'fake', timestamp: 0 }]);
      const metadata = vi.fn(() => ({ codecId: 'codec', encoderId: 'encoder' }));
      const cached = createConnectionStatsSource(f.client);
      expect(createConnectionStatsSource(f.client)).toBe(cached);
      const first = createConnectionStatsSource(f.client, { entries, publicationMetadata: metadata });
      const second = createConnectionStatsSource(f.client, { entries: () => [{ ...a, id: 'other' }] });
      expect(first).not.toBe(second);
      expect(first).not.toBe(cached);
      expect(entries).not.toHaveBeenCalled();
      const pub = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
      const report = await first.getStats();
      expect(metadata).toHaveBeenCalledWith({ sessionId: 'connection-1-session', requestId: pub,
        trackAlias: 42n, namespace: ['live'], name: 'audio', initiatedBy: 'publish' });
      expect(report.get(`connection-1-publication-${pub}`)).toMatchObject({ codecId: 'codec', encoderId: 'encoder' });
      expect(report.get('encoder')).toEqual(a);
      Object.assign(report.get('encoder')!, { framesEncoded: 99 });
      expect((await first.getStats()).get('encoder')).toEqual(a);
      expect(report.get('connection-1-session')!.type).toBe('moq-session');
      expect((await second.getStats()).has('encoder')).toBe(false);
      expect((await second.getStats()).has('other')).toBe(true);
      expect((await cached.getStats()).has('encoder')).toBe(false);
      await f.client.close();
      a.framesEncoded = 4;
      expect((await first.getStats()).get('encoder')).toHaveProperty('framesEncoded', 2);
      expect((await second.getStats()).get('other')).toHaveProperty('framesEncoded', 2);
    } finally { await f.client.close(); await f.server.close(); }
  });

  it(`freezes before local teardown and retains late end facts on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    let release = () => {};
    try {
      const source = createConnectionStatsSource(f.client);
      const pub = await f.client.publish(ns('live'), nm('audio'), 42n); await flush(128);
      await f.server.acceptSubscribe(pub, 42n); await flush(128);
      f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
      const sub = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const open = f.a.createUnidirectionalStream.bind(f.a);
      let hold = false;
      const gate = new Promise<void>(resolve => { release = resolve; });
      f.a.createUnidirectionalStream = async () => {
        const writer = (await open()).getWriter();
        return new WritableStream<Uint8Array>({
          async write(bytes) { await writer.write(bytes); if (hold) await gate; },
          abort: reason => writer.abort(reason),
        });
      };
      const stream = await f.client.openSubgroup(42n, 0n, 0n);
      await f.client.sendObject(stream, 0n, new Uint8Array(3));
      hold = true;
      const sending = f.client.sendObject(stream, 1n, new Uint8Array(4)); await flush(128);
      await f.client.close(varint(7n), 'finished');
      release(); await sending; await flush(128);
      expect(f.client.getStats!().sendTotals.objectsSent).toBe(2);
      const final = await source.getStats();
      expect(final.get('connection-1-session')).toMatchObject({ state: 'closed', objectsSent: 1,
        objectsInFlight: 1, openSubgroupStreams: 1, close: { code: 7, reason: 'finished' } });
      expect(final.get(`connection-1-publication-${pub}`)).toMatchObject({ objectsSent: 1, endedBy: 'session-closed' });
      expect(final.get(`connection-1-publication-${pub}`)).not.toHaveProperty('objectsInFlight');
      expect(final.get(`connection-1-subscription-${sub}`)).toMatchObject({ state: 'terminated', endedBy: 'session-closed' });
      expect(await source.getStats()).toEqual(final);
    } finally { release(); await f.client.close(); await f.server.close(); }
  });
}

for (const draft of [16, 23] as const) {
  it(`refreshes modeled browser stats and stops at remote close on draft ${draft}`, async () => {
    const { a, b } = createLoopback();
    const client = new MoqtConnection(draft), server = new MoqtConnection(draft, { role: 'server' });
    let resolve!: (value: { estimatedSendRate: number }) => void;
    const pending = new Promise<{ estimatedSendRate: number }>(yes => { resolve = yes; });
    const browserRead = vi.fn<NonNullable<WebTransportLike['getConnectionStats']>>()
      .mockResolvedValueOnce({ smoothedRtt: 12, estimatedSendRate: 4000 })
      .mockRejectedValueOnce(new Error('read failed')).mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ estimatedSendRate: 8000 }).mockResolvedValue('unavailable-in-browser');
    await Promise.all([client.connect({ ...withProtocol(a, `moqt-${draft}`), getConnectionStats: browserRead }), server.connect(b)]);
    try {
      let now = performance.now();
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const source = createConnectionStatsSource(client);
      const transport = async () => (await source.getStats()).get('connection-1-transport')!;
      expect(browserRead).not.toHaveBeenCalled();
      expect(await transport()).toMatchObject({ kind: 'webtransport', protocol: `moqt-${draft}`, connectionStatsStatus: 'not-read' });
      await flush(32);
      const available = await transport();
      expect(available).toMatchObject({ connectionStatsStatus: 'available', smoothedRtt: 12, estimatedSendRate: 4000 });
      await flush(32);
      expect(await transport()).toMatchObject({ connectionStatsStatus: 'unavailable', estimatedSendRate: 4000,
        connectionStatsReadMs: available.connectionStatsReadMs });
      await flush(32);
      now += 4999; await transport(); expect(browserRead).toHaveBeenCalledTimes(3);
      now++; await transport(); await flush(32); expect(browserRead).toHaveBeenCalledTimes(4);
      resolve({ estimatedSendRate: 1 }); await flush(32);
      expect(await transport()).toMatchObject({ connectionStatsStatus: 'available', estimatedSendRate: 8000 });
      await flush(32);
      const unavailable = await transport();
      expect(unavailable).toMatchObject({ connectionStatsStatus: 'unavailable-in-browser', estimatedSendRate: 8000 });
      await flush(32);
      a.close({ closeCode: 8, reason: 'remote' }); await flush(128);
      const calls = browserRead.mock.calls.length;
      now += 10000;
      const final = await source.getStats();
      expect(final.get('connection-1-session')).toHaveProperty('close', { code: 8, reason: 'remote' });
      await source.getStats(); await flush(32);
      expect(browserRead).toHaveBeenCalledTimes(calls);
    } finally { await client.close(); await server.close(); }
  });
}

it('discards an in-flight browser result after synchronous freeze', async () => {
  const { a, b } = createLoopback();
  const client = new MoqtConnection(23), server = new MoqtConnection(23, { role: 'server' });
  let resolve!: (value: { estimatedSendRate: number }) => void;
  const pending = new Promise<{ estimatedSendRate: number }>(yes => { resolve = yes; });
  const browserRead = vi.fn().mockReturnValue(pending);
  await Promise.all([client.connect({ ...withProtocol(a, 'moqt-23'), getConnectionStats: browserRead }), server.connect(b)]);
  try {
    const source = createConnectionStatsSource(client);
    await source.getStats(); await flush(32);
    expect(browserRead).toHaveBeenCalledTimes(1);
    await client.close();
    resolve({ estimatedSendRate: 9000 }); await flush(32);
    const report = await source.getStats();
    expect(report.get('connection-1-transport')).toHaveProperty('connectionStatsStatus', 'not-read');
    expect(report.get('connection-1-transport')).not.toHaveProperty('estimatedSendRate');
    expect(browserRead).toHaveBeenCalledTimes(1);
  } finally { await client.close(); await server.close(); }
});
