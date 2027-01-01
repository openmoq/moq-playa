/**
 * Forward State of an inbound SUBSCRIBE: getSubscribeForwardState() and
 * onSubscribeForwardStateChange(). Two real endpoints over the loopback, on
 * every draft: 14/16 answer updates on the control stream, 18 and later on the
 * subscription's own request stream.
 */
import { describe, expect, it } from 'vitest';
import { ForwardState, varint, type DraftVersion } from '@openmoq/transport';
import type { MoqtConnection } from './adapter.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

const DRAFTS = [14, 16, 18, 22, 23] as const;
const REQUEST_STREAM_DRAFTS = [18, 22, 23] as const;
const state = (value: 0 | 1) => value === 0 ? ForwardState.PAUSED : ForwardState.ACTIVE;

async function served(draft: DraftVersion, options: { initial?: 0 | 1 | undefined; accept?: boolean } = {}) {
  const f = await connectedPair(draft);
  const changes: [bigint, boolean][] = [];
  const atSubscribe: (boolean | undefined)[] = [];
  f.server.setLargestLocationProvider(() => null);
  f.server.onSubscribeForwardStateChange = (id, on) => { changes.push([id, on]); };
  f.server.onSubscribe = id => {
    atSubscribe.push(f.server.getSubscribeForwardState(id));
    if (options.accept !== false) void f.server.acceptSubscribe(id, 41n);
  };
  const id = await f.client.subscribe(ns('live'), nm('catalog'),
    options.initial === undefined ? undefined : { forward: state(options.initial) });
  await flush(128);
  /** Bytes the publisher has written where it answers this subscription. */
  const answered = () => f.a.bidiOut.at(draft >= 18 ? -1 : 0)!.in.writtenBytes().length;
  const update = async (value: 0 | 1) => {
    await f.client.requestUpdate(id, { forward: state(value) });
    await flush(128);
  };
  const close = async () => { await f.client.close(); await f.server.close(); };
  return { ...f, id, changes, atSubscribe, answered, update, close };
}

/** Block the publisher's next answers on the subscription's request stream. */
function blockAnswers(server: MoqtConnection, id: bigint): () => void {
  const ctx = (server as unknown as { inboundRequestContexts: Map<bigint, { writeMessage(m: unknown): Promise<void> }> })
    .inboundRequestContexts.get(id)!;
  const write = ctx.writeMessage.bind(ctx);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  ctx.writeMessage = async m => { await gate; await write(m); };
  return release;
}

describe.each(DRAFTS)('draft %i inbound SUBSCRIBE Forward State', draft => {
  it.each([[undefined, true], [1, true], [0, false]] as const)('initial Forward %s reads %s from onSubscribe on, with no event', async (initial, expected) => {
    const f = await served(draft, { initial });
    expect(f.atSubscribe).toEqual([expected]);
    expect(f.server.getSubscribeForwardState(f.id)).toBe(expected);
    expect(f.changes).toEqual([]);
    expect(f.errors).toEqual([]);
    await f.close();
  });

  it('reports a pause and a resume once each, the resume after its acknowledgement', async () => {
    const f = await served(draft);
    let before = 0, acknowledged: boolean | undefined;
    f.server.onSubscribeForwardStateChange = (id, on) => {
      f.changes.push([id, on]);
      expect(f.server.getSubscribeForwardState(id)).toBe(on);
      if (on) acknowledged = f.answered() > before;
    };
    await f.update(0);
    await f.update(0);
    expect(f.changes).toEqual([[f.id, false]]);
    before = f.answered();
    await f.update(1);
    await f.update(1);
    expect(f.changes).toEqual([[f.id, false], [f.id, true]]);
    // Draft 14 does not acknowledge SUBSCRIBE_UPDATE.
    expect(acknowledged).toBe(draft !== 14);
    expect(f.errors).toEqual([]);
    await f.close();
  });

  it('is undefined for an unknown request, our own SUBSCRIBE, and after the subscription ends', async () => {
    const f = await served(draft);
    expect(f.server.getSubscribeForwardState(999n)).toBeUndefined();
    expect(f.client.getSubscribeForwardState(f.id)).toBeUndefined();
    await f.client.unsubscribe(f.id);
    await flush(128);
    expect(f.server.getSubscribeForwardState(f.id)).toBeUndefined();
    expect(f.changes).toEqual([]);
    await f.close();
  });

  it('is undefined for an inbound PUBLISH, where we are the subscriber', async () => {
    const f = await served(draft);
    let inbound: bigint | undefined;
    f.server.onPublish = pub => { inbound = pub.requestId; void f.server.acceptSubscribe(pub.requestId, pub.trackAlias); };
    const id = await f.client.publish(ns('live'), nm('video'), 42n);
    await flush(128);
    expect(inbound).toBe(id);
    expect(f.server.getSubscribeForwardState(id)).toBeUndefined();
    expect(f.client.getPublishForwardState(id)).toBe(true);
    await f.close();
  });

  it.each(['throws', 'rejects'] as const)('contains an observer that %s and keeps reporting', async how => {
    const f = await served(draft);
    f.server.onSubscribeForwardStateChange = (_id, on) => {
      f.changes.push([f.id, on]);
      const error = new Error('observer failed');
      if (how === 'throws') throw error;
      return Promise.reject(error);
    };
    await f.update(0);
    await f.update(1);
    expect(f.changes).toEqual([[f.id, false], [f.id, true]]);
    expect(f.errors).toHaveLength(2);
    expect(f.errors[0]).toMatchObject({ message: 'onSubscribeForwardStateChange: observer failed', isFatal: false });
    expect(f.server.session.state).toBe('established');
    await f.close();
  });
});

