/**
 * UniPairTopology — draft-18 control + request streams, exercised with the
 * deterministic stream simulator (no timers, no races).
 */
import { describe, it, expect, vi } from 'vitest';
import {
  createUniPairTopology, isStreamCreditError, RequestCancelledError, RequestGoawayError,
  StreamCreditUnavailableError, CREDIT_WAIT_MAX_MS, CREDIT_WAITERS_MAX,
} from './uni-pair.js';
import { TransportSim, SimStream, flush } from '../testkit/stream-sim.js';
import type { WebTransportLike } from '../types.js';
import {
  Session, EndpointRole, SessionError as SessionErrorCode, SessionState, SubscriptionState,
  SetupOption18, createControlCodec, varint, SessionDrainingError,
} from '@openmoq/transport';
import type { Setup, SubscribeOk, RequestOk, RequestErrorMsg, Subscribe, FetchOk, Namespace, NamespaceDone, Goaway, ControlMessage, DecodedControlMessage, SendControlAction, OpenNamespaceStreamAction, RequestResult } from '@openmoq/transport';

const codec18 = createControlCodec(18);
const setupBytes = (): Uint8Array => codec18.encode({ type: 'SETUP', setupOptions: new Map() });
const okBytes = (alias: bigint): Uint8Array =>
  codec18.encode({ type: 'SUBSCRIBE_OK', requestId: 0n, trackAlias: alias, parameters: new Map(), trackExtensions: new Map() } as SubscribeOk);
const reqOkBytes = (): Uint8Array => codec18.encode({ type: 'REQUEST_OK', requestId: 0n, parameters: new Map() } as RequestOk);
function updateMessage(session: Session, existingRequestId: bigint): ControlMessage {
  const r = session.requestUpdate(existingRequestId, { forward: 0 });
  return (r.actions.find((a) => a.type === 'send_control') as SendControlAction).message;
}
const errBytes = (): Uint8Array =>
  codec18.encode({ type: 'REQUEST_ERROR', requestId: 0n, errorCode: varint(1n), retryInterval: varint(0n), errorReason: 'no' } as RequestErrorMsg);
const reqUpdateBytes = (updateId: bigint): Uint8Array =>
  codec18.encode({ type: 'REQUEST_UPDATE', requestId: updateId, parameters: new Map() } as never);
const subBytes = (): Uint8Array =>
  codec18.encode({ type: 'SUBSCRIBE', requestId: 0n, trackNamespace: [new Uint8Array([1])], trackName: new Uint8Array([2]), parameters: new Map() } as Subscribe);
const fetchOkBytes = (): Uint8Array =>
  codec18.encode({ type: 'FETCH_OK', requestId: 0n, endOfTrack: 0, endLocation: { group: 9n, object: 0n }, parameters: new Map(), trackExtensions: new Map() } as FetchOk);
const fetchRange = { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(9n), endObject: varint(0n) };

function established(): Session {
  const s = new Session(EndpointRole.CLIENT, 18);
  s.initiateSetup();
  s.handleControlMessage({ type: 'SETUP', setupOptions: new Map() } as Setup);
  return s;
}
const nsBytes = (suffix: string): Uint8Array =>
  codec18.encode({ type: 'NAMESPACE', trackNamespaceSuffix: [new TextEncoder().encode(suffix)] } as Namespace);
const nsDoneBytes = (suffix: string): Uint8Array =>
  codec18.encode({ type: 'NAMESPACE_DONE', trackNamespaceSuffix: [new TextEncoder().encode(suffix)] } as NamespaceDone);
function nsRequestMessage(r: RequestResult): ControlMessage {
  return (r.actions.find((a) => a.type === 'open_namespace_stream') as OpenNamespaceStreamAction).message;
}
function reqMessage(r: RequestResult): ControlMessage {
  return (r.actions.find((a) => a.type === 'send_control') as SendControlAction).message;
}
const ns = (s: string) => [new TextEncoder().encode(s)];
const nm = (s: string) => new TextEncoder().encode(s);

