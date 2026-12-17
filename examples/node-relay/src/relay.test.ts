import type { PublicationOwner } from '../../shared/publication-state.js';
import { describe, expect, it, vi } from 'vitest';
import { SubscriptionStateMachine, RequestError18, SessionError, type Fetch, type MoqtObjectData, type SubgroupHeader } from '@openmoq/transport';
import { MoqtConnection, type IncomingPublish } from '@openmoq/webtransport';
import { DEMO_NAMESPACE, DEMO_TRACK, nsBytes, te } from './demo.js';
import { Relay } from './relay.js';
import { publishFixture } from '../../node-publisher/src/publisher.js';
import { videoInit } from '../../../packages/locmaf/test-support/cmaf.js';
import { createLoopback, flush } from '../../../packages/webtransport/src/testkit/loopback.js';

interface SubscriberHarness {
  readonly conn: MoqtConnection;
  readonly acceptSubscribe: ReturnType<typeof vi.fn>;
  readonly rejectSubscribe: ReturnType<typeof vi.fn>;
  readonly openSubgroup: ReturnType<typeof vi.fn>;
  readonly sendObject: ReturnType<typeof vi.fn>;
  readonly closeSubgroup: ReturnType<typeof vi.fn>;
  readonly resetSubgroup: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly activeStreams: () => number;
  readonly maxActiveStreams: () => number;
}

function subscriberHarness(streamLimit: number): SubscriberHarness {
  let nextStreamId = 1n;
  let activeStreams = 0;
  let maxActiveStreams = 0;
  const openSubgroup = vi.fn(async () => {
    if (activeStreams >= streamLimit) throw new Error('No streams available');
    activeStreams += 1;
    maxActiveStreams = Math.max(maxActiveStreams, activeStreams);
    return nextStreamId++;
  });
  const sendObject = vi.fn(async () => undefined);
  const closeSubgroup = vi.fn(async () => {
    activeStreams -= 1;
  });
  const resetSubgroup = vi.fn(async () => { activeStreams -= 1; });
  const close = vi.fn(async () => undefined);
  // The relay reads the SDK's own subscription state (identity, liveness and Location window) at every forwarding
  // decision, so the fake connection keeps ONE real, accepted, unfiltered SubscriptionStateMachine per request id —
  // exactly what the session would hold after acceptSubscribe — instead of a fresh anonymous stub per lookup.
  const subscriptions = new Map<bigint, SubscriptionStateMachine>();
  const incoming = (requestId: bigint) => {
    let sub = subscriptions.get(requestId);
    if (!sub) { sub = SubscriptionStateMachine.createAsPublisher(requestId); subscriptions.set(requestId, sub); }
    return sub;
  };
  const acceptSubscribe = vi.fn(async (requestId: bigint, alias: bigint) => {
    const sub = incoming(requestId);
    if (sub.isPending) sub.sendSubscribeOk(alias);
    sub.locationWindow = { start: { group: 0n, object: 0n } };
  });
  const rejectSubscribe = vi.fn(async () => undefined);
  const conn = {
    setLargestLocationProvider() {},
    draftVersion: 18,
    acceptSubscribe,
    rejectSubscribe,
    session: {
      draftVersion: 18, getOutgoingPublish: () => undefined,
      getIncomingSubscription: vi.fn((requestId: bigint) => incoming(requestId)),
    },
    openSubgroup,
    sendObject,
    closeSubgroup,
    resetSubgroup,
    close,
  } as unknown as MoqtConnection;
  return {
    conn,
    acceptSubscribe,
    rejectSubscribe,
    openSubgroup,
    sendObject,
    closeSubgroup,
    resetSubgroup,
    close,
    activeStreams: () => activeStreams,
    maxActiveStreams: () => maxActiveStreams,
  };
}

