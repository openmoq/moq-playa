import { expect, it, vi } from 'vitest';
import { createControlCodec, varint, type ControlMessage, type SessionRequestStats } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over deterministic in-memory streams; no external relay.
for (const draft of [14, 16, 18, 22, 23] as const) {
  for (const kind of ['subscribe', 'publish'] as const) {
    if (kind === 'publish' && draft >= 18) continue;
    it(`exposes request and terminal status counts for ${kind} on draft ${draft}`, async () => {
      const pair = await connectedPair(draft);
      try {
        pair.server.onSubscribe = id => { void pair.server.acceptSubscribe(id, 41n); };
        pair.server.onPublish = pub => { void pair.server.acceptSubscribe(pub.requestId, pub.trackAlias); };
        const id = kind === 'subscribe' ? await pair.client.subscribe(ns('live'), nm('video'))
          : await pair.client.publish(ns('live'), nm('video'), 41n);
        await flush(128);
        const before: SessionRequestStats | undefined = pair.client.getStats?.().requests;
        expect(before).toBeDefined();
        const requestKind = kind === 'subscribe' ? 'SUBSCRIBE' : 'PUBLISH';
        expect(before!.sent[requestKind]).toEqual({ total: 1, accepted: 1, refused: 0, ended: 0, unsent: 0 });
        const publisher = kind === 'subscribe' ? pair.server : pair.client;
        const subscriber = kind === 'subscribe' ? pair.client : pair.server;
        await publisher.publishDone(id, varint(draft < 18 ? 5n : 6n), 'expired');
        await flush(128);
        expect(publisher.getStats?.().requests!.publishDone.sent.byCode).toEqual({ EXPIRED: 1 });
        expect(subscriber.getStats?.().requests!.publishDone.received.byCode).toEqual({ EXPIRED: 1 });
        expect(pair.client.getStats?.()).toEqual(pair.client.getStats?.());
        expect(pair.client.getStats?.().requests!.sent[requestKind]).toEqual(before!.sent[requestKind]);
        expect(before!.publishDone.received.byCode).toEqual({});
        expect(before!.publishDone.sent.byCode).toEqual({});
        expect(pair.errors).toEqual([]);
      } finally { await pair.client.close(); await pair.server.close(); }
    });
  }
}

for (const draft of [18, 22, 23] as const) {
  for (const kind of ['SUBSCRIBE', 'FETCH', 'TRACK_STATUS'] as const) {
    it(`ends an answered ${kind} with malformed Track Properties on draft ${draft}`, async () => {
      const f = await connectedPair(draft);
      try {
        f.server.onFetch = () => {};
        f.server.onTrackStatus = () => {};
        const id = kind === 'SUBSCRIBE' ? await f.client.subscribe(ns('live'), nm('video'))
          : kind === 'TRACK_STATUS' ? await f.client.trackStatus(ns('live'), nm('video'))
          : await f.client.fetch(ns('live'), nm('video'), { startGroup: 0n, startObject: 0n, endGroup: 2n, endObject: 0n });
        await flush(128);
        const properties = new Map([[0x3cn, [1n]]]);
        const response: ControlMessage = kind === 'SUBSCRIBE'
          ? { type: 'SUBSCRIBE_OK', requestId: id, trackAlias: 41n, parameters: new Map(), trackExtensions: properties }
          : kind === 'FETCH' && draft !== 23
            ? { type: 'FETCH_OK', requestId: id, endOfTrack: 0, endLocation: { group: 2n, object: 0n }, parameters: new Map(), trackProperties: properties }
            : { type: 'REQUEST_OK', requestId: id, parameters: new Map(), trackProperties: properties };
        f.a.bidiOut.at(-1)!.in.injectRead(createControlCodec(draft).encode(response));
        await flush(256);
        expect(f.client.getStats?.().requests!.sent[kind]).toEqual({ total: 1, accepted: 0, refused: 0, ended: 1, unsent: 0 });
        expect(f.client.session.state).toBe('established');
      } finally { await f.client.close(); await f.server.close(); }
    });
  }
}
for (const draft of [16, 18, 22, 23] as const) {
  it(`counts rejected update admission as unsent on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    f.server.setLargestLocationProvider(() => null);
    try {
      const sub = await f.client.subscribeTrack(ns('live'), nm('video'));
      let rejectedId: bigint | undefined;
      await expect(f.client.requestUpdateConfirmed(sub.requestId, { subscriberPriority: varint(7n), timeoutMs: 1000,
        onRequestId: id => { rejectedId = id; throw new Error('admission refused'); },
      })).rejects.toThrow();
      const next = await f.client.requestUpdateConfirmed(sub.requestId, { subscriberPriority: varint(8n), timeoutMs: 1000 });
      expect(next.requestId).toBe(rejectedId);
      expect(f.client.getStats?.().requests!.sent.REQUEST_UPDATE).toEqual({ total: 2, accepted: 1, refused: 0, ended: 0, unsent: 1 });
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  it(`counts an update received after its publication ended on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      const sub = await f.client.subscribeTrack(ns('live'), nm('video'));
      // Pause a decoded peer message at dispatch, then let the local terminal win.
      const dispatcher = f.server as unknown as { dispatchInboundRequestMessage(message: { type: string }, context: unknown): Promise<void> };
      const dispatch = dispatcher.dispatchInboundRequestMessage.bind(f.server);
      let release!: () => void, arrived!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { arrived = resolve; });
      const spy = vi.spyOn(dispatcher, 'dispatchInboundRequestMessage').mockImplementation(async (message, context) => {
        if (message.type === 'REQUEST_UPDATE') { arrived(); await gate; }
        await dispatch(message, context);
      });
      await f.client.requestUpdate(sub.requestId, { subscriberPriority: varint(7n) });
      await entered;
      await f.server.publishDone(sub.requestId, varint(0n), 'ended');
      await flush(128);
      release();
      await flush(128);
      spy.mockRestore();
      expect(f.server.getStats?.().requests!.received.REQUEST_UPDATE).toEqual({ total: 1, accepted: 0, refused: 0, ended: 1, unsent: 0 });
      expect(f.client.getStats?.().requests!.sent.REQUEST_UPDATE).toEqual({ total: 1, accepted: 0, refused: 0, ended: 1, unsent: 0 });
      expect(f.server.session.state).toBe('established');
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}
