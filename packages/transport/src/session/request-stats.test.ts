import { describe, expect, it, vi } from 'vitest';
import { Session, EndpointRole, SessionState, varint, type SessionReceiveStats } from '../index.js';
import { createControlCodec, type DraftVersion } from '../control/codec.js';
import type { ControlMessage } from '../control/messages.js';
import type { SessionOutboundAction } from './types.js';

const ns = [new TextEncoder().encode('live')];
const name = new TextEncoder().encode('video');
const kinds = ['SUBSCRIBE', 'FETCH', 'PUBLISH', 'TRACK_STATUS', 'PUBLISH_NAMESPACE',
  'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS', 'REQUEST_UPDATE'] as const;
type Kind = typeof kinds[number];

function established(draft: DraftVersion, role: 'client' | 'server' = EndpointRole.CLIENT): Session {
  const s = new Session(role, draft);
  if (role === EndpointRole.CLIENT) s.initiateSetup({ maxRequestId: varint(10000n) });
  s.handleControlMessage(draft >= 18 ? { type: 'SETUP', setupOptions: new Map() }
    : { type: role === EndpointRole.CLIENT ? 'SERVER_SETUP' : 'CLIENT_SETUP',
        parameters: new Map([[varint(2n), [varint(10000n)]]]) });
  if (role === EndpointRole.SERVER) s.completeSetup({ maxRequestId: varint(10000n) });
  expect(s.state).toBe(SessionState.ESTABLISHED);
  return s;
}
function messages(actions: SessionOutboundAction[]): ControlMessage[] {
  return actions.flatMap(a => a.type === 'send_control' || a.type === 'open_namespace_stream' ? [a.message] : []);
}
function receive(s: Session, msg: ControlMessage, draft: DraftVersion, kind: Kind): SessionOutboundAction[] {
  if (kind === 'SUBSCRIBE_NAMESPACE' && draft >= 16 && msg.type !== 'SUBSCRIBE_NAMESPACE' && 'requestId' in msg) return s.handleNamespaceStreamMessage(msg.requestId!, msg);
  if (msg.type === 'SUBSCRIBE_NAMESPACE' && draft === 16) return s.handleNamespaceStreamRequest(msg);
  // The draft-14 codec normalizes PUBLISH_ERROR to REQUEST_ERROR.
  if (msg.type === 'PUBLISH_ERROR') return s.handleControlMessage({ ...msg, type: 'REQUEST_ERROR', retryInterval: 0n });
  return s.handleControlMessage(msg);
}
function start(s: Session, kind: Kind) {
  switch (kind) {
    case 'SUBSCRIBE': return s.subscribe(ns, name);
    case 'FETCH': return s.fetch(ns, name, { startGroup: 0n, startObject: 0n, endGroup: 2n, endObject: 0n });
    case 'PUBLISH': return s.publish(ns, name, 41n);
    case 'TRACK_STATUS': return s.trackStatus(ns, name);
    case 'PUBLISH_NAMESPACE': return s.publishNamespace(ns);
    case 'SUBSCRIBE_NAMESPACE': return s.subscribeNamespace(ns);
    case 'SUBSCRIBE_TRACKS': return s.subscribeTracks(ns);
    case 'REQUEST_UPDATE': {
      const { requestId } = s.subscribe(ns, name);
      s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId, trackAlias: 42n, parameters: new Map(), trackExtensions: new Map() });
      return s.requestUpdate(requestId, { subscriberPriority: varint(7n) });
    }
  }
}
function stats(s: Session): NonNullable<SessionReceiveStats['requests']> {
  const snapshot = s.getReceiveStats();
  expect(snapshot.requests).toBeDefined();
  expect(s.getReceiveStats()).toEqual(snapshot);
  return snapshot.requests!;
}
const counts = (outcome?: 'accepted' | 'refused' | 'ended' | 'unsent') =>
  ({ total: 1, accepted: 0, refused: 0, ended: 0, unsent: 0, ...(outcome ? { [outcome]: 1 } : {}) });

