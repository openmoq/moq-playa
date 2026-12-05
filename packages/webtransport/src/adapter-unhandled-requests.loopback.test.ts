import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createControlCodec, type ControlMessage, type DraftVersion } from '@openmoq/transport';
import type { MoqtConnection } from './adapter.js';
import { connectedPair, ns, nm, type ConnectedPair } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

type Kind = 'SUBSCRIBE' | 'PUBLISH' | 'FETCH' | 'TRACK_STATUS' | 'SUBSCRIBE_NAMESPACE' | 'SUBSCRIBE_TRACKS';
const hooks = {
  SUBSCRIBE: 'onSubscribe', PUBLISH: 'onPublish', FETCH: 'onFetch', TRACK_STATUS: 'onTrackStatus',
  SUBSCRIBE_NAMESPACE: 'onSubscribeNamespace', SUBSCRIBE_TRACKS: 'onSubscribeTracks',
} as const;
const rejectors = {
  SUBSCRIBE: 'rejectSubscribe', PUBLISH: 'rejectSubscribe', FETCH: 'rejectFetch', TRACK_STATUS: 'rejectTrackStatus',
  SUBSCRIBE_NAMESPACE: 'rejectSubscribeNamespace', SUBSCRIBE_TRACKS: 'rejectSubscribeTracks',
} as const;

function request(c: MoqtConnection, kind: Kind): Promise<bigint> {
  switch (kind) {
    case 'SUBSCRIBE': return c.subscribe(ns('live'), nm('video'));
    case 'PUBLISH': return c.publish(ns('live'), nm('video'), 41n);
    case 'FETCH': return c.fetch(ns('live'), nm('video'), { startGroup: 0n, startObject: 0n, endGroup: 1n, endObject: 0n });
    case 'TRACK_STATUS': return c.trackStatus(ns('live'), nm('video'));
    case 'SUBSCRIBE_NAMESPACE': return c.subscribeNamespace(ns('live'));
    case 'SUBSCRIBE_TRACKS': return c.subscribeTracks(ns('live'));
  }
}

function assertReleased(f: ConnectedPair, id: bigint): void {
  expect(f.server.session.getIncomingSubscription(id)).toBeUndefined();
  expect(f.server.session.getIncomingFetch(id)).toBeUndefined();
  expect(f.server.session.getIncomingTrackStatus(id)).toBeUndefined();
  expect(f.server.session.getIncomingNamespaceSubscription(id)).toBeUndefined();
  expect(f.server.session.getIncomingTrackSubscription(id)).toBeUndefined();
  // No public context lookup: verify stream ownership is released before close.
  const adapter = f.server as unknown as { inboundRequestContexts: Map<bigint, unknown> };
  expect(adapter.inboundRequestContexts.has(id)).toBe(false);
}

function assertAnswer(f: ConnectedPair, draft: DraftVersion, kind: Kind, id: bigint, code: bigint): void {
  // Decode the recorded peer bytes, including all responses, to catch duplicate
  // replies even if the receiving session would discard a second terminal one.
  const pipe = draft >= 18 ? f.a.bidiOut.at(-1)!.in : f.a.bidiOut[0]!.in;
  const bytes = pipe.writtenBytes(), codec = createControlCodec(draft);
  const messages: ControlMessage[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const decoded = codec.decode(bytes, offset);
    const message = decoded.message as ControlMessage;
    if (message.type === 'REQUEST_ERROR') {
      expect(bytes[offset]).toBe(draft === 14 ? ({ SUBSCRIBE: 0x05, PUBLISH: 0x1f, FETCH: 0x19 } as Partial<Record<Kind, number>>)[kind] : 0x05);
    }
    messages.push(message);
    offset += decoded.bytesRead;
  }
  const answers = draft >= 18 ? messages : messages.filter(m => 'requestId' in m && m.requestId === id);
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ type: 'REQUEST_ERROR', errorCode: code });
  if (draft >= 18) {
    expect(pipe.writeClosed).toBe(true);
    expect(pipe.writeAborted).toBe(false);
  }
  expect(f.client.getStats().requests!.sent[kind]!.refused).toBeGreaterThan(0);
  assertReleased(f, id);
}