describe('UniPairTopology — control handshake', () => {
  it('sends SETUP on the uni control stream, reads peer SETUP, reaches ESTABLISHED', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    transport.openIncomingUni().push(setupBytes()); // control stream stays open (§3.3)

    await topo.establish(transport);

    expect(client.state).toBe(SessionState.ESTABLISHED);
    expect(transport.uniOut[0]!.writtenBytes()[0]).toBe(0xaf); // vi64(0x2F00)
    expect(transport.uniOut[0]!.writeClosed).toBe(false); // control stream stays open
  });

  it('does not blame SETUP observation for a close with no observer installed', async () => {
    // Close lands while the peer SETUP read is pending; no onSetupParsed is set.
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const control = transport.openIncomingUni();
    const establishing = topo.establish(transport);
    for (let i = 0; i < 3; i++) await Promise.resolve();
    control.push(setupBytes());
    client.close(SessionErrorCode.NO_ERROR, 'bye');
    const error = await establishing.then(() => null, (e: unknown) => e as Error);
    expect(error?.message).toMatch(/closed during SETUP/);
    expect(error?.message).not.toMatch(/observation/);
  });

  it('does not invoke the parsed SETUP observer after Session was already closed', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const observedStates: Array<Session['state']> = [];
    topo.onSetupParsed = () => { observedStates.push(client.state); };
    const transport = new TransportSim();
    const control = transport.openIncomingUni();
    const establishing = topo.establish(transport);
    for (let i = 0; i < 3; i++) await Promise.resolve();
    control.push(setupBytes());
    client.close(SessionErrorCode.NO_ERROR, 'bye');
    const error = await establishing.then(() => null, (e: unknown) => e as Error);
    expect(client.state).toBe(SessionState.CLOSED);
    expect.soft(error?.message).toMatch(/closed during SETUP/);
    expect(observedStates, 'no diagnostic callback may start on the retired setup owner').toEqual([]);
  });

  it('shutdown cancels the peer control reader without reporting a peer FIN', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const violations: string[] = [];
    topo.onControlStreamViolation = (reason) => violations.push(reason);
    const control = transport.openIncomingUni();
    control.push(setupBytes());
    await topo.establish(transport);

    topo.shutdown();
    await flush();

    expect(control.readCancelled).toBe(true);
    expect(transport.incomingUniSourceCancelled).toBe(true);
    expect(violations).toEqual([]);
  });

  it('a clean transport-closing shutdown leaves the aggregate source and the control streams', async () => {
    // A control stream reset or stopped mid-session makes the peer close the
    // session with an error (CLOSED_CONTROL_STREAM on draft 23, section 6.3).
    // When the transport is closing, its close must be the only thing the peer sees.
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const violations: string[] = [];
    topo.onControlStreamViolation = (reason) => violations.push(reason);
    const control = transport.openIncomingUni();
    control.push(setupBytes());
    await topo.establish(transport);

    topo.shutdown({ transportClosing: true, graceful: true });
    await flush();

    expect(control.readCancelled).toBe(false);
    expect(transport.uniOut[0]!.writeAborted).toBe(false);
    expect(transport.uniOut[0]!.writeClosed).toBe(false);
    expect(transport.incomingUniSourceCancelled).toBe(false);
    expect(violations).toEqual([]);
    expect(() => transport.closeIncomingSources()).not.toThrow();
  });

  it('an error transport-closing shutdown still resets both control streams', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const control = transport.openIncomingUni();
    control.push(setupBytes());
    await topo.establish(transport);

    topo.shutdown({ transportClosing: true });
    await flush();

    expect(control.readCancelled).toBe(true);
    expect(transport.uniOut[0]!.writeAborted).toBe(true);
    expect(transport.incomingUniSourceCancelled).toBe(false);
  });

  it('a standalone shutdown still resets both control streams', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const control = transport.openIncomingUni();
    control.push(setupBytes());
    await topo.establish(transport);

    topo.shutdown();
    await flush();

    expect(control.readCancelled).toBe(true);
    expect(transport.uniOut[0]!.writeAborted).toBe(true);
  });

  it('classifies an Object stream that arrives before SETUP without stealing the control stream', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const routed: Uint8Array[] = [];
    topo.onIncomingDataStream = (stream) => { routed.push(stream.prefix); };

    transport.openIncomingUni().push(new Uint8Array([0x10, 0x01]));
    transport.openIncomingUni().push(setupBytes());
    await topo.establish(transport);

    expect(client.state).toBe(SessionState.ESTABLISHED);
    expect(routed).toEqual([new Uint8Array([0x10, 0x01])]);
  });

  it('reports a throwing incoming-data handler as a local stream error', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const errors: Error[] = [];
    const violations: string[] = [];
    topo.onIncomingDataStream = () => { throw new Error('application handler failed'); };
    topo.onStreamError = (error) => errors.push(error);
    topo.onControlStreamViolation = (reason) => violations.push(reason);

    transport.openIncomingUni().push(setupBytes());
    await topo.establish(transport);
    const data = transport.openIncomingUni();
    data.push(new Uint8Array([0x10, 0x01]));
    await flush();

    expect(errors.map((error) => error.message)).toEqual(['application handler failed']);
    expect(violations).toEqual([]);
    expect(data.readCancelled).toBe(true);
    expect(client.state).toBe(SessionState.ESTABLISHED);
  });

  it('reports a rejected incoming-data handler as a local stream error', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const errors: Error[] = [];
    const violations: string[] = [];
    const rejection = Promise.reject(new Error('async application handler failed'));
    void rejection.catch(() => {});
    topo.onIncomingDataStream = () => rejection;
    topo.onStreamError = (error) => errors.push(error);
    topo.onControlStreamViolation = (reason) => violations.push(reason);

    transport.openIncomingUni().push(setupBytes());
    await topo.establish(transport);
    const data = transport.openIncomingUni();
    data.push(new Uint8Array([0x10, 0x01]));
    await flush();

    expect(errors.map((error) => error.message)).toEqual(['async application handler failed']);
    expect(violations).toEqual([]);
    expect(data.readCancelled).toBe(true);
    expect(client.state).toBe(SessionState.ESTABLISHED);
  });

  it('holds early Object streams until both control-stream SETUP messages complete', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const realCreate = transport.createUnidirectionalStream.bind(transport);
    let releaseLocalSetup!: () => void;
    const localSetupGate = new Promise<void>((resolve) => { releaseLocalSetup = resolve; });
    (transport as unknown as {
      createUnidirectionalStream: () => Promise<WritableStream<Uint8Array>>;
    }).createUnidirectionalStream = async () => {
      await localSetupGate;
      return realCreate();
    };
    const routed: Uint8Array[] = [];
    topo.onIncomingDataStream = (stream) => { routed.push(stream.prefix); };

    transport.openIncomingUni().push(new Uint8Array([0x10, 0x01]));
    transport.openIncomingUni().push(setupBytes());
    const establishing = topo.establish(transport);
    await flush();
    await flush();

    expect(client.state).toBe(SessionState.ESTABLISHED);
    expect(routed).toEqual([]);

    releaseLocalSetup();
    await establishing;
    expect(routed).toEqual([new Uint8Array([0x10, 0x01])]);
  });

  it('executes an invalid peer SETUP close action instead of accepting the session', async () => {
    const client = new Session(EndpointRole.CLIENT, 18, { webtransport: true });
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const invalidSetup = codec18.encode({
      type: 'SETUP',
      setupOptions: new Map([[BigInt(SetupOption18.PATH), [new TextEncoder().encode('/forbidden')]]]),
    } as Setup);
    transport.openIncomingUni().push(invalidSetup);

    await expect(topo.establish(transport)).rejects.toThrow(/PATH MUST NOT/i);

    expect(client.state).toBe(SessionState.CLOSED);
    expect(transport.closeInfo?.closeCode).toBe(Number(SessionErrorCode.INVALID_PATH));
  });

  it('invalidates a delayed local control stream after peer SETUP rejection', async () => {
    const client = new Session(EndpointRole.CLIENT, 18, { webtransport: true });
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const realCreate = transport.createUnidirectionalStream.bind(transport);
    let releaseLocalSetup!: () => void;
    const localSetupGate = new Promise<void>((resolve) => { releaseLocalSetup = resolve; });
    transport.createUnidirectionalStream = async () => {
      await localSetupGate;
      return realCreate();
    };
    const invalidSetup = codec18.encode({
      type: 'SETUP',
      setupOptions: new Map([[BigInt(SetupOption18.PATH), [new TextEncoder().encode('/forbidden')]]]),
    } as Setup);
    transport.openIncomingUni().push(invalidSetup);

    await expect(topo.establish(transport)).rejects.toThrow(/PATH MUST NOT/i);
    releaseLocalSetup();
    await flush();

    expect(transport.uniOut).toHaveLength(1);
    expect(transport.uniOut[0]!.written).toEqual([]);
    expect(transport.uniOut[0]!.writeAborted).toBe(true);
    await expect(topo.sendControl({ type: 'GOAWAY', newSessionUri: '' } as never))
      .rejects.toThrow(/not established/i);
  });

  it('retires an in-flight local SETUP writer when peer SETUP is rejected', async () => {
    const client = new Session(EndpointRole.CLIENT, 18, { webtransport: true });
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    let markWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const writes: Uint8Array[] = [];
    let aborts = 0;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        writes.push(chunk.slice());
        markWriteStarted();
        return writeGate;
      },
      abort() { aborts++; },
    });
    transport.createUnidirectionalStream = async () => writable;
    const control = transport.openIncomingUni();
    const establishing = topo.establish(transport);
    await writeStarted;

    const invalidSetup = codec18.encode({
      type: 'SETUP',
      setupOptions: new Map([[BigInt(SetupOption18.PATH), [new TextEncoder().encode('/forbidden')]]]),
    } as Setup);
    control.push(invalidSetup);
    await expect(establishing).rejects.toThrow(/PATH MUST NOT/i);

    const lateSend = topo.sendControl({ type: 'GOAWAY', newSessionUri: '' } as never);
    releaseWrite();
    await expect(lateSend).rejects.toThrow();
    await flush();

    expect(writes).toHaveLength(1);
    expect(aborts).toBe(1);
  });

  it('does not report a local SETUP-stream failure as a peer violation', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const failure = new Error('local control stream failed');
    const violations: string[] = [];
    let rejectLocalSetup!: (reason: Error) => void;
    const localSetup = new Promise<WritableStream<Uint8Array>>((_, reject) => {
      rejectLocalSetup = reject;
    });
    topo.onControlStreamViolation = (reason) => violations.push(reason);
    transport.createUnidirectionalStream = () => localSetup;
    transport.openIncomingUni().push(setupBytes());

    const establishing = topo.establish(transport);
    await flush();
    await flush();
    expect(client.state).toBe(SessionState.ESTABLISHED);

    rejectLocalSetup(failure);
    await expect(establishing).rejects.toBe(failure);
    await flush();

    expect(violations).toEqual([]);
    expect(transport.closeInfo?.closeCode).toBe(Number(SessionErrorCode.INTERNAL_ERROR));
  });

  it('shutdown cancels a stream whose type classification is still pending', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    const routed: Uint8Array[] = [];
    topo.onIncomingDataStream = (stream) => { routed.push(stream.prefix); };
    transport.openIncomingUni().push(setupBytes());
    await topo.establish(transport);

    const pending = transport.openIncomingUni();
    await flush();
    topo.shutdown();
    await flush();

    expect(routed).toEqual([]);
    expect(pending.readCancelled).toBe(true);
  });

  it('rejects a control message where a unidirectional stream type is required', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const transport = new TransportSim();
    transport.pushIncomingUni(subBytes());
    await expect(topo.establish(transport)).rejects.toThrow(/unknown.*stream type/i);
  });
});