it.each(([16, 18, 22, 23] as const).flatMap(draft => (['locally', 'by the peer'] as const).map(how => [draft, how] as const)))(
  'draft %i reports no resume when the connection closes %s as its acknowledgement goes out', async (draft, how) => {
    const f = await served(draft);
    await f.update(0);
    // Hold what follows the acknowledgement's write, and close in between.
    const inner = f.server as unknown as { executeActions(actions: unknown[]): Promise<void> };
    const execute = inner.executeActions.bind(f.server);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    inner.executeActions = async actions => { await execute(actions); await gate; };
    const before = f.answered();
    await f.update(1);
    expect(f.answered()).toBeGreaterThan(before);
    if (how === 'locally') void f.server.close(); else f.b.close({ closeCode: 0, reason: '' });
    await flush(128);
    release(); await flush(128);
    expect(f.changes).toEqual([[f.id, false]]);
    await f.close();
  });

it.each([16, 18, 22, 23] as const)('draft %i reports nothing for a refused update', async draft => {
  const f = await served(draft, { initial: 0 });
  f.server.setLargestLocationProvider(() => { throw new Error('unavailable'); });
  await f.client.requestUpdate(f.id, { forward: ForwardState.ACTIVE }).catch(() => {});
  await flush(256);
  expect(f.changes).toEqual([]);
  // The refused update ends the subscription.
  expect(f.server.getSubscribeForwardState(f.id)).toBeUndefined();
  await f.close();
});

describe.each(REQUEST_STREAM_DRAFTS)('draft %i request stream', draft => {
  it('reports a pause while its acknowledgement is blocked, and a resume only after', async () => {
    const f = await served(draft);
    let release = blockAnswers(f.server, f.id);
    await f.update(0);
    expect(f.changes).toEqual([[f.id, false]]);
    release();
    await flush(128);
    release = blockAnswers(f.server, f.id);
    await f.update(1);
    expect(f.server.getSubscribeForwardState(f.id)).toBe(true);
    expect(f.changes).toEqual([[f.id, false]]);
    release();
    await flush(128);
    expect(f.changes).toEqual([[f.id, false], [f.id, true]]);
    await f.close();
  });

  it('answers the update before a pause observer ends the subscription', async () => {
    const f = await served(draft);
    const seen: string[] = [];
    f.client.onMessage = m => { seen.push(m.type); };
    let ended: Promise<void> | undefined;
    f.server.onSubscribeForwardStateChange = id => { ended = f.server.publishDone(id, varint(0n), 'paused'); };
    await f.update(0);
    await ended;
    await flush(128);
    expect(seen).toEqual(['REQUEST_OK', 'PUBLISH_DONE']);
    expect(f.errors).toEqual([]);
    await f.close();
  });

  it('before acceptance: reports a pause at once, and a resume after the held acknowledgement', async () => {
    const f = await served(draft, { accept: false });
    await f.update(0);
    expect(f.changes).toEqual([[f.id, false]]);
    await f.update(1);
    expect(f.server.getSubscribeForwardState(f.id)).toBe(true);
    expect(f.changes).toEqual([[f.id, false]]);
    await f.server.acceptSubscribe(f.id, 41n);
    expect(f.changes).toEqual([[f.id, false], [f.id, true]]);
    await f.close();
  });

  it('before acceptance: a resume overtaken by a pause is not reported', async () => {
    const f = await served(draft, { accept: false, initial: 0 });
    await f.update(1);
    await f.update(0);
    await f.server.acceptSubscribe(f.id, 41n);
    await flush(128);
    expect(f.changes).toEqual([]);
    expect(f.server.getSubscribeForwardState(f.id)).toBe(false);
    await f.close();
  });

  it('before acceptance: a rejected SUBSCRIBE reports no resume', async () => {
    const f = await served(draft, { accept: false, initial: 0 });
    await f.update(1);
    await f.server.rejectSubscribe(f.id, 1n, 'denied');
    await flush(128);
    expect(f.changes).toEqual([]);
    expect(f.server.getSubscribeForwardState(f.id)).toBeUndefined();
    await f.close();
  });
});