for (const draft of [14, 16, 18, 22, 23] as const) {
  describe(`request snapshots on draft ${draft}`, () => {
    for (const kind of kinds.filter(k => k !== 'SUBSCRIBE_TRACKS' || draft >= 18)) {
      for (const outcome of ['accepted', 'refused', 'ended', 'unsent'] as const) {
        it(`counts outgoing ${kind} as ${outcome} at most once`, () => {
          const s = established(draft);
          const { requestId, actions } = start(s, kind);
          expect(stats(s).sent[kind]).toEqual(counts());
          if (outcome === 'unsent') {
            if (kind === 'REQUEST_UPDATE') s.rollbackRequestUpdate(requestId, true);
            else s.rollbackUnsentRequest(requestId);
          }
          else if (outcome === 'ended') {
            if (kind === 'REQUEST_UPDATE') {
              const update = messages(actions)[0];
              if (update?.type !== 'REQUEST_UPDATE') throw new Error('Expected update');
              s.unsubscribe(update.existingRequestId);
            } else if (kind === 'SUBSCRIBE_NAMESPACE' && draft === 14) s.handleTransportClosed();
            else if (kind === 'SUBSCRIBE_NAMESPACE') s.handleNamespaceStreamClosed(requestId);
            else if (kind === 'SUBSCRIBE_TRACKS') s.handleSubscribeTracksStreamClosed(requestId);
            else if (draft <= 16) s.handleTransportClosed();
            else s.handleOutboundRequestClosed(requestId);
          }
          else if (outcome === 'refused') receive(s, {
            ...(draft === 14 && kind === 'PUBLISH_NAMESPACE' ? { type: 'PUBLISH_NAMESPACE_ERROR' as const }
              : { type: 'REQUEST_ERROR' as const, retryInterval: 0n }),
            requestId, errorCode: varint(1n), errorReason: 'denied',
          }, draft, kind);
          else if (!(draft === 14 && kind === 'REQUEST_UPDATE')) {
            const msg: ControlMessage = kind === 'SUBSCRIBE'
              ? { type: 'SUBSCRIBE_OK', requestId, trackAlias: 41n, parameters: new Map(), trackExtensions: new Map() }
              : kind === 'PUBLISH_NAMESPACE' && draft === 14 ? { type: 'PUBLISH_NAMESPACE_OK', requestId }
              : kind === 'FETCH' && draft !== 23
                ? { type: 'FETCH_OK', requestId, endOfTrack: 0, endLocation: { group: 2n, object: 0n }, parameters: new Map() }
                : kind === 'PUBLISH' && draft === 14
                  ? { type: 'PUBLISH_OK', requestId, parameters: new Map() }
                  : { type: 'REQUEST_OK', requestId, parameters: new Map() };
            receive(s, msg, draft, kind);
          }
          const expected = draft === 14 && kind === 'REQUEST_UPDATE' && outcome === 'accepted' ? undefined : outcome;
          expect(stats(s).sent[kind]).toEqual(counts(expected));
          s.handleTransportClosed();
          s.handleTransportClosed();
          expect(stats(s).sent[kind]).toEqual(counts(expected ?? 'ended'));
        });
      }
      it(`counts incoming ${kind} and its known response once`, () => {
        const sender = established(draft);
        const receiver = established(draft, EndpointRole.SERVER);
        if (kind === 'PUBLISH_NAMESPACE' && draft === 14) {
          const n = receiver.subscribeNamespace(ns);
          receiver.handleControlMessage({ type: 'REQUEST_OK', requestId: n.requestId, parameters: new Map() });
        }
        if (kind === 'REQUEST_UPDATE') {
          const parent = sender.subscribe(ns, name);
          for (const msg of messages(parent.actions)) receiver.handleControlMessage(msg);
          for (const msg of messages(receiver.acceptSubscribe(parent.requestId, 42n))) sender.handleControlMessage(msg);
          receiver.setLargestLocationProvider(() => null);
          const update = sender.requestUpdate(parent.requestId, { subscriberPriority: varint(7n) });
          for (const msg of messages(update.actions)) receiver.handleControlMessage(msg);
          expect(stats(receiver).received[kind]).toEqual(counts(draft === 14 ? undefined : 'accepted'));
          if (draft <= 16) receiver.handleControlMessage({ type: 'UNSUBSCRIBE', requestId: parent.requestId });
          else receiver.handleInboundRequestClosed(parent.requestId);
          expect(stats(receiver).received[kind]).toEqual(counts(draft === 14 ? 'ended' : 'accepted'));
          return;
        }
        const { requestId, actions } = start(sender, kind);
        for (const msg of messages(actions)) receive(receiver, msg, draft, kind);
        if (kind === 'SUBSCRIBE' || kind === 'PUBLISH') receiver.acceptSubscribe(requestId, 41n);
        if (kind === 'FETCH') receiver.acceptFetch(requestId);
        if (kind === 'TRACK_STATUS') receiver.acceptTrackStatus(requestId);
        if (kind === 'SUBSCRIBE_NAMESPACE' && draft >= 18) receiver.acceptSubscribeNamespace(requestId);
        if (kind === 'SUBSCRIBE_TRACKS') receiver.acceptSubscribeTracks(requestId);
        const outcome = kind === 'SUBSCRIBE_NAMESPACE' && draft < 18 ? (draft === 14 ? 'ended' : 'refused') : 'accepted';
        expect(stats(receiver).received[kind]).toEqual(counts(outcome));
        receiver.handleTransportClosed();
        expect(stats(receiver).received[kind]).toEqual(counts(outcome));
      });
    }
    it('preserves counts across reclaimed request IDs and detached reads', () => {
      const s = established(draft);
      const first = s.subscribe(ns, name);
      s.rollbackUnsentRequest(first.requestId);
      const before = stats(s);
      const second = s.subscribe(ns, name);
      expect(second.requestId).toBe(first.requestId);
      expect(stats(s).sent.SUBSCRIBE).toEqual({ ...counts('unsent'), total: 2 });
      expect(before.sent.SUBSCRIBE).toEqual(counts('unsent'));
      s.handleTransportClosed();
      expect(stats(s).sent.SUBSCRIBE).toEqual({ ...counts('unsent'), total: 2, ended: 1 });
    });
  });
}