describe('UniPairTopology — request streams (SUBSCRIBE)', () => {
  it('openRequest derives requestId from the message and resolves after the SUBSCRIBE is sent', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {}); // resolves BEFORE any response

    expect(handle.requestId).toBe(a.requestId); // single source of truth
    expect(transport.bidi.length).toBe(1);
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x03); // SUBSCRIBE written
    expect(transport.bidi[0]!.writeClosed).toBe(false); // request stream kept open
  });

  it('response resolves with the stamped SUBSCRIBE_OK; the caller drives session handling', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n)).closeReadable();

    const response = await handle.response;
    expect(response.type).toBe('SUBSCRIBE_OK');
    // The topology does NOT swallow the response — the caller routes it.
    session.handleControlMessage(response, { requestId: handle.requestId });
    expect(session.getSubscription(a.requestId)?.state).toBe(SubscriptionState.ESTABLISHED);
    expect(session.getSubscription(a.requestId)?.trackAlias).toBe(10n);
  });

  it('two concurrent SUBSCRIBEs open two streams; reverse-order responses resolve the right pending request', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1')); // requestId 0
    const b = session.subscribe(ns('b'), nm('2')); // requestId 2
    const hA = await topo.openRequest(transport, reqMessage(a), () => {});
    const hB = await topo.openRequest(transport, reqMessage(b), () => {});
    expect(transport.bidi.length).toBe(2);

    // Respond in REVERSE order: B first, then A.
    transport.bidi[1]!.push(okBytes(20n)).closeReadable();
    transport.bidi[0]!.push(okBytes(10n)).closeReadable();
    const [rA, rB] = await Promise.all([hA.response, hB.response]);
    session.handleControlMessage(rA, { requestId: hA.requestId });
    session.handleControlMessage(rB, { requestId: hB.requestId });

    expect(session.getSubscription(a.requestId)?.trackAlias).toBe(10n);
    expect(session.getSubscription(b.requestId)?.trackAlias).toBe(20n);
  });

  it('handles a response fragmented across reads', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});

    const ok = okBytes(7n);
    transport.bidi[0]!.push(ok.subarray(0, 1)); // first byte only
    await flush();
    transport.bidi[0]!.push(ok.subarray(1)).closeReadable(); // remainder
    const response = await handle.response;

    session.handleControlMessage(response, { requestId: handle.requestId });
    expect(session.getSubscription(a.requestId)?.trackAlias).toBe(7n);
  });

  it('REQUEST_ERROR resolves its own response; routed to the session it fails only that request', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1'));
    const b = session.subscribe(ns('b'), nm('2'));
    const hA = await topo.openRequest(transport, reqMessage(a), () => {});
    const hB = await topo.openRequest(transport, reqMessage(b), () => {});

    transport.bidi[0]!.push(errBytes()).closeReadable(); // A errors
    transport.bidi[1]!.push(okBytes(20n)).closeReadable(); // B ok
    const [rA, rB] = await Promise.all([hA.response, hB.response]);
    expect(rA.type).toBe('REQUEST_ERROR');
    expect(rB.type).toBe('SUBSCRIBE_OK');
    session.handleControlMessage(rA, { requestId: hA.requestId });
    session.handleControlMessage(rB, { requestId: hB.requestId });

    expect(session.getSubscription(a.requestId)?.state).not.toBe(SubscriptionState.ESTABLISHED);
    expect(session.getSubscription(b.requestId)?.state).toBe(SubscriptionState.ESTABLISHED);
  });

  it('enforces SUBSCRIBE_OK / REQUEST_ERROR as the SUBSCRIBE response', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const a = session.subscribe(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(subBytes()).closeReadable(); // wrong: SUBSCRIBE, not a response
    await expect(handle.response).rejects.toThrow(/expected SUBSCRIBE_OK/i);
  });

  it('rejects a REQUEST_OK as the response to SUBSCRIBE', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const a = session.subscribe(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(reqOkBytes()).closeReadable(); // REQUEST_OK is not valid for SUBSCRIBE
    await expect(handle.response).rejects.toThrow(/expected SUBSCRIBE_OK/i);
  });

  it('rejects a SUBSCRIBE_OK as the response to REQUEST_UPDATE', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const a = session.subscribe(ns('a'), nm('1'));
    const sh = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n)); // resolve the SUBSCRIBE (keep stream open)
    session.handleControlMessage(await sh.response, { requestId: a.requestId }); // establish
    const uh = await topo.sendUpdate(a.requestId, updateMessage(session, a.requestId), () => {});
    transport.bidi[0]!.push(okBytes(20n)).closeReadable(); // SUBSCRIBE_OK is wrong for an update
    await expect(uh.response).rejects.toThrow(/expected REQUEST_OK/i);
  });

  it('overlapping updates: two REQUEST_UPDATEs queued, two REQUEST_OKs resolve them in order', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const a = session.subscribe(ns('a'), nm('1'));
    const sh = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n));
    session.handleControlMessage(await sh.response, { requestId: a.requestId }); // establish

    const u1 = await topo.sendUpdate(a.requestId, updateMessage(session, a.requestId), () => {}); // id 2
    const u2 = await topo.sendUpdate(a.requestId, updateMessage(session, a.requestId), () => {}); // id 4
    transport.bidi[0]!.push(reqOkBytes());
    transport.bidi[0]!.push(reqOkBytes()).closeReadable();
    await Promise.all([u1.response, u2.response]); // both REQUEST_OK, resolved FIFO
    expect(u1.requestId).toBe(2n);
    expect(u2.requestId).toBe(4n);
  });

  it('openRequest write failure reclaims the context — no leaked request stream (rollback)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const a = session.subscribe(ns('a'), nm('1'));
    // A transport whose bidi stream rejects the FIRST write (the SUBSCRIBE send).
    const failing = {
      createBidirectionalStream: async () => { const s = new SimStream(); s.failWrites = true; return s; },
    } as unknown as WebTransportLike;

    await expect(topo.openRequest(failing, reqMessage(a), () => {})).rejects.toThrow(/write/i);
    // The context + its FIFO response slot were registered BEFORE the write; on
    // failure the topology must reclaim them, else a REQUEST_UPDATE or a stray
    // response could correlate to a request the peer never received.
    expect(topo.hasRequestStream(a.requestId)).toBe(false);
  });

  it('a write failure on sendUpdate terminates the request stream + fires onRequestClosed (§11.4.1)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const closed: bigint[] = [];
    topo.onRequestClosed = (rid) => { closed.push(rid); };
    const a = session.subscribe(ns('a'), nm('1'));
    const sh = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n));
    session.handleControlMessage(await sh.response, { requestId: a.requestId }); // establish
    await flush();

    // The REQUEST_UPDATE write fails: the bidi request stream is dead, so the
    // UNDERLYING request is terminated — the context is reclaimed (a later update
    // cannot target a dead writer) and the owner is notified for session cleanup.
    transport.bidi[0]!.failWrites = true;
    await expect(topo.sendUpdate(a.requestId, updateMessage(session, a.requestId), () => {})).rejects.toThrow(/write/i);
    expect(topo.hasRequestStream(a.requestId)).toBe(false);
    expect(closed).toContain(a.requestId);
  });

  it('a stale unsolicited response is surfaced via onStreamError and reclaims the stream', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const errors: Error[] = [];
    topo.onStreamError = (e) => errors.push(e);
    const a = session.subscribe(ns('a'), nm('1'));
    const sh = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n));
    session.handleControlMessage(await sh.response, { requestId: a.requestId }); // establish
    await flush();

    // Peer sends an EXTRA response with no pending request → unsolicited → stream fails.
    transport.bidi[0]!.push(reqOkBytes());
    await flush();

    // The failure is surfaced immediately, and the failed stream is reclaimed (no leak),
    // so a later update finds no open stream — it never picks up the stale response.
    expect(errors.some((e) => /unsolicited/i.test(e.message))).toBe(true);
    expect(topo.hasRequestStream(a.requestId)).toBe(false);
    await expect(topo.sendUpdate(a.requestId, updateMessage(session, a.requestId), () => {})).rejects.toThrow(/no open request stream/i);
  });

  it('rejects a request type that cannot open a stream (e.g. REQUEST_UPDATE)', async () => {
    const topo = createUniPairTopology(established());
    // REQUEST_UPDATE rides an EXISTING stream (sendUpdate), not a new one.
    const update = { type: 'REQUEST_UPDATE', requestId: 0n } as unknown as ControlMessage;
    await expect(topo.openRequest(new TransportSim(), update, () => {})).rejects.toThrow(/SUBSCRIBE\/FETCH/i);
  });
});

