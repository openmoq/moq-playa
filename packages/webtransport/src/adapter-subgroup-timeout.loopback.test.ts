import { afterEach, expect, it, vi } from 'vitest';
import { createWebTransport } from '../../browser/src/webtransport-factory.js';
import { SessionState, varint, type DraftVersion, type Parameters } from '@openmoq/transport';
import { MoqtConnectionError } from './adapter-error.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';
import type { WebTransportLike } from './types.js';

const timeout = (ms?: number): Parameters => new Map(ms === undefined ? [] : [[6n, [varint(ms)]]]);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function serving(draft: DraftVersion, kind: 'subscribe' | 'publish', publisher?: number, subscriber?: number, tracks = false, abortRejectsFin = true) {
  const f = await connectedPair(draft);
  f.server.setLargestLocationProvider(() => null);
  const transport: WebTransportLike = f.b;
  transport.createStreamError = (code, cause) => Object.assign(new Error('stream reset', { cause }), { streamErrorCode: code });
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 7n, { trackProperties: timeout(publisher) }); };
  f.client.onPublish = pub => { void f.client.acceptSubscribe(pub.requestId, pub.trackAlias,
    { parameters: draft === 18 ? timeout(subscriber) : new Map() }); };
  // The convenience APIs do not expose this parameter. Model a peer that sends
  // it by adding it to the public session action before the real codec writes it.
  const subscribe = f.client.session.subscribe.bind(f.client.session);
  vi.spyOn(f.client.session, 'subscribe').mockImplementation((...args) => {
    const result = subscribe(...args);
    for (const action of result.actions) if (action.type === 'send_control' && action.message.type === 'SUBSCRIBE') {
      for (const [key, values] of timeout(subscriber)) action.message.parameters.set(key, values);
    }
    return result;
  });
  let tracksId: bigint | undefined;
  if (tracks) {
    f.server.onSubscribeTracks = id => { void f.server.acceptSubscribeTracks(id); };
    const subscribeTracks = f.client.session.subscribeTracks.bind(f.client.session);
    vi.spyOn(f.client.session, 'subscribeTracks').mockImplementation((...args) => {
      const result = subscribeTracks(...args);
      for (const action of result.actions) if (action.type === 'send_control' && action.message.type === 'SUBSCRIBE_TRACKS') {
        for (const [key, values] of timeout(subscriber)) action.message.parameters.set(key, values);
      }
      return result;
    });
    tracksId = await f.client.subscribeTracks(ns('timing'));
    await flush(128);
  }
  const requestId = kind === 'subscribe'
    ? (await f.client.subscribeTrack(ns('timing'), nm('video'), draft < 18 ? { deliveryTimeout: varint(10) } : {})).requestId
    : await f.server.publish(ns('timing'), nm('video'), 7n, {
      trackProperties: timeout(publisher), parameters: draft >= 22 ? timeout(tracks ? undefined : subscriber) : new Map(),
      ...(tracksId === undefined ? {} : { subscribeTracksRequestId: tracksId }),
    });
  await flush(128);
  expect(f.errors).toEqual([]);
  expect(f.server.session.state).toBe(SessionState.ESTABLISHED);

  // Model a transport whose FIN remains uncommitted until explicitly released.
  // Payload and reset still traverse the real loopback to the receiving endpoint.
  const create = f.b.createUnidirectionalStream.bind(f.b);
  const releases: Array<() => void> = [];
  const failures: Array<(error: Error) => void> = [];
  const peers = new WeakMap<WritableStreamDefaultWriter<Uint8Array>, WritableStreamDefaultWriter<Uint8Array>>();
  f.b.createUnidirectionalStream = async () => {
    const peer = (await create()).getWriter();
    let release!: () => void, fail!: (error: unknown) => void;
    const gate = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    void gate.catch(() => {});
    releases.push(release); failures.push(fail);
    const stream = new WritableStream<Uint8Array>({
      start(controller) {
        if (abortRejectsFin) controller.signal.addEventListener('abort', () => fail(controller.signal.reason));
      },
      write: bytes => peer.write(bytes),
      close: async () => { await gate; await peer.close(); },
      abort: reason => peer.abort(reason),
    });
    const getWriter = stream.getWriter.bind(stream);
    stream.getWriter = () => { const writer = getWriter(); peers.set(writer, peer); return writer; };
    return stream;
  };
  transport.resetSendStream = async (writer, reason) => {
    await peers.get(writer)!.abort(reason);
    try { await writer.abort(reason); } catch (error) { if (error !== reason) throw error; }
  };
  const terminals: Array<{ code: number | undefined; kind: string }> = [];
  f.client.onStreamClosed = (_id, code, kind) => terminals.push({ code, kind });
  const open = async (first?: number, later?: number) => {
    const id = await f.server.openSubgroup(7n, 1n, 0n, { hasExtensions: first !== undefined || later !== undefined });
    // Even property 0x06 followed by a one-byte varint value (d22/d23 §8.2).
    await f.server.sendObject(id, 0n, Uint8Array.of(1), first === undefined ? undefined : Uint8Array.of(6, first));
    if (later !== undefined) await f.server.sendObject(id, 1n, Uint8Array.of(2), Uint8Array.of(6, later));
    await flush(64);
    expect(f.errors).toEqual([]);
    return id;
  };
  const cleanup = async () => {
    releases.forEach(release => release()); await flush(64);
    await Promise.all([f.server.close(), f.client.close()]); await flush(64);
  };
  return { ...f, requestId, terminals, open, releases, failures, cleanup };
}