it('names legacy and generic refusals by meaning in both directions', () => {
  for (const draft of [14, 16] as const) {
    const s = established(draft);
    const id = s.publishNamespace(ns).requestId;
    const code = draft === 14 ? 4n : 32n;
    s.handleControlMessage({ ...(draft === 14 ? { type: 'PUBLISH_NAMESPACE_ERROR' as const }
      : { type: 'REQUEST_ERROR' as const, retryInterval: 0n }),
      requestId: id, errorCode: varint(code), errorReason: 'denied' });
    expect(stats(s).refusals.received.byCode).toEqual({ UNINTERESTED: 1 });
    const peer = established(draft, EndpointRole.SERVER);
    const publish = s.publish(ns, name, 41n);
    for (const msg of messages(publish.actions)) peer.handleControlMessage({ ...msg, requestId: 0n } as ControlMessage);
    peer.rejectSubscribe(0n, code, 'denied');
    expect(stats(peer).refusals.sent.byCode).toEqual({ UNINTERESTED: 1 });
  }
});

it('bounds unknown refusal codes independently in each direction', () => {
  const s = established(18);
  const peer = established(18, EndpointRole.SERVER);
  for (const code of [...Array.from({ length: 20 }, (_, i) => BigInt(100 + i)), 100n, 119n]) {
    const request = s.subscribe(ns, name);
    for (const msg of messages(request.actions)) peer.handleControlMessage(msg);
    for (const msg of messages(peer.rejectSubscribe(request.requestId, code, 'denied'))) s.handleControlMessage(msg);
  }
  for (const map of [stats(s).refusals.received, stats(peer).refusals.sent]) {
    expect(Object.keys(map.byCode)).toHaveLength(16);
    expect(map.byCode['0x64']).toBe(2);
    expect(map.overflow).toBe(5);
  }
  expect(stats(s).refusals.sent).toEqual({ byCode: {}, overflow: 0 });
  expect(stats(peer).refusals.received).toEqual({ byCode: {}, overflow: 0 });
});