function incomingPublish(
  alias = 9n,
  namespace: readonly string[] = DEMO_NAMESPACE,
): IncomingPublish {
  return {
    requestId: 1n,
    trackNamespace: nsBytes([...namespace]),
    trackName: te(DEMO_TRACK),
    trackAlias: alias,
    // This payload-only mock stays live for its test; actual SDK retirement is
    // exercised by receive-head.test.ts rather than a fabricated closed event.
    initialTrackProperties: new Map(),
    largestLocation: null,
    closed: new Promise(() => {}),
    onObject: null,
    onSubgroupClosed: null,
  };
}

function object(
  alias: bigint,
  groupId: bigint,
  objectId = 0n,
  properties?: Uint8Array,
  subgroupId = 0n,
): MoqtObjectData {
  return {
    kind: 'data',
    trackAlias: alias,
    groupId,
    subgroupId,
    objectId,
    publisherPriority: 128,
    isFirstObjectInSubgroup: objectId === 0n,
    properties,
    extensions: properties,
    payload: new Uint8Array([Number(groupId & 0xffn)]),
  };
}

function subgroupHeader(alias: bigint, groupId: bigint, subgroupId = 0n): SubgroupHeader {
  return {
    typeByte: 0x10,
    trackAlias: alias,
    groupId,
    subgroupId,
    publisherPriority: 128,
    hasExtensions: false,
    isEndOfGroup: false,
    isFirstObjectInSubgroup: true,
  };
}

async function acceptPublisher(relay: Relay, publish: IncomingPublish): Promise<void> {
  const owner = { isPublishInitiated: true, isTerminated: false,
    trackNamespace: publish.trackNamespace, trackName: publish.trackName, trackAlias: publish.trackAlias };
  const conn = { transportInfo: null, observeObjectReception: () => () => {}, objectReceptionFor: () => undefined, observeObjectReceipts: () => () => {}, objectReceiptFor: () => undefined, acceptSubscribe: vi.fn(async () => undefined), session: {
    state: 'established', getIncomingSubscription: (id: bigint) => id === publish.requestId ? owner : undefined,
  } } as unknown as MoqtConnection;
  relay.setupConnection(conn);
  await relay.handlePublish(conn, publish);
}