describe('UniPairTopology — request streams (FETCH)', () => {
  it('FETCH opens its own bidi stream and resolves on the stamped FETCH_OK', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const f = session.fetch(ns('a'), nm('1'), fetchRange);
    const handle = await topo.openRequest(transport, reqMessage(f), () => {});
    expect(handle.requestId).toBe(f.requestId);
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x16); // FETCH written

    transport.bidi[0]!.push(fetchOkBytes()).closeReadable();
    const response = await handle.response;
    expect(response.type).toBe('FETCH_OK');
    // Response omits the Request ID on the wire (caller stamps from stream ctx).
    expect((response as { requestId?: bigint }).requestId).toBeUndefined();
  });

  it('rejects a SUBSCRIBE_OK as the response to a FETCH', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const errors: Error[] = [];
    topo.onStreamError = (e) => errors.push(e);

    const f = session.fetch(ns('a'), nm('1'), fetchRange);
    const handle = await topo.openRequest(transport, reqMessage(f), () => {});
    transport.bidi[0]!.push(okBytes(1n)).closeReadable();

    await expect(handle.response).rejects.toThrow(/FETCH_OK\/REQUEST_ERROR/i);
    await flush();
    expect(errors.some((e) => /FETCH_OK\/REQUEST_ERROR/i.test(e.message))).toBe(true);
  });
});

describe('UniPairTopology — request streams (TRACK_STATUS, §10.14)', () => {
  it('opens its own stream, FINs our writable (one-shot), and resolves on REQUEST_OK', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const t = session.trackStatus(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(t), () => {});
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x0d); // TRACK_STATUS written
    expect(transport.bidi[0]!.writeClosed).toBe(true); // one-shot → writable FIN

    transport.bidi[0]!.push(reqOkBytes()).closeReadable();
    const response = await handle.response;
    expect(response.type).toBe('REQUEST_OK');
    expect((response as { requestId?: bigint }).requestId).toBeUndefined();
  });

  it('rejects a SUBSCRIBE_OK as the response to TRACK_STATUS', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const t = session.trackStatus(ns('a'), nm('1'));
    const handle = await topo.openRequest(transport, reqMessage(t), () => {});
    transport.bidi[0]!.push(okBytes(1n)).closeReadable();

    await expect(handle.response).rejects.toThrow(/REQUEST_OK\/REQUEST_ERROR/i);
  });
});

describe('UniPairTopology — request streams (PUBLISH_NAMESPACE, §10.15)', () => {
  it('opens its own stream and does NOT FIN our writable (not one-shot — §10.9/§3.3.2)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const p = session.publishNamespace(ns('a'));
    const handle = await topo.openRequest(transport, reqMessage(p), () => {});
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x06); // PUBLISH_NAMESPACE
    expect(transport.bidi[0]!.writeClosed).toBe(false); // NOT one-shot → writable stays open

    transport.bidi[0]!.push(reqOkBytes());
    const response = await handle.response;
    expect(response.type).toBe('REQUEST_OK');
  });

  it('leaves the request stream context OPEN after REQUEST_OK (for REQUEST_UPDATE / withdrawal)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const p = session.publishNamespace(ns('a'));
    const handle = await topo.openRequest(transport, reqMessage(p), () => {});
    transport.bidi[0]!.push(reqOkBytes());
    await handle.response;
    await flush();

    expect(topo.hasRequestStream(handle.requestId)).toBe(true); // still available
  });

  it('withdrawal cancels the request stream (RESET_STREAM + STOP_SENDING) and drops the context', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const p = session.publishNamespace(ns('a'));
    const handle = await topo.openRequest(transport, reqMessage(p), () => {});
    transport.bidi[0]!.push(reqOkBytes());
    await handle.response;

    await topo.cancelRequest(handle.requestId);
    expect(transport.bidi[0]!.readCancelled).toBe(true);  // STOP_SENDING
    expect(transport.bidi[0]!.writeAborted).toBe(true);   // RESET_STREAM
    expect(topo.hasRequestStream(handle.requestId)).toBe(false);
  });
});

describe('UniPairTopology — cancelRequest (§3.3.2)', () => {
  it('cancels the readable, aborts the writable, drops the context, and does not fire onStreamError', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const errors: Error[] = [];
    topo.onStreamError = (e) => errors.push(e);

    const f = session.fetch(ns('a'), nm('1'), fetchRange);
    const handle = await topo.openRequest(transport, reqMessage(f), () => {});
    void handle.response.catch(() => {}); // the owner (adapter) always handles this
    expect(topo.hasRequestStream(handle.requestId)).toBe(true);

    await topo.cancelRequest(handle.requestId);

    expect(transport.bidi[0]!.readCancelled).toBe(true);  // STOP_SENDING
    expect(transport.bidi[0]!.writeAborted).toBe(true);   // RESET_STREAM
    expect(topo.hasRequestStream(handle.requestId)).toBe(false);
    await flush();
    expect(errors).toEqual([]); // a local cancel is not a stream failure
  });

  it('rejects a pending response with RequestCancelledError', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();

    const f = session.fetch(ns('a'), nm('1'), fetchRange);
    const handle = await topo.openRequest(transport, reqMessage(f), () => {});
    const rejection = expect(handle.response).rejects.toThrow(/cancelled/i);
    await topo.cancelRequest(handle.requestId);
    await rejection;
  });

  it('cancelRequest for an unknown request is a no-op', async () => {
    const topo = createUniPairTopology(established());
    await expect(topo.cancelRequest(999n)).resolves.toBeUndefined();
  });
});