for (const draft of [14, 16, 18, 22, 23] as const) {
  for (const kind of ['SUBSCRIBE', 'FETCH', 'PUBLISH', 'TRACK_STATUS', 'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS'] as const) {
    if (draft < 18 && (kind === 'SUBSCRIBE_NAMESPACE' || kind === 'SUBSCRIBE_TRACKS')) continue;
    for (const outcome of ['refused', 'ended'] as const) {
      it(`counts incoming ${kind} ${outcome} on draft ${draft}`, () => {
        const sender = established(draft), receiver = established(draft, EndpointRole.SERVER);
        const { requestId, actions } = start(sender, kind);
        for (const msg of messages(actions)) receiver.handleControlMessage(msg);
        expect(stats(receiver).received[kind]).toEqual(counts());
        if (outcome === 'refused') {
          if (kind === 'SUBSCRIBE' || kind === 'PUBLISH') receiver.rejectSubscribe(requestId, 1n, 'denied');
          if (kind === 'FETCH') receiver.rejectFetch(requestId, 1n, 'denied');
          if (kind === 'TRACK_STATUS') receiver.rejectTrackStatus(requestId, 1n, 'denied');
          if (kind === 'SUBSCRIBE_NAMESPACE') receiver.rejectSubscribeNamespace(requestId, 1n, 'denied');
          if (kind === 'SUBSCRIBE_TRACKS') receiver.rejectSubscribeTracks(requestId, 1n, 'denied');
        }
        const close = () => kind === 'SUBSCRIBE_NAMESPACE' ? receiver.handleInboundSubscribeNamespaceClosed(requestId)
          : kind === 'SUBSCRIBE_TRACKS' ? receiver.handleInboundSubscribeTracksClosed(requestId)
          : draft <= 16 ? receiver.handleTransportClosed() : receiver.handleInboundRequestClosed(requestId);
        close(); close();
        expect(stats(receiver).received[kind]).toEqual(counts(outcome));
        expect(stats(receiver).refusals.sent.byCode).toEqual(outcome === 'refused' ? { UNAUTHORIZED: 1 } : {});
      });
    }
  }
  for (const kind of ['SUBSCRIBE', 'FETCH'] as const) {
    it(`counts cancelled ${kind} once despite a crossed refusal on draft ${draft}`, () => {
      const s = established(draft);
      const id = start(s, kind).requestId;
      if (kind === 'SUBSCRIBE') s.unsubscribe(id); else s.fetchCancel(id);
      expect(stats(s).sent[kind]).toEqual(counts('ended'));
      s.handleControlMessage({ type: 'REQUEST_ERROR', requestId: id, errorCode: draft === 14 ? 4n : 16n,
        retryInterval: 0n, errorReason: 'absent' });
      expect(stats(s).sent[kind]).toEqual(counts('ended'));
      expect(stats(s).refusals.received.byCode).toEqual({ DOES_NOT_EXIST: 1 });
    });
  }
  it(`counts PUBLISH_DONE by status and direction on draft ${draft}`, () => {
    const sender = established(draft), receiver = established(draft, EndpointRole.SERVER);
    const request = sender.subscribe(ns, name);
    for (const msg of messages(request.actions)) receiver.handleControlMessage(msg);
    for (const msg of messages(receiver.acceptSubscribe(request.requestId, 41n))) sender.handleControlMessage(msg);
    const code = draft < 18 ? 5n : 6n;
    for (const msg of messages(receiver.publishDone(request.requestId, varint(code), 'expired'))) sender.handleControlMessage(msg);
    expect(stats(sender).publishDone.received.byCode).toEqual({ EXPIRED: 1 });
    expect(stats(receiver).publishDone.sent.byCode).toEqual({ EXPIRED: 1 });
    expect(stats(sender).sent.SUBSCRIBE).toEqual(counts('accepted'));
    expect(stats(receiver).received.SUBSCRIBE).toEqual(counts('accepted'));
  });
}

for (const draft of [14, 16, 18] as const) {
  it(`counts a joining FETCH refused before allocation on draft ${draft}`, () => {
    const s = established(draft, EndpointRole.SERVER);
    s.handleControlMessage({ type: 'FETCH', requestId: 0n,
      fetch: { fetchType: 2, joiningRequestId: 20n, joiningStart: 0n }, parameters: new Map() });
    expect(s.getIncomingFetch(0n)).toBeUndefined();
    expect(stats(s).received.FETCH).toEqual(counts('refused'));
    expect(stats(s).refusals.sent.byCode).toEqual({ INVALID_JOINING_REQUEST_ID: 1 });
  });
}
for (const draft of [18, 22, 23] as const) {
  it(`counts reserved namespaces before a request owner exists on draft ${draft}`, () => {
    const s = established(draft, EndpointRole.SERVER);
    for (const [id, type] of ['SUBSCRIBE', 'TRACK_STATUS', 'PUBLISH_NAMESPACE'].entries()) {
      s.handleControlMessage({ type, requestId: BigInt(id * 2), trackNamespace: [new TextEncoder().encode('.session')],
        trackName: name, parameters: new Map() } as ControlMessage);
      expect(stats(s).received[type as Kind]).toEqual(counts('refused'));
    }
    expect(stats(s).refusals.sent.byCode).toEqual({ DOES_NOT_EXIST: 3 });
  });
}
it('counts duplicate subscriptions as received and refused before another owner is installed', () => {
  const s = established(16, EndpointRole.SERVER);
  for (const requestId of [0n, 2n]) s.handleControlMessage({ type: 'SUBSCRIBE', requestId,
    trackNamespace: ns, trackName: name, parameters: new Map() });
  expect(stats(s).received.SUBSCRIBE).toEqual({ ...counts('refused'), total: 2 });
  expect(stats(s).refusals.sent.byCode).toEqual({ DUPLICATE_SUBSCRIPTION: 1 });
});
it('bounds both PUBLISH_DONE status maps and preserves repeated known codes', () => {
  const sender = established(18), receiver = established(18, EndpointRole.SERVER);
  for (const code of [...Array.from({ length: 20 }, (_, i) => BigInt(100 + i)), 100n, 119n]) {
    const request = sender.subscribe(ns, name);
    for (const msg of messages(request.actions)) receiver.handleControlMessage(msg);
    for (const msg of messages(receiver.acceptSubscribe(request.requestId, request.requestId + 40n))) sender.handleControlMessage(msg);
    for (const msg of messages(receiver.publishDone(request.requestId, varint(code), 'done'))) sender.handleControlMessage(msg);
  }
  for (const map of [stats(sender).publishDone.received, stats(receiver).publishDone.sent]) {
    expect(Object.keys(map.byCode)).toHaveLength(16);
    expect(map.byCode['0x64']).toBe(2);
    expect(map.overflow).toBe(5);
  }
});