async function expires(f: Awaited<ReturnType<typeof serving>>, id: bigint, ms: number) {
  const outcome = f.server.closeSubgroup(id).catch(error => error);
  const joined = f.server.closeSubgroup(id).catch(error => error);
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(f.terminals).toEqual([]);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); await flush(128);
  expect(f.terminals).toEqual([{ kind: 'reset', code: 2 }]);
  expect(f.server.getStats!().sendTotals.subgroupStreamsClosed).toBe(0);
  expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({ 2: 1 });
  expect(f.server.getStats!().publications[0]!.subgroupStreamResetsSentByCode).toEqual({ 2: 1 });
  const error = await outcome;
  expect(error).toBeInstanceOf(MoqtConnectionError);
  expect(error).toMatchObject({ errorSource: 'data', protocolCode: 2, streamId: id, isFatal: false });
  expect(await joined).toBe(error);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
  expect(f.errors).toEqual([]);
}

for (const draft of [18, 22, 23] as const) for (const kind of ['subscribe', 'publish'] as const) {
  it.each([
    [30, undefined, 30], [undefined, 20, 20], [30, 20, 20], [10, 20, 10], [0, 20, 20], [30, 0, 30],
  ] as const)(`draft ${draft} ${kind} combines publisher %s and subscriber %s at close`, async (pub, sub, ms) => {
    const f = await serving(draft, kind, pub, sub);
    try { const id = await f.open(); vi.useFakeTimers(); await expires(f, id, ms); }
    finally { await f.cleanup(); }
  });

  it(`draft ${draft} ${kind} leaves both-zero streams untimed`, async () => {
    const f = await serving(draft, kind, 0, 0);
    try {
      const id = await f.open(); vi.useFakeTimers(); const closing = f.server.closeSubgroup(id);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100); expect(f.terminals).toEqual([]);
      f.releases[0]!(); await closing; await flush(64);
      expect(f.terminals).toEqual([{ kind: 'fin', code: undefined }]);
    } finally { await f.cleanup(); }
  });

  it.each([12, 60])(`draft ${draft} ${kind} uses updated timeout %s at a later close and retains an omitted value`, async ms => {
    const f = await serving(draft, kind, 80, 40);
    try {
      const id = await f.open();
      await f.client.requestUpdate(f.requestId, { subgroupDeliveryTimeout: varint(ms) }); await flush(128);
      await f.client.requestUpdate(f.requestId, { subscriberPriority: varint(64) }); await flush(128);
      vi.useFakeTimers(); await expires(f, id, ms);
    } finally { await f.cleanup(); }
  });
}

for (const draft of [22, 23] as const) {
  it.each([[12, 1, 12], [undefined, 1, 30], [0, 1, 40]] as const)(
    `draft ${draft} first property %s overrides the track and later property %s is ignored`, async (first, later, ms) => {
      const f = await serving(draft, 'subscribe', 30, 40);
      try { const id = await f.open(first, later); vi.useFakeTimers(); await expires(f, id, ms); }
      finally { await f.cleanup(); }
    });
}