describe('Relay subgroup lifecycle', () => {
  it('does not treat a slash inside a namespace field as a tuple separator', async () => {
    const relay = new Relay({ registeredNamespaces: [['game', 'player-0']] });
    const subscriber = subscriberHarness(1);
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(['game/player-0']), te(DEMO_TRACK));
    expect(subscriber.acceptSubscribe).not.toHaveBeenCalled();
    expect(subscriber.rejectSubscribe).toHaveBeenCalledWith(2n, RequestError18.DOES_NOT_EXIST, 'unknown track');
  });

  it('compares track names byte-for-byte rather than stripping a UTF-8 BOM', async () => {
    const relay = new Relay();
    const subscriber = subscriberHarness(1);
    const track = new Uint8Array([0xef, 0xbb, 0xbf, ...te(DEMO_TRACK)]);
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), track);
    expect(subscriber.acceptSubscribe).not.toHaveBeenCalled();
    expect(subscriber.rejectSubscribe).toHaveBeenCalledWith(2n, RequestError18.DOES_NOT_EXIST, 'unknown track');
  });

  it('accepts a subscription to the media timeline track', async () => {
    const relay = new Relay();
    const subscriber = subscriberHarness(1);
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), te('timeline'));
    expect(subscriber.acceptSubscribe).toHaveBeenCalledOnce();
    expect(subscriber.rejectSubscribe).not.toHaveBeenCalled();
  });

  it('routes explicitly registered namespaces and rejects other namespaces', async () => {
    const relay = new Relay({
      registeredNamespaces: [
        ['game', 'player-0'],
        ['game', 'player-1'],
      ],
    });
    const accepted = subscriberHarness(1);
    const rejected = subscriberHarness(1);

    await relay.handleSubscribe(
      accepted.conn,
      2n,
      nsBytes(['game', 'player-1']),
      te(DEMO_TRACK),
    );
    await relay.handleSubscribe(
      rejected.conn,
      4n,
      nsBytes(['game', 'player-2']),
      te(DEMO_TRACK),
    );

    expect(accepted.acceptSubscribe).toHaveBeenCalledOnce();
    expect(accepted.rejectSubscribe).not.toHaveBeenCalled();
    expect(rejected.acceptSubscribe).not.toHaveBeenCalled();
    expect(rejected.rejectSubscribe).toHaveBeenCalledWith(
      4n,
      RequestError18.DOES_NOT_EXIST,
      'unknown track',
    );
  });

  it('does not cross-route objects between registered namespaces', async () => {
    const firstNamespace = ['game', 'player-0'];
    const secondNamespace = ['game', 'player-1'];
    const relay = new Relay({
      registeredNamespaces: [firstNamespace, secondNamespace],
    });
    const first = subscriberHarness(1);
    const second = subscriberHarness(1);
    await relay.handleSubscribe(first.conn, 2n, nsBytes(firstNamespace), te(DEMO_TRACK));
    await relay.handleSubscribe(second.conn, 4n, nsBytes(secondNamespace), te(DEMO_TRACK));
    const firstPublish = incomingPublish(9n, firstNamespace);
    const secondPublish = incomingPublish(10n, secondNamespace);
    await acceptPublisher(relay, firstPublish);
    await acceptPublisher(relay, secondPublish);

    const firstObject = object(firstPublish.trackAlias, 1n, 0n, undefined, 11n);
    const secondObject = object(secondPublish.trackAlias, 2n, 0n, undefined, 22n);
    firstPublish.onObject?.(firstObject);
    secondPublish.onObject?.(secondObject);
    firstPublish.onSubgroupClosed?.(subgroupHeader(firstPublish.trackAlias, 1n, 11n));
    secondPublish.onSubgroupClosed?.(subgroupHeader(secondPublish.trackAlias, 2n, 22n));

    await vi.waitFor(() => {
      expect(first.sendObject).toHaveBeenCalledOnce();
      expect(second.sendObject).toHaveBeenCalledOnce();
      expect(first.closeSubgroup).toHaveBeenCalledOnce();
      expect(second.closeSubgroup).toHaveBeenCalledOnce();
    });
    expect(first.sendObject.mock.calls[0]?.[1]).toBe(firstObject.objectId);
    expect(first.sendObject.mock.calls[0]?.[2]).toBe(firstObject.payload);
    expect(second.sendObject.mock.calls[0]?.[1]).toBe(secondObject.objectId);
    expect(second.sendObject.mock.calls[0]?.[2]).toBe(secondObject.payload);
    expect(first.openSubgroup.mock.calls[0]?.[1]).toBe(1n);
    expect(first.openSubgroup.mock.calls[0]?.[2]).toBe(11n);
    expect(second.openSubgroup.mock.calls[0]?.[1]).toBe(2n);
    expect(second.openSubgroup.mock.calls[0]?.[2]).toBe(22n);
  });

  it('drops queued forwarding on cancellation without sending FIN to an unfinished subgroup', async () => {
    const relay = new Relay();
    const sub = subscriberHarness(2);
    let release!: () => void;
    sub.sendObject.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await relay.handleSubscribe(sub.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    publish.onObject?.({ ...object(publish.trackAlias, 1n), subgroupContainsEndOfGroup: true });
    await vi.waitFor(() => expect(sub.sendObject).toHaveBeenCalledOnce());
    publish.onObject?.({ ...object(publish.trackAlias, 1n, 1n), subgroupContainsEndOfGroup: true });
    relay.removeSubscription(sub.conn, 2n);
    release();
    await flush();
    publish.onSubgroupClosed?.({ ...subgroupHeader(publish.trackAlias, 1n), isEndOfGroup: true });
    await flush();
    expect(sub.sendObject).toHaveBeenCalledOnce();
    expect(sub.closeSubgroup).not.toHaveBeenCalled();
    expect(sub.close).not.toHaveBeenCalled();
  });

  it.each([18, 22, 23] as const)('draft %s cancellation resets unfinished relay output instead of sending FIN', async (draft) => {
    const { a, b } = createLoopback();
    const client = new MoqtConnection(draft);
    const server = new MoqtConnection(draft, { role: 'server' });
    const errors: Error[] = [];
    client.onError = server.onError = (error) => errors.push(error);
    const relay = new Relay();
    server.onSubscribe = (requestId, namespace, name) => { void relay.handleSubscribe(server, requestId, namespace, name); };
    server.onSubscribeClosed = (requestId) => relay.removeSubscription(server, requestId);
    try {
      relay.setupConnection(server);
      await Promise.all([client.connect(a), server.connect(b)]);
      const subscription = await client.subscribeTrack(nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
      const publish = incomingPublish();
      await acceptPublisher(relay, publish);
      publish.onObject?.({ ...object(publish.trackAlias, 1n), subgroupContainsEndOfGroup: true });
      await vi.waitFor(() => expect(b.uniOut).toHaveLength(2));
      await flush();
      const stream = b.uniOut[1]!;
      expect(stream.writeClosed).toBe(false);
      expect(stream.writeAborted).toBe(false);
      await subscription.unsubscribe();
      await vi.waitFor(() => expect(stream.writeAborted).toBe(true));
      expect(stream.writeClosed).toBe(false);
      expect(errors).toEqual([]);
    } finally { await client.close(); await server.close(); }
  });

  it('preserves the incoming END_OF_GROUP header through live forwarding, for an early and a later subscriber', async () => {
    const relay = new Relay();
    const live = subscriberHarness(4);
    await relay.handleSubscribe(live.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    publish.onObject?.({ ...object(publish.trackAlias, 1n, 5n), isFirstObjectInSubgroup: true,
      subgroupContainsEndOfGroup: true });
    await vi.waitFor(() => expect(live.sendObject).toHaveBeenCalledOnce());
    expect(live.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ endOfGroup: true });
    publish.onSubgroupClosed?.({ ...subgroupHeader(publish.trackAlias, 1n), isEndOfGroup: true });
    await vi.waitFor(() => expect(live.closeSubgroup).toHaveBeenCalledOnce());
    const late = subscriberHarness(4);
    await relay.handleSubscribe(late.conn, 3n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    await flush();
    expect(late.openSubgroup, 'the completed group 1 is history for FETCH, not replayed').not.toHaveBeenCalled();
    publish.onObject?.({ ...object(publish.trackAlias, 2n, 5n), isFirstObjectInSubgroup: true,
      subgroupContainsEndOfGroup: true });
    publish.onSubgroupClosed?.({ ...subgroupHeader(publish.trackAlias, 2n), isEndOfGroup: true });
    await vi.waitFor(() => expect(late.closeSubgroup).toHaveBeenCalledOnce());
    expect(late.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ endOfGroup: true });
  });

  it('forwards the fixture publisher single-object subgroups with FIRST_OBJECT on each stream', async () => {
    const relay = new Relay();
    const live = subscriberHarness(4);
    await relay.handleSubscribe(live.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publications = new Map<bigint, IncomingPublish>();
    const streams = new Map<bigint, { alias: bigint; group: bigint; subgroup: bigint; first: boolean }>();
    let nextRequest = 0n;
    const owners = new Map<bigint, PublicationOwner>();
    const origin = {
      setLargestLocationProvider() {},
      session: { draftVersion: 18, getOutgoingPublish: (id: bigint) => owners.get(id), getIncomingSubscription: () => undefined },
      onMessage: undefined as ((m: { type: string; requestId: bigint }) => void) | undefined,
      async publish(namespace: Uint8Array[], name: Uint8Array, alias: bigint) {
        const requestId = nextRequest++;
        owners.set(requestId, { isTerminated: false, trackNamespace: namespace, trackName: name, trackAlias: alias });
        const p: IncomingPublish = { requestId, trackNamespace: namespace, trackName: name,
          trackAlias: alias, initialTrackProperties: new Map(), largestLocation: null, closed: new Promise(() => {}),
          onObject: null, onSubgroupClosed: null };
        publications.set(alias, p);
        await acceptPublisher(relay, p);
        setTimeout(() => origin.onMessage?.({ type: 'REQUEST_OK', requestId }), 0);
        return requestId;
      },
      async openSubgroup(alias: bigint, group: bigint, subgroup: bigint, opts: { firstObject?: boolean }) {
        const id = BigInt(streams.size + 1);
        streams.set(id, { alias, group, subgroup, first: opts.firstObject === true });
        return id;
      },
      async sendObject(id: bigint, objectId: bigint, payload: Uint8Array) {
        const s = streams.get(id)!;
        publications.get(s.alias)!.onObject?.({ ...object(s.alias, s.group, objectId),
          subgroupId: s.subgroup, payload, isFirstObjectInSubgroup: s.first });
        s.first = false;
      },
      async closeSubgroup(id: bigint) {
        const s = streams.get(id)!;
        publications.get(s.alias)!.onSubgroupClosed?.({ ...subgroupHeader(s.alias, s.group), subgroupId: s.subgroup });
      },
    };
    const meta = { name: DEMO_TRACK, role: 'video', packaging: 'cmaf', codec: 'avc1.42c01e',
      init: 'init.mp4', chunks: [] } as const;
    await publishFixture(origin as unknown as MoqtConnection, {
      manifest: { namespace: DEMO_NAMESPACE, renderGroup: 1, chunkDurationMs: 500, tracks: [meta] },
      tracks: [{ meta, initData: videoInit(), chunks: [1, 2, 3].map((v) => new Uint8Array([v])) }],
    }, { catalogFormat: 'cmsf-01' });
    await vi.waitFor(() => expect(live.sendObject).toHaveBeenCalledTimes(3));
    expect(live.openSubgroup.mock.calls.map((c) => c[3])).toEqual([
      { publisherPriority: 128, firstObject: true, hasExtensions: false },
      { publisherPriority: 128, firstObject: true, hasExtensions: false },
      { publisherPriority: 128, firstObject: true, hasExtensions: false },
    ]);
    expect(live.sendObject.mock.calls.map((c) => c[1])).toEqual([0n, 1n, 2n]);
    const late = subscriberHarness(4);
    await relay.handleSubscribe(late.conn, 3n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    await flush();
    expect(late.sendObject, 'loop 0 is history for FETCH, not replayed').not.toHaveBeenCalled();
    // This mock retires the first finite publisher before a new fixture
    // invocation re-establishes the same aliases. Its old payload is not replayed.
    owners.clear();
    // The next loop is published after the later subscriber joined.
    await publishFixture(origin as unknown as MoqtConnection, {
      manifest: { namespace: DEMO_NAMESPACE, renderGroup: 1, chunkDurationMs: 500, tracks: [meta] },
      tracks: [{ meta, initData: videoInit(), chunks: [1, 2, 3].map((v) => new Uint8Array([v])) }],
    }, { catalogFormat: 'cmsf-01', startLoop: 1 });
    await vi.waitFor(() => expect(late.sendObject).toHaveBeenCalledTimes(3));
    expect(late.openSubgroup.mock.calls.map((c) => c[3])).toEqual(live.openSubgroup.mock.calls.slice(0, 3).map((c) => c[3]));
  });

  it('preserves nonzero FIRST_OBJECT evidence during live forwarding, for an early and a later subscriber', async () => {
    const relay = new Relay();
    const live = subscriberHarness(2);
    await relay.handleSubscribe(live.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    publish.onObject?.({ ...object(publish.trackAlias, 1n, 5n), subgroupId: 1n, isFirstObjectInSubgroup: true });
    await vi.waitFor(() => expect(live.sendObject).toHaveBeenCalledOnce());
    expect(live.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ firstObject: true });
    const late = subscriberHarness(2);
    await relay.handleSubscribe(late.conn, 3n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    await flush();
    expect(late.sendObject, 'the earlier Object is history for FETCH, not replayed').not.toHaveBeenCalled();
    publish.onObject?.({ ...object(publish.trackAlias, 1n, 7n), subgroupId: 2n, isFirstObjectInSubgroup: true });
    await vi.waitFor(() => expect(late.sendObject).toHaveBeenCalledOnce());
    expect(late.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ firstObject: true });
  });

  it('does not invent FIRST_OBJECT when the decoded evidence is false', async () => {
    const relay = new Relay();
    const sub = subscriberHarness(2);
    await relay.handleSubscribe(sub.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    publish.onObject?.({ ...object(publish.trackAlias, 1n), isFirstObjectInSubgroup: false });
    await vi.waitFor(() => expect(sub.sendObject).toHaveBeenCalledOnce());
    expect(sub.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ firstObject: false });
  });

  it('lets an independent subgroup advance while another subgroup write is blocked', async () => {
    const relay = new Relay({ maxConcurrentSubgroupsPerSubscription: 2 });
    const subscriber = subscriberHarness(2);
    let releaseFirst!: () => void;
    subscriber.sendObject.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    publish.onObject?.(object(publish.trackAlias, 1n));
    publish.onObject?.(object(publish.trackAlias, 2n));

    await vi.waitFor(() => expect(subscriber.sendObject).toHaveBeenCalledTimes(2));
    expect(subscriber.openSubgroup).toHaveBeenCalledTimes(2);
    expect(subscriber.maxActiveStreams()).toBe(2);

    releaseFirst();
    publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, 1n));
    publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, 2n));
    await vi.waitFor(() => expect(subscriber.closeSubgroup).toHaveBeenCalledTimes(2));
  });

  it('keeps objects ordered within one subgroup', async () => {
    const relay = new Relay({ maxConcurrentSubgroupsPerSubscription: 2 });
    const subscriber = subscriberHarness(2);
    let releaseFirst!: () => void;
    subscriber.sendObject.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    publish.onObject?.(object(publish.trackAlias, 1n, 0n));
    publish.onObject?.(object(publish.trackAlias, 1n, 1n));

    await vi.waitFor(() => expect(subscriber.sendObject).toHaveBeenCalledOnce());
    releaseFirst();
    await vi.waitFor(() => expect(subscriber.sendObject).toHaveBeenCalledTimes(2));
    expect(subscriber.sendObject.mock.calls.map((call) => call[1])).toEqual([0n, 1n]);
  });

  it('disconnects only the subscriber whose forwarding backlog exceeds its object bound', async () => {
    const relay = new Relay({
      maxConcurrentSubgroupsPerSubscription: 1,
      maxPendingObjectsPerSubscription: 2,
    });
    const slow = subscriberHarness(1);
    const healthy = subscriberHarness(1);
    let releaseSlow!: () => void;
    slow.sendObject.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseSlow = resolve;
    }));
    await relay.handleSubscribe(slow.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    await relay.handleSubscribe(healthy.conn, 3n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    publish.onObject?.(object(publish.trackAlias, 1n, 0n));
    await vi.waitFor(() => {
      expect(slow.sendObject).toHaveBeenCalledOnce();
      expect(healthy.sendObject).toHaveBeenCalledOnce();
    });
    publish.onObject?.(object(publish.trackAlias, 1n, 1n));
    await vi.waitFor(() => expect(healthy.sendObject).toHaveBeenCalledTimes(2));
    publish.onObject?.(object(publish.trackAlias, 1n, 2n));

    await vi.waitFor(() => expect(slow.close).toHaveBeenCalledOnce());
    expect(slow.close).toHaveBeenCalledWith(
      SessionError.INTERNAL_ERROR,
      expect.stringMatching(/cannot keep up.*3 object\(s\)/s),
    );
    publish.onObject?.(object(publish.trackAlias, 1n, 3n));
    await vi.waitFor(() => expect(healthy.sendObject).toHaveBeenCalledTimes(4));
    expect(slow.sendObject).toHaveBeenCalledOnce();
    expect(healthy.close).not.toHaveBeenCalled();
    releaseSlow();
  });

  it('counts Object Properties toward the forwarding byte bound', async () => {
    const relay = new Relay({ maxPendingBytesPerSubscription: 1 });
    const subscriber = subscriberHarness(1);
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    publish.onObject?.(object(publish.trackAlias, 1n, 0n, new Uint8Array([0x01])));

    await vi.waitFor(() => expect(subscriber.close).toHaveBeenCalledOnce());
    expect(subscriber.sendObject).not.toHaveBeenCalled();
  });

  it('rejects invalid forwarding limits before accepting traffic', () => {
    const names = [
      'maxConcurrentSubgroupsPerSubscription',
      'maxPendingObjectsPerSubscription',
      'maxPendingBytesPerSubscription',
    ] as const;
    for (const name of names) {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => new Relay({ [name]: value })).toThrow(/positive safe integer/);
      }
    }
  });

  it('preserves LOC properties for every live subscriber', async () => {
    const relay = new Relay();
    const first = subscriberHarness(1);
    const second = subscriberHarness(1);
    await relay.handleSubscribe(first.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    await relay.handleSubscribe(second.conn, 3n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    const locProperties = new Uint8Array([0x0b, 0x03, 0x01]);

    publish.onObject?.(object(publish.trackAlias, 3n, 0n, locProperties));

    await vi.waitFor(() => {
      expect(first.sendObject).toHaveBeenCalledOnce();
      expect(second.sendObject).toHaveBeenCalledOnce();
    });
    for (const subscriber of [first, second]) {
      expect(subscriber.openSubgroup.mock.calls[0]?.[3]).toMatchObject({
        firstObject: true,
        hasExtensions: true,
      });
      expect(subscriber.sendObject.mock.calls[0]?.[3]).toBe(locProperties);
    }
  });

  it('waits for the final object send before closing its downstream subgroup', async () => {
    const relay = new Relay();
    const subscriber = subscriberHarness(1);
    let releaseSend!: () => void;
    subscriber.sendObject.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseSend = resolve;
    }));
    await relay.handleSubscribe(
      subscriber.conn,
      2n,
      nsBytes(DEMO_NAMESPACE),
      te(DEMO_TRACK),
    );
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    publish.onObject?.(object(publish.trackAlias, 3n));
    publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, 3n));
    await vi.waitFor(() => expect(subscriber.sendObject).toHaveBeenCalledOnce());
    expect(subscriber.closeSubgroup).not.toHaveBeenCalled();

    releaseSend();
    await vi.waitFor(() => expect(subscriber.closeSubgroup).toHaveBeenCalledOnce());
    expect(subscriber.activeStreams()).toBe(0);
  });

  it('returns stream credit after every live subgroup FIN', async () => {
    const relay = new Relay({ maxConcurrentSubgroupsPerSubscription: 4 });
    const subscriber = subscriberHarness(4);
    await relay.handleSubscribe(
      subscriber.conn,
      2n,
      nsBytes(DEMO_NAMESPACE),
      te(DEMO_TRACK),
    );
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);

    const groups = 150;
    for (let i = 0; i < groups; i++) {
      const groupId = BigInt(i);
      publish.onObject?.(object(publish.trackAlias, groupId));
      publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, groupId));
    }

    await vi.waitFor(() => {
      expect(subscriber.sendObject).toHaveBeenCalledTimes(groups);
      expect(subscriber.closeSubgroup).toHaveBeenCalledTimes(groups);
    });
    expect(subscriber.openSubgroup).toHaveBeenCalledTimes(groups);
    expect(subscriber.activeStreams()).toBe(0);
    expect(subscriber.maxActiveStreams()).toBe(4);
  });

  it('closes a completed subgroup that arrives after a later subscriber joined, keeping its properties; a completed earlier one is not replayed', async () => {
    const relay = new Relay();
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    const locProperties = new Uint8Array([0x0b, 0x03, 0x01]);
    publish.onObject?.(object(publish.trackAlias, 7n, 0n, locProperties));
    publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, 7n));

    const subscriber = subscriberHarness(1);
    await relay.handleSubscribe(
      subscriber.conn,
      2n,
      nsBytes(DEMO_NAMESPACE),
      te(DEMO_TRACK),
    );
    await flush();
    expect(subscriber.openSubgroup, 'the completed group 7 is history for FETCH, not replayed').not.toHaveBeenCalled();
    publish.onObject?.(object(publish.trackAlias, 8n, 0n, locProperties));
    publish.onSubgroupClosed?.(subgroupHeader(publish.trackAlias, 8n));

    await vi.waitFor(() => {
      expect(subscriber.sendObject).toHaveBeenCalledOnce();
      expect(subscriber.closeSubgroup).toHaveBeenCalledOnce();
    });
    expect(subscriber.openSubgroup.mock.calls[0]?.[3]).toMatchObject({ hasExtensions: true });
    expect(subscriber.sendObject.mock.calls[0]?.[3]).toBe(locProperties);
    expect(subscriber.activeStreams()).toBe(0);
  });

  it('does not silently strip properties that first appear after a subgroup opens', async () => {
    const relay = new Relay();
    const subscriber = subscriberHarness(1);
    await relay.handleSubscribe(subscriber.conn, 2n, nsBytes(DEMO_NAMESPACE), te(DEMO_TRACK));
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      publish.onObject?.(object(publish.trackAlias, 4n, 0n));
      publish.onObject?.(object(publish.trackAlias, 4n, 1n, new Uint8Array([0x01])));

      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
        '[relay] FORWARD ERROR (object dropped):',
        expect.stringMatching(/subgroup 4\/0 opened without properties/i),
      ));
      expect(subscriber.sendObject).toHaveBeenCalledOnce();
      expect(subscriber.resetSubgroup).toHaveBeenCalledOnce();
      expect(subscriber.closeSubgroup).not.toHaveBeenCalled();
      expect(subscriber.activeStreams()).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it('preserves cached properties on a FETCH response', async () => {
    const relay = new Relay();
    const publish = incomingPublish();
    await acceptPublisher(relay, publish);
    const locProperties = new Uint8Array([0x0b, 0x03, 0x01]);
    publish.onObject?.(object(publish.trackAlias, 5n, 0n, locProperties));

    const sendFetchObject = vi.fn(async (_streamId: bigint, _fields: unknown) => undefined);
    const fetchOwner = { isCompleted: false };
    const conn = {
      setLargestLocationProvider() {}, setFetchLargestLocationProvider() {},
      session: { draftVersion: 18, getIncomingFetch: (id: bigint) => id === 4n ? fetchOwner : undefined,
        getIncomingSubscription: () => undefined, getOutgoingPublish: () => undefined },
      draftVersion: 18,
      acceptFetch: vi.fn(async () => undefined),
      openFetchStream: vi.fn(async () => 77n),
      sendFetchObject,
      closeFetchStream: vi.fn(async () => undefined),
      rejectFetch: vi.fn(async () => undefined),
    } as unknown as MoqtConnection;
    const fetch: Fetch = {
      type: 'FETCH',
      requestId: 4n,
      fetch: {
        fetchType: 0x1,
        trackNamespace: nsBytes(DEMO_NAMESPACE),
        trackName: te(DEMO_TRACK),
        startLocation: { group: 5n, object: 0n },
        endLocation: { group: 5n, object: 1n },
      },
      parameters: new Map(),
    };

    await relay.handleFetch(conn, fetch.requestId, fetch);

    expect(sendFetchObject).toHaveBeenCalledOnce();
    expect(sendFetchObject.mock.calls[0]?.[1]).toMatchObject({ extensions: locProperties });
  });
});