for (const draft of [16, 18, 22, 23] as const) {
  it(`counts a refused incoming update on draft ${draft}`, () => {
    const sender = established(draft), receiver = established(draft, EndpointRole.SERVER);
    const parent = sender.subscribe(ns, name);
    for (const msg of messages(parent.actions)) receiver.handleControlMessage(msg);
    for (const msg of messages(receiver.acceptSubscribe(parent.requestId, 41n))) sender.handleControlMessage(msg);
    const update = sender.requestUpdate(parent.requestId, { subscriberPriority: varint(7n) });
    for (const msg of messages(update.actions)) {
      for (const response of messages(receiver.handleControlMessage(msg))) sender.handleControlMessage(response);
    }
    expect(stats(receiver).received.REQUEST_UPDATE).toEqual(counts('refused'));
    expect(stats(sender).sent.REQUEST_UPDATE).toEqual(counts('refused'));
  });
}
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`counts a session-terminated incoming update on draft ${draft}`, () => {
    const s = established(draft, EndpointRole.SERVER);
    s.handleControlMessage({ type: 'REQUEST_UPDATE', requestId: 0n, existingRequestId: 200n, parameters: new Map() });
    expect(s.state).toBe(SessionState.CLOSED);
    expect(stats(s).received.REQUEST_UPDATE).toEqual(counts('ended'));
  });
}

for (const [draft, kind, code, expected] of [
  [14, 'SUBSCRIBE', 4n, 'DOES_NOT_EXIST'], [14, 'TRACK_STATUS', 4n, 'DOES_NOT_EXIST'],
  [14, 'FETCH', 9n, 'MALFORMED_TRACK'], [14, 'SUBSCRIBE_NAMESPACE', 5n, 'PREFIX_OVERLAP'],
  [16, 'SUBSCRIBE', 51n, '0x33'], [18, 'SUBSCRIBE', 6n, 'GOING_AWAY'],
  [22, 'SUBSCRIBE', 53n, 'CONFLICTING_FILTERS'], [23, 'SUBSCRIBE', 10n, 'UNAVAILABLE'],
] as const) {
  it(`selects the ${kind} error table on draft ${draft} for code ${code}`, () => {
    const s = established(draft);
    const id = start(s, kind).requestId;
    receive(s, { type: 'REQUEST_ERROR', requestId: id, errorCode: code, retryInterval: 0n, errorReason: 'denied' }, draft, kind);
    expect(stats(s).refusals.received.byCode).toEqual({ [expected]: 1 });
  });
}
for (const [draft, code] of [[14, 7n], [16, 18n], [18, 18n], [22, 18n], [23, 18n]] as const) {
  it(`names a malformed-track PUBLISH_DONE on draft ${draft}`, () => {
    const s = established(draft);
    const request = s.subscribe(ns, name);
    s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId: request.requestId, trackAlias: 41n, parameters: new Map(), trackExtensions: new Map() });
    s.handleControlMessage({ type: 'PUBLISH_DONE', requestId: request.requestId, statusCode: varint(code), streamCount: 0n, errorReason: 'malformed' });
    expect(stats(s).sent.SUBSCRIBE).toEqual(counts('accepted'));
    expect(stats(s).publishDone.received.byCode).toEqual({ MALFORMED_TRACK: 1 });
  });
}