it('draft 23 inherits the subscriber timeout from the associated SUBSCRIBE_TRACKS', async () => {
  const f = await serving(23, 'publish', 30, 12, true);
  try { const id = await f.open(); vi.useFakeTimers(); await expires(f, id, 12); }
  finally { await f.cleanup(); }
});

for (const draft of [18, 22, 23] as const) {
  it(`draft ${draft} clears the timer when FIN resolves first`, async () => {
    const f = await serving(draft, 'subscribe', 20);
    try {
      const id = await f.open(); vi.useFakeTimers(); const closing = f.server.closeSubgroup(id);
      expect(vi.getTimerCount()).toBe(1);
      f.releases[0]!(); await closing; await flush(64);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.terminals).toEqual([{ kind: 'fin', code: undefined }]);
    } finally { await f.cleanup(); }
  });

  it.each(['reset', 'unsubscribe', 'session'] as const)(`draft ${draft} clears a running timer on %s`, async mode => {
    const f = await serving(draft, 'subscribe', 20);
    try {
      const id = await f.open(); vi.useFakeTimers();
      const timers = vi.spyOn(globalThis, 'setTimeout'), cleared = vi.spyOn(globalThis, 'clearTimeout');
      const closing = f.server.closeSubgroup(id).catch(error => error);
      await flush(32); expect(vi.getTimerCount()).toBe(1);
      const deadline = timers.mock.results[0]!.value;
      if (mode === 'reset') await f.server.resetSubgroup(id);
      else if (mode === 'unsubscribe') await f.client.unsubscribe(f.requestId);
      else await f.server.close();
      await flush(128);
      expect(cleared).toHaveBeenCalledWith(deadline);
      // Unsubscribe also arms the receiver's unrelated late-alias guard.
      await f.client.close(); await flush(64);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.terminals.some(t => t.code === 2)).toBe(false);
      await closing;
    } finally { await f.cleanup(); }
  });

  it(`draft ${draft} keeps the timeout sampled at close across a later update`, async () => {
    const f = await serving(draft, 'subscribe', undefined, 20);
    try {
      const id = await f.open(); vi.useFakeTimers();
      const closing = f.server.closeSubgroup(id).catch(error => error); await flush(32);
      expect(vi.getTimerCount()).toBe(1);
      await f.client.requestUpdate(f.requestId, { subgroupDeliveryTimeout: varint(0) }); await flush(128);
      await vi.advanceTimersByTimeAsync(20); await flush(64);
      expect(f.terminals).toEqual([{ kind: 'reset', code: 2 }]);
      expect(await closing).toMatchObject({ protocolCode: 2 });
    } finally { await f.cleanup(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  it(`draft ${draft} clears the timer on an ordinary close failure`, async () => {
    const f = await serving(draft, 'subscribe', 20);
    try {
      const id = await f.open(); vi.useFakeTimers();
      const closing = f.server.closeSubgroup(id).catch(error => error);
      expect(vi.getTimerCount()).toBe(1);
      const failure = new Error('FIN failed'); f.failures[0]!(failure);
      expect(await closing).toBe(failure); await flush(128);
      expect(vi.getTimerCount()).toBe(0);
      expect(f.terminals).toEqual([{ kind: 'reset', code: 1 }]);
    } finally { await f.cleanup(); }
  });

  it(`draft ${draft} starts the deadline only at application close`, async () => {
    const f = await serving(draft, 'subscribe', 20);
    try {
      vi.useFakeTimers(); const id = await f.open();
      await vi.advanceTimersByTimeAsync(100);
      expect(vi.getTimerCount()).toBe(0); expect(f.terminals).toEqual([]);
      await expires(f, id, 20);
    } finally { await f.cleanup(); }
  });

  it(`draft ${draft} leaves FETCH close untimed alongside a timed subscription`, async () => {
    const f = await serving(draft, 'subscribe', 20);
    try {
      const fetchId = await f.client.fetch(ns('timing'), nm('video'), {
        startGroup: 1n, startObject: 0n, endGroup: 1n, endObject: 1n,
      });
      await flush(64);
      await f.server.acceptFetch(fetchId, { endLocation: { group: 1n, object: 1n }, trackProperties: timeout(20) });
      const id = await f.server.openFetchStream(fetchId);
      vi.useFakeTimers(); const closing = f.server.closeFetchStream(id);
      await flush(64); expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.terminals).toEqual([]);
      f.releases[0]!(); await closing;
      expect(f.errors).toEqual([]);
    } finally { await f.cleanup(); }
  });
}

it.each([14, 16] as const)('draft %s does not time subgroup close with DELIVERY_TIMEOUT', async draft => {
  const f = await serving(draft, 'subscribe');
  try {
    const id = await f.open(); vi.useFakeTimers(); const closing = f.server.closeSubgroup(id);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100); expect(f.terminals).toEqual([]);
    f.releases[0]!(); await closing; await flush(64);
    expect(f.terminals).toEqual([{ kind: 'fin', code: undefined }]);
  } finally { await f.cleanup(); }
});

it('a subgroup timeout beyond the platform timer range does not overflow', async () => {
  const f = await serving(23, 'subscribe', 2_147_483_660);
  try { const id = await f.open(); vi.useFakeTimers(); await expires(f, id, 2_147_483_660); }
  finally { await f.cleanup(); }
});

it('a failed timeout error factory cannot turn expiry into CANCELLED', async () => {
  const f = await serving(23, 'subscribe', 20);
  try {
    const id = await f.open(); vi.useFakeTimers();
    const transport: WebTransportLike = f.b;
    const factory = vi.fn(() => { throw new Error('cannot construct reset'); });
    transport.createStreamError = factory;
    const closing = f.server.closeSubgroup(id).catch(error => error);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(20); await flush(128);
    expect(await closing).toMatchObject({ protocolCode: 2 });
    expect(factory.mock.calls).toHaveLength(1);
    expect(factory).toHaveBeenCalledWith(2, expect.any(MoqtConnectionError));
    expect(f.server.session.state).not.toBe(SessionState.ESTABLISHED);
    await f.client.close(); expect(vi.getTimerCount()).toBe(0);
  } finally { await f.cleanup(); }
});

function held() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

for (const draft of [18, 22, 23] as const) {
  it.each(['standard', 'rejected abort'] as const)(`draft ${draft} fulfilled FIN wins a pending timeout reset with %s`, async mode => {
    const f = await serving(draft, 'subscribe', 20, undefined, false, false);
    const gate = held();
    try {
      // Use the real factory's proof normalization with a modeled browser abort
      // that rejects after FIN fulfilled. The standard variant uses Web Streams.
      vi.stubGlobal('WebTransport', class { ready = Promise.resolve(); });
      const browser = await createWebTransport()('https://relay.example/moq');
      const reset = vi.fn(async (writer: WritableStreamDefaultWriter<Uint8Array>, reason: unknown, fin?: Promise<void>) => {
        if (mode === 'rejected abort') {
          const abort = writer.abort.bind(writer);
          writer.abort = async error => { await abort(error); throw error; };
        }
        const attempt = mode === 'standard' ? writer.abort(reason) : browser.resetSendStream!(writer, reason, fin);
        void attempt.catch(() => {});
        await gate.promise;
        await attempt;
      });
      f.b.resetSendStream = reset;
      const id = await f.open(); vi.useFakeTimers();
      const results: unknown[] = [];
      const closing = f.server.closeSubgroup(id).then(() => { results.push('closed'); }, error => { results.push(error); });
      await vi.advanceTimersByTimeAsync(20);
      expect(reset).toHaveBeenCalledOnce();
      f.releases[0]!(); await flush(128);
      expect(f.terminals).toEqual([{ kind: 'fin', code: undefined }]);
      expect(f.server.getStats!().sendTotals.subgroupStreamsClosed).toBe(1);
      const beforeResetSettles = [...results];
      const done = await f.server.publishDone(f.requestId, varint(0), '').then(() => 'sent', error => error);
      gate.release(); await flush(128); await closing;
      expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
      expect(f.server.getStats!().sendTotals.subgroupStreamsClosed).toBe(1);
      expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({});
      expect(beforeResetSettles).toEqual(['closed']);
      expect(results).toEqual(['closed']);
      expect(done).toBe('sent');
      expect(f.errors).toEqual([]);
      await f.client.close(); expect(vi.getTimerCount()).toBe(0);
    } finally { gate.release(); await f.cleanup(); }
  });

  it.each(['reject', 'hang'] as const)(`draft ${draft} close callers on both sides of expiry share a %s reset failure`, async mode => {
    const f = await serving(draft, 'subscribe', 20);
    const gate = held();
    try {
      const reset = vi.fn(async () => { await gate.promise; throw new Error('reset failed'); });
      f.b.resetSendStream = reset;
      const id = await f.open(); vi.useFakeTimers();
      const first = f.server.closeSubgroup(id).catch(error => error);
      const before = f.server.closeSubgroup(id).catch(error => error);
      await vi.advanceTimersByTimeAsync(20);
      const after = f.server.closeSubgroup(id).catch(error => error);
      if (mode === 'reject') gate.release();
      await vi.advanceTimersByTimeAsync(1000); await flush(128);
      const error = await first;
      expect(error).toMatchObject({ errorSource: 'data', protocolCode: 2, streamId: id });
      expect(await before).toBe(error);
      expect(await after).toBe(error);
      expect(reset).toHaveBeenCalledOnce();
      expect(f.server.session.state).not.toBe(SessionState.ESTABLISHED);
      await f.client.close(); expect(vi.getTimerCount()).toBe(0);
    } finally { gate.release(); await f.cleanup(); }
  });
}

for (const draft of [18, 22, 23] as const) {
  it.each([10, 25])(`draft ${draft} shares FIN rejection at %s ms when reset proof fails`, async finAt => {
    const f = await serving(draft, 'subscribe', 20);
    const gate = held();
    try {
      const reset = vi.fn(async () => { await gate.promise; throw new Error('reset failed'); });
      f.b.resetSendStream = reset;
      const id = await f.open(); vi.useFakeTimers();
      const first = f.server.closeSubgroup(id).catch(error => error);
      const before = f.server.closeSubgroup(id).catch(error => error);
      await vi.advanceTimersByTimeAsync(finAt);
      const finFailure = new Error('FIN failed'); f.failures[0]!(finFailure); await flush(64);
      const after = f.server.closeSubgroup(id).catch(error => error);
      await vi.advanceTimersByTimeAsync(1); gate.release(); await flush(128);
      const error = await first;
      if (finAt < 20) expect(error).toBe(finFailure);
      else expect(error).toMatchObject({ protocolCode: 2 });
      expect(await before).toBe(error); expect(await after).toBe(error);
      expect(reset).toHaveBeenCalledOnce();
      expect(f.server.session.state).not.toBe(SessionState.ESTABLISHED);
      await f.client.close(); expect(vi.getTimerCount()).toBe(0);
    } finally { gate.release(); await f.cleanup(); }
  });
}

it('fulfilled FIN leaves a failed public reset rejected without closing the session', async () => {
  const f = await serving(23, 'subscribe', 20, undefined, false, false);
  const gate = held();
  try {
    const codes: number[] = [];
    const transport: WebTransportLike = f.b;
    const factory = transport.createStreamError!.bind(transport);
    transport.createStreamError = (code, cause) => { codes.push(code); return factory(code, cause); };
    transport.resetSendStream = async () => { await gate.promise; throw new Error('reset failed'); };
    const id = await f.open(); vi.useFakeTimers();
    const closing = f.server.closeSubgroup(id).catch(error => error);
    const resetting = f.server.resetSubgroup(id).catch(error => error);
    f.releases[0]!(); await flush(128);
    expect(await closing).toBeUndefined();
    gate.release(); await flush(128);
    expect(await resetting).toEqual(new Error('Could not prove subgroup reset'));
    expect(codes).toEqual([1]);
    expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
    await f.server.publishDone(f.requestId, varint(0), '');
    expect(f.errors).toEqual([]);
    await f.client.close(); expect(vi.getTimerCount()).toBe(0);
  } finally { gate.release(); await f.cleanup(); }
});

for (const draft of [18, 22, 23] as const) {
  it(`draft ${draft} concurrent closes share a proven timeout and retain terminal accounting`, async () => {
    const f = await serving(draft, 'subscribe', 20), gate = held();
    const transport: WebTransportLike = f.b, reset = transport.resetSendStream!;
    transport.resetSendStream = async (...args) => { await gate.promise; await reset(...args); };
    try {
      const id = await f.open(); vi.useFakeTimers();
      const first = f.server.closeSubgroup(id).catch(error => error);
      const before = f.server.closeSubgroup(id).catch(error => error);
      await vi.advanceTimersByTimeAsync(20);
      const after = f.server.closeSubgroup(id).catch(error => error);
      await expect(f.server.publishDone(f.requestId, varint(0), '')).rejects.toThrow(/open/);
      gate.release(); await flush(128);
      const error = await first;
      expect(error).toMatchObject({ protocolCode: 2 });
      expect(await before).toBe(error); expect(await after).toBe(error);
      expect(f.terminals).toEqual([{ kind: 'reset', code: 2 }]);
      expect(f.server.session.getIncomingSubscription(f.requestId)?.streamCount).toBe(1n);
      await f.server.publishDone(f.requestId, varint(0), '');
      expect(f.errors).toEqual([]); expect(vi.getTimerCount()).toBe(0);
    } finally { gate.release(); await f.cleanup(); }
  });

  for (const kind of ['subscribe', 'publish'] as const) {
    it(`draft ${draft} ${kind} zero update clears the subscriber limit before close`, async () => {
      const f = await serving(draft, kind, undefined, 20);
      try {
        const id = await f.open();
        await f.client.requestUpdate(f.requestId, { subgroupDeliveryTimeout: varint(0) }); await flush(128);
        vi.useFakeTimers(); const closing = f.server.closeSubgroup(id);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(100); expect(f.terminals).toEqual([]);
        f.releases[0]!(); await closing; await flush(64);
        expect(f.terminals).toEqual([{ kind: 'fin', code: undefined }]);
      } finally { await f.cleanup(); }
    });
  }
}

it('draft 18 first Object property 0x06 does not override the track timeout', async () => {
  const f = await serving(18, 'subscribe', 20);
  try { const id = await f.open(1); vi.useFakeTimers(); await expires(f, id, 20); }
  finally { await f.cleanup(); }
});

it.each(['timeout', 'public', 'teardown'] as const)('draft 23 teardown accepts fulfilled FIN during %s reset', async source => {
  for (const mode of ['standard', 'rejected abort'] as const) {
    const f = await serving(23, 'subscribe', 20, undefined, false, false), gate = held();
    try {
      vi.stubGlobal('WebTransport', class { ready = Promise.resolve(); });
      const browser = await createWebTransport()('https://relay.example/moq');
      const reset = vi.fn(async (writer: WritableStreamDefaultWriter<Uint8Array>, reason: unknown, fin?: Promise<void>) => {
        if (mode === 'rejected abort') {
          const abort = writer.abort.bind(writer);
          writer.abort = async error => { await abort(error); throw error; };
        }
        const attempt = mode === 'standard' ? writer.abort(reason) : browser.resetSendStream!(writer, reason, fin);
        void attempt.catch(() => {});
        await gate.promise; await attempt;
      });
      f.b.resetSendStream = reset;
      const id = await f.open(); vi.useFakeTimers();
      const closing = f.server.closeSubgroup(id);
      const resetting = source === 'public' ? f.server.resetSubgroup(id).catch(error => error) : undefined;
      if (source === 'timeout') await vi.advanceTimersByTimeAsync(20);
      await f.client.unsubscribe(f.requestId); await flush(128);
      expect(reset).toHaveBeenCalledOnce();
      f.releases[0]!(); await closing; await flush(128);
      expect(f.terminals).toEqual([{ kind: 'local-discard', code: undefined }]);
      gate.release(); await resetting; await flush(256);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
      expect(f.server.session.getIncomingSubscription(f.requestId)).toBeUndefined();
      expect(f.errors).toEqual([]);
      await f.client.close(); expect(vi.getTimerCount()).toBe(0);
    } finally { gate.release(); await f.cleanup(); vi.useRealTimers(); }
  }
});