// Real endpoints and codecs over deterministic in-memory streams.
for (const draft of [14, 16, 18, 22, 23] as const) {
  const kinds: Kind[] = ['SUBSCRIBE', 'PUBLISH', 'FETCH'];
  if (draft >= 18) kinds.push('TRACK_STATUS', 'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS');
  for (const kind of kinds) {
    it(`draft ${draft} refuses unhandled ${kind} once and preserves a delayed handler`, async () => {
      const f = await connectedPair(draft);
      try {
        const handler = vi.fn();
        f.server[hooks[kind]] = handler;
        const held = await request(f.client, kind);
        await flush(256);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(f.server.getStats().requests!.received[kind]).toEqual({ total: 1, accepted: 0, refused: 0, ended: 0, unsent: 0 });
        delete f.server[hooks[kind]];
        await flush(256);
        expect(f.server.getStats().requests!.refusals.sent.byCode).toEqual({});
        await f.server[rejectors[kind]](held, 1n, 'denied later');
        await flush(256);
        assertAnswer(f, draft, kind, held, 1n);
        const id = await request(f.client, kind);
        await flush(256);
        assertAnswer(f, draft, kind, id, 3n);
        expect(f.server.getStats().requests!.received[kind]).toEqual({ total: 2, accepted: 0, refused: 2, ended: 0, unsent: 0 });
        expect(f.server.getStats().requests!.refusals.sent).toEqual({ byCode: { UNAUTHORIZED: 1, NOT_SUPPORTED: 1 }, overflow: 0 });
        expect(f.errors).toEqual([]);
        expect(f.server.session.state).toBe('established');
      } finally { await f.client.close(); await f.server.close(); }
    });
  }

  if (draft >= 22) continue;
  it(`draft ${draft} refuses an unhandled join on an established subscription`, async () => {
    const f = await connectedPair(draft);
    delete f.server.onFetch;
    try {
      const sub = await f.client.subscribe(ns('live'), nm('video'), { subscriptionFilter: { type: 'LargestObject' } });
      await flush(256);
      await f.server.acceptSubscribe(sub, 41n, { parameters: new Map([[9n, [draft < 18 ? Uint8Array.of(1, 1) : { group: 1n, object: 1n }]]]) });
      await flush(256);
      const id = await f.client.joiningFetch({ joiningFetchType: 'relative', joiningRequestId: sub, joiningStart: 0n });
      await flush(256);
      assertAnswer(f, draft, 'FETCH', id, 3n);
      expect(f.server.getStats().requests!.received.FETCH).toEqual({ total: 1, accepted: 0, refused: 1, ended: 0, unsent: 0 });
      expect(f.server.getStats().requests!.refusals.sent).toEqual({ byCode: { NOT_SUPPORTED: 1 }, overflow: 0 });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });

  if (draft !== 16 && draft !== 18) continue;
  it(`draft ${draft} checks the FETCH handler when a parked join is released and preserves timeout`, async () => {
    const f = await connectedPair(draft, { serverOptions: { joiningFetchTimeoutMs: 100 } });
    delete f.server.onFetch;
    f.server.onSubscribe = () => {};
    f.server.setLargestLocationProvider(() => ({ group: 1n, object: 0n }));
    const join = (id: bigint) => f.client.joiningFetch({ joiningFetchType: 'relative', joiningRequestId: id, joiningStart: 0n });
    try {
      const sub = await f.client.subscribe(ns('live'), nm('video'), { subscriptionFilter: { type: 'LargestObject' } });
      await flush(256);
      const timed = await join(sub);
      await flush(256);
      expect(f.server.session.getIncomingFetch(timed)).toBeDefined();
      await vi.advanceTimersByTimeAsync(100);
      await flush(256);
      assertAnswer(f, draft, 'FETCH', timed, 2n);
      const handler = vi.fn();
      f.server.onFetch = handler;
      const released = await join(sub);
      await flush(256);
      expect(handler).not.toHaveBeenCalled();
      expect(f.server.session.getIncomingFetch(released)).toBeDefined();
      delete f.server.onFetch;
      await f.server.acceptSubscribe(sub, 41n);
      await flush(256);
      assertAnswer(f, draft, 'FETCH', released, 3n);
      await vi.advanceTimersByTimeAsync(100);
      await flush(256);
      assertAnswer(f, draft, 'FETCH', released, 3n);
      expect(f.server.getStats().requests!.received.FETCH).toEqual({ total: 2, accepted: 0, refused: 2, ended: 0, unsent: 0 });
      expect(f.server.getStats().requests!.refusals.sent).toEqual({ byCode: { TIMEOUT: 1, NOT_SUPPORTED: 1 }, overflow: 0 });
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  for (const decision of ['accept', 'refuse', 'cancel'] as const) {
    it(`draft ${draft} preserves synchronous PUBLISH ${decision} before hook delivery`, async () => {
      const f = await connectedPair(draft);
      delete f.server.onPublish;
      let answer: Promise<void> | undefined;
      f.server.onMessage = m => {
        if (m.type !== 'PUBLISH') return;
        if (decision === 'accept') answer = f.server.acceptSubscribe(m.requestId, 41n);
        else if (decision === 'refuse') answer = f.server.rejectSubscribe(m.requestId, 1n, 'denied');
        else {
          f.server.session.handleInboundRequestClosed(m.requestId);
          // Model cancellation admitted by the session before hook delivery.
        }
      };
      try {
        await f.client.publish(ns('live'), nm('video'), 41n);
        await flush(256);
        await answer;
        await flush(256);
        const bytes = f.a.bidiOut.at(-1)!.in.writtenBytes();
        const codec = createControlCodec(draft), messages: ControlMessage[] = [];
        for (let offset = 0; offset < bytes.length;) {
          const decoded = codec.decode(bytes, offset);
          messages.push(decoded.message as ControlMessage);
          offset += decoded.bytesRead;
        }
        expect(messages.map(m => m.type)).toEqual(decision === 'cancel' ? [] : [decision === 'accept' ? 'REQUEST_OK' : 'REQUEST_ERROR']);
        if (decision === 'refuse') expect(messages[0]).toMatchObject({ errorCode: 1n });
        expect(f.errors).toEqual([]);
      } finally { await f.client.close(); await f.server.close(); }
    });
  }

  it(`draft ${draft} releases refused PUBLISH state and permits a fresh publication`, async () => {
    const f = await connectedPair(draft);
    delete f.server.onPublish;
    try {
      const id = await f.client.publish(ns('live'), nm('video'), 41n);
      await flush(256);
      assertAnswer(f, draft, 'PUBLISH', id, 3n);
      // Timeout bookkeeping has no public accessor; inspect only its ownership.
      const adapter = f.server as unknown as { inboundPublishTimeouts: Map<bigint, unknown> };
      expect(adapter.inboundPublishTimeouts.has(id)).toBe(false);
      f.server.onPublish = p => { void f.server.acceptSubscribe(p.requestId, p.trackAlias); };
      const next = await f.client.publish(ns('live'), nm('video'), 42n);
      await flush(256);
      expect(f.server.session.getIncomingSubscription(next)?.isActive).toBe(true);
      expect(f.errors).toEqual([]);
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('settles the next parked join when the first response stream is gone', async () => {
  const f = await connectedPair(18);
  delete f.server.onFetch;
  f.server.setLargestLocationProvider(() => ({ group: 1n, object: 0n }));
  try {
    const sub = await f.client.subscribe(ns('live'), nm('video'), { subscriptionFilter: { type: 'LargestObject' } });
    await flush(256);
    const first = await f.client.joiningFetch({ joiningFetchType: 'relative', joiningRequestId: sub, joiningStart: 0n });
    await flush(256);
    const second = await f.client.joiningFetch({ joiningFetchType: 'relative', joiningRequestId: sub, joiningStart: 0n });
    await flush(256);
    // Close only the response writer: model a dead stream before its reader's
    // cancellation notification removes the parked request.
    const adapter = f.server as unknown as { inboundRequestContexts: Map<bigint, { writer: WritableStreamDefaultWriter<Uint8Array> }> };
    f.a.bidiOut.at(-2)!.in.faults.hold = true;
    await adapter.inboundRequestContexts.get(first)!.writer.close();
    await expect(f.server.acceptSubscribe(sub, 41n)).resolves.toBeUndefined();
    await flush(256);
    assertAnswer(f, 18, 'FETCH', second, 3n);
    expect(f.errors).toEqual([]);
  } finally { await f.client.close(); await f.server.close(); }
});