it('ends pending updates when their parent is refused', () => {
  const s = established(18);
  const parent = s.subscribe(ns, name);
  s.requestUpdate(parent.requestId, { subscriberPriority: varint(7n) });
  s.handleControlMessage({ type: 'REQUEST_ERROR', requestId: parent.requestId, errorCode: 1n, retryInterval: 0n, errorReason: 'denied' });
  expect(stats(s).sent.SUBSCRIBE).toEqual(counts('refused'));
  expect(stats(s).sent.REQUEST_UPDATE).toEqual(counts('ended'));
});

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`settles rolled-back updates before reusing their ID on draft ${draft}`, () => {
    for (const unsent of [false, true]) {
      const s = established(draft);
      const parent = s.subscribe(ns, name);
      s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId: parent.requestId, trackAlias: 41n, parameters: new Map(), trackExtensions: new Map() });
      const first = s.requestUpdate(parent.requestId, { subscriberPriority: varint(7n) });
      expect(s.rollbackRequestUpdate(first.requestId, unsent)).toBe(true);
      const next = s.requestUpdate(parent.requestId, { subscriberPriority: varint(8n) });
      expect(next.requestId).toBe(first.requestId);
      expect(stats(s).sent.REQUEST_UPDATE).toEqual({ ...counts(unsent ? 'unsent' : 'ended'), total: 2 });
      s.handleTransportClosed();
      expect(stats(s).sent.REQUEST_UPDATE).toEqual({ ...counts(unsent ? 'unsent' : 'ended'), total: 2, ended: unsent ? 1 : 2 });
    }
  });
}

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`settles both counted requests after a duplicate pending ID on draft ${draft}`, () => {
    const s = established(draft, EndpointRole.SERVER);
    const msg: ControlMessage = { type: 'SUBSCRIBE', requestId: 0n, trackNamespace: ns, trackName: name, parameters: new Map() };
    s.handleControlMessage(msg);
    s.handleControlMessage(msg);
    expect(s.state).toBe(SessionState.CLOSED);
    expect(stats(s).received.SUBSCRIBE).toEqual({ ...counts(), total: 2, ended: 2 });
  });
}
it('does not visit unrelated pending updates when a request ends', () => {
  const s = established(14);
  s.handleControlMessage({ type: 'MAX_REQUEST_ID', maxRequestId: varint(100000n) });
  const parent = s.subscribe(ns, name);
  s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId: parent.requestId, trackAlias: 41n, parameters: new Map(), trackExtensions: new Map() });
  for (let i = 0; i < 20000; i++) s.requestUpdate(parent.requestId, { subscriberPriority: varint(7n) });
  // Count traversed pending entries, not elapsed time; inspect only the accounting maps.
  const pending = (s as unknown as { requests: { pending: Record<'sent' | 'received', Map<bigint, unknown>> } }).requests.pending;
  let visits = 0;
  const spies = Object.values(pending).map(map => {
    const iterate = map[Symbol.iterator].bind(map);
    return vi.spyOn(map, Symbol.iterator).mockImplementation(function* (): MapIterator<[bigint, unknown]> {
      for (const entry of iterate()) { visits++; yield entry; }
      return undefined;
    });
  });
  try {
    for (let i = 0; i < 2000; i++) {
      const request = s.subscribe(ns, name);
      s.handleControlMessage({ type: 'REQUEST_ERROR', requestId: request.requestId, errorCode: 1n, retryInterval: 0n, errorReason: 'denied' });
    }
    console.info(`Pending entries visited for 2000 unrelated refusals with 20000 updates: ${visits}`);
    expect(visits).toBe(0);
    expect(stats(s).sent.REQUEST_UPDATE).toEqual({ ...counts(), total: 20000 });
    s.unsubscribe(parent.requestId);
    expect(stats(s).sent.REQUEST_UPDATE).toEqual({ ...counts(), total: 20000, ended: 20000 });
  } finally { for (const spy of spies) spy.mockRestore(); }
});

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`counts a received request whose parameters close the session on draft ${draft}`, () => {
    const s = established(draft, EndpointRole.SERVER);
    s.handleControlMessage({ type: 'SUBSCRIBE', requestId: 0n, trackNamespace: ns, trackName: name,
      parameters: new Map([[0x10n, [0n, 1n]]]) });
    expect(s.state).toBe(SessionState.CLOSED);
    expect(stats(s).received.SUBSCRIBE).toEqual(counts('ended'));
  });
}

for (const draft of [16, 18, 22, 23] as const) {
  it(`ends a pending FETCH when its update is refused on draft ${draft}`, () => {
    const s = established(draft);
    const fetch = start(s, 'FETCH');
    const update = s.requestUpdate(fetch.requestId, { subscriberPriority: varint(7n) });
    s.handleControlMessage({ type: 'REQUEST_ERROR', requestId: update.requestId, errorCode: 0n, retryInterval: 0n, errorReason: 'denied' });
    expect(stats(s).sent.FETCH).toEqual(counts('ended'));
    expect(stats(s).sent.REQUEST_UPDATE).toEqual(counts('refused'));
  });
}
it('accepts a namespace response after a failed pending cancellation on draft 14', () => {
  const s = established(14);
  const request = s.subscribeNamespace(ns);
  expect(() => s.cancelNamespace(request.requestId)).toThrow('expected active');
  s.handleControlMessage({ type: 'REQUEST_OK', requestId: request.requestId, parameters: new Map() });
  expect(stats(s).sent.SUBSCRIBE_NAMESPACE).toEqual(counts('accepted'));
});
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`ends pending requests on local close on draft ${draft}`, () => {
    const s = established(draft);
    s.subscribe(ns, name);
    s.close(); s.close();
    expect(stats(s).sent.SUBSCRIBE).toEqual(counts('ended'));
  });
}