describe('UniPairTopology — continuing request stream (SUBSCRIBE_NAMESPACE, §10.18)', () => {
  type Seen = { kind: 'first' | 'continuation'; type: string };
  function open(session = established()) {
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const seen: Seen[] = [];
    const sn = session.subscribeNamespace([new Uint8Array([1])]);
    const p = topo.openContinuingRequest(transport, nsRequestMessage(sn), (_rid, msg: DecodedControlMessage, kind) => {
      seen.push({ kind, type: msg.type });
    });
    return { topo, transport, seen, p, requestId: sn.requestId };
  }

  it('openContinuingRequest initial-write failure reclaims the context (transactional)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const sn = session.subscribeNamespace([new Uint8Array([1])]);
    // A transport whose bidi stream rejects the SUBSCRIBE_NAMESPACE write.
    const failing = {
      createBidirectionalStream: async () => { const s = new SimStream(); s.failWrites = true; return s; },
    } as unknown as WebTransportLike;
    await expect(topo.openContinuingRequest(failing, nsRequestMessage(sn), () => {})).rejects.toThrow(/write/i);
    // The context was inserted BEFORE the write; on failure it must be reclaimed so
    // hasContinuingRequest is false (no leaked continuing stream).
    expect(topo.hasContinuingRequest(sn.requestId)).toBe(false);
  });

  it('dispatches the first REQUEST_OK then follow-up NAMESPACE/NAMESPACE_DONE in order', async () => {
    const { topo, transport, seen, p, requestId } = open();
    const handle = await p;
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x50); // SUBSCRIBE_NAMESPACE
    expect(topo.hasContinuingRequest(requestId)).toBe(true);

    transport.bidi[0]!.push(reqOkBytes());
    transport.bidi[0]!.push(nsBytes('s1'));
    transport.bidi[0]!.push(nsDoneBytes('s1')).closeReadable();
    await handle.closed;

    expect(seen).toEqual([
      { kind: 'first', type: 'REQUEST_OK' },
      { kind: 'continuation', type: 'NAMESPACE' },
      { kind: 'continuation', type: 'NAMESPACE_DONE' },
    ]);
    // Cleaned up after FIN (cleanup is chained on `closed`).
    await flush();
    expect(topo.hasContinuingRequest(requestId)).toBe(false);
  });

  it('a NAMESPACE before the first REQUEST_OK is a PROTOCOL_VIOLATION', async () => {
    const { transport, p } = open();
    const handle = await p;
    transport.bidi[0]!.push(nsBytes('s1')).closeReadable();
    await expect(handle.closed).rejects.toThrow(/first response must be REQUEST_OK/i);
  });

  it('an unsolicited REQUEST_OK after the first response (no pending update) fails the stream', async () => {
    const { transport, p } = open();
    const handle = await p;
    transport.bidi[0]!.push(reqOkBytes());
    transport.bidi[0]!.push(reqOkBytes()).closeReadable();
    await expect(handle.closed).rejects.toThrow(/unsolicited REQUEST_OK/i);
  });

  it('a REQUEST_ERROR first response is terminal: the continuing stream fully closes both directions', async () => {
    const { transport, p } = open();
    const handle = await p;
    transport.bidi[0]!.push(errBytes());
    await flush();
    // §10.9.1: REQUEST_ERROR is terminal — we FIN our writable AND STOP_SENDING
    // the readable (so any trailing peer bytes are discarded, never processed as
    // an after-error violation), and `closed` resolves cleanly (no half-open).
    await expect(handle.closed).resolves.toBeUndefined();
    expect(transport.bidi[0]!.writeClosed).toBe(true);   // our writable FINned
    expect(transport.bidi[0]!.readCancelled).toBe(true); // readable STOP_SENDINGed
  });

  it('closeContinuingRequest FINs our writable and drops the context', async () => {
    const { topo, transport, p, requestId } = open();
    await p;
    await topo.closeContinuingRequest(requestId);
    expect(transport.bidi[0]!.writeClosed).toBe(true);
    expect(topo.hasContinuingRequest(requestId)).toBe(false);
  });

  it('a §10.9.2 prefix REQUEST_UPDATE response is matched (not misrouted as a continuation)', async () => {
    const { topo, transport, seen, p, requestId } = open();
    const handle = await p;
    transport.bidi[0]!.push(reqOkBytes()); // first response → ACTIVE
    await flush();
    expect(seen).toEqual([{ kind: 'first', type: 'REQUEST_OK' }]);

    // Send a prefix update on the SAME continuing stream; its REQUEST_OK correlates
    // to the update, FIFO — it must NOT be dispatched as a NAMESPACE continuation.
    const updateMsg = {
      type: 'REQUEST_UPDATE', requestId: 2n, existingRequestId: 0n,
      parameters: new Map([[0x34n, [[nm('a'), nm('b')]]]]),
    } as unknown as ControlMessage;
    const respP = topo.sendUpdateOnContinuing(requestId, updateMsg, () => {});
    await flush();
    transport.bidi[0]!.push(reqOkBytes()); // the update's REQUEST_OK
    const resp = await respP;
    expect(resp.type).toBe('REQUEST_OK');
    // Continuation messages still flow afterward, and the update response was NOT
    // recorded as a continuation.
    transport.bidi[0]!.push(nsBytes('s1')).closeReadable();
    await handle.closed;
    expect(seen).toEqual([
      { kind: 'first', type: 'REQUEST_OK' },
      { kind: 'continuation', type: 'NAMESPACE' },
    ]);
  });

  it('sendUpdateOnContinuing rejects a non-REQUEST_UPDATE message', async () => {
    const { topo, transport, p, requestId } = open();
    await p;
    transport.bidi[0]!.push(reqOkBytes());
    await flush();
    const notUpdate = { type: 'REQUEST_OK', requestId: 0n, parameters: new Map() } as ControlMessage;
    await expect(topo.sendUpdateOnContinuing(requestId, notUpdate, () => {})).rejects.toThrow(/expects REQUEST_UPDATE/i);
  });

  it('a write failure on sendUpdateOnContinuing terminates the continuing request (§11.4.1)', async () => {
    const { topo, transport, p, requestId } = open();
    const handle = await p;
    transport.bidi[0]!.push(reqOkBytes()); // first response
    await flush();

    transport.bidi[0]!.failWrites = true;
    const updateMsg = {
      type: 'REQUEST_UPDATE', requestId: 2n, existingRequestId: 0n,
      parameters: new Map([[0x34n, [[nm('a')]]]]),
    } as unknown as ControlMessage;
    await expect(topo.sendUpdateOnContinuing(requestId, updateMsg, () => {})).rejects.toThrow();

    // §11.4.1: the update write failed → the continuing bidi request stream is dead.
    // The failed update's deferred was removed (no mis-correlation) AND the context
    // is reclaimed + torn down, so a later update cannot target a dead writer.
    expect(topo.hasContinuingRequest(requestId)).toBe(false);
    await handle.closed; // resolves cleanly (torn down) rather than hanging
  });
});

describe('UniPairTopology — continuing request stream (SUBSCRIBE_TRACKS, §10.19)', () => {
  const pubBlockedBytes = (suffix: string, name: string): Uint8Array =>
    codec18.encode({ type: 'PUBLISH_BLOCKED', trackNamespaceSuffix: [new TextEncoder().encode(suffix)], trackName: new TextEncoder().encode(name) } as never);

  function open(session = established()) {
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const seen: { kind: string; type: string }[] = [];
    const st = session.subscribeTracks([new Uint8Array([1])]);
    const p = topo.openContinuingRequest(transport, reqMessage(st), (_rid, msg: DecodedControlMessage, kind) => {
      seen.push({ kind, type: msg.type });
    });
    return { topo, transport, seen, p };
  }

  it('dispatches REQUEST_OK then PUBLISH_BLOCKED (its only allowed continuation)', async () => {
    const { transport, seen, p } = open();
    const handle = await p;
    expect(transport.bidi[0]!.writtenBytes()[0]).toBe(0x51); // SUBSCRIBE_TRACKS

    transport.bidi[0]!.push(reqOkBytes());
    transport.bidi[0]!.push(pubBlockedBytes('s1', 'vid')).closeReadable();
    await handle.closed;

    expect(seen).toEqual([
      { kind: 'first', type: 'REQUEST_OK' },
      { kind: 'continuation', type: 'PUBLISH_BLOCKED' },
    ]);
  });

  it('a NAMESPACE after REQUEST_OK on a SUBSCRIBE_TRACKS stream is a PROTOCOL_VIOLATION', async () => {
    const { transport, p } = open();
    const handle = await p;
    transport.bidi[0]!.push(reqOkBytes());
    transport.bidi[0]!.push(nsBytes('s1')).closeReadable(); // NAMESPACE not allowed for tracks
    await expect(handle.closed).rejects.toThrow(/expected PUBLISH_BLOCKED/i);
  });
});