const errorNames = {
  14: {
    SUBSCRIBE: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:DOES_NOT_EXIST', '0x5:INVALID_RANGE', '0x10:MALFORMED_AUTH_TOKEN', '0x12:EXPIRED_AUTH_TOKEN'], // 13.1.2.
    PUBLISH: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:UNINTERESTED'], // 13.1.4.
    FETCH: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:DOES_NOT_EXIST', '0x5:INVALID_RANGE', '0x6:NO_OBJECTS', '0x7:INVALID_JOINING_REQUEST_ID', '0x8:UNKNOWN_STATUS_IN_RANGE', '0x9:MALFORMED_TRACK', '0x10:MALFORMED_AUTH_TOKEN', '0x12:EXPIRED_AUTH_TOKEN'], // 13.1.5.
    PUBLISH_NAMESPACE: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:UNINTERESTED', '0x10:MALFORMED_AUTH_TOKEN', '0x12:EXPIRED_AUTH_TOKEN'], // 13.1.6.
    SUBSCRIBE_NAMESPACE: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:DOES_NOT_EXIST', '0x5:PREFIX_OVERLAP', '0x10:MALFORMED_AUTH_TOKEN', '0x12:EXPIRED_AUTH_TOKEN'], // 13.1.7.
    TRACK_STATUS: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:DOES_NOT_EXIST', '0x5:INVALID_RANGE', '0x10:MALFORMED_AUTH_TOKEN', '0x12:EXPIRED_AUTH_TOKEN'], // 13.1.2.
  },
  16: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:MALFORMED_AUTH_TOKEN', '0x5:EXPIRED_AUTH_TOKEN', '0x10:DOES_NOT_EXIST', '0x11:INVALID_RANGE', '0x12:MALFORMED_TRACK', '0x19:DUPLICATE_SUBSCRIPTION', '0x20:UNINTERESTED', '0x30:PREFIX_OVERLAP', '0x32:INVALID_JOINING_REQUEST_ID'], // 13.4.2.
  18: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:MALFORMED_AUTH_TOKEN', '0x5:EXPIRED_AUTH_TOKEN', '0x6:GOING_AWAY', '0x9:EXCESSIVE_LOAD', '0x10:DOES_NOT_EXIST', '0x11:INVALID_RANGE', '0x12:MALFORMED_TRACK', '0x19:DUPLICATE_SUBSCRIPTION', '0x20:UNINTERESTED', '0x30:PREFIX_OVERLAP', '0x31:NAMESPACE_TOO_LARGE', '0x32:INVALID_JOINING_REQUEST_ID', '0x33:UNSUPPORTED_EXTENSION', '0x34:REDIRECT'], // 15.10.2.
  22: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:MALFORMED_AUTH_TOKEN', '0x5:EXPIRED_AUTH_TOKEN', '0x6:GOING_AWAY', '0x9:EXCESSIVE_LOAD', '0x10:DOES_NOT_EXIST', '0x11:INVALID_RANGE', '0x12:MALFORMED_TRACK', '0x20:UNINTERESTED', '0x30:PREFIX_OVERLAP', '0x31:NAMESPACE_TOO_LARGE', '0x33:UNSUPPORTED_EXTENSION', '0x34:REDIRECT', '0x35:CONFLICTING_FILTERS', '0x36:INVALID_FILTER'], // 16.11.2.
  23: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TIMEOUT', '0x3:NOT_SUPPORTED', '0x4:MALFORMED_AUTH_TOKEN', '0x5:EXPIRED_AUTH_TOKEN', '0x6:GOING_AWAY', '0x9:EXCESSIVE_LOAD', '0xa:UNAVAILABLE', '0x10:DOES_NOT_EXIST', '0x11:INVALID_RANGE', '0x12:MALFORMED_TRACK', '0x20:UNINTERESTED', '0x31:NAMESPACE_TOO_LARGE', '0x33:UNSUPPORTED_EXTENSION', '0x34:REDIRECT', '0x35:CONFLICTING_FILTERS', '0x36:INVALID_FILTER'], // 16.12.2.
} as const;
for (const draft of [14, 16, 18, 22, 23] as const) {
  for (const kind of kinds.filter(k => draft === 14 ? k !== 'REQUEST_UPDATE' && k !== 'SUBSCRIBE_TRACKS' : draft >= 18 || k !== 'SUBSCRIBE_TRACKS')) {
    const entries = draft === 14 ? errorNames[14][kind as keyof typeof errorNames[14]] : errorNames[draft];
    it(`names the complete ${kind} refusal table on draft ${draft}`, () => {
      for (const entry of [...entries, '0xffff:0xffff']) {
        const [code, expected] = entry.split(':');
        const s = established(draft);
        const request = start(s, kind as Kind);
        receive(s, { ...(kind === 'PUBLISH_NAMESPACE' && draft === 14 ? { type: 'PUBLISH_NAMESPACE_ERROR' as const }
          : { type: 'REQUEST_ERROR' as const, retryInterval: 0n }), requestId: request.requestId,
          errorCode: varint(BigInt(code!)), errorReason: 'denied' }, draft, kind as Kind);
        expect(stats(s).refusals.received.byCode).toEqual({ [expected!]: 1 });
      }
    });
  }
}
const statusNames = {
  14: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TRACK_ENDED', '0x3:SUBSCRIPTION_ENDED', '0x4:GOING_AWAY', '0x5:EXPIRED', '0x6:TOO_FAR_BEHIND', '0x7:MALFORMED_TRACK'], // 13.1.3.
  16: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TRACK_ENDED', '0x3:SUBSCRIPTION_ENDED', '0x4:GOING_AWAY', '0x5:EXPIRED', '0x6:TOO_FAR_BEHIND', '0x8:UPDATE_FAILED', '0x12:MALFORMED_TRACK'], // 13.4.3.
  18: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TRACK_ENDED', '0x3:SUBSCRIPTION_ENDED', '0x4:GOING_AWAY', '0x5:TOO_FAR_BEHIND', '0x6:EXPIRED', '0x8:UPDATE_FAILED', '0x9:EXCESSIVE_LOAD', '0x12:MALFORMED_TRACK'], // 15.10.3.
  22: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TRACK_ENDED', '0x4:GOING_AWAY', '0x5:TOO_FAR_BEHIND', '0x6:EXPIRED', '0x8:UPDATE_FAILED', '0x9:EXCESSIVE_LOAD', '0x12:MALFORMED_TRACK'], // 16.11.3.
  23: ['0x0:INTERNAL_ERROR', '0x1:UNAUTHORIZED', '0x2:TRACK_ENDED', '0x4:GOING_AWAY', '0x5:TOO_FAR_BEHIND', '0x6:EXPIRED', '0x7:EXPIRED_AUTH_TOKEN', '0x8:UPDATE_FAILED', '0x9:EXCESSIVE_LOAD', '0x12:MALFORMED_TRACK'], // 16.12.3.
} as const;
for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`names the complete terminal status table on draft ${draft}`, () => {
    for (const entry of [...statusNames[draft], '0xffff:0xffff', ...(draft >= 22 ? ['0x3:0x3'] : [])]) {
      const [code, expected] = entry.split(':');
      const s = established(draft);
      const { requestId } = s.subscribe(ns, name);
      s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId, trackAlias: 41n, parameters: new Map(), trackExtensions: new Map() });
      s.handleControlMessage({ type: 'PUBLISH_DONE', requestId, statusCode: varint(BigInt(code!)), streamCount: 0n, errorReason: 'ended' });
      expect(stats(s).publishDone.received.byCode).toEqual({ [expected!]: 1 });
    }
  });
}