describe('UniPairTopology — peer REQUEST_UPDATE on an outbound PUBLISH stream (§10.9)', () => {
  it('routes a peer REQUEST_UPDATE (after REQUEST_OK) to onPeerRequestUpdate, NOT the FIFO response queue', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const seen: Array<{ id: bigint; type: string }> = [];
    const errors: Error[] = [];
    topo.onStreamError = (e) => errors.push(e);
    topo.onPeerRequestUpdate = (id, m) => { seen.push({ id, type: m.type }); };

    const handle = await topo.openRequest(transport, reqMessage(session.publish(ns('a'), nm('1'), 5n)), () => {});
    transport.bidi[0]!.push(reqOkBytes()); // initial PUBLISH response (PUBLISH_OK shorthand)
    await handle.response;

    transport.bidi[0]!.push(reqUpdateBytes(1n)); // peer REQUEST_UPDATE on the same stream
    await flush();

    expect(seen).toEqual([{ id: handle.requestId, type: 'REQUEST_UPDATE' }]);
    expect(errors).toEqual([]); // not mis-matched as an unsolicited response
  });

  it('a peer REQUEST_UPDATE BEFORE the initial response is a protocol violation', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const errors: Error[] = [];
    let routed = 0;
    topo.onStreamError = (e) => errors.push(e);
    topo.onPeerRequestUpdate = () => { routed++; };

    const handle = await topo.openRequest(transport, reqMessage(session.publish(ns('a'), nm('1'), 5n)), () => {});
    void handle.response.catch(() => {});
    transport.bidi[0]!.push(reqUpdateBytes(1n)); // before any REQUEST_OK / REQUEST_ERROR
    await flush();

    expect(routed).toBe(0);
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toMatch(/before the initial PUBLISH response/i);
  });

  it('a peer REQUEST_UPDATE on a non-PUBLISH (SUBSCRIBE) outbound stream is rejected, not routed', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const errors: Error[] = [];
    let routed = 0;
    topo.onStreamError = (e) => errors.push(e);
    topo.onPeerRequestUpdate = () => { routed++; };

    const handle = await topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {});
    void handle.response.catch(() => {});
    transport.bidi[0]!.push(okBytes(7n)); // SUBSCRIBE_OK (initial response)
    await handle.response;
    transport.bidi[0]!.push(reqUpdateBytes(1n)); // peer REQUEST_UPDATE on a SUBSCRIBE stream
    await flush();

    expect(routed).toBe(0);
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toMatch(/not accepted on a SUBSCRIBE/i);
  });
});

describe('UniPairTopology — outbound request-stream cleanup (lifecycle)', () => {
  it('a clean FIN of an open request stream reclaims the context (no leak)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const a = session.subscribe(ns('a'), nm('1'));
    const sh = await topo.openRequest(transport, reqMessage(a), () => {});
    transport.bidi[0]!.push(okBytes(10n));
    await sh.response;
    expect(topo.hasRequestStream(a.requestId)).toBe(true);

    transport.bidi[0]!.closeReadable(); // peer FINs the request stream
    await flush();
    expect(topo.hasRequestStream(a.requestId)).toBe(false); // context reclaimed
  });

  it('a PEER close of a persistent PUBLISH stream fires onRequestClosed', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const closed: bigint[] = [];
    topo.onRequestClosed = (rid) => { closed.push(rid); };

    const p = session.publish(ns('a'), nm('1'), 5n);
    const handle = await topo.openRequest(transport, reqMessage(p), () => {});
    transport.bidi[0]!.push(reqOkBytes()); // accept
    await handle.response;

    transport.bidi[0]!.closeReadable(); // peer ends the PUBLISH stream
    await flush();
    expect(closed).toEqual([handle.requestId]);
    expect(topo.hasRequestStream(handle.requestId)).toBe(false);
  });

  it('a LOCAL finishRequest does NOT fire onRequestClosed (owner-driven, not peer)', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    const closed: bigint[] = [];
    topo.onRequestClosed = (rid) => { closed.push(rid); };

    const p = session.publish(ns('a'), nm('1'), 5n);
    const handle = await topo.openRequest(transport, reqMessage(p), () => {});
    transport.bidi[0]!.push(reqOkBytes());
    await handle.response;

    await topo.finishRequest(handle.requestId); // local PUBLISH_DONE-style finish
    await flush();
    expect(closed).toEqual([]); // owner-driven close → not surfaced as a peer close
    expect(topo.hasRequestStream(handle.requestId)).toBe(false);
  });
});

describe('UniPairTopology — draft-18 GOAWAY (§10.4)', () => {
  const goawayBytes = (uri = 'https://r.example'): Uint8Array =>
    codec18.encode({ type: 'GOAWAY', newSessionUri: uri, timeout: 0n, requestId: 0n } as ControlMessage);

  it('delivers a post-SETUP GOAWAY via onControlMessage on a control stream that STAYS OPEN; no violation; establish() does not block', async () => {
    const client = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(client);
    const received: DecodedControlMessage[] = [];
    const violations: string[] = [];
    topo.onControlMessage = (m) => { received.push(m); };
    topo.onControlStreamViolation = (r) => { violations.push(r); };
    const transport = new TransportSim();
    // Control stream stays OPEN (openIncomingUni does not auto-FIN): SETUP first,
    // then a later GOAWAY — the §3.3 "must stay open" lifetime is honoured.
    const ctrl = transport.openIncomingUni();
    ctrl.push(setupBytes());
    await topo.establish(transport); // resolves once SETUP is processed
    ctrl.push(goawayBytes());        // later GOAWAY on the still-open stream
    await flush();

    expect(client.state).toBe(SessionState.ESTABLISHED);
    const g = received.find((m) => m.type === 'GOAWAY') as Goaway | undefined;
    expect(g?.newSessionUri).toBe('https://r.example');
    expect(violations).toEqual([]); // no FIN → no lifecycle violation
  });

  it('a control-stream FIN after SETUP is a violation (§3.3 — control stream must stay open)', async () => {
    const topo = createUniPairTopology(new Session(EndpointRole.CLIENT, 18));
    const violations: string[] = [];
    topo.onControlStreamViolation = (r) => { violations.push(r); };
    const transport = new TransportSim();
    transport.pushIncomingUni(setupBytes()); // SETUP then FIN
    await topo.establish(transport);
    await flush();
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/FIN|closed.*during the session/i);
  });

  it('a post-SETUP non-GOAWAY message (SUBSCRIBE) is a violation and is NOT routed to onControlMessage', async () => {
    const topo = createUniPairTopology(new Session(EndpointRole.CLIENT, 18));
    const received: DecodedControlMessage[] = [];
    const violations: string[] = [];
    topo.onControlMessage = (m) => { received.push(m); };
    topo.onControlStreamViolation = (r) => { violations.push(r); };
    const transport = new TransportSim();
    const ctrl = transport.openIncomingUni();
    ctrl.push(setupBytes());
    await topo.establish(transport);
    ctrl.push(subBytes()); // a SUBSCRIBE on the control stream after SETUP
    await flush();
    expect(received).toEqual([]);            // never handed to the owner
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/SUBSCRIBE.*§3\.3.*§10 Table 5/i);
  });

  it('malformed post-SETUP control bytes are a violation (decode failure)', async () => {
    const topo = createUniPairTopology(new Session(EndpointRole.CLIENT, 18));
    const violations: string[] = [];
    topo.onControlStreamViolation = (r) => { violations.push(r); };
    const transport = new TransportSim();
    const ctrl = transport.openIncomingUni();
    ctrl.push(setupBytes());
    await topo.establish(transport);
    // An unknown control type 0x7F with a 1-byte payload: decodes to "not implemented".
    ctrl.push(new Uint8Array([0x7f, 0x00, 0x01, 0xaa]));
    await flush();
    expect(violations).toHaveLength(1);
  });

  it('a GOAWAY on a REQUEST stream rejects that request with a typed RequestGoawayError (carrying request id + GOAWAY), not FIFO-matched, no onStreamError', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    let streamError: Error | undefined;
    topo.onStreamError = (e) => { streamError = e; };

    const a = session.subscribe(ns('live'), nm('vid'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});
    // Request-stream GOAWAY form (no Request ID). It must NOT be matched as the
    // SUBSCRIBE's response — it is a per-request MIGRATION signal: the request fails
    // with a typed RequestGoawayError and the stream is torn down GRACEFULLY (no
    // onStreamError, which is reserved for genuine stream failures).
    transport.bidi[0]!.push(codec18.encode({ type: 'GOAWAY', newSessionUri: '', timeout: 0n } as ControlMessage));
    await flush();

    const reason = await handle.response.then(
      () => { throw new Error('expected rejection'); },
      (e) => e as unknown,
    );
    expect(reason).toBeInstanceOf(RequestGoawayError);
    expect((reason as RequestGoawayError).requestId).toBe(handle.requestId);
    expect((reason as RequestGoawayError).goaway.type).toBe('GOAWAY');
    // Graceful per-request teardown — NOT surfaced as a stream failure.
    expect(streamError).toBeUndefined();
  });

  it('a GOAWAY AFTER the first response (established stream, empty FIFO queue) still invokes onRequestGoaway, is not FIFO-matched, no onStreamError', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    let streamError: Error | undefined;
    let goaway: RequestGoawayError | undefined;
    topo.onStreamError = (e) => { streamError = e; };
    topo.onRequestGoaway = (e) => { goaway = e; };

    const a = session.subscribe(ns('live'), nm('vid'));
    const handle = await topo.openRequest(transport, reqMessage(a), () => {});
    // First response resolves and DRAINS the FIFO queue; the stream stays open.
    transport.bidi[0]!.push(okBytes(7n));
    const first = await handle.response;
    expect(first.type).toBe('SUBSCRIBE_OK');

    // A later request-stream GOAWAY arrives with NO pending response queued — it must
    // still reach onRequestGoaway (this is the established-stream case).
    transport.bidi[0]!.push(codec18.encode({ type: 'GOAWAY', newSessionUri: '', timeout: 0n } as ControlMessage));
    await flush();

    expect(goaway).toBeInstanceOf(RequestGoawayError);
    expect(goaway!.requestId).toBe(handle.requestId);
    expect(goaway!.goaway.type).toBe('GOAWAY');
    expect(streamError).toBeUndefined();
  });

  it('a GOAWAY on one REQUEST stream leaves an unrelated request stream free to match its own response', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = new TransportSim();
    let streamError: Error | undefined;
    topo.onStreamError = (e) => { streamError = e; };

    const a = session.subscribe(ns('a'), nm('1')); // requestId 0 → bidi[0]
    const b = session.subscribe(ns('b'), nm('2')); // requestId 2 → bidi[1]
    const hA = await topo.openRequest(transport, reqMessage(a), () => {});
    const hB = await topo.openRequest(transport, reqMessage(b), () => {});

    // GOAWAY migrates ONLY request A; request B still resolves normally.
    transport.bidi[0]!.push(codec18.encode({ type: 'GOAWAY', newSessionUri: '', timeout: 0n } as ControlMessage));
    transport.bidi[1]!.push(okBytes(20n)).closeReadable();
    await flush();

    await expect(hA.response).rejects.toBeInstanceOf(RequestGoawayError);
    const rB = await hB.response;
    session.handleControlMessage(rB, { requestId: hB.requestId });
    expect(session.getSubscription(b.requestId)?.trackAlias).toBe(20n);
    expect(streamError).toBeUndefined();
  });
});