for (const draft of [16, 18, 22, 23] as const) {
  it(`ends rather than accepts a response with duplicate EXPIRES on draft ${draft}`, () => {
    const s = established(draft);
    const { requestId } = s.subscribe(ns, name);
    s.handleControlMessage({ type: 'SUBSCRIBE_OK', requestId, trackAlias: 41n,
      parameters: new Map([[0x08n, [1n, 2n]]]), trackExtensions: new Map() });
    expect(s.state).toBe(SessionState.CLOSED);
    expect(stats(s).sent.SUBSCRIBE).toEqual(counts('ended'));
  });
}
for (const draft of [18, 22, 23] as const) {
  it(`ends rather than accepts a decoded response containing FORWARD on draft ${draft}`, () => {
    const s = established(draft);
    const { requestId } = s.subscribe(ns, name);
    const codec = createControlCodec(draft);
    const bytes = codec.encode({ type: 'SUBSCRIBE_OK', requestId, trackAlias: 41n,
      parameters: new Map([[0x10n, [1n]]]), trackExtensions: new Map() });
    const { message } = codec.decode(bytes, 0);
    s.handleControlMessage(message, { requestId });
    expect(s.state).toBe(SessionState.CLOSED);
    expect(stats(s).sent.SUBSCRIBE).toEqual(counts('ended'));
  });
}