describe('UniPairTopology — waiting for bidi stream credit', () => {
  const noCredit = (): Error => new DOMException('Failed to create bidirectional stream.', 'NetworkError');

  it('tells a missing-credit rejection apart from other failures', () => {
    expect(isStreamCreditError(noCredit())).toBe(true);
    expect(isStreamCreditError(new DOMException('no stream available', 'QuotaExceededError'))).toBe(true);
    expect(isStreamCreditError(new DOMException('closed', 'InvalidStateError'))).toBe(false);
    expect(isStreamCreditError(new Error('boom'))).toBe(false);
    expect(isStreamCreditError(undefined)).toBe(false);
  });

  it('a request cancelled while its first open is in flight is torn down unsent', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const a = session.subscribe(ns('a'), nm('1'));
    const stream = new SimStream();
    let deliver!: (s: SimStream) => void;
    const transport = {
      createBidirectionalStream: () => new Promise<SimStream>((resolve) => { deliver = resolve; }),
    } as unknown as WebTransportLike;

    const opening = topo.openRequest(transport, reqMessage(a), () => {});
    await flush();
    await topo.cancelRequest(a.requestId);
    deliver(stream);
    await expect(opening).rejects.toBeInstanceOf(RequestCancelledError);
    await flush();
    expect(stream.written).toEqual([]);
    expect(stream.writeAborted).toBe(true);
    expect(stream.readCancelled).toBe(true);
    expect(topo.hasRequestStream(a.requestId)).toBe(false);
  });

  it('a cancel that comes after the stream arrives but before the request is sent is not lost', async () => {
    // Cancel 0 or 1 microtask turns after the transport gives the stream: in
    // flight, then in the gap before the request's context is registered.
    for (const turns of [0, 1]) {
      const session = established();
      const topo = createUniPairTopology(session);
      const a = session.subscribe(ns('a'), nm('1'));
      const stream = new SimStream();
      let deliver!: (s: SimStream) => void;
      const transport = {
        createBidirectionalStream: () => new Promise<SimStream>((resolve) => { deliver = resolve; }),
      } as unknown as WebTransportLike;

      const opening = topo.openRequest(transport, reqMessage(a), () => {});
      await flush();
      deliver(stream);
      for (let i = 0; i < turns; i++) await Promise.resolve();
      void topo.cancelRequest(a.requestId);
      await expect(opening, `cancel after ${turns} turns`).rejects.toBeInstanceOf(RequestCancelledError);
      await flush();
      expect(stream.written).toEqual([]);
      expect(stream.writeAborted).toBe(true);
      expect(topo.hasRequestStream(a.requestId)).toBe(false);
    }
  });

  it('a cancel stops an open whose attempt never settles, and the next waiter goes on', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const sim = new TransportSim();
    let calls = 0;
    const transport = {
      createBidirectionalStream: () => {
        calls++;
        if (calls === 1) return Promise.reject(noCredit());
        if (calls === 2) return new Promise(() => {}); // the retry hangs
        return Promise.resolve(sim.createBidirectionalStream());
      },
    } as unknown as WebTransportLike;

    const a = session.subscribe(ns('a'), nm('1'));
    const b = session.subscribe(ns('b'), nm('1'));
    const openA = topo.openRequest(transport, reqMessage(a), () => {});
    await vi.waitFor(() => expect(calls).toBe(2));
    const openB = topo.openRequest(transport, reqMessage(b), () => {});
    await flush();
    expect(calls).toBe(2); // B waits behind A

    await topo.cancelRequest(a.requestId);
    await expect(openA).rejects.toBeInstanceOf(RequestCancelledError);
    await expect(openB).resolves.toMatchObject({ requestId: b.requestId });
    expect(sim.bidi).toHaveLength(1);
  });

  /** A topology on an established session whose GOAWAY goes to the session, as the adapter does. */
  async function withControlStream(): Promise<{ session: Session; topo: ReturnType<typeof createUniPairTopology>; ctrl: SimStream }> {
    const session = new Session(EndpointRole.CLIENT, 18);
    const topo = createUniPairTopology(session);
    topo.onControlMessage = (m) => { session.handleControlMessage(m as ControlMessage); };
    const control = new TransportSim();
    const ctrl = control.openIncomingUni();
    ctrl.push(setupBytes());
    await topo.establish(control);
    return { session, topo, ctrl };
  }
  const goaway = (fields: Record<string, unknown>): Uint8Array =>
    codec18.encode({ type: 'GOAWAY', newSessionUri: 'https://r.example', timeout: 0n, ...fields } as ControlMessage);

  it('a GOAWAY stops every open that waits for credit, and no request opens after it', async () => {
    const { session, topo, ctrl } = await withControlStream();
    let attempts = 0;
    const transport = {
      createBidirectionalStream: async () => { attempts++; throw noCredit(); },
    } as unknown as WebTransportLike;

    const a = topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {});
    const b = topo.openRequest(transport, reqMessage(session.subscribe(ns('b'), nm('1'))), () => {});
    const lateMessage = reqMessage(session.subscribe(ns('c'), nm('1'))); // made before the GOAWAY, opened after
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
    ctrl.push(goaway({ requestId: 0n }));
    await expect(a).rejects.toBeInstanceOf(SessionDrainingError);
    await expect(b).rejects.toMatchObject({ name: 'SessionDrainingError', newUri: 'https://r.example' });
    const settled = attempts;
    const late = topo.openRequest(transport, lateMessage, () => {}).catch((err: unknown) => err);
    expect(await late).toBeInstanceOf(SessionDrainingError);
    await new Promise((r) => setTimeout(r, 50));
    expect(attempts).toBe(settled); // nothing tried after the GOAWAY
  });

  it('a GOAWAY the session rejects does not stop waiting opens with its URI', async () => {
    const { session, topo, ctrl } = await withControlStream();
    const transport = {
      createBidirectionalStream: async () => { throw noCredit(); },
    } as unknown as WebTransportLike;
    const opening = topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {})
      .catch((err: unknown) => err);
    await flush();
    ctrl.push(goaway({ requestId: 1n })); // wrong parity for a client: rejected (§10.4)
    await flush();
    expect(session.state).not.toBe(SessionState.DRAINING);
    topo.shutdown();
    const err = await opening;
    expect(err).not.toBeInstanceOf(SessionDrainingError);
    expect(String((err as Error).message)).not.toContain('r.example');
  });

  it('a transport that closes the session inside createBidirectionalStream() fails the request', async () => {
    for (const outcome of ['reject', 'resolve'] as const) {
      const session = established();
      const topo = createUniPairTopology(session);
      const stream = new SimStream();
      const transport = {
        createBidirectionalStream: () => {
          topo.shutdown();
          return outcome === 'reject' ? Promise.reject(noCredit()) : Promise.resolve(stream);
        },
      } as unknown as WebTransportLike;
      const opening = topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {});
      await expect(opening, outcome).rejects.toThrow(/session termination/);
      await flush();
      expect(stream.written).toEqual([]);
    }
  });

  it(`a request that waits ${CREDIT_WAIT_MAX_MS} ms for credit fails and is not sent`, async () => {
    vi.useFakeTimers();
    try {
      const session = established();
      const topo = createUniPairTopology(session);
      const transport = {
        createBidirectionalStream: async () => { throw noCredit(); },
      } as unknown as WebTransportLike;
      const outcome = topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {})
        .then(() => 'sent', (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(CREDIT_WAIT_MAX_MS - 100);
      expect(await Promise.race([outcome, Promise.resolve('waiting')])).toBe('waiting');
      await vi.advanceTimersByTimeAsync(200);
      const err = await outcome;
      expect(err).toBeInstanceOf(StreamCreditUnavailableError);
      expect(err).toMatchObject({ reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it(`request number ${CREDIT_WAITERS_MAX + 1} to wait for credit fails at once`, async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const transport = {
      createBidirectionalStream: async () => { throw noCredit(); },
    } as unknown as WebTransportLike;
    const base = reqMessage(session.subscribe(ns('a'), nm('1')));
    const open = (id: number) => topo.openRequest(transport, { ...base, requestId: BigInt(id) } as ControlMessage, () => {});

    const waiting = Array.from({ length: CREDIT_WAITERS_MAX }, (_, i) => open(i * 2).catch((err: unknown) => err));
    await flush();
    await expect(open(CREDIT_WAITERS_MAX * 2)).rejects.toMatchObject({
      name: 'StreamCreditUnavailableError',
      reason: 'queue-full',
    });
    topo.shutdown();
    for (const err of await Promise.all(waiting)) expect(err).toBeInstanceOf(Error);
  });

  it('a SUBSCRIBE_NAMESPACE waits for credit, and closing it while it waits sends nothing', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    const sim = new TransportSim();
    let credit = 0;
    let attempts = 0;
    const transport = {
      createBidirectionalStream: async () => {
        attempts++;
        if (credit <= 0) throw noCredit();
        credit--;
        return sim.createBidirectionalStream();
      },
    } as unknown as WebTransportLike;

    const first = session.subscribeNamespace([new Uint8Array([1])]);
    const second = session.subscribeNamespace([new Uint8Array([2])]);
    const p1 = topo.openContinuingRequest(transport, nsRequestMessage(first), () => {});
    const p2 = topo.openContinuingRequest(transport, nsRequestMessage(second), () => {});
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));

    await topo.closeContinuingRequest(first.requestId);
    await expect(p1).rejects.toBeInstanceOf(RequestCancelledError);
    credit = 1;
    await expect(p2).resolves.toMatchObject({ requestId: second.requestId });
    expect(sim.bidi).toHaveLength(1);
    expect(sim.bidi[0]!.written.length).toBeGreaterThan(0);
  });

  it('shutdown stops every waiter', async () => {
    const session = established();
    const topo = createUniPairTopology(session);
    let attempts = 0;
    const transport = {
      createBidirectionalStream: async () => { attempts++; throw noCredit(); },
    } as unknown as WebTransportLike;
    const opening = topo.openRequest(transport, reqMessage(session.subscribe(ns('a'), nm('1'))), () => {});
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
    topo.shutdown();
    await expect(opening).rejects.toThrow(/session termination/);
    const settled = attempts;
    await new Promise((r) => setTimeout(r, 150));
    expect(attempts).toBe(settled); // no retry after shutdown
  });
});
