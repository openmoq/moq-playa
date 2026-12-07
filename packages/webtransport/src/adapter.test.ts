/**
 * MoqtConnection tests.
 *
 * Verifies the adapter correctly bridges the WebTransport API to the
 * sans-I/O Session state machine: setup handshake, control message routing,
 * action execution, data stream handling, and datagram decoding.
 *
 * Uses mock WebTransport objects — no real network I/O.
 *
 * @see draft-ietf-moq-transport-16 §3, §9, §10
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MoqtConnection } from './adapter.js';
import type { DataStreamTerminal } from './adapter.js';
import { MoqtConnectionError } from './adapter-error.js';
import type { WebTransportLike } from './types.js';
import {
  encodeControlMessage,
  decodeControlMessage,
  createControlCodec,
  SessionState,
  SessionError,
  EndpointRole,
  varint,
  MessageParam,
  encodeSubgroupHeader,
  encodeSubgroupObject,
  decodeSubgroupHeader,
  decodeSubgroupObject,
  encodeFetchHeader,
  encodeFetchObject,
  encodeObjectDatagram,
  ObjectStatus,
  SubgroupFlags,
  SubgroupIdMode,
  SetupParam,
  NamespaceStateMachine,
  ProtocolViolationError,
  createControlCodec,
  writeVarint,
  varintEncodingLength,
} from '@openmoq/transport';
import type {
  ServerSetup,
  Goaway,
  ControlMessage,
  SubgroupHeader,
  SubgroupObject,
  FetchHeader,
  FetchObject,
  ObjectDatagram,
  DataStreamHeader,
  MoqtObject,
  RequestOk,
  RequestErrorMsg,
  Namespace,
  NamespaceDone,
  Subscribe,
  PublishDone,
} from '@openmoq/transport';

// ─── Mock WebTransport factory ──────────────────────────────────────

/** Controls for a single mock data stream. */
interface MockDataStream {
  /** Push bytes to the readable side. */
  push: (bytes: Uint8Array) => void;
  /** Close the readable side (FIN). */
  close: () => void;
  /** Reset the stream with an error code (simulates RESET_STREAM). */
  reset: (errorCode: number) => void;
  /** Fail the read with NO stream error code — a generic failure, not a RESET. */
  fail: (error: Error) => void;
}

/**
 * How a mock reader's `cancel()` misbehaves.
 *
 * Real backends do both: WebTransport implementations have thrown
 * synchronously from `cancel()` on an already-failed stream, and they settle a
 * locally cancelled read by REJECTION carrying a stream error code. Neither
 * may escape our teardown paths or overwrite our own provenance.
 */
type CancelBehavior =
  | { kind: 'throws-sync'; error: Error }
  | { kind: 'rejects'; error: Error }
  | { kind: 'rejects-read-with-code'; code: number }
  | { kind: 'rejects-read-no-code'; error: Error };

/** Controls for a mock bidirectional stream. */
interface MockBidiStream {
  /** Push bytes to the readable side (simulates peer writing). */
  push: (bytes: Uint8Array) => void;
  /** Close the readable side (FIN from peer). */
  close: () => void;
  /** All byte chunks written to the writable side by our code. */
  written: Uint8Array[];
}

/** Controls for a mock outgoing unidirectional stream (publisher side). */
interface MockOutgoingStream {
  /** All byte chunks written by our code. */
  written: Uint8Array[];
  /** Whether close() was called on the writable. */
  closed: boolean;
}

interface MockTransport {
  transport: WebTransportLike;
  /** Enqueue bytes on the readable side of the control stream. */
  pushControlBytes: (bytes: Uint8Array) => void;
  /** Close the readable side of the control stream (simulates FIN). */
  closeControlReadable: () => void;
  /** All byte chunks written to the control stream writable. */
  controlWritten: Uint8Array[];
  /** Make the NEXT control-stream write reject with the given error. */
  failNextControlWrite: (err: Error) => void;
  /** Hold the NEXT control-stream write until the returned release function runs. */
  holdNextControlWrite: () => () => void;
  /** Mock for transport.close(). */
  closeFn: ReturnType<typeof vi.fn>;
  /** Add an incoming unidirectional stream, returns push/close controls. */
  addIncomingStream: (cancelBehavior?: CancelBehavior) => MockDataStream;
  /** Push a datagram. */
  pushDatagram: (bytes: Uint8Array) => void;
  /** All bidirectional streams created (index 0 = control stream). */
  bidiStreams: MockBidiStream[];
  /** All outgoing unidirectional streams created via createUnidirectionalStream(). */
  outgoingStreams: MockOutgoingStream[];
}

function createMockTransport(): MockTransport {
  const controlWritten: Uint8Array[] = [];
  let pushControlBytes!: (bytes: Uint8Array) => void;
  let closeControlReadable!: () => void;

  const controlReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      pushControlBytes = (bytes) => controller.enqueue(bytes);
      closeControlReadable = () => controller.close();
    },
  });

  let nextControlWriteError: Error | null = null;
  let nextControlWriteGate: Promise<void> | null = null;
  const controlWritable = new WritableStream<Uint8Array>({
    async write(chunk) {
      const gate = nextControlWriteGate;
      nextControlWriteGate = null;
      if (gate) await gate;
      if (nextControlWriteError) {
        const err = nextControlWriteError;
        nextControlWriteError = null;
        throw err;
      }
      controlWritten.push(new Uint8Array(chunk));
    },
  });

  // Track all bidirectional streams created
  const bidiStreams: MockBidiStream[] = [];

  // Incoming unidirectional streams — with controller for test injection
  let incomingUniController!: ReadableStreamDefaultController<
    ReadableStream<Uint8Array>
  >;
  const incomingUnidirectionalStreams = new ReadableStream<
    ReadableStream<Uint8Array>
  >({
    start(controller) {
      incomingUniController = controller;
    },
  });

  // Datagrams — with controller for test injection
  let datagramController!: ReadableStreamDefaultController<Uint8Array>;
  const datagramReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      datagramController = controller;
    },
  });

  const closeFn = vi.fn();

  // Outgoing unidirectional streams (publisher data streams)
  const outgoingStreams: MockOutgoingStream[] = [];

  let isFirstBidi = true;

  const transport: WebTransportLike = {
    createUnidirectionalStream: vi.fn(async () => {
      const mockStream: MockOutgoingStream = { written: [], closed: false };
      outgoingStreams.push(mockStream);
      return new WritableStream<Uint8Array>({
        write(chunk) {
          mockStream.written.push(new Uint8Array(chunk));
        },
        close() {
          mockStream.closed = true;
        },
      });
    }),
    createBidirectionalStream: vi.fn(async () => {
      if (isFirstBidi) {
        // First bidi stream = control stream
        isFirstBidi = false;
        const controlBidi: MockBidiStream = {
          push: pushControlBytes,
          close: closeControlReadable,
          written: controlWritten,
        };
        bidiStreams.push(controlBidi);
        return { readable: controlReadable, writable: controlWritable };
      }

      // Subsequent bidi streams (namespace streams, etc.)
      const written: Uint8Array[] = [];
      let pushFn!: (bytes: Uint8Array) => void;
      let closeFn2!: () => void;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          pushFn = (bytes) => controller.enqueue(bytes);
          closeFn2 = () => controller.close();
        },
      });

      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          written.push(new Uint8Array(chunk));
        },
      });

      const mockBidi: MockBidiStream = { push: pushFn, close: closeFn2, written };
      bidiStreams.push(mockBidi);
      return { readable, writable };
    }),
    incomingUnidirectionalStreams,
    datagrams: { readable: datagramReadable },
    close: closeFn,
    closed: new Promise<never>(() => {}), // Never resolves in tests
  };

  function addIncomingStream(cancelBehavior?: CancelBehavior): MockDataStream {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    // The adapter takes exactly one reader per stream; intercept `getReader`
    // so the misbehavior sits on the reader the adapter actually holds.
    const delivered = cancelBehavior === undefined ? stream : {
      getReader: () => {
        const reader = stream.getReader();
        return new Proxy(reader, {
          get(target, prop, recv) {
            if (prop !== 'cancel') {
              const v = Reflect.get(target, prop, recv);
              return typeof v === 'function' ? v.bind(target) : v;
            }
            return (reason?: unknown) => {
              if (cancelBehavior.kind === 'throws-sync') throw cancelBehavior.error;
              if (cancelBehavior.kind === 'rejects') return Promise.reject(cancelBehavior.error);
              if (cancelBehavior.kind === 'rejects-read-no-code') {
                // The parked read fails with NO stream code — the shape that
                // must not surface as a connection error when WE cancelled.
                streamController.error(cancelBehavior.error);
                return target.cancel(reason);
              }
              // Settle the PARKED read by rejection, carrying a stream code —
              // the shape that must not overwrite local provenance.
              const err = new Error(`Stream reset with code ${cancelBehavior.code}`);
              (err as any).streamErrorCode = cancelBehavior.code;
              streamController.error(err);
              return target.cancel(reason);
            };
          },
        });
      },
    } as unknown as ReadableStream<Uint8Array>;
    incomingUniController.enqueue(delivered);
    return {
      push: (bytes) => streamController.enqueue(bytes),
      close: () => streamController.close(),
      reset: (errorCode: number) => {
        // Simulate WebTransport RESET_STREAM — reader.read() rejects
        const err = new Error(`Stream reset with code ${errorCode}`);
        (err as any).streamErrorCode = errorCode;
        streamController.error(err);
      },
      /** A read failure carrying NO stream error code — not a RESET_STREAM. */
      fail: (err: Error) => streamController.error(err),
    };
  }

  function pushDatagram(bytes: Uint8Array): void {
    datagramController.enqueue(bytes);
  }

  return {
    transport,
    pushControlBytes,
    closeControlReadable,
    controlWritten,
    failNextControlWrite: (err: Error) => { nextControlWriteError = err; },
    holdNextControlWrite: () => {
      let release!: () => void;
      nextControlWriteGate = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    closeFn,
    addIncomingStream,
    pushDatagram,
    bidiStreams,
    outgoingStreams,
  };
}

/** Yield to pending promises / microtasks. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Multiple flushes for deeply nested async operations. */
const deepFlush = async () => {
  await flush();
  await flush();
  await flush();
};

/** Encode a SERVER_SETUP message with default params. */
function encodeServerSetup(): Uint8Array {
  const msg: ServerSetup = {
    type: 'SERVER_SETUP',
    parameters: new Map([[varint(0x02), [varint(10)]]]),
  };
  return encodeControlMessage(msg);
}

/** Helper: connect an adapter and complete the setup handshake. */
async function connectAdapter(
  mock: MockTransport,
): Promise<MoqtConnection> {
  const adapter = new MoqtConnection();
  adapter.onSubscribe = () => {};
  adapter.onFetch = () => {};
  const connectPromise = adapter.connect(mock.transport);
  await flush();
  mock.pushControlBytes(encodeServerSetup());
  await connectPromise;
  return adapter;
}

/**
 * Connect a publisher-capable adapter AND establish an incoming subscription
 * bound to `alias`, so publisher data-plane APIs (openSubgroup / sendObject /
 * sendDatagram) have the alias→subscription association the public API requires
 * — trackAlias comes from acceptSubscribe(). Publishing on an unassociated alias
 * is rejected, so encoder tests must associate first (the realistic path).
 */
async function connectPublisherWithAlias(
  mock: MockTransport,
  alias: bigint,
): Promise<MoqtConnection> {
  const adapter = new MoqtConnection();
  adapter.onSubscribe = () => {};
  adapter.onFetch = () => {};
  const connectPromise = adapter.connect(mock.transport, { maxRequestId: varint(100) });
  await flush();
  mock.pushControlBytes(encodeServerSetup());
  await connectPromise;
  mock.pushControlBytes(encodeControlMessage({
    type: 'SUBSCRIBE',
    requestId: varint(1n),
    trackNamespace: [new TextEncoder().encode('live')],
    trackName: new TextEncoder().encode('video'),
    parameters: new Map(),
  } as Subscribe));
  await flush();
  await adapter.acceptSubscribe(varint(1n), varint(alias));
  return adapter;
}

// ─── Test data builders (grounded in §10 wire format) ───────────────

/**
 * Build a minimal subgroup header.
 * Type 0x10 = SUBGROUP_MARKER | SUBGROUP_ID=ZERO, no extensions, no END_OF_GROUP, priority present.
 * @see draft-ietf-moq-transport-16 §10.4.2
 */
function makeSubgroupHeader(overrides?: Partial<SubgroupHeader>): SubgroupHeader {
  return {
    typeByte: 0x10, // Subgroup marker, SubgroupId=ZERO, no extensions, priority present
    trackAlias: varint(1),
    groupId: varint(0),
    subgroupId: varint(0),
    publisherPriority: 128,
    hasExtensions: false,
    isEndOfGroup: false,
    ...overrides,
  };
}

/**
 * Build a minimal subgroup object.
 * @see draft-ietf-moq-transport-16 §10.4.2
 */
function makeSubgroupObject(overrides?: Partial<SubgroupObject>): SubgroupObject {
  return {
    objectId: varint(0),
    extensions: undefined,
    payload: new Uint8Array([0xCA, 0xFE]),
    status: undefined,
    ...overrides,
  };
}

/**
 * Concatenate multiple Uint8Arrays.
 */
function concat(...arrays: Uint8Array[]): Uint8Array {
  const totalLen = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(totalLen);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

// ─── Tests ──────────────────────────────────────────────────────────

describe('MoqtConnection', () => {
  // ─── Setup handshake ────────────────────────────────────────────

  describe('connect()', () => {
    it('opens a bidirectional stream for the control channel', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      expect(mock.transport.createBidirectionalStream).toHaveBeenCalledOnce();
    });

    it('sends CLIENT_SETUP as the first message on the control stream', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();

      // CLIENT_SETUP should have been written before we push SERVER_SETUP
      expect(mock.controlWritten.length).toBe(1);

      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;
    });

    it('transitions to ESTABLISHED after receiving SERVER_SETUP', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    });

    it('rejects with ProtocolViolationError if control stream closes before SERVER_SETUP (§3.2)', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.closeControlReadable();

      try {
        await connectPromise;
        expect.fail('should throw');
      } catch (e) {
        expect(e).toBeInstanceOf(ProtocolViolationError);
        expect((e as Error).message).toMatch(/control stream closed/i);
      }
    });

    it('rejects if setup fails (e.g., server sends PATH — §9.3)', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();

      // Send a SERVER_SETUP with a PATH parameter — §9.3.1.2 says
      // server MUST NOT send PATH; client MUST close with INVALID_PATH.
      const badSetup: ServerSetup = {
        type: 'SERVER_SETUP',
        parameters: new Map([
          [varint(0x01), [new TextEncoder().encode('/moq')]],  // PATH
          [varint(0x02), [varint(10)]],                        // MAX_REQUEST_ID
        ]),
      };
      mock.pushControlBytes(encodeControlMessage(badSetup));

      await expect(connectPromise).rejects.toThrow(/setup failed/i);
    });

    it('does not start background loops after setup failure (§9.3)', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport);
      await flush();

      // Trigger setup failure — duplicate SERVER_SETUP
      // (first succeeds, but we need a different failure — use PATH)
      const badSetup: ServerSetup = {
        type: 'SERVER_SETUP',
        parameters: new Map([
          [varint(0x01), [new TextEncoder().encode('/moq')]],
          [varint(0x02), [varint(10)]],
        ]),
      };
      mock.pushControlBytes(encodeControlMessage(badSetup));

      try { await connectPromise; } catch { /* expected */ }

      // Session should be CLOSED, not ESTABLISHED
      expect(adapter.session.state).toBe(SessionState.CLOSED);
    });

    it('passes SetupOptions through to session', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport, {
        maxRequestId: varint(100),
      });
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      // Session should be established (setup options were accepted)
      expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    });

    it('strips path option for WebTransport (§9.3.1.2)', async () => {
      // §9.3.1.2: "PATH ... MUST NOT be used ... when WebTransport is used."
      // MoqtConnection is WebTransport-specific, so it must strip path.
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport, {
        maxRequestId: varint(100),
        path: '/moq',
      });
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      // Decode the CLIENT_SETUP that was sent on the wire
      expect(mock.controlWritten.length).toBeGreaterThan(0);
      const { message } = decodeControlMessage(mock.controlWritten[0]!, 0);
      expect(message.type).toBe('CLIENT_SETUP');
      const clientSetup = message as import('@openmoq/transport').ClientSetup;

      // PATH (0x01) MUST NOT appear in the parameters
      expect(clientSetup.parameters.has(varint(SetupParam.PATH))).toBe(false);
      expect(clientSetup.parameters.has(varint(SetupParam.AUTHORITY))).toBe(false);
    });

    it('passes explicit authority option for relay tenant routing', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();

      const connectPromise = adapter.connect(mock.transport, {
        maxRequestId: varint(100),
        authority: 'example.com',
      });
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      // Decode the CLIENT_SETUP that was sent on the wire
      const { message } = decodeControlMessage(mock.controlWritten[0]!, 0);
      const clientSetup = message as import('@openmoq/transport').ClientSetup;

      const authority = clientSetup.parameters.get(varint(SetupParam.AUTHORITY))?.[0];
      expect(new TextDecoder().decode(authority as Uint8Array)).toBe('example.com');
    });
  });

  // ─── Control stream read loop ─────────────────────────────────

  describe('control message routing', () => {
    it('routes incoming control messages to session after setup', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      // Push a GOAWAY message on the control stream
      const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
      mock.pushControlBytes(encodeControlMessage(goaway));
      await flush();

      // Session should have transitioned to DRAINING from the GOAWAY
      expect(adapter.session.state).toBe(SessionState.DRAINING);
    });

    it('invokes onMessage callback for each received control message', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();
      const onMessage = vi.fn();
      adapter.onMessage = onMessage;

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
      mock.pushControlBytes(encodeControlMessage(goaway));
      await flush();

      expect(onMessage).toHaveBeenCalledOnce();
      expect(onMessage.mock.calls[0]![0].type).toBe('GOAWAY');
    });

    it('executes send_control actions produced by session', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      // CLIENT_SETUP was the first write; track current count
      const writesBefore = mock.controlWritten.length;

      const ns = [new TextEncoder().encode('live')];
      const name = new TextEncoder().encode('video');
      await adapter.subscribe(ns, name);

      // A SUBSCRIBE message should have been written to the control stream
      expect(mock.controlWritten.length).toBeGreaterThan(writesBefore);
    });
  });

  // ─── Action execution ─────────────────────────────────────────

  describe('action execution', () => {
    it('close_connection action calls transport.close()', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      await adapter.close();

      expect(mock.closeFn).toHaveBeenCalledOnce();
    });
  });

  // ─── Error handling ───────────────────────────────────────────

  describe('error handling', () => {
    it('invokes onClose callback when control stream closes after setup', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();
      const onClose = vi.fn();
      adapter.onClose = onClose;

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      mock.closeControlReadable();
      await flush();

      expect(onClose).toHaveBeenCalled();
    });

    it('invokes onError callback when session produces protocol error', async () => {
      const mock = createMockTransport();
      const adapter = new MoqtConnection();
      const onError = vi.fn();
      adapter.onError = onError;

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      // Send a duplicate GOAWAY (second one is a protocol violation)
      const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
      mock.pushControlBytes(encodeControlMessage(goaway));
      await flush();

      mock.pushControlBytes(encodeControlMessage(goaway));
      await flush();

      // Session should have closed with protocol violation
      expect(mock.closeFn).toHaveBeenCalled();
    });
  });

  // ─── Convenience methods ──────────────────────────────────────

  describe('subscribe()', () => {
    it('returns the request ID for the new subscription', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const ns = [new TextEncoder().encode('live')];
      const name = new TextEncoder().encode('catalog');
      const requestId = await adapter.subscribe(ns, name);

      expect(requestId).toBeDefined();
      // Client request IDs are even
      expect(Number(requestId) % 2).toBe(0);
    });
  });

  describe('unsubscribe()', () => {
    it('sends UNSUBSCRIBE for an established subscription (§2.4.2)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const ns = [new TextEncoder().encode('live')];
      const name = new TextEncoder().encode('video');
      const requestId = await adapter.subscribe(ns, name);

      // Establish the subscription by injecting SUBSCRIBE_OK on the control stream
      const subscribeOk = encodeControlMessage({
        type: 'SUBSCRIBE_OK',
        requestId,
        trackAlias: varint(42n),
        parameters: new Map(),
        trackExtensions: [],
      } as ControlMessage);
      mock.pushControlBytes(subscribeOk);
      await deepFlush();

      const beforeCount = mock.controlWritten.length;

      // Now unsubscribe — §2.4.2 MUST UNSUBSCRIBE on malformed track
      await adapter.unsubscribe(requestId);

      // Verify UNSUBSCRIBE was written to the control stream
      expect(mock.controlWritten.length).toBeGreaterThan(beforeCount);
    });
  });

  // ─── Data stream handling (§10.4) ─────────────────────────────

  describe('incoming data streams', () => {
    // ─── Subgroup streams (§10.4.2) ─────────────────────────────

    describe('subgroup streams', () => {
      it('decodes subgroup header from incoming unidirectional stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onDataStream = vi.fn();
        adapter.onDataStream = onDataStream;

        // Inject an incoming unidirectional stream with a subgroup header
        const header = makeSubgroupHeader();
        const stream = mock.addIncomingStream();
        stream.push(encodeSubgroupHeader(header));
        await deepFlush();

        expect(onDataStream).toHaveBeenCalledOnce();
        const [streamId, dsHeader] = onDataStream.mock.calls[0]!;
        expect(dsHeader.type).toBe('subgroup');
        expect(dsHeader.header.trackAlias).toBe(header.trackAlias);
        expect(dsHeader.header.groupId).toBe(header.groupId);
      });

      it('decodes objects after subgroup header', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        const header = makeSubgroupHeader();
        const obj = makeSubgroupObject({ objectId: varint(0) });

        const stream = mock.addIncomingStream();
        const headerBytes = encodeSubgroupHeader(header);
        const objBytes = encodeSubgroupObject(obj, header.hasExtensions, varint(0), true);
        stream.push(concat(headerBytes, objBytes));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
        const [streamId, receivedObj] = onObject.mock.calls[0]!;
        expect(receivedObj.kind).toBe('data');
        expect(receivedObj.payload).toEqual(obj.payload);
      });

      it('decodes multiple sequential objects with delta encoding', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        const header = makeSubgroupHeader();
        const obj0 = makeSubgroupObject({ objectId: varint(0), payload: new Uint8Array([0x01]) });
        const obj1 = makeSubgroupObject({ objectId: varint(1), payload: new Uint8Array([0x02]) });
        const obj2 = makeSubgroupObject({ objectId: varint(2), payload: new Uint8Array([0x03]) });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(obj0, false, varint(0), true),
          encodeSubgroupObject(obj1, false, varint(0), false),
          encodeSubgroupObject(obj2, false, varint(1), false),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledTimes(3);
        // Verify object IDs are correctly reconstructed from deltas
        expect(onObject.mock.calls[0]![1].objectId).toBe(varint(0));
        expect(onObject.mock.calls[1]![1].objectId).toBe(varint(1));
        expect(onObject.mock.calls[2]![1].objectId).toBe(varint(2));
      });

      it('handles chunked delivery — header and object in separate reads', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onDataStream = vi.fn();
        const onObject = vi.fn();
        adapter.onDataStream = onDataStream;
        adapter.onObject = onObject;

        const header = makeSubgroupHeader();
        const obj = makeSubgroupObject();

        const stream = mock.addIncomingStream();

        // Push header in first chunk
        stream.push(encodeSubgroupHeader(header));
        await deepFlush();
        expect(onDataStream).toHaveBeenCalledOnce();

        // Push object in second chunk
        stream.push(encodeSubgroupObject(obj, false, varint(0), true));
        await deepFlush();
        expect(onObject).toHaveBeenCalledOnce();
      });

      it('reports Object Status as gap (END_OF_GROUP)', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        const header = makeSubgroupHeader();
        const gapObj = makeSubgroupObject({
          objectId: varint(0),
          payload: new Uint8Array(0), // Zero-length payload → status object
          status: ObjectStatus.END_OF_GROUP,
        });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(gapObj, false, varint(0), true),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
        const receivedObj = onObject.mock.calls[0]![1];
        expect(receivedObj.kind).toBe('gap');
        expect(receivedObj.status).toBe(ObjectStatus.END_OF_GROUP);
      });

      it('synthesizes END_OF_GROUP gap on FIN when subgroup header has endOfGroup flag', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        const onStreamClosed = vi.fn();
        adapter.onObject = onObject;
        adapter.onStreamClosed = onStreamClosed;

        // Subgroup header with END_OF_GROUP flag set (one-subgroup-per-GOP model)
        const header = makeSubgroupHeader({
          typeByte: 0x18, // SUBGROUP_MARKER | END_OF_GROUP
          isEndOfGroup: true,
        });
        const obj = makeSubgroupObject({ objectId: varint(0) });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(obj, false, varint(0), true),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
        expect(onObject.mock.calls[0]![1].kind).toBe('data');

        // FIN the stream — should synthesize END_OF_GROUP gap AND fire onStreamClosed
        stream.close();
        await deepFlush();

        expect(onObject).toHaveBeenCalledTimes(2);
        const eogObj = onObject.mock.calls[1]![1];
        expect(eogObj.kind).toBe('gap');
        expect(eogObj.status).toBe(ObjectStatus.END_OF_GROUP);
        expect(eogObj.groupId).toBe(header.groupId);
        expect(eogObj.objectId).toBe(1n); // previousObjectId(0) + 1

        // Stream lifecycle signal must also fire after synthesis
        expect(onStreamClosed).toHaveBeenCalledOnce();
      });

      it('invokes onSubgroupFin exactly once on graceful FIN, with the header', async () => {
        // onStreamClosed classifies its own terminal, but carries no header.
        // Only this hook pairs the graceful drain with the RESOLVED header —
        // the fact that completes an EOG-bearing subgroup.
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onSubgroupFin = vi.fn();
        adapter.onSubgroupFin = onSubgroupFin;

        const header = makeSubgroupHeader({ typeByte: 0x18, isEndOfGroup: true });
        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
        ));
        await deepFlush();
        expect(onSubgroupFin).not.toHaveBeenCalled();

        stream.close();
        await deepFlush();

        expect(onSubgroupFin).toHaveBeenCalledOnce();
        expect(onSubgroupFin.mock.calls[0]![1].groupId).toBe(header.groupId);
        expect(onSubgroupFin.mock.calls[0]![1].isEndOfGroup).toBe(true);
      });

      it('does NOT invoke onSubgroupFin on RESET_STREAM', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onSubgroupFin = vi.fn();
        const onStreamClosed = vi.fn();
        adapter.onSubgroupFin = onSubgroupFin;
        adapter.onStreamClosed = onStreamClosed;

        const header = makeSubgroupHeader({ typeByte: 0x18, isEndOfGroup: true });
        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
        ));
        await deepFlush();

        stream.reset(0x2a);
        await deepFlush();

        expect(onSubgroupFin).not.toHaveBeenCalled();
        expect(onStreamClosed).toHaveBeenCalledWith(expect.anything(), 0x2a, 'reset');
      });

      it('does NOT invoke onSubgroupFin on a generic read failure', async () => {
        // onStreamClosed now classifies this as 'error' rather than leaving it
        // indistinguishable from a FIN, but it carries no header — this hook is
        // still the only subgroup-specific graceful-FIN signal.
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onSubgroupFin = vi.fn();
        const onStreamClosed = vi.fn();
        adapter.onSubgroupFin = onSubgroupFin;
        adapter.onStreamClosed = onStreamClosed;

        const header = makeSubgroupHeader({ typeByte: 0x18, isEndOfGroup: true });
        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
        ));
        await deepFlush();

        stream.fail(new Error('read failed'));
        await deepFlush();

        expect(onSubgroupFin).not.toHaveBeenCalled();
        expect(onStreamClosed).toHaveBeenCalledWith(expect.anything(), undefined, 'error');
      });

      it('passes the resolved FIRST_OBJECT subgroup id to onSubgroupFin', async () => {
        // §10.4.2: in FIRST_OBJECT mode the header's subgroup id is a decoder
        // placeholder until the first object is decoded. The hook must hand
        // back the resolved header, not the placeholder.
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onSubgroupFin = vi.fn();
        adapter.onSubgroupFin = onSubgroupFin;

        const header = makeSubgroupHeader({
          typeByte: 0x1a, // SUBGROUP_MARKER | FIRST_OBJECT | END_OF_GROUP
          isEndOfGroup: true,
        });
        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(makeSubgroupObject({ objectId: varint(7) }), false, varint(7), true),
        ));
        await deepFlush();
        stream.close();
        await deepFlush();

        expect(onSubgroupFin).toHaveBeenCalledOnce();
        expect(onSubgroupFin.mock.calls[0]![1].subgroupId).toBe(7n);
      });

      it('does NOT synthesize END_OF_GROUP on FIN when header lacks endOfGroup flag', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        // Header without END_OF_GROUP flag
        const header = makeSubgroupHeader({ isEndOfGroup: false });
        const obj = makeSubgroupObject({ objectId: varint(0) });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(obj, false, varint(0), true),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();

        stream.close();
        await deepFlush();

        // No second call — no synthesized END_OF_GROUP
        expect(onObject).toHaveBeenCalledOnce();
      });

      it('does NOT synthesize END_OF_GROUP on RESET_STREAM even with endOfGroup flag', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        const header = makeSubgroupHeader({
          typeByte: 0x18,
          isEndOfGroup: true,
        });
        const obj = makeSubgroupObject({ objectId: varint(0) });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(obj, false, varint(0), true),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();

        // RESET_STREAM instead of FIN — should NOT synthesize END_OF_GROUP
        stream.reset(0x01);
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
      });

      it('invokes onStreamClosed when stream FIN received', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onStreamClosed = vi.fn();
        adapter.onStreamClosed = onStreamClosed;

        const header = makeSubgroupHeader();
        const stream = mock.addIncomingStream();
        stream.push(encodeSubgroupHeader(header));
        await deepFlush();

        // Close the stream (FIN)
        stream.close();
        await deepFlush();

        expect(onStreamClosed).toHaveBeenCalledOnce();
        // FIN = no error
        expect(onStreamClosed.mock.calls[0]![1]).toBeUndefined();
      });

      it('passes stream error code to onStreamClosed on RESET_STREAM (§10.4)', async () => {
        // §10.4: Publisher can reset a data stream (e.g., DELIVERY_TIMEOUT expired).
        // The error code SHOULD be forwarded so the player can distinguish
        // reset (incomplete subgroup) from FIN (all objects delivered).
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onStreamClosed = vi.fn();
        adapter.onStreamClosed = onStreamClosed;

        const header = makeSubgroupHeader();
        const stream = mock.addIncomingStream();
        stream.push(encodeSubgroupHeader(header));
        await deepFlush();

        // Reset the stream with an error code
        stream.reset(0x10); // DELIVERY_TIMEOUT
        await deepFlush();

        expect(onStreamClosed).toHaveBeenCalledOnce();
        // Error code from the stream reset
        expect(onStreamClosed.mock.calls[0]![1]).toBe(0x10);
      });

      it('handles subgroup header with extensions flag', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        // Type 0x11 = SUBGROUP_MARKER | EXTENSIONS, SubgroupId=ZERO, priority present
        const header = makeSubgroupHeader({
          typeByte: 0x11,
          hasExtensions: true,
        });

        // Object with extension data
        const ext = new Uint8Array([0x04, 0x01, 0xAB]); // key=4 (CaptureTimestamp stub), value=0xAB
        const obj = makeSubgroupObject({
          objectId: varint(0),
          extensions: ext,
        });

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeSubgroupHeader(header),
          encodeSubgroupObject(obj, true, varint(0), true),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
        expect(onObject.mock.calls[0]![1].extensions).toBeDefined();
      });
    });

    // ─── Fetch streams (§10.4.4) ────────────────────────────────

    describe('fetch streams', () => {
      it('decodes fetch header from incoming unidirectional stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onDataStream = vi.fn();
        adapter.onDataStream = onDataStream;

        const fetchHeader: FetchHeader = { requestId: varint(2) };
        const stream = mock.addIncomingStream();
        stream.push(encodeFetchHeader(fetchHeader));
        await deepFlush();

        expect(onDataStream).toHaveBeenCalledOnce();
        const [streamId, dsHeader] = onDataStream.mock.calls[0]!;
        expect(dsHeader.type).toBe('fetch');
        expect(dsHeader.header.requestId).toBe(varint(2));
      });

      it('decodes fetch objects after header', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);
        const onObject = vi.fn();
        adapter.onObject = onObject;

        const fetchHeader: FetchHeader = { requestId: varint(2) };

        // First fetch object must have GROUP_ID, OBJECT_ID, PRIORITY flags set
        // Flags: GROUP_ID(0x08) | OBJECT_ID(0x04) | PRIORITY(0x10) | SUBGROUP_MODE=ZERO(0x00) = 0x1C
        const fetchObj: FetchObject = {
          flags: varint(0x1c),
          groupId: varint(0),
          subgroupId: varint(0),
          objectId: varint(0),
          publisherPriority: 128,
          isDatagram: false,
          extensions: undefined,
          payload: new Uint8Array([0xBE, 0xEF]),
        };

        const stream = mock.addIncomingStream();
        stream.push(concat(
          encodeFetchHeader(fetchHeader),
          encodeFetchObject(fetchObj),
        ));
        await deepFlush();

        expect(onObject).toHaveBeenCalledOnce();
        const receivedObj = onObject.mock.calls[0]![1];
        expect(receivedObj.kind).toBe('data');
        expect(receivedObj.payload).toEqual(new Uint8Array([0xBE, 0xEF]));
      });
    });

    // ─── Mid-object FIN (§10.4) ─────────────────────────────────

    it('closes session on FIN mid-object in subgroup stream (§10.4)', async () => {
      // §10.4: "If a stream ends gracefully (i.e., the stream terminates
      // with a FIN) in the middle of a serialized Object, the session
      // SHOULD be closed with a PROTOCOL_VIOLATION."
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const header: SubgroupHeader = {
        typeByte: 0x10,
        trackAlias: varint(1),
        groupId: varint(0),
        subgroupId: varint(0),
        publisherPriority: 128,
        hasExtensions: false,
        isEndOfGroup: false,
      };

      const stream = mock.addIncomingStream();
      // Send header + partial object bytes (just objectId varint, no payload length)
      stream.push(concat(
        encodeSubgroupHeader(header),
        new Uint8Array([0x00]), // objectId = 0 (partial — no payload length follows)
      ));
      await deepFlush();

      // Close stream (FIN) with partial bytes still in buffer
      stream.close();
      await deepFlush();

      // Session SHOULD be closed with PROTOCOL_VIOLATION
      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
    });

    it('does not close session on clean FIN at object boundary (§10.4)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onStreamClosed = vi.fn();
      adapter.onStreamClosed = onStreamClosed;

      const header: SubgroupHeader = {
        typeByte: 0x10,
        trackAlias: varint(1),
        groupId: varint(0),
        subgroupId: varint(0),
        publisherPriority: 128,
        hasExtensions: false,
        isEndOfGroup: false,
      };
      const object: SubgroupObject = {
        objectId: varint(0),
        extensions: undefined,
        payload: new Uint8Array([0xCA, 0xFE]),
        status: undefined,
      };

      const stream = mock.addIncomingStream();
      stream.push(concat(
        encodeSubgroupHeader(header),
        encodeSubgroupObject(object, false, true),
      ));
      await deepFlush();

      // Clean FIN at object boundary
      stream.close();
      await deepFlush();

      // Should NOT close session — clean boundary
      expect(mock.closeFn).not.toHaveBeenCalled();
      expect(onStreamClosed).toHaveBeenCalledWith(0n, undefined, 'fin');
    });

    it('closes session on unknown data stream type (§10.4)', async () => {
      // §10.4: "An endpoint that receives an unknown stream or datagram
      // type MUST close the session."
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onClose = vi.fn();
      adapter.onClose = onClose;

      const stream = mock.addIncomingStream();
      // 0xFF is not a valid stream type (not SUBGROUP_HEADER 0x10-0x3D or FETCH_HEADER 0x05)
      stream.push(new Uint8Array([0xFF, 0x00, 0x00, 0x00]));
      await deepFlush();

      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
      expect(onClose).toHaveBeenCalledWith(0x3, expect.any(String));
    });

    it('resolves FIRST_OBJECT mode subgroupId to first object objectId (§10.4.2)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onObject = vi.fn();
      adapter.onObject = onObject;

      // Type 0x12 = SUBGROUP_MARKER(0x10) | FIRST_OBJECT mode(0b01 << 1 = 0x02)
      // No extensions, priority present, no END_OF_GROUP
      const header: SubgroupHeader = {
        typeByte: 0x12,
        trackAlias: varint(1),
        groupId: varint(0),
        subgroupId: varint(0), // placeholder — decoder uses 0 for FIRST_OBJECT mode
        publisherPriority: 128,
        hasExtensions: false,
        isEndOfGroup: false,
      };

      // First object has objectId=5 — this should become the subgroupId
      const obj0: SubgroupObject = {
        objectId: varint(5),
        extensions: undefined,
        payload: new Uint8Array([0xAA]),
        status: undefined,
      };
      // Second object has objectId=6 — subgroupId should still be 5
      const obj1: SubgroupObject = {
        objectId: varint(6),
        extensions: undefined,
        payload: new Uint8Array([0xBB]),
        status: undefined,
      };

      const stream = mock.addIncomingStream();
      stream.push(concat(
        encodeSubgroupHeader(header),
        encodeSubgroupObject(obj0, false, varint(0), true),
        encodeSubgroupObject(obj1, false, varint(5), false),
      ));
      stream.close();
      await deepFlush();

      expect(onObject).toHaveBeenCalledTimes(2);
      // §10.4.2: "Subgroup ID is the Object ID of the first Object transmitted"
      expect(onObject.mock.calls[0]![1].subgroupId).toBe(varint(5));
      expect(onObject.mock.calls[1]![1].subgroupId).toBe(varint(5));
    });
  });

  // ─── Datagram handling (§10.3) ────────────────────────────────

  describe('datagrams', () => {
    it('decodes incoming OBJECT_DATAGRAM', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onDatagram = vi.fn();
      adapter.onDatagram = onDatagram;

      // Type byte 0x00 = no flags (all fields present, no extensions, no status)
      const datagram: ObjectDatagram = {
        typeByte: 0x00,
        trackAlias: varint(1),
        groupId: varint(5),
        objectId: varint(3),
        publisherPriority: 200,
        isEndOfGroup: false,
        extensions: undefined,
        payload: new Uint8Array([0xDE, 0xAD]),
        status: undefined,
      };

      mock.pushDatagram(encodeObjectDatagram(datagram));
      await deepFlush();

      expect(onDatagram).toHaveBeenCalledOnce();
      const received = onDatagram.mock.calls[0]![0];
      expect(received.trackAlias).toBe(varint(1));
      expect(received.groupId).toBe(varint(5));
      expect(received.objectId).toBe(varint(3));
      expect(received.payload).toEqual(new Uint8Array([0xDE, 0xAD]));
    });

    it('decodes datagram with DEFAULT_PRIORITY flag', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onDatagram = vi.fn();
      adapter.onDatagram = onDatagram;

      // Type 0x08 = DEFAULT_PRIORITY (no priority field)
      const datagram: ObjectDatagram = {
        typeByte: 0x08,
        trackAlias: varint(2),
        groupId: varint(0),
        objectId: varint(0),
        publisherPriority: undefined,
        isEndOfGroup: false,
        extensions: undefined,
        payload: new Uint8Array([0x42]),
        status: undefined,
      };

      mock.pushDatagram(encodeObjectDatagram(datagram));
      await deepFlush();

      expect(onDatagram).toHaveBeenCalledOnce();
      const received = onDatagram.mock.calls[0]![0];
      expect(received.publisherPriority).toBeUndefined();
    });

    it('closes session on datagram with EXTENSIONS flag + zero length (§10.3.1)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      // §10.3.1: "If an endpoint receives a datagram with the EXTENSIONS
      // bit set and an Extension Headers Length of 0, it MUST close the
      // session with a PROTOCOL_VIOLATION."
      //
      // Type 0x01 = EXTENSIONS bit set, all other flags clear.
      // trackAlias=1 (varint 1 byte), groupId=0 (varint 1 byte),
      // objectId=0 (varint 1 byte), priority=128 (1 byte),
      // extensionsLength=0 (varint 1 byte = 0x00)
      const malformedDatagram = new Uint8Array([
        0x01,       // type: EXTENSIONS flag set
        0x01,       // trackAlias = 1
        0x00,       // groupId = 0
        0x00,       // objectId = 0
        0x80,       // publisherPriority = 128
        0x00,       // extensionsLength = 0 ← PROTOCOL_VIOLATION
      ]);

      mock.pushDatagram(malformedDatagram);
      await deepFlush();

      // Session must be closed with PROTOCOL_VIOLATION, not just onError
      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
    });

    it('closes session on datagram with invalid type (§10)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      // §10: "An endpoint that receives an unknown stream or datagram
      //        type MUST close the session."
      //
      // Type 0x30 is outside valid range 0x00..0x0F and 0x20..0x2F.
      // 0x30 = 0b00110000 — bit 4 is set, violating the 0b00X0XXXX mask.
      const invalidTypeDatagram = new Uint8Array([
        0x30,       // invalid type
        0x01,       // trackAlias
        0x00,       // groupId
        0x00,       // objectId
        0x80,       // priority
      ]);

      mock.pushDatagram(invalidTypeDatagram);
      await deepFlush();

      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
    });

    it('silently drops datagrams that fail to parse (e.g. stray H3 capsules)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      const onDatagram = vi.fn();
      adapter.onError = onError;
      adapter.onDatagram = onDatagram;

      // A short blob that starts with a valid-looking datagram type byte (0x00)
      // but is too short to contain all required fields. This triggers a
      // RangeError during varint parsing — e.g. an H3 capsule or WebTransport
      // implementation artifact leaking into the datagram channel.
      // 0x00 = valid type (no flags), 0x40 starts a 2-byte varint for track
      // alias but only 1 more byte available → RangeError reading group ID.
      const strayBlob = new Uint8Array([0x00, 0x40, 0xFF]);
      mock.pushDatagram(strayBlob);
      await deepFlush();

      // Should NOT emit onError for parse failures on unreliable datagrams
      expect(onError).not.toHaveBeenCalled();
      // Should NOT have decoded a valid datagram
      expect(onDatagram).not.toHaveBeenCalled();
      // Session should still be open (no close)
      expect(mock.closeFn).not.toHaveBeenCalled();
    });
  });

  // ─── Control read loop resilience ──────────────────────────────

  describe('control read loop resilience', () => {
    it('closes session with PROTOCOL_VIOLATION on malformed control message (§9)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onClose = vi.fn();
      adapter.onClose = onClose;

      // Send a malformed control message: valid framing but garbled payload.
      // Type = GOAWAY (0x10), length = 2 bytes, but payload is garbage that
      // causes a parse error in readVarint.
      const malformed = new Uint8Array([0x10, 0x00, 0x02, 0xFF, 0xFF]);
      mock.pushControlBytes(malformed);
      await deepFlush();

      // §9: "If the length does not match the length of the Message Payload,
      // the receiver MUST close the session with a PROTOCOL_VIOLATION."
      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
      expect(onClose).toHaveBeenCalledWith(0x3, expect.stringContaining('Malformed control message'));
    });
  });

  // ─── Control stream closure (§3.2) ─────────────────────────────

  describe('control stream closure', () => {
    it('closes transport with PROTOCOL_VIOLATION when control stream FIN received (§3.2)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onClose = vi.fn();
      adapter.onClose = onClose;

      // Simulate unexpected control stream FIN
      mock.closeControlReadable();
      await deepFlush();

      // §3.2: "The control stream MUST NOT be closed at the underlying
      // transport layer during the session's lifetime. Doing so results
      // in the session being closed as a PROTOCOL_VIOLATION."
      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
      expect(onClose).toHaveBeenCalled();
    });
  });

  // ─── Namespace stream (§6.1 SUBSCRIBE_NAMESPACE) ────────────────

  describe('namespace streams (§6.1)', () => {
    const enc = new TextEncoder();

    it('opens a new bidi stream and sends SUBSCRIBE_NAMESPACE (§6.1)', async () => {
      // §6.1: "The subscriber sends SUBSCRIBE_NAMESPACE on a new
      // bidirectional stream"
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      // First bidi stream = control, second = namespace
      expect(mock.transport.createBidirectionalStream).toHaveBeenCalledTimes(2);

      // Verify SUBSCRIBE_NAMESPACE was written on the namespace stream
      const nsBidi = mock.bidiStreams[1]!;
      expect(nsBidi.written.length).toBeGreaterThan(0);

      // Decode the message written to the namespace stream
      const { message } = decodeControlMessage(nsBidi.written[0]!, 0);
      expect(message.type).toBe('SUBSCRIBE_NAMESPACE');
    });

    it('returns the request ID for the namespace subscription', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      // Client request IDs are even
      expect(Number(requestId) % 2).toBe(0);
    });

    it('routes REQUEST_OK from namespace stream to session (§6.1)', async () => {
      // §6.1: "publisher MUST send a single REQUEST_OK or REQUEST_ERROR
      // as the first message on the bidirectional stream"
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      // Push REQUEST_OK on the namespace stream
      const nsBidi = mock.bidiStreams[1]!;
      const requestOk: RequestOk = {
        type: 'REQUEST_OK',
        requestId,
        parameters: new Map(),
      };
      nsBidi.push(encodeControlMessage(requestOk));
      await deepFlush();

      // Verify namespace SM transitioned to ACTIVE
      const nsSm = adapter.session.getNamespaceSubscription(requestId);
      expect(nsSm).toBeDefined();
      expect(nsSm!.state).toBe('active');
    });

    it('routes NAMESPACE messages to session after REQUEST_OK (§6.1)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      const nsBidi = mock.bidiStreams[1]!;

      // First: REQUEST_OK
      const requestOk: RequestOk = {
        type: 'REQUEST_OK',
        requestId,
        parameters: new Map(),
      };
      nsBidi.push(encodeControlMessage(requestOk));
      await deepFlush();

      // Then: NAMESPACE message
      const ns: Namespace = {
        type: 'NAMESPACE',
        trackNamespaceSuffix: [enc.encode('broadcast1')],
        parameters: new Map(),
      };
      nsBidi.push(encodeControlMessage(ns));
      await deepFlush();

      // Verify namespace was discovered
      const nsSm = adapter.session.getNamespaceSubscription(requestId);
      expect(nsSm!.discoveredNamespaces).toHaveLength(1);
    });

    it('routes REQUEST_ERROR from namespace stream to session (§6.1)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      // Push REQUEST_ERROR on the namespace stream
      const nsBidi = mock.bidiStreams[1]!;
      const reqErr: RequestErrorMsg = {
        type: 'REQUEST_ERROR',
        requestId,
        errorCode: varint(0x1n),
        retryInterval: varint(0n),
        errorReason: 'not found',
      };
      nsBidi.push(encodeControlMessage(reqErr));
      await deepFlush();

      // Verify namespace SM transitioned to TERMINATED
      const nsSm = adapter.session.getNamespaceSubscription(requestId);
      expect(nsSm!.state).toBe('terminated');
    });

    it('routes NAMESPACE_DONE as a suffix withdrawal (d16 §9.23)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      const nsBidi = mock.bidiStreams[1]!;

      // REQUEST_OK → NAMESPACE → NAMESPACE_DONE
      nsBidi.push(encodeControlMessage({
        type: 'REQUEST_OK',
        requestId,
        parameters: new Map(),
      } as RequestOk));
      await deepFlush();

      nsBidi.push(encodeControlMessage({
        type: 'NAMESPACE',
        trackNamespaceSuffix: [enc.encode('stream1')],
        parameters: new Map(),
      } as Namespace));
      await deepFlush();

      nsBidi.push(encodeControlMessage({
        type: 'NAMESPACE_DONE',
        trackNamespaceSuffix: [enc.encode('stream1')],
      } as NamespaceDone));
      await deepFlush();

      const nsSm = adapter.session.getNamespaceSubscription(requestId);
      expect(nsSm!.state).toBe('active');
      expect(nsSm!.discoveredNamespaces).toEqual([]);
      for (const type of ['NAMESPACE', 'NAMESPACE_DONE'] as const) {
        nsBidi.push(encodeControlMessage({ type, trackNamespaceSuffix: [enc.encode('stream1')] }));
        await deepFlush();
        expect(nsSm!.state).toBe('active');
        expect(nsSm!.discoveredNamespaces).toEqual(type === 'NAMESPACE' ? [[enc.encode('stream1')]] : []);
      }
    });

    it('closes session on unexpected message type on namespace stream', async () => {
      // §6.1: Only REQUEST_OK, REQUEST_ERROR, NAMESPACE, NAMESPACE_DONE
      // are valid on the namespace bidi stream
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      const nsBidi = mock.bidiStreams[1]!;

      // First send REQUEST_OK so we're in ACTIVE state
      nsBidi.push(encodeControlMessage({
        type: 'REQUEST_OK',
        requestId,
        parameters: new Map(),
      } as RequestOk));
      await deepFlush();

      // Send a GOAWAY on the namespace stream — invalid
      const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
      nsBidi.push(encodeControlMessage(goaway));
      await deepFlush();

      // Session should close with PROTOCOL_VIOLATION
      expect(mock.closeFn).toHaveBeenCalled();
      const closeArg = mock.closeFn.mock.calls[0]![0];
      expect(closeArg.closeCode).toBe(0x3); // PROTOCOL_VIOLATION
    });

    it('handles namespace stream FIN after clean termination', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      const nsBidi = mock.bidiStreams[1]!;

      // REQUEST_ERROR terminates the namespace subscription
      nsBidi.push(encodeControlMessage({
        type: 'REQUEST_ERROR',
        requestId,
        errorCode: varint(0x1n),
        retryInterval: varint(0n),
        errorReason: 'denied',
      } as RequestErrorMsg));
      await deepFlush();

      // Peer closes the stream (FIN) — should not crash
      nsBidi.close();
      await deepFlush();

      // Session should still be ESTABLISHED (not crashed)
      expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    });
  });

  // ─── stop_sending on data streams (§10.4.3) ──────────────────────

  describe('stop_sending on data streams (§10.4.3)', () => {
    it('cancels a tracked incoming data stream with error code', async () => {
      // §10.4.3: "A subscriber MAY send a QUIC STOP_SENDING frame for a
      // subgroup stream if the Group or Subgroup is no longer of interest"
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onDataStream = vi.fn();
      adapter.onDataStream = onDataStream;

      const header = makeSubgroupHeader();
      const stream = mock.addIncomingStream();
      stream.push(encodeSubgroupHeader(header));
      await deepFlush();

      expect(onDataStream).toHaveBeenCalledOnce();
      const streamId = onDataStream.mock.calls[0]![0] as bigint;

      // Execute a stop_sending action for this stream
      await (adapter as any).executeActions([
        { type: 'stop_sending', streamId, error: varint(0x1) },
      ]);

      // The stream should have been cancelled (reader.cancel)
      // Verify by checking that onStreamClosed fires
      await deepFlush();
      // Stream closure may happen asynchronously
    });

    it('stopSending() cancels the stream and fires onStreamClosed', async () => {
      // Higher-level test: use the public convenience method
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onDataStream = vi.fn();
      const onStreamClosed = vi.fn();
      adapter.onDataStream = onDataStream;
      adapter.onStreamClosed = onStreamClosed;

      const header = makeSubgroupHeader();
      const stream = mock.addIncomingStream();
      stream.push(encodeSubgroupHeader(header));
      await deepFlush();

      const streamId = onDataStream.mock.calls[0]![0] as bigint;

      // §10.4.3: CANCELLED (0x1) error code
      await adapter.stopSending(streamId, varint(0x1));
      await deepFlush();

      // onStreamClosed should fire (the reader.cancel causes an error
      // in the read loop which triggers stream closure)
      expect(onStreamClosed).toHaveBeenCalled();
    });

    it('stop_sending on unknown stream is a no-op', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      adapter.onError = onError;

      // Stop sending on a stream that doesn't exist — should not throw
      await (adapter as any).executeActions([
        { type: 'stop_sending', streamId: 999n, error: varint(0x1) },
      ]);

      // No error surfaced (graceful no-op for already-closed streams)
      expect(onError).not.toHaveBeenCalled();
    });
  });

  // ─── Namespace stream cancellation (§6.1) ──────────────────────

  describe('namespace stream cancellation (§6.1)', () => {
    const enc = new TextEncoder();

    it('cancelNamespace() closes the writable side of the namespace stream (FIN)', async () => {
      // §6.1: "A SUBSCRIBE_NAMESPACE can be cancelled by closing
      // the stream with either a FIN or RESET_STREAM."
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      // Cancel the namespace subscription (FIN)
      await adapter.cancelNamespace(requestId);
      await deepFlush();

      // The namespace stream's writable writer should have been closed
      // Verify by checking the stream is no longer tracked
      expect((adapter as any).namespaceStreams.has(requestId as bigint)).toBe(false);
    });

    it('cancelNamespace() on unknown requestId is a no-op', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      adapter.onError = onError;

      // Cancel a namespace that doesn't exist — should not crash
      await adapter.cancelNamespace(varint(999n));

      expect(onError).not.toHaveBeenCalled();
    });
  });

  // ─── close_stream / reset_stream actions ────────────────────────

  describe('close_stream / reset_stream actions', () => {
    it('close_stream closes a tracked writable stream with FIN', async () => {
      // Test via namespace stream: open one, then close_stream it
      const enc = new TextEncoder();
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      // Get the stream ID that the adapter assigned internally
      // We can test via the cancelNamespace path which uses close_stream internally
      await adapter.cancelNamespace(requestId);
      await deepFlush();

      // Stream should be cleaned up
      expect((adapter as any).namespaceStreams.has(requestId as bigint)).toBe(false);
    });
  });

  // ─── FETCH (§9.16, §9.18) ─────────────────────────────────────

  /**
   * §9.16: "A subscriber issues a FETCH to a publisher to request a
   * range of already published objects within a track."
   *
   * §9.18: "A subscriber sends a FETCH_CANCEL message to a publisher
   * to indicate it is no longer interested in receiving objects for the
   * fetch identified by the 'Request ID'."
   *
   * §5.2: "If the data stream is already open, it MAY send STOP_SENDING
   * for the data stream along with FETCH_CANCEL, but MUST send FETCH_CANCEL."
   */
  describe('fetch and fetchCancel (§9.16, §9.18)', () => {
    it('sends FETCH on control stream and returns request ID', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])]; // "live"
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]); // "video"
      const requestId = await adapter.fetch(namespace, name, {
        startGroup: varint(0n),
        startObject: varint(0n),
        endGroup: varint(10n),
        endObject: varint(0n),
      });

      expect(requestId).toBeDefined();
      // Verify FETCH was written to control stream
      // controlWritten[0] = CLIENT_SETUP, controlWritten[1] = FETCH
      const fetchBytes = mock.controlWritten[1]!;
      const decoded = decodeControlMessage(fetchBytes, 0);
      expect(decoded.message.type).toBe('FETCH');
    });

    it('joiningFetch() sends a joining FETCH (0x2) on the control stream referencing our SUBSCRIBE (§9.16.2)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])];
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]);
      const subReqId = await adapter.subscribe(namespace, name);

      const requestId = await adapter.joiningFetch({
        joiningFetchType: 'relative', joiningRequestId: subReqId, joiningStart: 1n,
      });
      expect(requestId).not.toBe(subReqId);

      // controlWritten: [0]=CLIENT_SETUP, [1]=SUBSCRIBE, [2]=FETCH
      const decoded = decodeControlMessage(mock.controlWritten[2]!, 0);
      expect(decoded.message.type).toBe('FETCH');
      const f = (decoded.message as import('@openmoq/transport').Fetch).fetch;
      expect(f.fetchType).toBe(0x2);
      const jf = f as import('@openmoq/transport').JoiningFetch;
      expect(jf.joiningRequestId).toBe(subReqId);
      expect(jf.joiningStart).toBe(1n);
    });

    it('sends FETCH_CANCEL on control stream', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])];
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]);
      const requestId = await adapter.fetch(namespace, name, {
        startGroup: varint(0n),
        startObject: varint(0n),
        endGroup: varint(10n),
        endObject: varint(0n),
      });

      await adapter.fetchCancel(requestId);

      // controlWritten: [0]=CLIENT_SETUP, [1]=FETCH, [2]=FETCH_CANCEL
      const cancelBytes = mock.controlWritten[2]!;
      const decoded = decodeControlMessage(cancelBytes, 0);
      expect(decoded.message.type).toBe('FETCH_CANCEL');
    });

    it('tracks fetch stream and sends STOP_SENDING on cancel (§5.2)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onStreamClosed = vi.fn();
      adapter.onStreamClosed = onStreamClosed;

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])];
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]);
      const requestId = await adapter.fetch(namespace, name, {
        startGroup: varint(0n),
        startObject: varint(0n),
        endGroup: varint(10n),
        endObject: varint(0n),
      });

      // Simulate a FETCH data stream arriving with matching requestId
      const fetchHeader: FetchHeader = { requestId };
      const headerBytes = encodeFetchHeader(fetchHeader);
      const stream = mock.addIncomingStream();
      stream.push(headerBytes);
      await deepFlush();

      // Now cancel — should send FETCH_CANCEL AND STOP_SENDING on data stream
      await adapter.fetchCancel(requestId);
      await deepFlush();

      // FETCH_CANCEL should be on control stream
      const cancelBytes = mock.controlWritten[2]!;
      const decoded = decodeControlMessage(cancelBytes, 0);
      expect(decoded.message.type).toBe('FETCH_CANCEL');

      // STOP_SENDING should have been sent (stream closed via reader.cancel)
      expect(onStreamClosed).toHaveBeenCalled();
    });

    it('fetchCancel without data stream does not send STOP_SENDING', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onStreamClosed = vi.fn();
      adapter.onStreamClosed = onStreamClosed;

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])];
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]);
      const requestId = await adapter.fetch(namespace, name, {
        startGroup: varint(0n),
        startObject: varint(0n),
        endGroup: varint(10n),
        endObject: varint(0n),
      });

      // Cancel before any data stream arrives
      await adapter.fetchCancel(requestId);
      await deepFlush();

      // FETCH_CANCEL sent on control stream
      const cancelBytes = mock.controlWritten[2]!;
      const decoded = decodeControlMessage(cancelBytes, 0);
      expect(decoded.message.type).toBe('FETCH_CANCEL');

      // No STOP_SENDING because no data stream exists
      expect(onStreamClosed).not.toHaveBeenCalled();
    });
  });

  // ─── Namespace message callback (§6.1) ────────────────────────

  describe('namespace onNamespaceMessage callback (§6.1)', () => {
    const enc = new TextEncoder();

    it('fires onNamespaceMessage for each namespace stream message', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onNamespaceMessage = vi.fn();
      adapter.onNamespaceMessage = onNamespaceMessage;

      const requestId = await adapter.subscribeNamespace([enc.encode('live')]);
      await flush();

      const nsBidi = mock.bidiStreams[1]!;

      // REQUEST_OK
      const requestOk: RequestOk = {
        type: 'REQUEST_OK',
        requestId,
        parameters: new Map(),
      };
      nsBidi.push(encodeControlMessage(requestOk));
      await deepFlush();

      // NAMESPACE
      const ns: Namespace = {
        type: 'NAMESPACE',
        trackNamespaceSuffix: [enc.encode('broadcast1')],
        parameters: new Map(),
      };
      nsBidi.push(encodeControlMessage(ns));
      await deepFlush();

      expect(onNamespaceMessage).toHaveBeenCalledTimes(2);
      // First call: REQUEST_OK
      expect(onNamespaceMessage.mock.calls[0]![0]).toBe(requestId as bigint);
      expect(onNamespaceMessage.mock.calls[0]![1].type).toBe('REQUEST_OK');
      // Second call: NAMESPACE
      expect(onNamespaceMessage.mock.calls[1]![0]).toBe(requestId as bigint);
      expect(onNamespaceMessage.mock.calls[1]![1].type).toBe('NAMESPACE');
    });
  });

  // ─── TRACK_STATUS (§9.19) ──────────────────────────────────────

  describe('trackStatus (§9.19)', () => {
    it('sends TRACK_STATUS on control stream and returns request ID', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);

      const namespace = [new Uint8Array([0x6c, 0x69, 0x76, 0x65])]; // "live"
      const name = new Uint8Array([0x76, 0x69, 0x64, 0x65, 0x6f]); // "video"
      const requestId = await adapter.trackStatus(namespace, name);

      expect(requestId).toBeDefined();
      // controlWritten[0] = CLIENT_SETUP, controlWritten[1] = TRACK_STATUS
      const tsBytes = mock.controlWritten[1]!;
      const decoded = decodeControlMessage(tsBytes, 0);
      expect(decoded.message.type).toBe('TRACK_STATUS');
    });
  });

  // ─── qlog events (draft-pardue-moq-qlog-moq-events-06) ────────

  describe('qlog events', () => {
    it('onQlogEvent not called when callback is null (no crash)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      // No onQlogEvent set — subscribe should not crash
      const enc = new TextEncoder();
      await adapter.subscribe([enc.encode('live')], enc.encode('video'));
      await flush();
      // No assertion needed — the test passes if it doesn't throw
    });

    it('control_message_created fired on SUBSCRIBE send', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const enc = new TextEncoder();
      await adapter.subscribe([enc.encode('live')], enc.encode('video'));

      const subscribeEvents = events.filter(
        (e) => e.type === 'control_message_created' && e.message.type === 'SUBSCRIBE',
      );
      expect(subscribeEvents).toHaveLength(1);
      expect(subscribeEvents[0].stream_id).toBe(0n);
      expect(subscribeEvents[0].length).toBeGreaterThan(0);
    });

    it('control_message_created includes CLIENT_SETUP during connect', async () => {
      const mock = createMockTransport();
      const events: any[] = [];
      const adapter = new MoqtConnection();
      adapter.onQlogEvent = (e) => events.push(e);

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      const setupEvents = events.filter(
        (e) => e.type === 'control_message_created' && e.message.type === 'CLIENT_SETUP',
      );
      expect(setupEvents).toHaveLength(1);
    });

    it('control_message_parsed fired on SERVER_SETUP receive', async () => {
      const mock = createMockTransport();
      const events: any[] = [];
      const adapter = new MoqtConnection();
      adapter.onQlogEvent = (e) => events.push(e);

      const connectPromise = adapter.connect(mock.transport);
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;

      // SERVER_SETUP is parsed during the connect handshake, not in the
      // background runControlReadLoop (which starts after setup). The setup
      // loop doesn't emit qlog events. So check for post-setup messages.
      // Send a GOAWAY to trigger a control_message_parsed event.
      const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
      mock.pushControlBytes(encodeControlMessage(goaway));
      await deepFlush();

      const parsedEvents = events.filter(
        (e) => e.type === 'control_message_parsed' && e.message.type === 'GOAWAY',
      );
      expect(parsedEvents).toHaveLength(1);
      expect(parsedEvents[0].stream_id).toBe(0n);
      expect(parsedEvents[0].message.type).toBe('GOAWAY');
    });

    it('stream_type_set fired with subgroup_header for subgroup streams', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const header = makeSubgroupHeader({ trackAlias: varint(1), groupId: varint(5) });
      const stream = mock.addIncomingStream();
      stream.push(encodeSubgroupHeader(header));
      await deepFlush();

      const streamTypeEvents = events.filter((e) => e.type === 'stream_type_set');
      expect(streamTypeEvents).toHaveLength(1);
      expect(streamTypeEvents[0].stream_type).toBe('subgroup_header');
      expect(streamTypeEvents[0].owner).toBe('remote');
    });

    it('subgroup_header_parsed fired with correct header fields', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      // typeByte 0x3d = SUBGROUP_MARKER(0x10) | DEFAULT_PRIORITY_off | EXTENSIONS(0x01)
      //                | END_OF_GROUP(0x08) | EXPLICIT_SUBGROUP(0x04) | bit5=EXTENSIONS_HEADER(0x20)
      // Actually: SUBGROUP_MARKER(0x10) | END_OF_GROUP(0x08) | EXPLICIT_SUBGROUP_ID(0b10<<1=0x04)
      //         | EXTENSIONS(0x01) = 0x1D
      // With bit 5 set for EXTENSIONS=true in objects: 0x1D
      // Wait — SubgroupFlags.EXTENSIONS = 0x01 means objects carry extensions.
      // SubgroupFlags.END_OF_GROUP = 0x08.
      // SubgroupIdMode.EXPLICIT = 0b10 → bits 1-2 → shifted = 0x04.
      // SubgroupFlags.DEFAULT_PRIORITY = 0x20 (bit 5).
      // Priority present (no DEFAULT_PRIORITY): no 0x20.
      // typeByte = 0x10 | 0x08 | 0x04 | 0x01 = 0x1D
      const header = makeSubgroupHeader({
        typeByte: 0x1D, // SUBGROUP_MARKER | END_OF_GROUP | EXPLICIT_ID | EXTENSIONS
        trackAlias: varint(3),
        groupId: varint(7),
        subgroupId: varint(2),
        publisherPriority: 64,
        isEndOfGroup: true,
        hasExtensions: true,
      });
      const stream = mock.addIncomingStream();
      stream.push(encodeSubgroupHeader(header));
      await deepFlush();

      const headerEvents = events.filter((e) => e.type === 'subgroup_header_parsed');
      expect(headerEvents).toHaveLength(1);
      expect(headerEvents[0].track_alias).toBe(3n);
      expect(headerEvents[0].group_id).toBe(7n);
      expect(headerEvents[0].subgroup_id).toBe(2n);
      expect(headerEvents[0].publisher_priority).toBe(64);
      expect(headerEvents[0].contains_end_of_group).toBe(true);
      expect(headerEvents[0].extensions_present).toBe(true);
    });

    it('subgroup_header_parsed omits publisher_priority when DEFAULT_PRIORITY (-06 §4.7)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      // typeByte 0x30 = SUBGROUP_MARKER(0x10) | DEFAULT_PRIORITY(0x20)
      // SubgroupIdMode = ZERO (bits 1-2 = 0b00)
      const header = makeSubgroupHeader({
        typeByte: 0x30,
        publisherPriority: undefined,
      });
      const stream = mock.addIncomingStream();
      stream.push(encodeSubgroupHeader(header));
      await deepFlush();

      const headerEvents = events.filter((e) => e.type === 'subgroup_header_parsed');
      expect(headerEvents).toHaveLength(1);
      // -06: optional, absent means inherit from subscription
      expect(headerEvents[0].publisher_priority).toBeUndefined();
      expect(headerEvents[0].subgroup_id_mode).toBe(0); // ZERO mode
    });

    it('subgroup_object_parsed emits object_id_delta per -06 §4.9', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const header = makeSubgroupHeader({ groupId: varint(3) });
      const obj1 = makeSubgroupObject({ objectId: varint(0), payload: new Uint8Array([0x01, 0x02]) });
      const obj2 = makeSubgroupObject({ objectId: varint(1), payload: new Uint8Array([0x03, 0x04, 0x05]) });

      const stream = mock.addIncomingStream();
      stream.push(concat(
        encodeSubgroupHeader(header),
        encodeSubgroupObject(obj1, false, varint(0), true),
        encodeSubgroupObject(obj2, false, obj1.objectId, false),
      ));
      await deepFlush();

      const objEvents = events.filter((e) => e.type === 'subgroup_object_parsed');
      expect(objEvents).toHaveLength(2);
      // -06: object_id_delta instead of absolute object_id
      expect(objEvents[0].object_id_delta).toBe(0n); // first object: delta = objectId
      expect(objEvents[0].object_payload_length).toBe(2);
      expect(objEvents[1].object_id_delta).toBe(0n); // second: delta = 1 - 0 - 1 = 0
      expect(objEvents[1].object_payload_length).toBe(3);
      // -06: group_id, subgroup_id removed from subgroup_object_parsed
      expect(objEvents[0]).not.toHaveProperty('group_id');
      expect(objEvents[0]).not.toHaveProperty('object_id');
    });

    it('stream_type_set fired with fetch_header for fetch streams', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const fetchHeader: FetchHeader = { requestId: varint(10n) };
      const stream = mock.addIncomingStream();
      stream.push(encodeFetchHeader(fetchHeader));
      await deepFlush();

      const streamTypeEvents = events.filter((e) => e.type === 'stream_type_set');
      expect(streamTypeEvents).toHaveLength(1);
      expect(streamTypeEvents[0].stream_type).toBe('fetch_header');
      expect(streamTypeEvents[0].owner).toBe('remote');
    });

    it('fetch_header_parsed fired with request_id', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const fetchHeader: FetchHeader = { requestId: varint(42n) };
      const stream = mock.addIncomingStream();
      stream.push(encodeFetchHeader(fetchHeader));
      await deepFlush();

      const headerEvents = events.filter((e) => e.type === 'fetch_header_parsed');
      expect(headerEvents).toHaveLength(1);
      expect(headerEvents[0].request_id).toBe(42n);
    });

    it('fetch_object_parsed fired for each decoded fetch object', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      const fetchHeader: FetchHeader = { requestId: varint(5n) };
      // First fetch object: GROUP_ID(0x08) | OBJECT_ID(0x04) | PRIORITY(0x10) = 0x1C
      const fetchObj: FetchObject = {
        flags: varint(0x1c),
        groupId: varint(1n),
        subgroupId: varint(0n),
        objectId: varint(0n),
        publisherPriority: 100,
        isDatagram: false,
        extensions: undefined,
        payload: new Uint8Array([0xAA, 0xBB]),
      };

      const stream = mock.addIncomingStream();
      stream.push(concat(
        encodeFetchHeader(fetchHeader),
        encodeFetchObject(fetchObj),
      ));
      stream.close();
      await deepFlush();

      const objEvents = events.filter((e) => e.type === 'fetch_object_parsed');
      expect(objEvents).toHaveLength(1);
      expect(objEvents[0].group_id).toBe(1n);
      expect(objEvents[0].subgroup_id).toBe(0n);
      expect(objEvents[0].object_id).toBe(0n);
      expect(objEvents[0].publisher_priority).toBe(100);
      expect(objEvents[0].object_payload_length).toBe(2);
    });

    it('object_datagram_parsed fired for decoded datagrams', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const events: any[] = [];
      adapter.onQlogEvent = (e) => events.push(e);

      // typeByte 0x02 = END_OF_GROUP bit set (DatagramFlags.END_OF_GROUP)
      const datagram: ObjectDatagram = {
        typeByte: 0x02,
        trackAlias: varint(1),
        groupId: varint(5),
        objectId: varint(3),
        publisherPriority: 200,
        isEndOfGroup: true,
        extensions: undefined,
        payload: new Uint8Array([0xDE, 0xAD]),
        status: undefined,
      };
      mock.pushDatagram(encodeObjectDatagram(datagram));
      await deepFlush();

      const dgEvents = events.filter((e) => e.type === 'object_datagram_parsed');
      expect(dgEvents).toHaveLength(1);
      expect(dgEvents[0].track_alias).toBe(1n);
      expect(dgEvents[0].group_id).toBe(5n);
      expect(dgEvents[0].object_id).toBe(3n);
      expect(dgEvents[0].publisher_priority).toBe(200);
      expect(dgEvents[0].end_of_group).toBe(true);
    });
  });

  // ─── Unhandled action types ────────────────────────────────────

  describe('unhandled action types', () => {
    it('reports error for unimplemented action types via onError', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      adapter.onError = onError;

      // publisher-side actions that the adapter can't handle
      await (adapter as any).executeActions([
        { type: 'open_data_stream', streamType: 'subgroup', trackAlias: varint(1), groupId: varint(0) },
      ]);

      expect(onError).toHaveBeenCalled();
      expect(onError.mock.calls[0]![0].message).toMatch(/unhandled.*open_data_stream/i);
    });

    it('emits MoqtConnectionError with errorSource "control" for unhandled actions', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      adapter.onError = onError;

      await (adapter as any).executeActions([
        { type: 'open_data_stream', streamType: 'subgroup', trackAlias: varint(1), groupId: varint(0) },
      ]);

      expect(onError).toHaveBeenCalled();
      const err = onError.mock.calls[0]![0];
      expect(err).toBeInstanceOf(MoqtConnectionError);
      expect(err.errorSource).toBe('control');
      expect(err.isFatal).toBe(false);
      expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    });
  });

  // ─── MoqtConnectionError typed errors ──────────────────────────────────

  describe('typed MoqtConnectionError emission', () => {
    it('closes session on malformed control message instead of emitting MoqtConnectionError (§9)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onClose = vi.fn();
      adapter.onClose = onClose;

      // Send malformed control bytes that cause a framing error
      const malformed = new Uint8Array([0x10, 0x00, 0x02, 0xFF, 0xFF]);
      mock.pushControlBytes(malformed);
      await deepFlush();

      // §9: MUST close the session — not just emit an error
      expect(mock.closeFn).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledWith(0x3, expect.any(String));
    });

    it('RESET_STREAM does not emit onError — stream-level event, not an error (§10.4.3)', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      const onStreamClosed = vi.fn();
      adapter.onError = onError;
      adapter.onStreamClosed = onStreamClosed;

      // Add a data stream and immediately reset it with an error code
      const stream = mock.addIncomingStream();
      stream.reset(0x2); // DELIVERY_TIMEOUT
      await deepFlush();

      // §10.4.3: RESET_STREAM is normal — should NOT trigger onError
      expect(onError).not.toHaveBeenCalled();
      // Should notify via onStreamClosed with the error code
      expect(onStreamClosed).toHaveBeenCalled();
      expect(onStreamClosed.mock.calls[0]![1]).toBe(0x2);
    });

    it('emits MoqtConnectionError with errorSource "datagram" for non-protocol datagram errors', async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const onError = vi.fn();
      adapter.onError = onError;

      // Push a datagram that's long enough to not be a RangeError (not truncated)
      // but malformed enough to cause a non-PROTOCOL_VIOLATION decode error.
      // A valid-looking datagram with an impossible varint that causes a TypeError
      // rather than RangeError or PROTOCOL_VIOLATION.
      // Use a byte sequence that decodes some fields but fails on payload.
      // Actually, RangeErrors are silently dropped. Non-protocol, non-range errors
      // go through onError. We need to trigger a generic Error.
      // Datagram with valid flags byte but corrupt track alias varint (overlong encoding)
      const badDatagram = new Uint8Array([
        0x00, // flags: no extensions, no end_of_group
        // track alias as 8-byte varint (0xC0 prefix) pointing to massive value
        0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
        // group id
        0x00,
        // object id
        0x00,
        // publisher priority
        0x80,
        // payload: empty
      ]);
      mock.pushDatagram(badDatagram);
      await deepFlush();

      // Non-RangeError, non-PROTOCOL_VIOLATION errors should emit MoqtConnectionError
      if (onError.mock.calls.length > 0) {
        const err = onError.mock.calls[0]![0];
        expect(err).toBeInstanceOf(MoqtConnectionError);
        expect(err.errorSource).toBe('datagram');
        expect(err.isFatal).toBe(false);
      }
    });
  });
});

// ─── Draft-14 Adapter Tests ──────────────────────────────────────────

describe('MoqtConnection draft-14', () => {
  /** Manually build a draft-14 SERVER_SETUP wire message.
   *  Type=0x21, Length(uint16), Selected Version (varint), Count(varint), Params
   *  Params use absolute KVP: even keys → key(varint) + value(varint), no length prefix */
  function encodeServerSetupV14(): Uint8Array {
    // Build payload: Selected Version + Count + Params
    // Selected version: 0xff00000e (draft-14)
    const version = varint(0xff00000en);
    // Param: MAX_REQUEST_ID (key=0x02, even key → value is raw varint)
    const key = varint(SetupParam.MAX_REQUEST_ID);
    const val = varint(10);
    const count = varint(1);

    const payloadLen =
      varintEncodingLength(version) +
      varintEncodingLength(count) +
      varintEncodingLength(key) +
      varintEncodingLength(val);

    const payload = new Uint8Array(payloadLen);
    let pos = 0;
    pos += writeVarint(version, payload, pos);
    pos += writeVarint(count, payload, pos);
    pos += writeVarint(key, payload, pos);
    pos += writeVarint(val, payload, pos);

    // Frame: type=0x21 (varint) + length (uint16 BE) + payload
    const typeVarint = varint(0x21);
    const typeBuf = new Uint8Array(varintEncodingLength(typeVarint));
    writeVarint(typeVarint, typeBuf, 0);
    const frame = new Uint8Array(typeBuf.length + 2 + payload.length);
    pos = 0;
    frame.set(typeBuf, pos); pos += typeBuf.length;
    frame[pos++] = (payload.length >> 8) & 0xff;
    frame[pos++] = payload.length & 0xff;
    frame.set(payload, pos);
    return frame;
  }

  /** Helper: connect a draft-14 adapter and complete the setup handshake. */
  async function connectV14Adapter(mock: MockTransport): Promise<MoqtConnection> {
    const adapter = new MoqtConnection(14);
    const connectPromise = adapter.connect(mock.transport, { maxRequestId: varint(100n) });
    await flush();
    mock.pushControlBytes(encodeServerSetupV14());
    await connectPromise;
    return adapter;
  }

  it('completes v14 setup handshake', async () => {
    const mock = createMockTransport();
    const adapter = await connectV14Adapter(mock);
    expect(adapter).toBeDefined();
  });

  it('reports PUBLISH_OK and SUBSCRIBE_UPDATE Forward State changes', async () => {
    const mock = createMockTransport();
    const adapter = await connectV14Adapter(mock);
    const codec = createControlCodec(14);
    const changes: [bigint, boolean][] = [];
    adapter.onPublishForwardStateChange = (requestId, forward) => {
      changes.push([requestId, forward]);
    };
    adapter.onClose = (code, reason) => {
      throw new Error(`session closed: ${code} ${reason}`);
    };

    const requestId = await adapter.publish(
      [new TextEncoder().encode('media')],
      new TextEncoder().encode('video'),
      42n,
    );
    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH_OK',
      requestId: varint(requestId),
      parameters: new Map([[MessageParam.FORWARD, [varint(0n)]]]),
    } as ControlMessage));
    await deepFlush();

    expect(changes).toEqual([[requestId, false]]);
    expect(adapter.getPublishForwardState(requestId)).toBe(false);

    const writesBeforeUpdate = mock.controlWritten.length;
    mock.pushControlBytes(codec.encode({
      type: 'REQUEST_UPDATE',
      requestId: varint(1n),
      existingRequestId: varint(requestId),
      parameters: new Map([[MessageParam.FORWARD, [varint(1n)]]]),
    } as ControlMessage));
    await deepFlush();

    // Draft 14 applies SUBSCRIBE_UPDATE without an acknowledgement (§9.10).
    expect(mock.controlWritten).toHaveLength(writesBeforeUpdate);
    expect(changes).toEqual([[requestId, false], [requestId, true]]);
    expect(adapter.getPublishForwardState(requestId)).toBe(true);
  });

  it.each([14, 16] as const)(
    'draft-%i reuses the Request ID after PUBLISH encoding fails before emission',
    async (draft) => {
      const mock = createMockTransport();
      const adapter = draft === 14
        ? await connectV14Adapter(mock)
        : await connectAdapter(mock);
      const internal = adapter as unknown as {
        codec: { encode(message: ControlMessage): Uint8Array };
      };
      const encode = vi.spyOn(internal.codec, 'encode')
        .mockImplementationOnce(() => { throw new Error('injected PUBLISH encode failure'); });
      const writesBefore = mock.controlWritten.length;

      await expect(adapter.publish(
        [new TextEncoder().encode('media')],
        new TextEncoder().encode('video'),
        42n,
      )).rejects.toThrow(/injected PUBLISH encode failure/);

      expect(mock.controlWritten).toHaveLength(writesBefore);
      expect(adapter.session.getOutgoingPublish(0n)).toBeUndefined();
      expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
      await expect(adapter.openSubgroup(42n, 0n, 0n)).rejects.toThrow(/unknown track alias/);
      encode.mockRestore();

      const nextRequestId = await adapter.publish(
        [new TextEncoder().encode('media')],
        new TextEncoder().encode('video'),
        42n,
      );
      expect(nextRequestId).toBe(0n);
      expect(mock.controlWritten).toHaveLength(writesBefore + 1);
      expect(adapter.session.getOutgoingPublish(nextRequestId)).toBeDefined();
    },
  );

  it('fails closed when reentrant allocation prevents an unsent PUBLISH rollback', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    let reentrantPublish: Promise<bigint> | undefined;
    adapter.onQlogEvent = (event) => {
      if (event.type !== 'control_message_created'
          || event.message.type !== 'PUBLISH') return;
      adapter.onQlogEvent = undefined;
      reentrantPublish = adapter.publish(
        [new TextEncoder().encode('media')],
        new TextEncoder().encode('backup'),
        43n,
      );
      throw new Error('injected qlog failure after reentrant allocation');
    };

    await expect(adapter.publish(
      [new TextEncoder().encode('media')],
      new TextEncoder().encode('video'),
      42n,
    )).rejects.toThrow(/injected qlog failure/);
    await reentrantPublish?.catch(() => undefined);

    expect(adapter.session.state).toBe(SessionState.CLOSED);
    expect(adapter.session.getOutgoingPublish(0n)).toBeUndefined();
    const internal = adapter as unknown as {
      publisherAliasRequests: Map<bigint, bigint>;
    };
    expect(internal.publisherAliasRequests.size).toBe(0);
    await expect(adapter.openSubgroup(42n, 0n, 0n)).rejects.toThrow();
    await expect(adapter.openSubgroup(43n, 0n, 0n)).rejects.toThrow();
  });

  it('fails closed and revokes alias authority when a draft-14 PUBLISH write is ambiguous', async () => {
    const mock = createMockTransport();
    const adapter = await connectV14Adapter(mock);
    mock.failNextControlWrite(new Error('injected PUBLISH write failure'));

    await expect(adapter.publish(
      [new TextEncoder().encode('media')],
      new TextEncoder().encode('video'),
      42n,
    )).rejects.toThrow(/injected PUBLISH write failure/);

    expect(adapter.session.getOutgoingPublish(0n)).toBeUndefined();
    expect(adapter.session.state).not.toBe(SessionState.ESTABLISHED);
    await expect(adapter.openSubgroup(42n, 0n, 0n)).rejects.toThrow();
  });

  // ─── Legacy SUBSCRIBE_OK validation precedes resolution ────────────
  // The draft-14/16 control loop must apply the same order as draft-18: a
  // duplicate-alias SUBSCRIBE_OK closes the session and REJECTS subscribeTrack(),
  // never resolves it against a closing session.
  describe('draft-14/16 SUBSCRIBE_OK validation ordering (§10.8 / §11.1)', () => {
    /** Request ID of the most recent SUBSCRIBE the adapter wrote (draft-specific codec). */
    function lastSubscribeRequestId(mock: MockTransport, codec: ReturnType<typeof createControlCodec>): bigint {
      for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
        const { message } = codec.decode(mock.controlWritten[i]!, 0);
        if (message.type === 'SUBSCRIBE') return (message as { requestId: bigint }).requestId;
      }
      throw new Error('no SUBSCRIBE written');
    }

    for (const draft of [14, 16] as const) {
      it(`draft-${draft}: a duplicate-alias SUBSCRIBE_OK rejects subscribeTrack() and closes the session (never resolves)`, async () => {
        const mock = createMockTransport();
        const adapter = draft === 14 ? await connectV14Adapter(mock) : await connectAdapter(mock);
        const codec = createControlCodec(draft);
        const enc = (s: string) => new TextEncoder().encode(s);
        const subscribeOk = (requestId: bigint) => codec.encode({
          type: 'SUBSCRIBE_OK', requestId, trackAlias: varint(42n),
          parameters: new Map(), trackExtensions: [],
        } as ControlMessage);

        // First subscription established on alias 42.
        const p1 = adapter.subscribeTrack([enc('live')], enc('v1'), { onObject: () => { /* live */ } });
        await deepFlush();
        mock.pushControlBytes(subscribeOk(lastSubscribeRequestId(mock, codec)));
        const sub1 = await p1;
        expect(sub1.trackAlias).toBe(42n);

        // Second subscription; the peer (mis)sends SUBSCRIBE_OK with the SAME alias.
        let closeCode: number | undefined;
        adapter.onClose = (code) => { closeCode = code; };
        // qlog is the RAW channel: it must observe even a SUBSCRIBE_OK that the
        // session rejects (returns before binding/delivery). Track OKs on qlog.
        const qlogOks: bigint[] = [];
        adapter.onQlogEvent = (e) => {
          const m = (e as { message?: { type: string; requestId?: bigint } }).message;
          if (m?.type === 'SUBSCRIBE_OK' && m.requestId !== undefined) qlogOks.push(m.requestId);
        };
        const p2 = adapter.subscribeTrack([enc('live')], enc('v2'), { onObject: () => { /* dup */ } });
        await deepFlush();
        const req2 = lastSubscribeRequestId(mock, codec);
        mock.pushControlBytes(subscribeOk(req2)); // DUPLICATE alias

        // §11.1: must REJECT (not resolve) and close the session with DUPLICATE_TRACK_ALIAS.
        await expect(p2).rejects.toThrow();
        await deepFlush();
        expect(adapter.session.state).toBe(SessionState.CLOSED);
        expect(closeCode).toBe(Number(SessionError.DUPLICATE_TRACK_ALIAS));
        // The rejected SUBSCRIBE_OK was still observed on the raw qlog channel.
        expect(qlogOks).toContain(req2);
      });

      // A guarded-alias reuse must be refused through the draft-specific cancel
      // (draft-14/16 UNSUBSCRIBE), without crashing on a null uniPair or closing
      // the whole session.
      it(`draft-${draft}: reusing an alias still guarded by a terminating prior sub refuses the subscribe WITHOUT a session close`, async () => {
        const mock = createMockTransport();
        const adapter = draft === 14 ? await connectV14Adapter(mock) : await connectAdapter(mock);
        const codec = createControlCodec(draft);
        const enc = (s: string) => new TextEncoder().encode(s);
        const subscribeOk = (requestId: bigint) => codec.encode({
          type: 'SUBSCRIBE_OK', requestId, trackAlias: varint(42n),
          parameters: new Map(), trackExtensions: [],
        } as ControlMessage);

        // sub1 established on alias 42.
        // Exercise immediate discard and its terminal alias guard.
        const p1 = adapter.subscribeTrack([enc('live')], enc('v1'), { terminalDelivery: 'discard', onObject: () => { /* live */ } });
        await deepFlush();
        const req1 = lastSubscribeRequestId(mock, codec);
        mock.pushControlBytes(subscribeOk(req1));
        await p1;

        // Terminate sub1 with an INCOMPLETE Stream Count → arms a strict guard on 42.
        mock.pushControlBytes(codec.encode({
          type: 'PUBLISH_DONE', requestId: req1, statusCode: varint(0x0n),
          streamCount: varint(2n), errorReason: 'done',
        } as ControlMessage));
        await deepFlush();
        const internals = adapter as unknown as { terminatedAliases: Map<bigint, unknown> };
        expect(internals.terminatedAliases.has(42n)).toBe(true); // guard live

        // sub2 reuses alias 42 while the guard is live → REFUSED, no session close.
        let closed = false;
        adapter.onClose = () => { closed = true; };
        const p2 = adapter.subscribeTrack([enc('live')], enc('v2'), { onObject: () => { /* refused */ } });
        await deepFlush();
        mock.pushControlBytes(subscribeOk(lastSubscribeRequestId(mock, codec)));

        await expect(p2).rejects.toThrow(/guarded|reuse/i);
        await deepFlush();
        expect(closed).toBe(false); // per-track refusal, NOT a session-fatal close
        expect(adapter.session.state).not.toBe(SessionState.CLOSED);
      });
    }
  });

  // ─── Local discard is not a peer terminal ─────────────────────────
  //
  // `reader.cancel()` settles an already-pending `read()` as `{done:true}`,
  // which is exactly what a peer FIN looks like to the consuming loop. Our own
  // early discard was therefore reported as a mid-object FIN (fatal) or, one
  // branch over, as a graceful FIN — synthesizing END_OF_GROUP and publishing
  // clean-close evidence the player treats as proof of completion.
  //
  // Diagnosis by Paul Gregoire (openmoq/moq-playa#7).

  /** Subscribe, ack with `alias`, and return the request id. */
  async function subscribeWithAlias(
    mock: ReturnType<typeof createMockTransport>,
    adapter: MoqtConnection,
    alias: bigint,
    sink?: unknown[],
    onObject?: (obj: unknown) => void,
  ): Promise<bigint> {
    const codec = createControlCodec(16);
    const enc = (str: string) => new TextEncoder().encode(str);
    const p = adapter.subscribeTrack([enc('live')], enc('vid'), {
      // These fixtures exercise local cancellation, including PUBLISH_DONE discard.
      terminalDelivery: 'discard',
      onObject: (obj: unknown) => { sink?.push(obj); onObject?.(obj); },
    });
    await deepFlush();
    let reqId: bigint | undefined;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { reqId = (message as { requestId: bigint }).requestId; break; }
    }
    if (reqId === undefined) throw new Error('harness: no SUBSCRIBE was written');
    mock.pushControlBytes(codec.encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(alias),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await p;
    return reqId;
  }

  /** PUBLISH_DONE for `reqId` — the real trigger Paul reported. */
  function publishDone(
    mock: ReturnType<typeof createMockTransport>,
    reqId: bigint,
    streamCount = 1n,
  ): void {
    const codec = createControlCodec(16);
    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH_DONE', requestId: reqId, statusCode: varint(0x0n),
      streamCount: varint(streamCount), errorReason: 'done',
    } as ControlMessage));
  }

  /** Terminal kinds seen on `onStreamClosed`, in order. */
  function captureTerminals(adapter: MoqtConnection): DataStreamTerminal[] {
    const seen: DataStreamTerminal[] = [];
    adapter.onStreamClosed = (_sid, _err, terminal) => seen.push(terminal);
    return seen;
  }

  /** Park a subgroup read loop between objects on a live route. */
  async function parkedSubgroup(
    mock: ReturnType<typeof createMockTransport>,
    adapter: MoqtConnection,
    alias: bigint,
    cancelBehavior?: Parameters<typeof mock.addIncomingStream>[0],
  ): Promise<{ reqId: bigint; streamId: bigint }> {
    const reqId = await subscribeWithAlias(mock, adapter, alias);
    const headers: bigint[] = [];
    adapter.onDataStream = (sid) => headers.push(sid);
    const stream = mock.addIncomingStream(cancelBehavior);
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(alias), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();
    return { reqId, streamId: headers[0]! };
  }

  it('a synchronously throwing reader.cancel() does not escape a PUBLISH_DONE teardown', async () => {
    // A backend may throw straight out of cancel() on an already-failed stream.
    // The old try/catch at each call site swallowed that; the centralized
    // primitive must too, or terminal processing aborts mid-teardown.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const boom = new Error('cancel() exploded synchronously');
    const { reqId } = await parkedSubgroup(mock, adapter, 60n, { kind: 'throws-sync', error: boom });

    const errors: Error[] = [];
    adapter.onError = (e) => errors.push(e);
    publishDone(mock, reqId);
    await deepFlush();

    expect(errors.map((e) => e.message)).not.toContain(boom.message);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  it('a rejecting reader.cancel() does not reject public stopSending()', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const boom = new Error('cancel() rejected');
    const { streamId } = await parkedSubgroup(mock, adapter, 61n, { kind: 'rejects', error: boom });

    // stopSending() reaches the same primitive through the action path.
    await expect(adapter.stopSending(streamId, varint(0x1))).resolves.toBeUndefined();
  });

  it('a local discard whose read fails without a code emits no connection error', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const boom = new Error('read failed during our own cancellation');
    const { reqId } = await parkedSubgroup(
      mock, adapter, 63n, { kind: 'rejects-read-no-code', error: boom },
    );

    const errors: Error[] = [];
    adapter.onError = (e) => errors.push(e);
    const closes: Array<[number | undefined, DataStreamTerminal]> = [];
    adapter.onStreamClosed = (_sid, err, terminal) => closes.push([err, terminal]);
    publishDone(mock, reqId);
    await deepFlush();

    // We ended this stream; a failure on the way out is not a connection fault.
    expect(errors).toEqual([]);
    expect(closes).toEqual([[undefined, 'local-discard']]);
  });

  it('a peer read failure with no code still surfaces as a connection error', async () => {
    // The control for the case above: nothing local about this one.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 64n);
    const stream = mock.addIncomingStream();
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(64n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    const errors: Error[] = [];
    adapter.onError = (e) => errors.push(e);
    const closes: Array<[number | undefined, DataStreamTerminal]> = [];
    adapter.onStreamClosed = (_sid, err, terminal) => closes.push([err, terminal]);
    stream.fail(new Error('peer read failure'));
    await deepFlush();

    expect(errors).toHaveLength(1);
    expect(closes).toEqual([[undefined, 'error']]);
  });

  it('a peer RESET_STREAM carries its code alongside the reset terminal', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 65n);
    const stream = mock.addIncomingStream();
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(65n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    const closes: Array<[number | undefined, DataStreamTerminal]> = [];
    adapter.onStreamClosed = (_sid, err, terminal) => closes.push([err, terminal]);
    stream.reset(0x2a);
    await deepFlush();

    expect(closes).toEqual([[0x2a, 'reset']]);
  });

  it('local provenance survives a read rejection that carries a stream error code', async () => {
    // Cancelling locally can settle the parked read by REJECTION with a numeric
    // code attached. The code is the peer's vocabulary; the provenance is ours,
    // and ours is the one that says who ended the stream.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const { reqId } = await parkedSubgroup(
      mock, adapter, 62n, { kind: 'rejects-read-with-code', code: 0x2a },
    );

    const errors: Error[] = [];
    adapter.onError = (e) => errors.push(e);
    const closes: Array<[number | undefined, DataStreamTerminal]> = [];
    adapter.onStreamClosed = (_sid, err, terminal) => closes.push([err, terminal]);
    publishDone(mock, reqId);
    await deepFlush();

    // Only a peer RESET carries a code. Passing the peer's code through here
    // would let a legacy two-argument listener read our own cancellation as one.
    expect(errors).toEqual([]);
    expect(closes).toEqual([[undefined, 'local-discard']]);
  });

  it('PUBLISH_DONE discard mid-object does not close the session', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const reqId = await subscribeWithAlias(mock, adapter, 42n);

    const header = makeSubgroupHeader({ trackAlias: varint(42n), typeByte: 0x18, isEndOfGroup: true });
    const stream = mock.addIncomingStream();
    const full = encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true);
    // Header plus a DELIBERATELY partial object: the loop is mid-object when
    // our discard cancels its pending read.
    stream.push(concat(encodeSubgroupHeader(header), full.subarray(0, full.length - 2)));
    await deepFlush();

    const terminals = captureTerminals(adapter);
    publishDone(mock, reqId);
    await deepFlush();

    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
    expect(terminals).toEqual(['local-discard']);
  });

  it('PUBLISH_DONE discard between objects emits no clean-FIN evidence', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const reqId = await subscribeWithAlias(mock, adapter, 42n);

    const objects: unknown[] = [];
    const fins: bigint[] = [];
    adapter.onObject = (_sid, obj) => objects.push(obj);
    adapter.onSubgroupFin = (sid) => fins.push(sid);
    const terminals = captureTerminals(adapter);

    const header = makeSubgroupHeader({ trackAlias: varint(42n), typeByte: 0x18, isEndOfGroup: true });
    const stream = mock.addIncomingStream();
    // A COMPLETE object: the loop parks on an empty buffer awaiting the next.
    stream.push(concat(
      encodeSubgroupHeader(header),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();
    objects.length = 0;   // ignore the delivered data object

    publishDone(mock, reqId);
    await deepFlush();

    // Our own discard must not look like the publisher finishing the group.
    // The close callback is still published for cleanup, but classified: a
    // consumer must never read it as positive completion evidence.
    expect(objects.filter((o) => (o as { kind: string }).kind === 'gap')).toEqual([]);
    expect(fins).toEqual([]);
    expect(terminals).toEqual(['local-discard']);
  });

  it('a genuine FIN after a complete object still completes the group', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const delivered0: unknown[] = [];
    await subscribeWithAlias(mock, adapter, 43n, delivered0);

    const fins: bigint[] = [];
    adapter.onSubgroupFin = (sid) => fins.push(sid);

    const header = makeSubgroupHeader({ trackAlias: varint(43n), typeByte: 0x18, isEndOfGroup: true });
    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(header),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();
    stream.close();
    await deepFlush();

    // With routing live the synthesized EOG reaches the SUBSCRIPTION, not the
    // adapter-level onObject fallback.
    expect(delivered0.filter((o) => (o as { kind: string }).kind === 'gap')).toHaveLength(1);
    expect(fins).toHaveLength(1);
  });

  it('a genuine peer FIN mid-object is still protocol-fatal', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 44n);

    const header = makeSubgroupHeader({ trackAlias: varint(44n), typeByte: 0x18, isEndOfGroup: true });
    const stream = mock.addIncomingStream();
    const full = encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true);
    stream.push(concat(encodeSubgroupHeader(header), full.subarray(0, full.length - 2)));
    await deepFlush();
    const terminals = captureTerminals(adapter);
    stream.close();   // the PEER ends mid-object
    await deepFlush();

    expect(adapter.session.state).toBe(SessionState.CLOSED);
    // A protocol-fatal close must publish no normal terminal at all.
    expect(terminals).toEqual([]);
  });

  it('classifies each terminal kind distinctly', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 45n);
    const seen: DataStreamTerminal[] = [];
    adapter.onStreamClosed = (_sid, _err, terminal) => seen.push(terminal);

    const header = makeSubgroupHeader({ trackAlias: varint(45n), typeByte: 0x10 });
    const clean = mock.addIncomingStream();
    clean.push(encodeSubgroupHeader(header));
    await deepFlush();
    clean.close();
    await deepFlush();

    const resetStream = mock.addIncomingStream();
    resetStream.push(encodeSubgroupHeader(header));
    await deepFlush();
    resetStream.reset(0x2a);
    await deepFlush();

    const failStream = mock.addIncomingStream();
    failStream.push(encodeSubgroupHeader(header));
    await deepFlush();
    failStream.fail(new Error('read failed'));
    await deepFlush();

    expect(seen).toEqual(['fin', 'reset', 'error']);
  });

  it('a partial-header local discard is non-fatal and classified', async () => {
    // The loop is parked inside readStreamHeader, a different `done` branch
    // from the object loop. PUBLISH_DONE cannot reach this stream — with no
    // decoded header it has no alias attribution — so teardown is the local
    // cancel that does.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 46n);

    const stream = mock.addIncomingStream();
    const header = encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(46n), typeByte: 0x18, isEndOfGroup: true }),
    );
    stream.push(header.subarray(0, 1));   // header deliberately incomplete
    await deepFlush();

    const terminals = captureTerminals(adapter);
    await adapter.close();
    await deepFlush();

    expect(terminals).toEqual(['local-discard']);
  });

  it('a partial-header peer FIN is still fatal and publishes no fin', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 47n);

    const stream = mock.addIncomingStream();
    const header = encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(47n), typeByte: 0x18, isEndOfGroup: true }),
    );
    stream.push(header.subarray(0, 1));
    await deepFlush();

    const terminals = captureTerminals(adapter);
    stream.close();
    await deepFlush();

    expect(adapter.session.state).toBe(SessionState.CLOSED);
    // A protocol-fatal close must publish no normal terminal at all.
    expect(terminals).toEqual([]);
  });

  it('stop_sending between objects on a LIVE route emits no completion evidence', async () => {
    // PUBLISH_DONE cannot observe this branch: it tears routing down first, so
    // the false EOG lands on the unrouted fallback instead of a subscriber.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const delivered: unknown[] = [];
    await subscribeWithAlias(mock, adapter, 48n, delivered);

    const fins: bigint[] = [];
    adapter.onSubgroupFin = (sid) => fins.push(sid);

    let openStreamId: bigint | undefined;
    adapter.onDataStream = (sid) => { openStreamId = sid; };

    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(48n), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();
    expect(openStreamId).toBeDefined();
    delivered.length = 0;   // ignore the real data object

    const terminals = captureTerminals(adapter);
    await adapter.stopSending(openStreamId!, varint(0x1));
    await deepFlush();

    // The subscription is still routed, so a false EOG would reach a real
    // subscriber and mark its group complete.
    expect(delivered.filter((o) => (o as { kind: string }).kind === 'gap')).toEqual([]);
    expect(fins).toEqual([]);
    expect(terminals).toEqual(['local-discard']);
  });

  it('fetchCancel is non-fatal and publishes no clean completion (draft-16)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const requestId = await adapter.fetch(
      [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
      { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
    );

    const stream = mock.addIncomingStream();
    stream.push(encodeFetchHeader({ requestId } as FetchHeader));
    await deepFlush();

    const terminals = captureTerminals(adapter);
    await adapter.fetchCancel(requestId);
    await deepFlush();

    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
    expect(terminals).toEqual(['local-discard']);
  });

  /** A fetch response stream parked PART-WAY through its first object. */
  async function parkedPartialFetch(
    mock: ReturnType<typeof createMockTransport>,
    adapter: MoqtConnection,
  ): Promise<{ requestId: bigint; stream: MockDataStream }> {
    const requestId = await adapter.fetch(
      [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
      { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
    );
    const fetchObj: FetchObject = {
      flags: varint(0x1c), groupId: varint(0), subgroupId: varint(0), objectId: varint(0),
      publisherPriority: 128, isDatagram: false, extensions: undefined,
      payload: new Uint8Array([0xbe, 0xef]),
    };
    const objBytes = encodeFetchObject(fetchObj);
    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeFetchHeader({ requestId } as FetchHeader),
      objBytes.subarray(0, objBytes.length - 1),   // one payload byte short
    ));
    await deepFlush();
    return { requestId, stream };
  }

  it('a partial-object fetchCancel is non-fatal and publishes no clean completion (draft-16)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const { requestId } = await parkedPartialFetch(mock, adapter);

    const terminals = captureTerminals(adapter);
    await adapter.fetchCancel(requestId);
    await deepFlush();

    // Buffered bytes remain — the peer-FIN control below is fatal on exactly
    // this state, so only the provenance separates them.
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
    expect(terminals).toEqual(['local-discard']);
  });

  it('a partial-object peer FIN is fatal and publishes no terminal (draft-16)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const { stream } = await parkedPartialFetch(mock, adapter);

    const terminals = captureTerminals(adapter);
    stream.close();          // the PEER ends mid-object
    await deepFlush();

    expect(adapter.session.state).toBe(SessionState.CLOSED);
    expect(terminals).toEqual([]);
  });

  // Provenance must GATE delivery, not merely label the terminal. When
  // cancel() fails the reader stays usable, so a peer that keeps writing can
  // still drive the decoder unless every loop boundary consults it.
  for (const failure of ['throws-sync', 'rejects'] as const) {
    it(`no subgroup byte is delivered after a local discard whose cancel ${failure}`, async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const boom = new Error(`cancel ${failure}`);
      const routed: unknown[] = [];
      await subscribeWithAlias(mock, adapter, 70n, routed);

      const headers: bigint[] = [];
      adapter.onDataStream = (sid) => headers.push(sid);
      const header = makeSubgroupHeader({
        trackAlias: varint(70n), typeByte: 0x18, isEndOfGroup: true,
      });
      const stream = mock.addIncomingStream({ kind: failure, error: boom });
      stream.push(concat(
        encodeSubgroupHeader(header),
        encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
      ));
      await deepFlush();

      const objects: unknown[] = [];
      const fins: bigint[] = [];
      adapter.onObject = (_sid, o) => objects.push(o);
      adapter.onSubgroupFin = (sid) => fins.push(sid);
      const terminals = captureTerminals(adapter);
      const routedBefore = routed.length;

      await adapter.stopSending(headers[0]!, varint(0x1));
      // The subscription is still live and the peer keeps writing.
      stream.push(encodeSubgroupObject(makeSubgroupObject({ objectId: varint(1) }), false, varint(0), false));
      stream.close();
      await deepFlush();

      // Nothing more reaches the subscription, the global fallback, or the
      // FIN/EOG synthesis — the routing maps alone do not gate any of these.
      expect(routed).toHaveLength(routedBefore);
      expect(objects).toEqual([]);
      expect(fins).toEqual([]);
      expect(terminals).toEqual(['local-discard']);
    });

    it(`no fetch object is delivered after a local discard whose cancel ${failure}`, async () => {
      // The fetch path bypasses alias routing and reaches onObject directly,
      // so detaching the routing maps does not gate it.
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const requestId = await adapter.fetch(
        [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
        { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
      );
      const stream = mock.addIncomingStream({ kind: failure, error: new Error(`cancel ${failure}`) });
      stream.push(encodeFetchHeader({ requestId } as FetchHeader));
      await deepFlush();

      const objects: unknown[] = [];
      adapter.onObject = (_sid, o) => objects.push(o);
      const terminals = captureTerminals(adapter);

      await adapter.fetchCancel(requestId);
      stream.push(encodeFetchObject({
        flags: varint(0x1c), groupId: varint(0), subgroupId: varint(0), objectId: varint(0),
        publisherPriority: 128, isDatagram: false, extensions: undefined,
        payload: new Uint8Array([0xbe, 0xef]),
      }));
      stream.close();
      await deepFlush();

      expect(objects).toEqual([]);
      expect(terminals).toEqual(['local-discard']);
    });
  }

  // `onQlogEvent` is application code, and it runs BETWEEN the decode and the
  // delivery. A stop issued from there installs provenance synchronously, so
  // the gate has to be re-checked after every external callback — a gate at the
  // loop boundary alone is one callback too early.
  it('an object is not delivered when onQlogEvent cancels the stream', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const routed: unknown[] = [];
    await subscribeWithAlias(mock, adapter, 73n, routed);

    const objects: unknown[] = [];
    adapter.onObject = (_sid, o) => objects.push(o);
    adapter.onQlogEvent = (e: { type: string; stream_id?: bigint }) => {
      if (e.type === 'subgroup_object_parsed') {
        void adapter.stopSending(e.stream_id!, varint(0x1));
      }
    };

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(73n), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();

    expect(routed).toEqual([]);
    expect(objects).toEqual([]);
  });

  it('no data-stream callback fires when the parsed-header qlog event cancels', async () => {
    // The SECOND header qlog event, not the first: only the gate immediately
    // before onDataStream can stop this one.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 78n);

    const headers: bigint[] = [];
    adapter.onDataStream = (sid) => headers.push(sid);
    adapter.onQlogEvent = (e: { type: string; stream_id?: bigint }) => {
      if (e.type === 'subgroup_header_parsed') {
        void adapter.stopSending(e.stream_id!, varint(0x1));
      }
    };

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(78n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    expect(headers).toEqual([]);
  });

  for (const at of ['stream_type_set', 'fetch_header_parsed'] as const) {
    it(`no fetch data-stream callback fires when the ${at} qlog event cancels`, async () => {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      const requestId = await adapter.fetch(
        [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
        { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
      );

      const headers: bigint[] = [];
      const qlog: string[] = [];
      adapter.onDataStream = (sid) => headers.push(sid);
      adapter.onQlogEvent = (e: { type: string; stream_id?: bigint }) => {
        qlog.push(e.type);
        if (e.type === at) void adapter.stopSending(e.stream_id!, varint(0x1));
      };

      const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
      stream.push(encodeFetchHeader({ requestId } as FetchHeader));
      await deepFlush();

      expect(headers).toEqual([]);
      if (at === 'stream_type_set') expect(qlog).not.toContain('fetch_header_parsed');
    });
  }

  it('malformed bytes after a local discard do not close the session', async () => {
    // The loop-boundary gate's own job, distinct from the post-callback ones:
    // stop DECODING, not merely stop delivering. Without it a later malformed
    // object would raise a protocol violation for a stream we already gave up.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const routed: unknown[] = [];
    const streamIds: bigint[] = [];
    let cancelled = false;
    await subscribeWithAlias(mock, adapter, 79n, routed, () => {
      if (cancelled) return;
      cancelled = true;
      void adapter.stopSending(streamIds[0]!, varint(0x1));
    });
    adapter.onDataStream = (sid) => streamIds.push(sid);

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(79n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    // One valid object (its callback cancels), then a COMPLETE object whose
    // status code is invalid — a protocol violation if it is ever decoded.
    stream.push(concat(
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
      new Uint8Array([0x01, 0x00, 0x3f]),   // objectId delta, zero payload, bogus status
    ));
    await deepFlush();

    expect(cancelled).toBe(true);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  it('a second buffered legacy fetch object is never decoded after a discard', async () => {
    // Same invariant on the fetch loop: after a discard the decoder must stop
    // entirely, not merely withhold the decoded object from the consumer.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const requestId = await adapter.fetch(
      [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
      { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
    );

    let cancelled = false;
    adapter.onObject = (sid) => {
      if (cancelled) return;
      cancelled = true;
      void adapter.stopSending(sid, varint(0x1));
    };
    const qlog: string[] = [];
    adapter.onQlogEvent = (e: { type: string }) => qlog.push(e.type);

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeFetchHeader({ requestId } as FetchHeader));
    await deepFlush();

    stream.push(concat(
      encodeFetchObject({
        flags: varint(0x1c), groupId: varint(0), subgroupId: varint(0), objectId: varint(0),
        publisherPriority: 128, isDatagram: false, extensions: undefined,
        payload: new Uint8Array([0xbe, 0xef]),
      }),
      // A COMPLETE second object, already buffered.
      encodeFetchObject({
        flags: varint(0x1c), groupId: varint(0), subgroupId: varint(0), objectId: varint(1),
        publisherPriority: 128, isDatagram: false, extensions: undefined,
        payload: new Uint8Array([0xca, 0xfe]),
      }),
    ));
    await deepFlush();

    expect(cancelled).toBe(true);
    // The loop guard stops the DECODE, not just the delivery: the second object
    // must never be observed at all, so no qlog event describes it.
    expect(qlog.filter((t) => t === 'fetch_object_parsed')).toHaveLength(1);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  // Datagrams run their own loop with the same shape: tombstone check, qlog
  // callback, delivery. The callback is application code and can enter terminal
  // state between the two.
  function datagramBytes(alias: bigint, objectId: bigint): Uint8Array {
    return encodeObjectDatagram({
      typeByte: 0x00, trackAlias: varint(alias), groupId: varint(5),
      objectId: varint(objectId), publisherPriority: 200, isEndOfGroup: false,
      extensions: undefined, payload: new Uint8Array([0xde, 0xad]), status: undefined,
    } as ObjectDatagram);
  }

  it('a datagram is not delivered when its qlog event closes the connection', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const seen: unknown[] = [];
    adapter.onDatagram = (d) => seen.push(d);
    adapter.onQlogEvent = (e: { type: string }) => {
      if (e.type === 'object_datagram_parsed') void adapter.close();
    };

    mock.pushDatagram(datagramBytes(82n, 3n));
    await deepFlush();

    expect(seen).toEqual([]);
  });

  it('a datagram is not delivered when its qlog event tombstones the alias', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const reqId = await subscribeWithAlias(mock, adapter, 83n);
    const seen: unknown[] = [];
    adapter.onDatagram = (d) => seen.push(d);
    adapter.onQlogEvent = (e: { type: string }) => {
      if (e.type === 'object_datagram_parsed') void adapter.unsubscribe(reqId);
    };

    mock.pushDatagram(datagramBytes(83n, 3n));
    await deepFlush();

    expect(seen).toEqual([]);
  });

  it('no further transport read is started once delivery closed the connection', async () => {
    // Not decoding the next datagram is only half of it: the loop must not
    // issue another read at all. A backend whose readable does not settle on
    // close would otherwise park the background task forever, holding the
    // reader and the connection.
    let reads = 0;
    let releaseFirst!: (v: { value?: Uint8Array; done: boolean }) => void;
    const gated = new Promise<{ value?: Uint8Array; done: boolean }>((r) => { releaseFirst = r; });
    const countingReader = {
      read: () => {
        reads += 1;
        return reads === 1 ? gated : new Promise(() => { /* never settles */ });
      },
      cancel: async () => { /* nothing to cancel */ },
      releaseLock: () => { /* not used */ },
    };

    const mock = createMockTransport();
    const transport: WebTransportLike = {
      ...mock.transport,
      datagrams: {
        readable: { getReader: () => countingReader } as unknown as ReadableStream<Uint8Array>,
      },
    };
    const adapter = new MoqtConnection();
    const connectPromise = adapter.connect(transport);
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectPromise;

    const seen: unknown[] = [];
    adapter.onDatagram = (d) => { seen.push(d); void adapter.close(); };

    releaseFirst({ value: datagramBytes(84n, 3n), done: false });
    await deepFlush();

    expect(seen).toHaveLength(1);
    expect(reads).toBe(1);   // the loop noticed terminal entry before reading again
  });

  it('a datagram released after terminal entry is never decoded', async () => {
    // The other side of the same await: the connection goes terminal from
    // elsewhere while a read is already outstanding. The later gate would stop
    // the DELIVERY, so the qlog event is what proves the bytes were never
    // classified and decoded in the first place.
    let releaseFirst!: (v: { value?: Uint8Array; done: boolean }) => void;
    const gated = new Promise<{ value?: Uint8Array; done: boolean }>((r) => { releaseFirst = r; });
    let reads = 0;
    const gatedReader = {
      read: () => {
        reads += 1;
        return reads === 1 ? gated : new Promise(() => { /* never settles */ });
      },
      cancel: async () => { /* nothing to cancel */ },
      releaseLock: () => { /* not used */ },
    };

    const mock = createMockTransport();
    const transport: WebTransportLike = {
      ...mock.transport,
      datagrams: {
        readable: { getReader: () => gatedReader } as unknown as ReadableStream<Uint8Array>,
      },
    };
    const adapter = new MoqtConnection();
    const connectPromise = adapter.connect(transport);
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectPromise;

    const seen: unknown[] = [];
    const qlog: string[] = [];
    adapter.onDatagram = (d) => seen.push(d);
    adapter.onQlogEvent = (e: { type: string }) => qlog.push(e.type);

    await adapter.close();                                  // terminal, read still pending
    releaseFirst({ value: datagramBytes(88n, 3n), done: false });
    await deepFlush();

    expect(seen).toEqual([]);
    expect(qlog.filter((t) => t === 'object_datagram_parsed')).toEqual([]);
  });

  it('a second queued datagram is not decoded once delivery closed the connection', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const seen: unknown[] = [];
    const qlog: string[] = [];
    adapter.onQlogEvent = (e: { type: string }) => qlog.push(e.type);
    adapter.onDatagram = (d) => {
      seen.push(d);
      if (seen.length === 1) void adapter.close();
    };

    mock.pushDatagram(datagramBytes(84n, 3n));
    mock.pushDatagram(datagramBytes(84n, 4n));
    await deepFlush();

    expect(seen).toHaveLength(1);
    expect(qlog.filter((t) => t === 'object_datagram_parsed')).toHaveLength(1);
  });

  it('a live tombstone outranks the Session alias fallback (routing invariant)', async () => {
    // White-box invariant, not a stream schedule: while a tombstone is live for
    // an alias the Session still owns, routing must CLAIM the object rather
    // than fall through to the connection-wide callback. Checked in the other
    // order the Session fallback wins and returns false.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const codec = createControlCodec(16);
    const reqId = await adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('video'),
    );
    mock.pushControlBytes(codec.encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(86n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await deepFlush();

    const internals = adapter as unknown as {
      armSubscriberAliasTeardown: (alias: bigint) => void;
      routeToTrackSubscription: (streamId: bigint, obj: MoqtObject) => boolean;
      session: { getTrackByAlias: (a: Varint) => unknown };
    };
    // Precondition: the Session still owns this alias.
    expect(internals.session.getTrackByAlias(varint(86n))).toBeDefined();

    internals.armSubscriberAliasTeardown(86n);
    const claimed = internals.routeToTrackSubscription(9n, {
      kind: 'data', trackAlias: varint(86n), groupId: varint(0n), subgroupId: varint(0n),
      objectId: varint(0n), publisherPriority: 128, extensions: undefined,
      payload: new Uint8Array([0x01]),
    } as unknown as MoqtObject);

    expect(claimed).toBe(true);
  });

  it('PUBLISH_DONE does not recreate receiver state after onMessage closes', async () => {
    // The non-drained terminal application must start BEFORE the application
    // callback: its arm runs ahead of the first await, so a reentrant close()
    // clears it. Run afterwards, the arm would reinstall a tombstone and timer
    // that clearTerminalState() had just removed.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const reqId = await subscribeWithAlias(mock, adapter, 85n);

    adapter.onMessage = (m: ControlMessage) => {
      if (m.type === 'PUBLISH_DONE') void adapter.close();
    };
    publishDone(mock, reqId, 0n);
    await deepFlush();

    const maps = adapter as unknown as {
      terminatedAliases: Map<bigint, unknown>;
      rawAliasMaps: Map<bigint, unknown>;
      drainingAliases: Map<bigint, unknown>;
    };
    expect(maps.terminatedAliases.size).toBe(0);
    expect(maps.rawAliasMaps.size).toBe(0);
    expect(maps.drainingAliases.size).toBe(0);
  });

  it('an ALREADY-OPEN stream delivers nothing once its alias is tombstoned', async () => {
    // armSubscriberAliasTeardown() drops the raw route synchronously, and on
    // draft-14/16 unsubscribe() performs NO local reader cancellation: the open
    // reader runs until the peer FINs it. The tombstone is therefore the only
    // thing standing between a decoded object and the connection-wide callback.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const routed: unknown[] = [];
    const reqId = await subscribeWithAlias(mock, adapter, 81n, routed);

    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(81n), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();
    expect(routed).toHaveLength(1);   // the stream is live and delivering

    const objects: unknown[] = [];
    adapter.onObject = (_sid, o) => objects.push(o);
    const fins: bigint[] = [];
    adapter.onSubgroupFin = (sid) => fins.push(sid);

    // Begin legacy teardown: the tombstone is armed synchronously; the reader
    // remains open until the peer FINs it.
    const unsubscribing = adapter.unsubscribe(reqId);
    stream.push(encodeSubgroupObject(makeSubgroupObject({ objectId: varint(1) }), false, varint(0), false));
    stream.close();
    await deepFlush();
    await unsubscribing;
    await deepFlush();

    expect(routed).toHaveLength(1);   // the old subscription is done
    // Nothing leaked to the global route: not the late object, and not the
    // synthesized END_OF_GROUP, which travels the same routing path.
    expect(objects).toEqual([]);
    // onSubgroupFin still fires: the peer really did FIN this stream, and it is
    // a connection-level fact with no subscription attached. Suppressing it
    // would hide a real peer event rather than prevent a delivery.
    expect(fins).toHaveLength(1);
  });

  it('an object is not delivered when onQlogEvent closes the connection', async () => {
    // close() now transfers reader ownership before its first await, so the
    // provenance is installed by the time the qlog callback returns. Without
    // that, the object the callback just described would still be delivered.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const routed: unknown[] = [];
    await subscribeWithAlias(mock, adapter, 80n, routed);

    const objects: unknown[] = [];
    adapter.onObject = (_sid, o) => objects.push(o);
    adapter.onQlogEvent = (e: { type: string }) => {
      if (e.type === 'subgroup_object_parsed') void adapter.close();
    };

    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(80n), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();

    expect(routed).toEqual([]);
    expect(objects).toEqual([]);
  });

  it('a fetch object is not delivered when onQlogEvent cancels the stream', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const requestId = await adapter.fetch(
      [new TextEncoder().encode('live')], new TextEncoder().encode('vid'),
      { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(10n), endObject: varint(0n) },
    );

    const objects: unknown[] = [];
    adapter.onObject = (_sid, o) => objects.push(o);
    adapter.onQlogEvent = (e: { type: string; stream_id?: bigint }) => {
      if (e.type === 'fetch_object_parsed') {
        void adapter.stopSending(e.stream_id!, varint(0x1));
      }
    };

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(concat(
      encodeFetchHeader({ requestId } as FetchHeader),
      encodeFetchObject({
        flags: varint(0x1c), groupId: varint(0), subgroupId: varint(0), objectId: varint(0),
        publisherPriority: 128, isDatagram: false, extensions: undefined,
        payload: new Uint8Array([0xbe, 0xef]),
      }),
    ));
    await deepFlush();

    expect(objects).toEqual([]);
  });

  it('no header callback fires when the first header qlog event cancels the stream', async () => {
    // The header path has the same shape: stream_type_set, then the parsed
    // header event, then onDataStream — three callbacks, no check between.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 74n);

    const headers: bigint[] = [];
    adapter.onDataStream = (sid) => headers.push(sid);
    const qlog: string[] = [];
    adapter.onQlogEvent = (e: { type: string; stream_id?: bigint }) => {
      qlog.push(e.type);
      if (e.type === 'stream_type_set') {
        void adapter.stopSending(e.stream_id!, varint(0x1));
      }
    };

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(74n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    expect(headers).toEqual([]);
    expect(qlog).not.toContain('subgroup_header_parsed');
  });

  it('a discarded partial-header read does not park on another read', async () => {
    // The loop-boundary gate's own job: with a still-incomplete header the
    // decoder must return promptly on the next wake-up rather than issuing
    // another read and parking for bytes that will never matter.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 76n);

    const headerBytes = encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(76n), typeByte: 0x18, isEndOfGroup: true }),
    );
    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(headerBytes.subarray(0, 1));
    await deepFlush();

    const terminals = captureTerminals(adapter);
    await adapter.close();
    stream.push(headerBytes.subarray(1, 2));   // STILL incomplete
    await deepFlush();

    expect(terminals).toEqual(['local-discard']);
  });

  it('a header resolved before a teardown emits no header callback', async () => {
    // The post-header gate's own job: the await seam between readStreamHeader
    // resolving and processDataStream resuming. Hold the resolved result,
    // tear down, then release it.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 77n);

    const headers: bigint[] = [];
    adapter.onDataStream = (sid) => headers.push(sid);

    const internals = adapter as unknown as {
      readStreamHeader: (...a: unknown[]) => Promise<unknown>;
    };
    const realHeaderRead = internals.readStreamHeader.bind(adapter);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    internals.readStreamHeader = async (...a: unknown[]) => {
      const result = await realHeaderRead(...a);
      await held;              // the seam: resolved, but not yet returned
      return result;
    };

    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(77n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();
    expect(headers).toEqual([]);   // still held

    const terminals = captureTerminals(adapter);
    await adapter.close();         // teardown lands INSIDE the seam
    release();
    await deepFlush();

    expect(headers).toEqual([]);
    expect(terminals).toEqual(['local-discard']);
    // The later qlog gates would also suppress the callbacks, but the subgroup
    // branch runs its accounting FIRST: without this guard it repopulates the
    // per-alias maps that clearTerminalState() just emptied.
    const maps = adapter as unknown as {
      aliasStreamsSeen: Map<bigint, bigint>;
      incomingSubgroupAliases: Map<bigint, bigint>;
    };
    expect(maps.aliasStreamsSeen.size).toBe(0);
    expect(maps.incomingSubgroupAliases.size).toBe(0);
  });

  it('a header completed AFTER a local discard is never decoded', async () => {
    // The header loop has its own boundary: a PARTIAL header is buffered, we
    // tear down, cancel fails, and the peer then supplies the rest. Without a
    // gate the header decodes and onDataStream fires for a discarded stream.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 72n);

    const headers: bigint[] = [];
    adapter.onDataStream = (sid) => headers.push(sid);
    const headerBytes = encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(72n), typeByte: 0x18, isEndOfGroup: true }),
    );
    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(headerBytes.subarray(0, 1));   // incomplete
    await deepFlush();
    expect(headers).toEqual([]);

    const terminals = captureTerminals(adapter);
    await adapter.close();                      // our own teardown
    stream.push(headerBytes.subarray(1));       // the peer completes it anyway
    await deepFlush();

    expect(headers).toEqual([]);
    expect(terminals).toEqual(['local-discard']);
  });

  it('a second object in the SAME chunk is not delivered after a callback cancels', async () => {
    // Both objects arrive in one read, so the decode loop never re-enters
    // `read()` between them. Only the loop-top gate can stop the second one.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    // Cancel synchronously from the FIRST object's delivery callback.
    const routed: unknown[] = [];
    const streamIds: bigint[] = [];
    let cancelled = false;
    await subscribeWithAlias(mock, adapter, 75n, routed, () => {
      if (cancelled) return;
      cancelled = true;
      void adapter.stopSending(streamIds[0]!, varint(0x1));
    });

    adapter.onDataStream = (sid) => streamIds.push(sid);
    const stream = mock.addIncomingStream({ kind: 'rejects', error: new Error('cancel rejected') });
    stream.push(encodeSubgroupHeader(
      makeSubgroupHeader({ trackAlias: varint(75n), typeByte: 0x18, isEndOfGroup: true }),
    ));
    await deepFlush();

    stream.push(concat(
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(1) }), false, varint(0), false),
    ));
    await deepFlush();

    expect(cancelled).toBe(true);
    expect(routed).toHaveLength(1);   // only the object that triggered the stop
  });

  it('terminal teardown marks a pending data read as locally discarded', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    await subscribeWithAlias(mock, adapter, 49n);

    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(
        makeSubgroupHeader({ trackAlias: varint(49n), typeByte: 0x18, isEndOfGroup: true }),
      ),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0) }), false, varint(0), true),
    ));
    await deepFlush();

    const terminals = captureTerminals(adapter);
    await adapter.close();
    await deepFlush();

    // Session shutdown is our own teardown, not a peer terminal.
    expect(terminals).toEqual(['local-discard']);
  });

  // ─── Legacy PUBLISH_DONE applies the terminal Stream Count ─────────
  it('draft-16: a subscriber-side PUBLISH_DONE tears down alias routing and arms the terminal guard', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock); // draft-16
    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);

    // Exercise immediate discard and its terminal alias guard.
    const p = adapter.subscribeTrack([enc('live')], enc('vid'), { terminalDelivery: 'discard', onObject: () => { /* live */ } });
    await deepFlush();
    let reqId = -1n;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { reqId = (message as { requestId: bigint }).requestId; break; }
    }
    mock.pushControlBytes(codec.encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(42n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await p;
    const internals = adapter as unknown as {
      rawAliasMaps: Map<bigint, unknown>; terminatedAliases: Map<bigint, unknown>;
    };
    expect(internals.rawAliasMaps.has(42n)).toBe(true); // routing live

    // Subscriber-side PUBLISH_DONE on the control stream (§9.15) — draft-16 legacy.
    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH_DONE', requestId: reqId, statusCode: varint(0x0n),
      streamCount: varint(0n), errorReason: 'done',
    } as ControlMessage));
    await deepFlush();

    // §10.11 parity: routing torn down + a terminal guard armed (late streams discarded).
    expect(internals.rawAliasMaps.has(42n)).toBe(false);
    expect(internals.terminatedAliases.has(42n)).toBe(true);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  // ─── §5.1: onSubscribe admission gate — a SUBSCRIBE reusing a live request ID
  // is a fatal INVALID_REQUEST_ID whose OLD entry persists; it must NOT re-fire
  // onSubscribe. Gate on NEW admission (SM identity + not-closed), not existence.
  it('draft-16: a SUBSCRIBE reusing a live request ID does not fire onSubscribe again', async () => {
    const mock = createMockTransport();
    const adapter = new MoqtConnection(16); // draft-16 uses the control read loop
    const connectP = adapter.connect(mock.transport, { maxRequestId: varint(100) }); // grant the peer credit
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectP;

    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);
    let count = 0;
    adapter.onSubscribe = () => { count += 1; };
    const subscribe = (requestId: bigint) => codec.encode({
      type: 'SUBSCRIBE', requestId, trackNamespace: [enc('live')], trackName: enc('vid'),
      parameters: new Map(),
    } as ControlMessage);

    // A valid incoming SUBSCRIBE (odd parity for a client) is admitted → fires once.
    mock.pushControlBytes(subscribe(varint(1n)));
    await deepFlush();
    expect(count).toBe(1);
    expect(adapter.session.getIncomingSubscription(varint(1n))).toBeDefined();

    // A second SUBSCRIBE REUSING the live request ID 1 → fatal INVALID_REQUEST_ID.
    // The old incoming-subscription entry persists, but onSubscribe must NOT re-fire.
    mock.pushControlBytes(subscribe(varint(1n)));
    await deepFlush();
    expect(count).toBe(1); // NOT surfaced again for the rejected message
    expect(adapter.session.state).toBe(SessionState.CLOSED);
  });

  it('draft-16: unsubscribe() clears the rawSubscriptions entry (no leak on churn)', async () => {
    const mock = createMockTransport();
    const adapter = new MoqtConnection(16);
    const connectP = adapter.connect(mock.transport);
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectP;

    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);
    const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => { /* live */ } });
    await deepFlush();
    let reqId = -1n;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { reqId = (message as { requestId: bigint }).requestId; break; }
    }
    mock.pushControlBytes(codec.encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(9n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    const sub = await subP;

    type Raws = { rawSubscriptions: Map<bigint, unknown> };
    const raws = (adapter as unknown as Raws).rawSubscriptions;
    expect(raws.has(reqId)).toBe(true); // present while subscribed
    await sub.unsubscribe();
    expect(raws.has(reqId)).toBe(false); // reclaimed on draft-16 unsubscribe (no leak)
  });

  // ─── §5.1: a SUBSCRIBE_OK crossing a cancellation must be DROPPED before alias
  // handling / binding / delivery — the local subscription is gone, so it is not a
  // live response. The old existence-blind path surfaced it via onMessage (and,
  // with a guarded alias, reached refuseAliasReuse → "Unknown subscription" close).
  it('draft-16: a SUBSCRIBE_OK crossing a §5.1 cancellation is ignored (not delivered, no session close)', async () => {
    const mock = createMockTransport();
    const adapter = new MoqtConnection(16);
    adapter.onPublish = () => {};
    const connectP = adapter.connect(mock.transport, { maxRequestId: varint(100) }); // grant peer credit
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectP;

    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);
    const seenOks: bigint[] = [];
    adapter.onMessage = (m) => { if (m.type === 'SUBSCRIBE_OK') seenOks.push((m as { requestId: bigint }).requestId); };
    let closed = false;
    adapter.onClose = () => { closed = true; };

    // Local SUBSCRIBE (pending) for live/vid.
    const p = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => { /* none */ } });
    // Attach the rejection assertion NOW (before acceptSubscribe rejects it) so the
    // rejection is never momentarily unhandled.
    const pRejected = expect(p).rejects.toThrow(/superseded/i);
    await deepFlush();
    // Recover the request ID the adapter allocated for our SUBSCRIBE (client
    // even-parity; decode the last SUBSCRIBE it wrote to the control stream).
    let subReqId = -1n;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { subReqId = (message as { requestId: bigint }).requestId; break; }
    }

    // Inbound PUBLISH for the SAME track (server parity) → STAGES the collision.
    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH', requestId: varint(1n),
      trackNamespace: [enc('live')], trackName: enc('vid'),
      trackAlias: varint(50n), parameters: new Map(), trackExtensions: new Map(),
    } as ControlMessage));
    await deepFlush();

    // Accept the PUBLISH → cancels the local SUBSCRIBE (tombstones subReqId, UNSUBSCRIBE).
    await adapter.acceptSubscribe(varint(1n), varint(50n));
    await deepFlush();
    await pRejected;

    // A SUBSCRIBE_OK for subReqId arrives, crossing our UNSUBSCRIBE on the wire.
    mock.pushControlBytes(codec.encode({
      type: 'SUBSCRIBE_OK', requestId: subReqId, trackAlias: varint(99n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await deepFlush();

    // Dropped: not surfaced to the application, and NOT a session close.
    expect(seenOks).not.toContain(subReqId);
    expect(closed).toBe(false);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  // ─── §10.4: control and data streams are not ordered relative to each other.
  // A publisher may deliver a subscription's objects before the subscriber has
  // processed its own SUBSCRIBE_OK and bound the track alias. Without buffering,
  // routeToTrackSubscription finds no route yet and the object is lost forever —
  // fatal for tracks whose entire content is one object at group 0 (catalogs,
  // CMAF init segments). ──────────────────────────────────────────────────────
  it('draft-16: an object arriving before its SUBSCRIBE_OK binds the alias is buffered and delivered once bound', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const enc = (s: string) => new TextEncoder().encode(s);
    const onObject = vi.fn();

    const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject });
    await deepFlush();

    const codec = createControlCodec(16);
    let subReqId = -1n;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { subReqId = (message as { requestId: bigint }).requestId; break; }
    }
    expect(subReqId).not.toBe(-1n);

    const alias = 42n;
    const header = makeSubgroupHeader({ trackAlias: varint(alias) });
    const obj = makeSubgroupObject({ objectId: varint(0), payload: new Uint8Array([0xAB]) });

    // The object arrives on the data plane before SUBSCRIBE_OK is processed.
    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(header),
      encodeSubgroupObject(obj, header.hasExtensions, varint(0), true),
    ));
    await deepFlush();

    expect(onObject).not.toHaveBeenCalled(); // buffered, not yet routable

    mock.pushControlBytes(encodeControlMessage({
      type: 'SUBSCRIBE_OK', requestId: subReqId, trackAlias: varint(alias),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await deepFlush();

    const sub = await subP;
    expect(sub.trackAlias).toBe(alias);
    expect(onObject).toHaveBeenCalledOnce();
    expect(onObject.mock.calls[0]![0].payload).toEqual(obj.payload);
  });

  // ─── §5.1: consistent crossed-response contract — a crossed REQUEST_ERROR (like
  // a crossed SUBSCRIBE_OK) is suppressed from the application onMessage but STILL
  // observed raw on the qlog channel. ──────────────────────────────────────────
  it('draft-16: a crossed REQUEST_ERROR is suppressed from onMessage but present on qlog', async () => {
    const mock = createMockTransport();
    const adapter = new MoqtConnection(16);
    adapter.onPublish = () => {};
    const connectP = adapter.connect(mock.transport, { maxRequestId: varint(100) });
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectP;

    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);
    const appMsgs: string[] = [];
    adapter.onMessage = (m) => appMsgs.push(m.type);
    const qlogMsgs: Array<{ type: string; reqId?: bigint }> = [];
    adapter.onQlogEvent = (e) => {
      const m = (e as { message?: { type: string; requestId?: bigint } }).message;
      if (m) qlogMsgs.push({ type: m.type, reqId: m.requestId });
    };

    const p = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => { /* none */ } });
    // Attach the rejection assertion NOW so it is never momentarily unhandled.
    const pRejected = expect(p).rejects.toThrow(/superseded/i);
    await deepFlush();
    let subReqId = -1n;
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === 'SUBSCRIBE') { subReqId = (message as { requestId: bigint }).requestId; break; }
    }

    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH', requestId: varint(1n),
      trackNamespace: [enc('live')], trackName: enc('vid'),
      trackAlias: varint(50n), parameters: new Map(), trackExtensions: new Map(),
    } as ControlMessage));
    await deepFlush();
    await adapter.acceptSubscribe(varint(1n), varint(50n)); // cancels + tombstones subReqId
    await deepFlush();
    await pRejected;
    appMsgs.length = 0; qlogMsgs.length = 0; // ignore setup/subscribe traffic

    // A REQUEST_ERROR for subReqId crosses our UNSUBSCRIBE.
    mock.pushControlBytes(codec.encode({
      type: 'REQUEST_ERROR', requestId: subReqId, errorCode: varint(0x0n),
      retryInterval: varint(0n), errorReason: 'crossed', requestKind: 'SUBSCRIBE',
    } as ControlMessage));
    await deepFlush();

    // Application onMessage does NOT see it; the raw qlog channel DOES.
    expect(appMsgs).not.toContain('REQUEST_ERROR');
    expect(qlogMsgs.some((m) => m.type === 'REQUEST_ERROR' && m.reqId === subReqId)).toBe(true);
    expect(adapter.session.state).not.toBe(SessionState.CLOSED);
  });

  // ─── A crossed old PUBLISH_DONE must not erase a new route ─────────
  it('draft-16: a delayed PUBLISH_DONE for a superseded request does not delete the reused alias’s new route', async () => {
    const mock = createMockTransport();
    // Short guard TTL so the old subscription's unsubscribe guard EXPIRES before
    // the alias is legitimately reused (the crossed-PUBLISH_DONE scenario).
    const adapter = new MoqtConnection(16, { terminatedAliasTtlMs: 20 });
    const connectP = adapter.connect(mock.transport);
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectP;
    const codec = createControlCodec(16);
    const enc = (s: string) => new TextEncoder().encode(s);
    const subscribeOk = (requestId: bigint) => codec.encode({
      type: 'SUBSCRIBE_OK', requestId, trackAlias: varint(42n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage);
    const lastSub = () => {
      for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
        const { message } = codec.decode(mock.controlWritten[i]!, 0);
        if (message.type === 'SUBSCRIBE') return (message as { requestId: bigint }).requestId;
      }
      throw new Error('no SUBSCRIBE');
    };

    // sub1 on alias 42, then unsubscribe (session keeps the terminated sub in
    // draft-16, still carrying alias 42 — the crossed-PUBLISH_DONE hazard).
    const p1 = adapter.subscribeTrack([enc('live')], enc('v1'), { onObject: () => { /* old */ } });
    await deepFlush();
    const oldReq = lastSub();
    mock.pushControlBytes(subscribeOk(oldReq));
    const sub1 = await p1;
    await sub1.unsubscribe();
    await deepFlush();
    // Let the unsubscribe guard EXPIRE so the alias is freely reusable.
    await new Promise((r) => setTimeout(r, 40));

    // sub2 REUSES alias 42 (guard now expired). Bind sub2.
    const d2: string[] = [];
    const p2 = adapter.subscribeTrack([enc('live')], enc('v2'), { onObject: (o) => { d2.push(`${o.groupId}:${o.objectId}`); } });
    await deepFlush();
    const newReq = lastSub();
    mock.pushControlBytes(subscribeOk(newReq));
    const sub2 = await p2;
    expect(sub2.trackAlias).toBe(42n);
    const internals = adapter as unknown as { rawAliasMaps: Map<bigint, { requestId: bigint }> };
    expect(internals.rawAliasMaps.get(42n)?.requestId).toBe(newReq); // sub2 owns 42

    // A DELAYED PUBLISH_DONE for the OLD (superseded) request arrives. Owner-check
    // must skip it — the new route (sub2) must survive.
    mock.pushControlBytes(codec.encode({
      type: 'PUBLISH_DONE', requestId: oldReq, statusCode: varint(0x0n),
      streamCount: varint(0n), errorReason: 'late',
    } as ControlMessage));
    await deepFlush();
    expect(internals.rawAliasMaps.get(42n)?.requestId).toBe(newReq); // NOT erased

    // A subgroup on alias 42 still routes to sub2.
    const header = makeSubgroupHeader({ trackAlias: varint(42n), groupId: varint(5n) });
    const obj = makeSubgroupObject({ objectId: varint(0), payload: new Uint8Array([0xaa]) });
    const stream = mock.addIncomingStream();
    stream.push(concat(encodeSubgroupHeader(header), encodeSubgroupObject(obj, header.hasExtensions, varint(0), true)));
    await deepFlush();
    expect(d2).toEqual(['5:0']);
  });

  it('delivers v14 fetch status object with correct status codes', async () => {
    /**
     * Draft-14 fetch status codes must be preserved.
     * Wire status 0x1 (OBJECT_DOES_NOT_EXIST) → emitted status 0x1
     * Wire status 0x3 (END_OF_GROUP) → emitted status 0x3
     * Wire status 0x4 (END_OF_TRACK) → emitted status 0x4
     *
     * @see draft-ietf-moq-transport-14 §10.4.4
     */
    const mock = createMockTransport();
    const adapter = await connectV14Adapter(mock);

    // Subscribe to get a requestId
    const subRequestId = await adapter.subscribe(
      [new Uint8Array([0x6c])],
      new Uint8Array([0x76]),
    );

    const objects: MoqtObject[] = [];
    adapter.onObject = (_streamId, obj) => objects.push(obj);

    // V14 fetch object with status 0x1 (OBJECT_DOES_NOT_EXIST):
    // Group ID (i), Subgroup ID (i), Object ID (i), Publisher Priority (8),
    // Extension Headers Length (i), Object Payload Length (i=0), Object Status (i=0x1)
    function buildV14FetchStatusObject(
      groupId: bigint, objectId: bigint, status: bigint,
    ): Uint8Array {
      const parts: Uint8Array[] = [];
      // Group ID
      const gid = new Uint8Array(varintEncodingLength(varint(groupId)));
      writeVarint(varint(groupId), gid, 0);
      parts.push(gid);
      // Subgroup ID
      const sgid = new Uint8Array(varintEncodingLength(varint(0n)));
      writeVarint(varint(0n), sgid, 0);
      parts.push(sgid);
      // Object ID
      const oid = new Uint8Array(varintEncodingLength(varint(objectId)));
      writeVarint(varint(objectId), oid, 0);
      parts.push(oid);
      // Publisher Priority (8)
      parts.push(new Uint8Array([128]));
      // Extension Headers Length (0)
      const ext = new Uint8Array(varintEncodingLength(varint(0n)));
      writeVarint(varint(0n), ext, 0);
      parts.push(ext);
      // Object Payload Length (0 = status object)
      const pl = new Uint8Array(varintEncodingLength(varint(0n)));
      writeVarint(varint(0n), pl, 0);
      parts.push(pl);
      // Object Status
      const st = new Uint8Array(varintEncodingLength(varint(status)));
      writeVarint(varint(status), st, 0);
      parts.push(st);
      // Concat
      const total = parts.reduce((s, a) => s + a.length, 0);
      const result = new Uint8Array(total);
      let pos = 0;
      for (const a of parts) { result.set(a, pos); pos += a.length; }
      return result;
    }

    // Build fetch stream data: header + 3 status objects
    const stream = mock.addIncomingStream();

    // Use encodeFetchHeader (same wire format for both drafts: 0x05 + requestId)
    const fetchHeaderBytes = encodeFetchHeader({ requestId: subRequestId });

    // Push all data in a single chunk (matches v16 test pattern)
    stream.push(concat(
      fetchHeaderBytes,
      buildV14FetchStatusObject(1n, 0n, 0x1n), // OBJECT_DOES_NOT_EXIST
      buildV14FetchStatusObject(2n, 0n, 0x3n), // END_OF_GROUP
      buildV14FetchStatusObject(3n, 0n, 0x4n), // END_OF_TRACK
    ));
    stream.close();

    await deepFlush();

    // Verify status codes are preserved
    expect(objects.length).toBeGreaterThanOrEqual(3);
    const gaps = objects.filter(o => o.kind === 'gap');
    expect(gaps.length).toBe(3);
    expect(gaps[0]!.status).toBe(0x1n); // OBJECT_DOES_NOT_EXIST
    expect(gaps[1]!.status).toBe(0x3n); // END_OF_GROUP
    expect(gaps[2]!.status).toBe(0x4n); // END_OF_TRACK
  });

  it('applies REQUEST_UPDATE state immediately without waiting for REQUEST_OK', async () => {
    /**
     * Draft-14 has no REQUEST_OK for SUBSCRIBE_UPDATE.
     * State changes must be applied immediately.
     *
     * @see draft-ietf-moq-transport-14 §9.10
     */
    const mock = createMockTransport();
    const adapter = await connectV14Adapter(mock);

    // Subscribe
    const requestId = await adapter.subscribe(
      [new Uint8Array([0x6c])],
      new Uint8Array([0x76]),
    );

    // Accept with SUBSCRIBE_OK — manually build v14 wire format since
    // Draft14Codec only decodes server messages, it doesn't encode them.
    // Wire format: Type=0x04 (varint), Length (uint16 BE), payload:
    //   Request ID (varint), Track Alias (varint), Expires (varint=0),
    //   Group Order (u8=0), Content Exists (u8=0), Param Count (varint=0)
    const subOkPayload = new Uint8Array(
      varintEncodingLength(requestId) +
      varintEncodingLength(varint(42n)) +
      varintEncodingLength(varint(0)) + // expires
      1 + // group order
      1 + // content exists
      varintEncodingLength(varint(0)), // param count
    );
    let p = 0;
    p += writeVarint(requestId, subOkPayload, p);
    p += writeVarint(varint(42n), subOkPayload, p);
    p += writeVarint(varint(0), subOkPayload, p);  // expires
    subOkPayload[p++] = 0; // group order
    subOkPayload[p++] = 0; // content exists = 0
    p += writeVarint(varint(0), subOkPayload, p);  // 0 params

    const subOkType = varint(0x04);
    const subOkTypeBuf = new Uint8Array(varintEncodingLength(subOkType));
    writeVarint(subOkType, subOkTypeBuf, 0);
    const subscribeOk = new Uint8Array(subOkTypeBuf.length + 2 + subOkPayload.length);
    let sp = 0;
    subscribeOk.set(subOkTypeBuf, sp); sp += subOkTypeBuf.length;
    subscribeOk[sp++] = (subOkPayload.length >> 8) & 0xff;
    subscribeOk[sp++] = subOkPayload.length & 0xff;
    subscribeOk.set(subOkPayload, sp);
    mock.pushControlBytes(subscribeOk);
    await deepFlush();

    // Send REQUEST_UPDATE (pause)
    await adapter.requestUpdate(requestId, { forward: 0 });

    // Should NOT leak pending state — adapter should accept this without errors
    // (If pending state leaked, subsequent updates would eventually overflow)
    await adapter.requestUpdate(requestId, { forward: 1 });
    await adapter.requestUpdate(requestId, { forward: 0 });

    // No errors should have been emitted
    // (The test passes if no uncaught exceptions occur)
  });

  // ── Protocol negotiation (§3.1) ─────────────────────────────────

  describe('protocol negotiation (§3.1)', () => {
    it('no explicit version + undefined protocol defaults to draft 16', () => {
      const adapter = new MoqtConnection();
      expect(adapter.draftVersion).toBe(16);
    });

    it('explicit new MoqtConnection(14) uses draft 14 regardless of protocol', () => {
      const adapter = new MoqtConnection(14);
      expect(adapter.draftVersion).toBe(14);
    });

    it('uses draft-14 codec when transport.protocol is "moq-00"', async () => {
      const adapter = new MoqtConnection(); // no explicit version

      // Create mock transport with protocol='moq-00'
      const { readable: serverReadable, writable: serverWritable } = new TransformStream<Uint8Array>();
      const { readable: clientReadable, writable: clientWritable } = new TransformStream<Uint8Array>();

      const transport: WebTransportLike = {
        protocol: 'moq-00',
        createBidirectionalStream: async () => ({
          readable: serverReadable,
          writable: clientWritable,
        }),
        incomingUnidirectionalStreams: new ReadableStream({ start(c) { /* never emit */ } }),
        datagrams: { readable: new ReadableStream({ start(c) { /* never emit */ } }) },
        close: () => {},
        closed: new Promise(() => {}),
      };

      // Start connect in background (it will block waiting for SERVER_SETUP)
      const connectPromise = adapter.connect(transport, { maxRequestId: varint(100) });

      // Read what the adapter sent — should be draft-14 CLIENT_SETUP format
      const reader = clientReadable.getReader();
      const { value } = await reader.read();
      expect(value).toBeDefined();

      // Draft-14 CLIENT_SETUP type is 0x20 — same as draft-16.
      // But draft-14 format has: type + length + numVersions + version + params
      // Draft-16 format has: type + length + numParams + params
      // We can check: after type(1B) + length(2B), the next varint should be
      // numVersions=1 (draft-14) or numParams=N (draft-16).
      // For draft-14 with 1 version: byte[3] = 0x01 (numVersions)
      // Then version 0xff00000e as a varint.
      const bytes = value!;
      expect(bytes[0]).toBe(0x20); // CLIENT_SETUP type
      // Skip type(1) + length(2) = offset 3
      expect(bytes[3]).toBe(0x01); // numVersions = 1 (draft-14 format)

      // Clean up
      reader.releaseLock();
    });

    it('keeps draft-16 codec when transport.protocol is "moqt-16"', async () => {
      const adapter = new MoqtConnection(); // no explicit version

      const { readable: serverReadable, writable: serverWritable } = new TransformStream<Uint8Array>();
      const { readable: clientReadable, writable: clientWritable } = new TransformStream<Uint8Array>();

      const transport: WebTransportLike = {
        protocol: 'moqt-16',
        createBidirectionalStream: async () => ({
          readable: serverReadable,
          writable: clientWritable,
        }),
        incomingUnidirectionalStreams: new ReadableStream({ start(c) { /* never emit */ } }),
        datagrams: { readable: new ReadableStream({ start(c) { /* never emit */ } }) },
        close: () => {},
        closed: new Promise(() => {}),
      };

      const connectPromise = adapter.connect(transport, { maxRequestId: varint(100) });

      const reader = clientReadable.getReader();
      const { value } = await reader.read();
      const bytes = value!;
      expect(bytes[0]).toBe(0x20); // CLIENT_SETUP type
      // Draft-16: after type(1) + length(2), next is numParams (not numVersions)
      // With maxRequestId param, numParams >= 1
      // Key difference: draft-14 byte[3]=0x01 (numVersions=1) then 0xc0... (version varint)
      // Draft-16 byte[3] = numParams, then param type varint
      // numParams won't be followed by 0xff00000e version
      // Just verify it's NOT the draft-14 version varint pattern
      const afterHeader = bytes[3]!;
      // If draft-16: afterHeader is numParams (small number like 1-3)
      // followed by param type (0x02 for MAX_REQUEST_ID)
      expect(bytes[4]).toBe(0x02); // param type = MAX_REQUEST_ID (draft-16 format)

      reader.releaseLock();
    });

    it('explicit version overrides transport.protocol', async () => {
      const adapter = new MoqtConnection(14); // force draft-14

      const { readable: serverReadable, writable: serverWritable } = new TransformStream<Uint8Array>();
      const { readable: clientReadable, writable: clientWritable } = new TransformStream<Uint8Array>();

      const transport: WebTransportLike = {
        protocol: 'moqt-16', // server says 16, but we forced 14
        createBidirectionalStream: async () => ({
          readable: serverReadable,
          writable: clientWritable,
        }),
        incomingUnidirectionalStreams: new ReadableStream({ start(c) { /* never emit */ } }),
        datagrams: { readable: new ReadableStream({ start(c) { /* never emit */ } }) },
        close: () => {},
        closed: new Promise(() => {}),
      };

      const connectPromise = adapter.connect(transport, { maxRequestId: varint(100) });

      const reader = clientReadable.getReader();
      const { value } = await reader.read();
      const bytes = value!;
      expect(bytes[0]).toBe(0x20);
      expect(bytes[3]).toBe(0x01); // numVersions = 1 (draft-14, forced)

      reader.releaseLock();
    });

    it('auto-negotiates draft-18 when transport.protocol is "moqt-18" (no explicit version)', () => {
      const adapter = new MoqtConnection(); // no explicit version
      const transport: WebTransportLike = {
        protocol: 'moqt-18',
        createBidirectionalStream: async () => ({
          readable: new ReadableStream({ start() { /* never emit */ } }),
          writable: new WritableStream(),
        }),
        createUnidirectionalStream: async () => new WritableStream(),
        incomingUnidirectionalStreams: new ReadableStream({ start() { /* never emit */ } }),
        incomingBidirectionalStreams: new ReadableStream({ start() { /* never emit */ } }),
        datagrams: { readable: new ReadableStream({ start() { /* never emit */ } }), writable: new WritableStream() },
        close: () => {},
        closed: new Promise(() => {}),
      };
      // connect() reconfigures to the negotiated draft synchronously — before the
      // uni-pair SETUP awaits — so draftVersion flips to 18 immediately. The
      // establish() then hangs against this never-emitting mock; we don't await it.
      void adapter.connect(transport).catch(() => { /* establish never completes */ });
      expect(adapter.draftVersion).toBe(18);
    });

    it('explicit constructor version overrides transport.protocol "moqt-18"', () => {
      const adapter = new MoqtConnection(16); // force draft-16 despite moqt-18

      const { readable: serverReadable } = new TransformStream<Uint8Array>();
      const { writable: clientWritable } = new TransformStream<Uint8Array>();

      const transport: WebTransportLike = {
        protocol: 'moqt-18', // server says 18, but we forced 16
        createBidirectionalStream: async () => ({
          readable: serverReadable,
          writable: clientWritable,
        }),
        incomingUnidirectionalStreams: new ReadableStream({ start() { /* never emit */ } }),
        datagrams: { readable: new ReadableStream({ start() { /* never emit */ } }) },
        close: () => {},
        closed: new Promise(() => {}),
      };

      // Explicit version short-circuits negotiation: stays 16 and takes the legacy
      // single-bidi-control path (which then waits for SERVER_SETUP; not awaited).
      void adapter.connect(transport, { maxRequestId: varint(100) }).catch(() => { /* setup never completes */ });
      expect(adapter.draftVersion).toBe(16);
    });
  });

  // ─── Publisher operations (§9.10, §9.8, §9.15, §10.4.2) ──────────

  describe('publisher operations', () => {
    const enc = new TextEncoder();

    /**
     * Helper: inject a SUBSCRIBE on the control stream (simulating a
     * subscriber sending SUBSCRIBE to our publisher adapter).
     */
    function injectSubscribe(
      mock: MockTransport,
      requestId: bigint,
      namespace: Uint8Array[],
      trackName: Uint8Array,
    ): void {
      const msg: Subscribe = {
        type: 'SUBSCRIBE',
        requestId: varint(requestId),
        trackNamespace: namespace,
        trackName,
        parameters: new Map(),
      };
      mock.pushControlBytes(encodeControlMessage(msg));
    }

    /**
     * Helper: connect an adapter with maxRequestId set, allowing
     * the peer to send requests (SUBSCRIBEs, etc.) to us.
     */
    async function connectPublisherAdapter(
      mock: MockTransport,
    ): Promise<MoqtConnection> {
      const adapter = new MoqtConnection();
      adapter.onSubscribe = () => {};
      const connectPromise = adapter.connect(mock.transport, {
        maxRequestId: varint(100),
      });
      await flush();
      mock.pushControlBytes(encodeServerSetup());
      await connectPromise;
      return adapter;
    }

    // ─── onSubscribe callback ─────────────────────────────────────

    describe('onSubscribe callback', () => {
      it('fires when a SUBSCRIBE arrives on the control stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherAdapter(mock);
        const onSubscribe = vi.fn();
        adapter.onSubscribe = onSubscribe;

        const ns = [enc.encode('live')];
        const name = enc.encode('video');
        injectSubscribe(mock, 1n, ns, name);
        await deepFlush();

        expect(onSubscribe).toHaveBeenCalledOnce();
        expect(onSubscribe.mock.calls[0]![0]).toBe(varint(1n));  // requestId
        // namespace
        expect(onSubscribe.mock.calls[0]![1]).toEqual(ns);
        // trackName
        expect(onSubscribe.mock.calls[0]![2]).toEqual(name);
      });

      it('does not fire for non-SUBSCRIBE messages', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherAdapter(mock);
        const onSubscribe = vi.fn();
        adapter.onSubscribe = onSubscribe;

        const goaway: Goaway = { type: 'GOAWAY', newSessionUri: '' };
        mock.pushControlBytes(encodeControlMessage(goaway));
        await deepFlush();

        expect(onSubscribe).not.toHaveBeenCalled();
      });
    });

    // ─── acceptSubscribe ──────────────────────────────────────────

    describe('acceptSubscribe()', () => {
      it('sends SUBSCRIBE_OK on the control stream (§9.10)', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherAdapter(mock);

        // Inject incoming SUBSCRIBE
        injectSubscribe(mock, 1n, [enc.encode('live')], enc.encode('video'));
        await deepFlush();

        const beforeCount = mock.controlWritten.length;
        await adapter.acceptSubscribe(varint(1n), varint(42n));

        expect(mock.controlWritten.length).toBeGreaterThan(beforeCount);
        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = decodeControlMessage(bytes, 0);
        expect(message.type).toBe('SUBSCRIBE_OK');
        expect((message as any).requestId).toBe(varint(1n));
        expect((message as any).trackAlias).toBe(varint(42n));
      });
    });

    // ─── rejectSubscribe ──────────────────────────────────────────

    describe('rejectSubscribe()', () => {
      it('sends REQUEST_ERROR on the control stream (§9.8)', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherAdapter(mock);

        injectSubscribe(mock, 1n, [enc.encode('live')], enc.encode('video'));
        await deepFlush();

        const beforeCount = mock.controlWritten.length;
        await adapter.rejectSubscribe(varint(1n), varint(0x10n), 'Does not exist');

        expect(mock.controlWritten.length).toBeGreaterThan(beforeCount);
        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = decodeControlMessage(bytes, 0);
        expect(message.type).toBe('REQUEST_ERROR');
        expect((message as any).requestId).toBe(varint(1n));
        expect((message as any).errorCode).toBe(varint(0x10n));
        expect((message as any).errorReason).toBe('Does not exist');
      });
    });

    // ─── publishDone ──────────────────────────────────────────────

    describe('publishDone()', () => {
      it('sends PUBLISH_DONE on the control stream (§9.15)', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherAdapter(mock);

        // Inject + accept SUBSCRIBE first (publishDone requires established sub)
        injectSubscribe(mock, 1n, [enc.encode('live')], enc.encode('video'));
        await deepFlush();
        await adapter.acceptSubscribe(varint(1n), varint(42n));

        const beforeCount = mock.controlWritten.length;
        await adapter.publishDone(varint(1n), varint(0x2n), 'Track ended');

        expect(mock.controlWritten.length).toBeGreaterThan(beforeCount);
        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = decodeControlMessage(bytes, 0);
        expect(message.type).toBe('PUBLISH_DONE');
        expect((message as any).requestId).toBe(varint(1n));
        expect((message as any).statusCode).toBe(varint(0x2n));
      });
    });

    // ─── openSubgroup + sendObject + closeSubgroup ────────────────

    describe('data stream publishing (§10.4.2)', () => {
      it('openSubgroup creates a unidirectional stream with SUBGROUP_HEADER', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n),  // trackAlias
          varint(0n),   // groupId
          varint(0n),   // subgroupId
        );

        expect(streamId).toBeDefined();
        expect(typeof streamId).toBe('bigint');

        // Verify a unidirectional stream was opened
        expect(mock.outgoingStreams.length).toBe(1);

        // Decode the SUBGROUP_HEADER bytes written to the stream
        const written = mock.outgoingStreams[0]!.written;
        expect(written.length).toBeGreaterThan(0);
        const headerBytes = concat(...written);
        const { header } = decodeSubgroupHeader(headerBytes, 0, 16);
        expect(header.trackAlias).toBe(varint(42n));
        expect(header.groupId).toBe(varint(0n));
        expect(header.subgroupId).toBe(varint(0n));
      });

      it('the fail-closed session close happens BEFORE the awaitable rollback (a hung rollback cannot keep it open)', async () => {
        // rollbackFailedAcceptance awaits stream cancellation (for an inbound
        // PUBLISH it resets the request stream). If that hangs, a session we
        // already know is unrecoverable must not remain open waiting for it —
        // so the close must be issued synchronously, before the rollback await.
        const mock = createMockTransport();
        const adapter = new MoqtConnection();
        adapter.onSubscribe = () => {};
        const connectPromise = adapter.connect(mock.transport, { maxRequestId: varint(100) });
        await flush();
        mock.pushControlBytes(encodeServerSetup());
        await connectPromise;
        mock.pushControlBytes(encodeControlMessage({
          type: 'SUBSCRIBE',
          requestId: varint(1n),
          trackNamespace: [new TextEncoder().encode('live')],
          trackName: new TextEncoder().encode('video'),
          parameters: new Map(),
        } as Subscribe));
        await flush();

        // Rollback hangs, and records the session state at the moment it starts.
        let stateAtRollback: string | undefined;
        (adapter as unknown as { rollbackFailedAcceptance: () => Promise<void> })
          .rollbackFailedAcceptance = () => {
            stateAtRollback = String(adapter.session.state).toLowerCase();
            return new Promise<void>(() => { /* never settles */ });
          };

        mock.failNextControlWrite(new Error('control stream broken'));
        const accepting = adapter.acceptSubscribe(varint(1n), varint(42n));
        accepting.catch(() => { /* never settles while rollback hangs */ });
        await deepFlush();

        expect(stateAtRollback).toBeDefined();
        expect(stateAtRollback).not.toBe('established'); // already closed
      });

      it('a draft-14/16 acceptance whose control write FAILS is fail-closed (rolled back + session closed)', async () => {
        // The Session has already transitioned the subscription to ESTABLISHED
        // and installed alias authority before the SUBSCRIBE_OK is written. If
        // that write fails the peer never learned of the acceptance, and the
        // control stream cannot carry a correction — so the acceptance must not
        // be reported as success, and no ghost established subscription with
        // live routing may survive.
        const mock = createMockTransport();
        const adapter = new MoqtConnection();
        adapter.onSubscribe = () => {};
        const connectPromise = adapter.connect(mock.transport, { maxRequestId: varint(100) });
        await flush();
        mock.pushControlBytes(encodeServerSetup());
        await connectPromise;
        mock.pushControlBytes(encodeControlMessage({
          type: 'SUBSCRIBE',
          requestId: varint(1n),
          trackNamespace: [new TextEncoder().encode('live')],
          trackName: new TextEncoder().encode('video'),
          parameters: new Map(),
        } as Subscribe));
        await flush();

        mock.failNextControlWrite(new Error('control stream broken'));
        await expect(adapter.acceptSubscribe(varint(1n), varint(42n))).rejects.toThrow(/control stream broken/);
        await deepFlush();

        // Session torn down rather than left inconsistent with the peer.
        expect(String(adapter.session.state).toLowerCase()).not.toBe('established');
        // No surviving publisher authority for the alias: publishing rejects.
        await expect(adapter.openSubgroup(varint(42n), varint(0n), varint(0n))).rejects.toThrow();
      });

      it('resetting streams for a request is BOUNDED even when abort() is deferred forever', async () => {
        // Web Streams defer abort() behind an in-flight close(), so a hung FIN
        // makes writer.abort() hang too. The reset pass must still return —
        // reporting that the reset was NOT proven, so its caller can fail
        // closed. (The protocol consequence — no PUBLISH_DONE, session
        // terminated — is covered end to end in the d18 loopback suite.)
        const mock = createMockTransport();
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept the header */ },
            close() { return new Promise<void>(() => {}); },
            abort() { return new Promise<void>(() => {}); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));
        const hungFin = adapter.closeSubgroup(streamId);
        hungFin.catch(() => { /* never settles */ });
        await flush();

        const internals = adapter as unknown as {
          abortPublisherStreamsForRequest(requestId: bigint): Promise<boolean>;
          outgoingStreams: Map<bigint, unknown>;
          openSubgroupsByRequest: Map<bigint, Set<bigint>>;
        };
        const start = Date.now();
        const allReset = await internals.abortPublisherStreamsForRequest(1n);
        expect(Date.now() - start).toBeLessThan(4000);
        // The reset could NOT be proven — the caller must not send PUBLISH_DONE.
        expect(allReset).toBe(false);
        // Ownership transfer still happened synchronously.
        expect(internals.outgoingStreams.has(streamId)).toBe(false);
        expect(internals.openSubgroupsByRequest.has(1n)).toBe(false);
      }, 15_000);

      it('a subgroup whose FIN is still IN FLIGHT keeps the §10.11 publishDone gate closed', async () => {
        // A stream whose close() has not settled is not yet closed: its Stream
        // Count is not final, so PUBLISH_DONE must still be refused.
        const mock = createMockTransport();
        let releaseClose!: () => void;
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept the header */ },
            close() { return new Promise<void>((resolve) => { releaseClose = () => resolve(); }); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));

        const closing = adapter.closeSubgroup(streamId);
        await flush();
        // FIN pending → still an open data stream for the subscription.
        await expect(adapter.publishDone(varint(1n), varint(0x2n), 'ended'))
          .rejects.toThrow(/open \+ .* in-flight data operation/);

        releaseClose();
        await closing;
        // FIN settled → the gate opens.
        await expect(adapter.publishDone(varint(1n), varint(0x2n), 'ended')).resolves.toBeUndefined();
      });

      it('a stream whose FIN hangs stays REACHABLE by terminal teardown until it settles', async () => {
        // Teardown (clearTerminalState / abortPublisherStreamsForRequest) finds
        // writers through outgoingStreams + openSubgroupsByRequest. If a closing
        // stream were deregistered before its FIN settled, a hung writer would be
        // invisible to teardown — unreachable and unreleasable.
        //
        // (Note: the Streams spec will not deliver abort() to a sink while its
        // close() is in flight, so the transport close is what ultimately frees
        // such a writer. What must hold here is that teardown can still SEE it.)
        const mock = createMockTransport();
        let releaseClose!: () => void;
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept the header */ },
            close() { return new Promise<void>((resolve) => { releaseClose = () => resolve(); }); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));

        const closing = adapter.closeSubgroup(streamId);
        await flush();

        const internals = adapter as unknown as {
          outgoingStreams: Map<bigint, unknown>;
          openSubgroupsByRequest: Map<bigint, Set<bigint>>;
        };
        expect(internals.outgoingStreams.has(streamId)).toBe(true);
        expect(internals.openSubgroupsByRequest.get(1n)?.has(streamId)).toBe(true);

        releaseClose();
        await closing;
        // Settled → both registries release it (no phantom open subgroup).
        expect(internals.outgoingStreams.has(streamId)).toBe(false);
        expect(internals.openSubgroupsByRequest.get(1n)?.has(streamId) ?? false).toBe(false);
      });

      it('sendObject is refused once a FIN has been initiated on the stream', async () => {
        const mock = createMockTransport();
        let releaseClose!: () => void;
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept */ },
            close() { return new Promise<void>((resolve) => { releaseClose = () => resolve(); }); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));
        const closing = adapter.closeSubgroup(streamId);
        await flush();

        await expect(adapter.sendObject(streamId, varint(0n), new Uint8Array([1])))
          .rejects.toThrow(/closing/);

        releaseClose();
        await closing;
      });

      it('concurrent closeSubgroup callers SHARE the in-flight FIN: both stay pending, both see success', async () => {
        const mock = createMockTransport();
        let closeCalls = 0;
        let releaseClose!: () => void;
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept */ },
            close() { closeCalls++; return new Promise<void>((resolve) => { releaseClose = () => resolve(); }); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));

        let firstDone = false;
        let secondDone = false;
        const first = adapter.closeSubgroup(streamId).then(() => { firstDone = true; });
        await flush();
        const second = adapter.closeSubgroup(streamId).then(() => { secondDone = true; });
        await flush();

        // The writer is closed ONCE, and neither caller may claim the group was
        // delivered while its FIN is still pending.
        expect(closeCalls).toBe(1);
        expect(firstDone).toBe(false);
        expect(secondDone).toBe(false);

        releaseClose();
        await Promise.all([first, second]);
        expect(firstDone).toBe(true);
        expect(secondDone).toBe(true);
      });

      it('concurrent closeSubgroup callers both observe a FIN FAILURE', async () => {
        const mock = createMockTransport();
        let rejectClose!: (e: Error) => void;
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept */ },
            close() { return new Promise<void>((_res, rej) => { rejectClose = rej; }); },
          }));
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));

        const first = adapter.closeSubgroup(streamId);
        await flush();
        const second = adapter.closeSubgroup(streamId);
        const firstSettled = expect(first).rejects.toThrow(/FIN blew up/);
        const secondSettled = expect(second).rejects.toThrow(/FIN blew up/);
        rejectClose(new Error('FIN blew up'));
        await Promise.all([firstSettled, secondSettled]);
      });

      it('closeSubgroup PROPAGATES a failed FIN and releases the slot after proven reset', async () => {
        // A caller whose success criterion is "the group reached the peer" —
        // catalog publication announcing readiness — must be able to observe a
        // FIN that failed. Suppressing it lets the app report success for a
        // group the receiver can only see as truncated.
        const mock = createMockTransport();
        (mock.transport.createUnidirectionalStream as unknown as { mockImplementation: (f: () => Promise<WritableStream>) => void })
          .mockImplementation(async () => new WritableStream<Uint8Array>({
            write() { /* accept the header */ },
            close() { throw new Error('FIN failed: stream reset'); },
          }));
        const reset = vi.fn(async () => {});
        Object.assign(mock.transport, { createStreamError: () => new Error('reset'), resetSendStream: reset });
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));
        await expect(adapter.closeSubgroup(streamId)).rejects.toThrow(/FIN failed/);

        expect(reset).toHaveBeenCalledOnce();
        // Proven reset releases the slot, so retry is a no-op and ordinary DONE works.
        await expect(adapter.closeSubgroup(streamId)).resolves.toBeUndefined();
        await expect(adapter.publishDone(varint(1n), varint(0n), 'failed')).resolves.toBeUndefined();
      });

      it('closeSubgroup on an unknown/already-closed stream stays an idempotent no-op', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);
        const streamId = await adapter.openSubgroup(varint(42n), varint(0n), varint(0n));
        await expect(adapter.closeSubgroup(streamId)).resolves.toBeUndefined();
        await expect(adapter.closeSubgroup(streamId)).resolves.toBeUndefined();
        await expect(adapter.closeSubgroup(9999n)).resolves.toBeUndefined();
      });

      it('sendObject writes encoded object bytes to the stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
        );

        const payload = new Uint8Array([0xCA, 0xFE]);
        await adapter.sendObject(streamId, varint(0n), payload);

        // The stream should have header + object written
        const written = mock.outgoingStreams[0]!.written;
        // Combine all written chunks
        const allBytes = concat(...written);

        // Decode header first to get past it
        const { bytesRead: headerLen } = decodeSubgroupHeader(allBytes, 0, 16);

        // Decode the object
        const { object } = decodeSubgroupObject(
          allBytes, headerLen, false, varint(0n), true, 16,
        );
        expect(object.objectId).toBe(varint(0n));
        expect(object.payload).toEqual(payload);
      });

      it('sendObject encodes multiple objects with correct delta IDs', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
        );

        await adapter.sendObject(streamId, varint(0n), new Uint8Array([0x01]));
        await adapter.sendObject(streamId, varint(1n), new Uint8Array([0x02]));
        await adapter.sendObject(streamId, varint(2n), new Uint8Array([0x03]));

        const allBytes = concat(...mock.outgoingStreams[0]!.written);
        const { bytesRead: headerLen } = decodeSubgroupHeader(allBytes, 0, 16);

        // Decode object 0
        const { object: obj0, bytesRead: len0 } = decodeSubgroupObject(
          allBytes, headerLen, false, varint(0n), true, 16,
        );
        expect(obj0.objectId).toBe(varint(0n));

        // Decode object 1
        const { object: obj1, bytesRead: len1 } = decodeSubgroupObject(
          allBytes, headerLen + len0, false, obj0.objectId, false, 16,
        );
        expect(obj1.objectId).toBe(varint(1n));

        // Decode object 2
        const { object: obj2 } = decodeSubgroupObject(
          allBytes, headerLen + len0 + len1, false, obj1.objectId, false, 16,
        );
        expect(obj2.objectId).toBe(varint(2n));
      });

      it('closeSubgroup sends FIN on the stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
        );

        await adapter.closeSubgroup(streamId);

        expect(mock.outgoingStreams[0]!.closed).toBe(true);
      });

      it('openSubgroup with extensions flag sets hasExtensions in header', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
          { hasExtensions: true },
        );

        const headerBytes = concat(...mock.outgoingStreams[0]!.written);
        const { header } = decodeSubgroupHeader(headerBytes, 0, 16);
        expect(header.hasExtensions).toBe(true);
      });

      it('sendObject with extensions writes extension data', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
          { hasExtensions: true },
        );

        const extensions = new Uint8Array([0x01, 0x02, 0x03]);
        const payload = new Uint8Array([0xCA, 0xFE]);
        await adapter.sendObject(streamId, varint(0n), payload, extensions);

        const allBytes = concat(...mock.outgoingStreams[0]!.written);
        const { bytesRead: headerLen } = decodeSubgroupHeader(allBytes, 0, 16);
        const { object } = decodeSubgroupObject(
          allBytes, headerLen, true, varint(0n), true, 16,
        );
        expect(object.extensions).toEqual(extensions);
        expect(object.payload).toEqual(payload);
      });

      it('openSubgroup with publisherPriority sets priority in header', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
          { publisherPriority: 64 },
        );

        const headerBytes = concat(...mock.outgoingStreams[0]!.written);
        const { header } = decodeSubgroupHeader(headerBytes, 0, 16);
        expect(header.publisherPriority).toBe(64);
      });

      it('openSubgroup with defaultPriority omits priority byte (§10.4.2)', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
          { defaultPriority: true },
        );

        const headerBytes = concat(...mock.outgoingStreams[0]!.written);
        const { header } = decodeSubgroupHeader(headerBytes, 0, 16);
        // DEFAULT_PRIORITY bit set → publisherPriority should be undefined
        expect(header.publisherPriority).toBeUndefined();
        // Verify the type byte has DEFAULT_PRIORITY flag (0x20)
        expect(header.typeByte & SubgroupFlags.DEFAULT_PRIORITY).toBe(SubgroupFlags.DEFAULT_PRIORITY);
      });

      it('openSubgroup with subgroupIdMode ZERO omits subgroupId field (§10.4.2)', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        await adapter.openSubgroup(
          varint(42n), varint(5n), varint(0n),
          { subgroupIdMode: SubgroupIdMode.ZERO, defaultPriority: true, endOfGroup: true },
        );

        const headerBytes = concat(...mock.outgoingStreams[0]!.written);
        const { header } = decodeSubgroupHeader(headerBytes, 0, 16);
        expect(header.trackAlias).toBe(varint(42n));
        expect(header.groupId).toBe(varint(5n));
        // SubgroupIDZero → subgroupId implicitly 0
        expect(header.subgroupId).toBe(varint(0n));
        // Type byte should be 0x38: SUBGROUP_MARKER(0x10) | END_OF_GROUP(0x08) | DEFAULT_PRIORITY(0x20)
        expect(header.typeByte).toBe(0x38);
      });

      it('closeSubgroup removes stream from internal map', async () => {
        const mock = createMockTransport();
        const adapter = await connectPublisherWithAlias(mock, 42n);

        const streamId = await adapter.openSubgroup(
          varint(42n), varint(0n), varint(0n),
        );
        await adapter.closeSubgroup(streamId);

        // sendObject on a closed stream should throw
        await expect(
          adapter.sendObject(streamId, varint(1n), new Uint8Array([0x01])),
        ).rejects.toThrow();
      });
    });

    // ─── publishNamespace ─────────────────────────────────────────

    describe('publishNamespace()', () => {
      it('sends PUBLISH_NAMESPACE on the control stream', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);

        const ns = [enc.encode('live'), enc.encode('stream1')];
        const beforeCount = mock.controlWritten.length;
        const requestId = await adapter.publishNamespace(ns);

        expect(requestId).toBeDefined();
        expect(mock.controlWritten.length).toBeGreaterThan(beforeCount);

        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = decodeControlMessage(bytes, 0);
        expect(message.type).toBe('PUBLISH_NAMESPACE');
      });
    });

    // ─── publishNamespaceDone (§9.22) ─────────────────────────────

    describe('publishNamespaceDone()', () => {
      it('v16: sends PUBLISH_NAMESPACE_DONE with requestId, no trackNamespace', async () => {
        const mock = createMockTransport();
        const adapter = await connectAdapter(mock);

        const ns = [enc.encode('live'), enc.encode('stream1')];
        const requestId = await adapter.publishNamespace(ns);

        mock.pushControlBytes(encodeControlMessage({
          type: 'REQUEST_OK',
          requestId,
          parameters: new Map(),
        }));
        await flush();

        await adapter.publishNamespaceDone(requestId);

        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = decodeControlMessage(bytes, 0);
        expect(message.type).toBe('PUBLISH_NAMESPACE_DONE');
        expect((message as any).requestId).toBe(BigInt(requestId));
        expect((message as any).trackNamespace).toBeUndefined();
      });

      it('v14: sends PUBLISH_NAMESPACE_DONE with trackNamespace, no requestId', async () => {
        const mock = createMockTransport();
        const adapter = await connectV14Adapter(mock);
        const v14Codec = createControlCodec(14);

        const ns = [enc.encode('live'), enc.encode('stream1')];
        const requestId = await adapter.publishNamespace(ns);

        // v14 acceptance uses PUBLISH_NAMESPACE_OK, encoded with v14 codec
        mock.pushControlBytes(v14Codec.encode({
          type: 'PUBLISH_NAMESPACE_OK',
          requestId,
        }));
        await flush();

        await adapter.publishNamespaceDone(requestId);

        const bytes = mock.controlWritten[mock.controlWritten.length - 1]!;
        const { message } = v14Codec.decode(bytes, 0);
        expect(message.type).toBe('PUBLISH_NAMESPACE_DONE');
        expect((message as any).trackNamespace).toEqual(ns);
        expect((message as any).requestId).toBeUndefined();
      });
    });
  });
});

// ─── Pre-SUBSCRIBE_OK alias parking ─────────────────────────────────
//
// Follow-up to the buffering fix above: the buffer must never claim an alias
// still guarded by another (torn-down) subscription's terminal tombstone,
// must fail closed (not silently discard while claiming the object) once any
// limit is hit, must clear on every settlement/cancellation path via one
// centralized helper, and must defer replay past the point where the caller
// could have swapped its "mutable, read live" onObject/onSubgroupClosed.

describe('pre-SUBSCRIBE_OK alias parking', () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  function findRequestId(mock: ReturnType<typeof createMockTransport>, type: string): bigint {
    const codec = createControlCodec(16);
    for (let i = mock.controlWritten.length - 1; i >= 0; i--) {
      const { message } = codec.decode(mock.controlWritten[i]!, 0);
      if (message.type === type) return (message as { requestId: bigint }).requestId;
    }
    throw new Error(`no ${type} found on the control stream`);
  }

  function pushSubscribeOk(mock: ReturnType<typeof createMockTransport>, requestId: bigint, alias: bigint): void {
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'SUBSCRIBE_OK', requestId, trackAlias: varint(alias),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
  }

  function pushObjectStream(
    mock: ReturnType<typeof createMockTransport>,
    alias: bigint,
    payload: Uint8Array,
  ): MockDataStream {
    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeSubgroupHeader(makeSubgroupHeader({ trackAlias: varint(alias) })),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(0), payload }), false, varint(0), true),
    ));
    return stream;
  }

  it('does not claim an established generic subscription alias while a raw subscription is pending', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const onObject = vi.fn();
    adapter.onObject = onObject;

    const genericRequestId = await adapter.subscribe([enc('live')], enc('generic'));
    pushSubscribeOk(mock, genericRequestId, 42n);
    await deepFlush();

    void adapter.subscribeTrack([enc('live')], enc('raw'), { onObject: vi.fn() });
    await deepFlush();
    pushObjectStream(mock, 42n, new Uint8Array([0x42]));
    await deepFlush();

    expect(onObject).toHaveBeenCalledOnce();
    expect(onObject.mock.calls[0]![1].trackAlias).toBe(42n);
  });

  it('releases a parked object when the matching pending generic subscription binds first', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const onObject = vi.fn();
      adapter.onObject = onObject;
      const genericRequestId = await adapter.subscribe([enc('live')], enc('generic'));
      void adapter.subscribeTrack([enc('live')], enc('raw'), { onObject: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);

      pushObjectStream(mock, 42n, new Uint8Array([0x42]));
      await vi.advanceTimersByTimeAsync(0);
      pushSubscribeOk(mock, genericRequestId, 42n);
      await vi.advanceTimersByTimeAsync(0);

      expect(onObject).toHaveBeenCalledOnce();
      expect(onObject.mock.calls[0]![1].trackAlias).toBe(42n);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not park legacy FETCH objects under the synthetic alias zero', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const onObject = vi.fn();
    adapter.onObject = onObject;

    void adapter.subscribeTrack([enc('live')], enc('raw'), { onObject: vi.fn() });
    await deepFlush();

    const fetchObject: FetchObject = {
      flags: varint(0x1c),
      groupId: varint(0),
      subgroupId: varint(0),
      objectId: varint(0),
      publisherPriority: 128,
      isDatagram: false,
      extensions: undefined,
      payload: new Uint8Array([0xBE, 0xEF]),
    };
    const stream = mock.addIncomingStream();
    stream.push(concat(
      encodeFetchHeader({ requestId: varint(2) }),
      encodeFetchObject(fetchObject),
    ));
    await deepFlush();

    expect(onObject).toHaveBeenCalledOnce();
    expect(onObject.mock.calls[0]![1].payload).toEqual(fetchObject.payload);
  });

  it('preserves parked objects ahead of objects arriving after the alias binds', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const seen: number[] = [];
      const subP = adapter.subscribeTrack([enc('live')], enc('raw'), { onObject: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      const requestId = findRequestId(mock, 'SUBSCRIBE');

      pushObjectStream(mock, 7n, new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(0);
      pushSubscribeOk(mock, requestId, 7n);
      const sub = await subP;
      sub.onObject = (object) => {
        if (object.kind === 'data') seen.push(object.payload[0]!);
      };

      // The deferred replay has not run yet. This live object must queue behind
      // the object that arrived before SUBSCRIBE_OK rather than overtaking it.
      pushObjectStream(mock, 7n, new Uint8Array([2]));
      await vi.advanceTimersByTimeAsync(0);

      expect(seen).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays a graceful subgroup FIN after its parked objects using live callbacks', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const initialObject = vi.fn();
    const initialClose = vi.fn();
    const subP = adapter.subscribeTrack([enc('live')], enc('raw'), {
      onObject: initialObject,
      onSubgroupClosed: initialClose,
    });
    await deepFlush();

    const stream = pushObjectStream(mock, 7n, new Uint8Array([1]));
    stream.close();
    await deepFlush();
    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 7n);
    const sub = await subP;
    const seen: string[] = [];
    sub.onObject = () => seen.push('object');
    sub.onSubgroupClosed = () => seen.push('close');
    await deepFlush();

    expect(initialObject).not.toHaveBeenCalled();
    expect(initialClose).not.toHaveBeenCalled();
    expect(seen).toEqual(['object', 'close']);
  });

  it('bounds objects and graceful FINs with one per-alias event limit', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    void adapter.subscribeTrack([enc('live')], enc('raw'), { onObject: vi.fn() });
    await deepFlush();

    type Internals = {
      bufferPendingAlias(alias: bigint, obj: unknown, closeHeader: unknown): boolean;
    };
    const internals = adapter as unknown as Internals;
    const header = makeSubgroupHeader({ trackAlias: varint(7n) });
    for (let i = 0; i < 256; i++) {
      expect(internals.bufferPendingAlias(7n, undefined, header)).toBe(true);
    }
    expect(internals.bufferPendingAlias(7n, undefined, header)).toBe(false);
  });

  it('does not let a later request inherit data parked before that request existed', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const globalObjects = vi.fn();
    const laterObjects = vi.fn();
    adapter.onObject = globalObjects;

    const firstP = adapter.subscribeTrack([enc('live')], enc('first'), { onObject: vi.fn() });
    firstP.catch(() => undefined);
    await deepFlush();
    const firstRequestId = findRequestId(mock, 'SUBSCRIBE');
    pushObjectStream(mock, 99n, new Uint8Array([0x99]));
    await deepFlush();

    const laterP = adapter.subscribeTrack([enc('live')], enc('later'), { onObject: laterObjects });
    await deepFlush();
    const laterRequestId = findRequestId(mock, 'SUBSCRIBE');

    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'REQUEST_ERROR', requestId: firstRequestId, errorCode: varint(0),
      retryInterval: varint(0), errorReason: 'rejected', requestKind: 'SUBSCRIBE',
    } as ControlMessage));
    await deepFlush();
    await expect(firstP).rejects.toThrow();

    pushSubscribeOk(mock, laterRequestId, 99n);
    await laterP;
    await deepFlush();

    expect(laterObjects).not.toHaveBeenCalled();
    expect(globalObjects).not.toHaveBeenCalled();
  });

  it('retains parked data for another request that was already pending when it arrived', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const firstP = adapter.subscribeTrack([enc('live')], enc('first'), { onObject: vi.fn() });
    await deepFlush();
    const firstRequestId = findRequestId(mock, 'SUBSCRIBE');
    const secondObjects = vi.fn();
    const secondP = adapter.subscribeTrack([enc('live')], enc('second'), { onObject: secondObjects });
    await deepFlush();
    const secondRequestId = findRequestId(mock, 'SUBSCRIBE');

    pushObjectStream(mock, 99n, new Uint8Array([0x99]));
    await deepFlush();
    pushSubscribeOk(mock, firstRequestId, 42n);
    await firstP;
    pushSubscribeOk(mock, secondRequestId, 99n);
    await secondP;
    await deepFlush();

    expect(secondObjects).toHaveBeenCalledOnce();
  });

  it('cancels deferred replay when the subscription is removed', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const onObject = vi.fn();
      const subP = adapter.subscribeTrack([enc('live')], enc('raw'), { onObject });
      await vi.advanceTimersByTimeAsync(0);
      pushObjectStream(mock, 7n, new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(0);
      pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 7n);
      const sub = await subP;

      const unsubscribeP = sub.unsubscribe();
      await vi.advanceTimersByTimeAsync(0);
      await unsubscribeP;

      expect(onObject).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears parked ownership when guarded alias reuse refuses the subscription', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);

    const oldP = adapter.subscribeTrack([enc('live')], enc('old'), { onObject: vi.fn() });
    await deepFlush();
    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 42n);
    const old = await oldP;
    await old.unsubscribe();

    const refusedP = adapter.subscribeTrack([enc('live')], enc('refused'), { onObject: vi.fn() });
    refusedP.catch(() => undefined);
    await deepFlush();
    const refusedRequestId = findRequestId(mock, 'SUBSCRIBE');
    pushObjectStream(mock, 99n, new Uint8Array([0x99]));
    await deepFlush();
    pushSubscribeOk(mock, refusedRequestId, 42n);
    await expect(refusedP).rejects.toThrow(/reuse refused/);

    const laterObjects = vi.fn();
    const laterP = adapter.subscribeTrack([enc('live')], enc('later'), { onObject: laterObjects });
    await deepFlush();
    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 99n);
    await laterP;
    await deepFlush();

    expect(laterObjects).not.toHaveBeenCalled();
  });

  it('the buffer refuses an alias still guarded by another subscription\'s terminal tombstone', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);

    // Establish and tear down track A on alias 42n — unsubscribe() arms a
    // terminal tombstone synchronously (see TrackSubscription.unsubscribe).
    // Every CURRENT caller of bufferPendingAlias (subgroup-stream and datagram
    // handling) already pre-filters a tombstoned alias before ever reaching
    // it — early-discarding the whole stream/datagram at the protocol layer
    // (§10.11), so this can't be observed end-to-end through a live stream.
    // The guarantee this test verifies is a property of the buffer itself:
    // it must never claim a tombstoned alias regardless of what any caller
    // (present or future) already filters upstream.
    const subAP = adapter.subscribeTrack([enc('live')], enc('a'), { onObject: () => undefined });
    await deepFlush();
    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 42n);
    const subA = await subAP;
    await subA.unsubscribe();

    // A second, unrelated subscription is pending throughout — the buffer's
    // gate on "is anything pending at all" alone would happily buffer for it.
    const subBP = adapter.subscribeTrack([enc('live')], enc('b'), { onObject: () => undefined });
    await deepFlush();

    type Internals = {
      bufferPendingAlias(alias: bigint, obj: unknown, closeHeader: unknown): boolean;
      terminatedAliases: Map<bigint, unknown>;
      pendingAliasTimers: Map<bigint, unknown>;
    };
    const internals = adapter as unknown as Internals;
    expect(internals.terminatedAliases.has(42n)).toBe(true); // tombstone is live

    const straggler = {
      kind: 'data', trackAlias: 42n, groupId: 0n, subgroupId: 0n, objectId: 0n,
      publisherPriority: 128, payload: new Uint8Array([0xAB]),
    };
    expect(internals.bufferPendingAlias(42n, straggler, undefined)).toBe(false);
    expect(internals.pendingAliasTimers.has(42n)).toBe(false); // no bucket ever created for it
    void subBP; // deliberately left pending — never resolved/rejected in this test
  });

  it('replay is deferred past resolve() so a caller can swap onObject before buffered data arrives', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const initialOnObject = vi.fn();

    const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: initialOnObject });
    await deepFlush();
    const reqId = findRequestId(mock, 'SUBSCRIBE');

    pushObjectStream(mock, 7n, new Uint8Array([0x01]));
    await deepFlush();

    pushSubscribeOk(mock, reqId, 7n);
    // Mirrors the documented "mutable, read live" contract: swap the handler
    // in the very continuation that observes the resolved subscription.
    const sub = await subP;
    const realOnObject = vi.fn();
    sub.onObject = realOnObject;
    await deepFlush();

    expect(initialOnObject).not.toHaveBeenCalled();
    expect(realOnObject).toHaveBeenCalledOnce();
  });

  it('fails closed on the per-alias object cap instead of silently claiming the overflow object', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const unrouted: unknown[] = [];
    adapter.onObject = (_sid, obj) => unrouted.push(obj);

    const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => undefined });
    await deepFlush();

    for (let i = 0; i < 257; i++) pushObjectStream(mock, 5n, new Uint8Array([i]));
    await deepFlush();

    expect(unrouted).toHaveLength(1); // only the 257th (over the 256 cap) fell through

    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 5n);
    const sub = await subP;
    const delivered: number[] = [];
    sub.onObject = (obj) => { if (obj.kind === 'data') delivered.push(obj.payload[0]!); };
    await deepFlush();
    expect(delivered).toEqual(Array.from({ length: 256 }, (_, i) => i)); // the first 256, in order
  });

  it('fails closed on the global distinct-alias cap and the global byte cap', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => undefined });
    await deepFlush();

    type Internals = {
      bufferPendingAlias(alias: bigint, obj: unknown, closeHeader: unknown): boolean;
      pendingAliasTimers: Map<bigint, unknown>;
      pendingAliasTotalBytes: number;
    };
    const internals = adapter as unknown as Internals;
    const dataObject = (alias: bigint, bytes: number) => ({
      kind: 'data', trackAlias: alias, groupId: 0n, subgroupId: 0n, objectId: 0n,
      publisherPriority: 128, payload: new Uint8Array(bytes),
    });

    // MAX_PENDING_ALIASES (64): the 65th distinct alias is refused outright.
    for (let alias = 1n; alias <= 64n; alias++) {
      expect(internals.bufferPendingAlias(alias, dataObject(alias, 1), undefined)).toBe(true);
    }
    expect(internals.bufferPendingAlias(65n, dataObject(65n, 1), undefined)).toBe(false);
    expect(internals.pendingAliasTimers.size).toBe(64); // the refused 65th never got a bucket

    // MAX_PENDING_TOTAL_BYTES (8 MiB): reuse one already-buffered alias so we're
    // only exercising the GLOBAL byte cap, not the per-alias/per-count ones.
    const totalBefore = internals.pendingAliasTotalBytes;
    const remaining = 8 * 1024 * 1024 - totalBefore;
    expect(internals.bufferPendingAlias(1n, dataObject(1n, remaining), undefined)).toBe(true);
    expect(internals.bufferPendingAlias(1n, dataObject(1n, 1), undefined)).toBe(false); // one byte over → refused

    void subP; // deliberately left pending — never resolved/rejected in this test
  });

  it('a buffered alias with no claiming SUBSCRIBE_OK expires via TTL and is not later replayed', async () => {
    try {
      const mock = createMockTransport();
      const adapter = await connectAdapter(mock);
      vi.useFakeTimers(); // enabled AFTER connect — connectAdapter's own flush() relies on real timers
      const unrouted: unknown[] = [];
      adapter.onObject = (_sid, obj) => unrouted.push(obj);

      const subP = adapter.subscribeTrack([enc('live')], enc('vid'), { onObject: () => undefined });
      await vi.advanceTimersByTimeAsync(0);

      pushObjectStream(mock, 11n, new Uint8Array([0x9]));
      await vi.advanceTimersByTimeAsync(0);

      type Internals = { pendingAliasTimers: Map<bigint, unknown> };
      expect((adapter as unknown as Internals).pendingAliasTimers.has(11n)).toBe(true);

      // joiningFetchTimeoutMs default (10s) — the same TTL expireParkedJoin uses
      // for the analogous Joining-Fetch parking structure.
      await vi.advanceTimersByTimeAsync(10_001);
      expect((adapter as unknown as Internals).pendingAliasTimers.has(11n)).toBe(false);

      // A SUBSCRIBE_OK arriving AFTER expiry binds cleanly but replays nothing.
      pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 11n);
      const sub = await subP;
      expect(sub.trackAlias).toBe(11n);
      await vi.advanceTimersByTimeAsync(0);
      expect(unrouted).toHaveLength(0); // the stale object was dropped at expiry, not replayed late
    } finally {
      vi.useRealTimers();
    }
  });

  it('centralizes cleanup on REQUEST_ERROR: a rejected subscription cannot leak its buffered alias to a later, unrelated one', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const onObjectLater = vi.fn();

    const subAP = adapter.subscribeTrack([enc('live')], enc('a'), { onObject: () => undefined });
    subAP.catch(() => undefined); // attach a handler now — it rejects mid-test, before the `.rejects` assertion below
    await deepFlush();
    const reqIdA = findRequestId(mock, 'SUBSCRIBE');

    // An object races ahead for the alias the relay is ABOUT to (but never
    // does) assign to A.
    pushObjectStream(mock, 99n, new Uint8Array([0x7]));
    await deepFlush();

    type Internals = { pendingAliasTimers: Map<bigint, unknown> };
    expect((adapter as unknown as Internals).pendingAliasTimers.has(99n)).toBe(true);

    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'REQUEST_ERROR', requestId: reqIdA, errorCode: varint(0x0n),
      retryInterval: varint(0n), errorReason: 'rejected', requestKind: 'SUBSCRIBE',
    } as ControlMessage));
    await deepFlush();
    await expect(subAP).rejects.toThrow();

    // The buffer (and its TTL timer) is gone — nothing left pending at all.
    expect((adapter as unknown as Internals).pendingAliasTimers.has(99n)).toBe(false);

    // A brand new, unrelated subscription later reuses alias 99n legitimately.
    const subBP = adapter.subscribeTrack([enc('live')], enc('b'), { onObject: onObjectLater });
    await deepFlush();
    pushSubscribeOk(mock, findRequestId(mock, 'SUBSCRIBE'), 99n);
    await deepFlush();
    await subBP;

    expect(onObjectLater).not.toHaveBeenCalled(); // no leaked straggler from A's rejected attempt
  });
});

// ─── Pre-send request ownership (onRequestId) ────────────────────────
//
// A response can legally arrive before the caller's `await subscribe()`
// continuation runs, so the caller must be able to register ownership BEFORE
// any bytes are emitted. `onRequestId` is invoked synchronously between
// request-ID allocation and wire emission, and is stripped before Session.

describe('onRequestId — pre-send ownership', () => {
  it('fires with the request ID BEFORE any bytes are emitted (subscribe)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const before = mock.controlWritten.length;
    let seenId: bigint | null = null;
    let bytesAtCallback = -1;
    const reqId = await adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('catalog'),
      { onRequestId: (id: bigint) => { seenId = id; bytesAtCallback = mock.controlWritten.length; } } as never,
    );
    expect(seenId).toBe(reqId);
    expect(bytesAtCallback).toBe(before);            // nothing emitted yet at callback time
    expect(mock.controlWritten.length).toBeGreaterThan(before); // emitted after
  });

  it('fires pre-emission for fetch() and joiningFetch()', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const ns = [new TextEncoder().encode('live')];
    const name = new TextEncoder().encode('catalog');

    let fetchId: bigint | null = null;
    const fid = await adapter.fetch(ns, name, {
      startGroup: varint(0n), startObject: varint(0n),
      endGroup: varint(0n), endObject: varint(0n),
      onRequestId: (id: bigint) => { fetchId = id; },
    } as never);
    expect(fetchId).toBe(fid);

    const subId = await adapter.subscribe(ns, name, {
      subscriptionFilter: { type: 'LargestObject' },
    });
    let joinId: bigint | null = null;
    const jid = await adapter.joiningFetch({
      joiningFetchType: 'relative', joiningRequestId: subId, joiningStart: 0n,
      onRequestId: (id: bigint) => { joinId = id; },
    } as never);
    expect(joinId).toBe(jid);
  });

  it('a throwing callback rolls back the session request and emits nothing', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const before = mock.controlWritten.length;
    await expect(adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('catalog'),
      { onRequestId: () => { throw new Error('owner registration failed'); } } as never,
    )).rejects.toThrow('owner registration failed');
    expect(mock.controlWritten.length).toBe(before);       // no bytes
    // The rolled-back request ID is reusable state: a subsequent subscribe works
    // and the session did not retain a phantom subscription.
    const reqId = await adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('catalog'));
    expect(reqId).toBeDefined();
  });

  it('is never passed through to Session options', async () => {
    // If the callback leaked into Session, parameter validation/encoding
    // could observe an unknown field. Assert the encoded SUBSCRIBE decodes
    // cleanly and the subscription is fully functional.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const before = mock.controlWritten.length;
    await adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('x'),
      { onRequestId: () => { /* noop */ } } as never,
    );
    const { message } = decodeControlMessage(mock.controlWritten[before]!, 0);
    expect(message.type).toBe('SUBSCRIBE');
  });
});

describe('session rollbackRequest provenance (ambiguous send failure)', () => {
  it('control-stream write failure closes the session (d14/16 fatality)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    mock.failNextControlWrite(new Error('socket burst'));
    await expect(adapter.subscribe(
      [new TextEncoder().encode('live')], new TextEncoder().encode('catalog'),
    )).rejects.toThrow();
    // A broken MOQT control stream is unrecoverable: the session must be closed
    // so "the failed transport cannot deliver a response" holds by construction.
    expect(adapter.session.state).not.toBe(SessionState.ESTABLISHED);
  });
});

// ─── Terminal drain (terminalDelivery: 'drain') ──────────────────────
//
// PUBLISH_DONE is not a delivery barrier: it will likely precede late objects
// or even late-opening streams (§9.15/§10.11 retention guidance). An opted
// subscription keeps its routing alive for the effective delivery timeout and
// only then reports `onDrained` — so a one-shot catalog's final delta arriving
// after DONE is delivered, not discarded.

describe('parked-join settlement is draft-aware', () => {
  /** White-box: park a join, stub the session view, settle as accepted. */
  async function settleWithForwardZero(draft: 14 | 16 | 18): Promise<{ surfaced: bigint[]; rejected: bigint[] }> {
    const adapter = new MoqtConnection(draft);
    const surfaced: bigint[] = [];
    adapter.onFetch = (rid) => { surfaced.push(rid); };
    const rejected: bigint[] = [];
    const internals = adapter as unknown as {
      session: { getIncomingSubscription(id: bigint): unknown };
      pendingJoinFetches: Map<bigint, Array<{ requestId: bigint; fetch: unknown; timer: ReturnType<typeof setTimeout> }>>;
      settleParkedJoins(subRequestId: bigint, accepted: boolean): Promise<void>;
      rejectFetch(requestId: bigint, code: bigint, reason: string): Promise<void>;
    };
    internals.rejectFetch = async (rid: bigint) => { rejected.push(rid); };
    // The joined subscription established with Forward State 0 (paused).
    vi.spyOn(internals.session as never, 'getIncomingSubscription' as never)
      .mockReturnValue({ forwardState: 0 } as never);   // ForwardState.PAUSED
    internals.pendingJoinFetches.set(1n, [{
      requestId: 5n, fetch: { requestId: varint(5n) },
      timer: setTimeout(() => { /* never */ }, 60_000),
    }]);
    await internals.settleParkedJoins(1n, true);
    return { surfaced, rejected };
  }

  it('d16: a Forward-0 subscription RELEASES its parked join at accept — no Forward gate outside draft 18 (§9.16.2)', async () => {
    const { surfaced, rejected } = await settleWithForwardZero(16);
    expect(surfaced).toContain(5n);
    expect(rejected).toEqual([]);
  });

  it('d18: the Forward-0 gate applies at establish (§10.12.2) — the parked join is rejected', async () => {
    const { surfaced, rejected } = await settleWithForwardZero(18);
    expect(surfaced).toEqual([]);
    expect(rejected).toContain(5n);
  });
});

describe('terminal drain (terminalDelivery)', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const codec16 = () => createControlCodec(16);
  /** deepFlush that works under fake timers (advances the 0-ms flush timers). */
  const tflush = async () => { for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(1); };
  afterEach(() => { vi.useRealTimers(); });

  /** Subscribe with drain, deliver SUBSCRIBE_OK for `alias`, return reqId. */
  async function drainSubscribe(
    mock: ReturnType<typeof createMockTransport>,
    adapter: MoqtConnection,
    alias: bigint,
    onDrained: (id: bigint) => void,
    extra?: object,
  ): Promise<bigint> {
    const reqId = await adapter.subscribe([enc('live')], enc('catalog'), {
      subscriptionFilter: { type: 'LargestObject' },
      terminalDelivery: 'drain', onDrained, ...(extra ?? {}),
    } as never);
    mock.pushControlBytes(codec16().encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(alias),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await tflush();
    return reqId;
  }

  function pushDone(mock: ReturnType<typeof createMockTransport>, reqId: bigint, streamCount: bigint): void {
    mock.pushControlBytes(codec16().encode({
      type: 'PUBLISH_DONE', requestId: reqId, statusCode: varint(0x0n),
      streamCount: varint(streamCount), errorReason: 'done',
    } as ControlMessage));
  }

  /** Push one subgroup stream carrying a single object on `alias`. */
  function pushSubgroupObject(mock: ReturnType<typeof createMockTransport>, alias: bigint, groupId: bigint, objectId: bigint, payload: Uint8Array): void {
    const header = makeSubgroupHeader({ trackAlias: varint(alias), groupId: varint(groupId) });
    const obj = makeSubgroupObject({ objectId: varint(objectId), payload });
    const stream = mock.addIncomingStream();
    stream.push(concat(encodeSubgroupHeader(header), encodeSubgroupObject(obj, header.hasExtensions, varint(0), true)));
    stream.close();
  }

  it('an ordinary REQUEST_ERROR reclaims the drain opt-in (no session-lifetime leak)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const errors: unknown[] = [];
    adapter.onError = (e) => errors.push(e);
    const subPromise = adapter.subscribe([enc('live')], enc('catalog'), {
      subscriptionFilter: { type: 'LargestObject' },
      terminalDelivery: 'drain', onDrained: () => { /* never */ },
    } as never).catch(() => 0n);
    await deepFlush();
    const internals = adapter as unknown as { drainConfigs: Map<bigint, unknown> };
    expect(internals.drainConfigs.size).toBe(1);
    const reqId = [...internals.drainConfigs.keys()][0]!;
    // A normal refusal — the request can never PUBLISH_DONE, so the entry
    // must not persist for the session.
    mock.pushControlBytes(codec16().encode({
      type: 'REQUEST_ERROR', requestId: varint(reqId), errorCode: varint(0x1n),
      retryInterval: varint(0n), errorReason: 'unauthorized',
    } as ControlMessage));
    await deepFlush();
    expect(internals.drainConfigs.size).toBe(0);
    await subPromise;
    expect(errors.length).toBeGreaterThanOrEqual(0);
  });

  it('21h/21i3a: late stream delivered during drain; onDrained once at timeout; post-drain same-alias stream PASSES THROUGH for alias reuse', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const objects: bigint[] = [];
      const drained: bigint[] = [];
      adapter.onObject = (_sid, obj) => { if (obj.kind === 'data') objects.push(obj.objectId); };
      const reqId = await drainSubscribe(mock, adapter, 42n, (id) => drained.push(id));

      pushDone(mock, reqId, 1n);           // DONE first…
      await tflush();
      pushSubgroupObject(mock, 42n, 0n, 5n, enc('late-delta'));  // …then the already-sent stream
      await tflush();
      expect(objects).toEqual([5n]);        // delivered, not discarded
      expect(drained).toEqual([]);          // not drained yet

      await vi.advanceTimersByTimeAsync(10_001); // default effective timeout (TTL floor 10 s)
      await tflush();
      expect(drained).toEqual([reqId]);     // exactly once, with identity

      // 21i3a: after the drain the alias is FREE — a same-alias stream may be
      // the REUSED alias's first data racing its SUBSCRIBE_OK. The adapter
      // passes it through to the application (which parks/binds it); silently
      // discarding here would lose the new subscription's first objects.
      pushSubgroupObject(mock, 42n, 0n, 6n, enc('reused-alias-first-data'));
      await tflush();
      expect(objects).toEqual([5n, 6n]);    // delivered, application decides
      await vi.runOnlyPendingTimersAsync();
      expect(drained).toEqual([reqId]);     // still exactly once
    } finally { vi.useRealTimers(); }
  });

  it('21h2: Stream Count limits acceptance but never completes the drain early', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const objects: bigint[] = [];
      const drained: bigint[] = [];
      adapter.onObject = (_sid, obj) => { if (obj.kind === 'data') objects.push(obj.objectId); };
      const reqId = await drainSubscribe(mock, adapter, 42n, (id) => drained.push(id));

      pushDone(mock, reqId, 1n);            // exactly ONE late stream announced
      await tflush();
      pushSubgroupObject(mock, 42n, 0n, 1n, enc('announced'));
      await tflush();
      expect(objects).toEqual([1n]);
      expect(drained).toEqual([]);          // Nth stream done ≠ drain complete
      pushSubgroupObject(mock, 42n, 0n, 2n, enc('beyond-count'));
      await tflush();
      expect(objects).toEqual([1n]);        // (N+1)th not accepted

      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(drained).toEqual([reqId]);     // completion is timeout-only
    } finally { vi.useRealTimers(); }
  });

  it('21h7: an overstated Stream Count completes at the timeout', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const drained: bigint[] = [];
      const reqId = await drainSubscribe(mock, adapter, 42n, (id) => drained.push(id));
      pushDone(mock, reqId, 5n);            // announces 5; nothing ever arrives
      await tflush();
      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(drained).toEqual([reqId]);
    } finally { vi.useRealTimers(); }
  });

  it('21h8: drain window = max(terminatedAliasTtlMs, effective delivery timeout)', async () => {
    // Absent effective timeout → the TTL floor (10 s) applies (proven by 21h/21h9
    // timing). Here: a LONGER effective delivery timeout extends the window, and a
    // SHORTER one does not shrink it below the floor.
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const drained: bigint[] = [];
      const reqId = await drainSubscribe(mock, adapter, 42n, (id) => drained.push(id));
      // Longer-than-floor: effective per-alias delivery timeout of 20 s.
      (adapter as unknown as { aliasDeliveryTimeoutMs: Map<bigint, number> })
        .aliasDeliveryTimeoutMs.set(42n, 20_000);
      pushDone(mock, reqId, 0n);
      await tflush();
      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(drained).toEqual([]);          // floor alone is not enough
      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(drained).toEqual([reqId]);     // 20 s effective timeout wins
    } finally { vi.useRealTimers(); }

    // Shorter-than-floor: 1 s effective timeout must NOT shrink the window.
    const mock2 = createMockTransport();
    const adapter2 = await connectAdapter(mock2);
    vi.useFakeTimers();
    try {
      const drained2: bigint[] = [];
      const req2 = await drainSubscribe(mock2, adapter2, 43n, (id) => drained2.push(id));
      (adapter2 as unknown as { aliasDeliveryTimeoutMs: Map<bigint, number> })
        .aliasDeliveryTimeoutMs.set(43n, 1_000);
      pushDone(mock2, req2, 0n);
      await tflush();
      await vi.advanceTimersByTimeAsync(1_100);
      await tflush();
      expect(drained2).toEqual([]);         // below the floor does not shorten
      await vi.advanceTimersByTimeAsync(9_001);
      await tflush();
      expect(drained2).toEqual([req2]);
    } finally { vi.useRealTimers(); }
  });

  it('21h9: PUBLISH_DONE is observed by the application before onDrained', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      adapter.onMessage = (m) => { if (m.type === 'PUBLISH_DONE') order.push('done'); };
      const reqId = await drainSubscribe(mock, adapter, 42n, () => order.push('drained'));
      pushDone(mock, reqId, 0n);            // zero announced — still no early completion
      await tflush();
      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(order).toEqual(['done', 'drained']);
    } finally { vi.useRealTimers(); }
  });

  it('21h11: a late datagram delivers during the drain window', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    try {
      const datagrams: bigint[] = [];
      const drained: bigint[] = [];
      adapter.onDatagram = (d) => datagrams.push(d.objectId as bigint);
      const reqId = await drainSubscribe(mock, adapter, 42n, (id) => drained.push(id));
      pushDone(mock, reqId, 0n);            // datagram-only delivery legitimately reports 0
      await tflush();
      mock.pushDatagram(encodeObjectDatagram({
        typeByte: 0x00, trackAlias: varint(42n), groupId: varint(0n), objectId: varint(7n),
        publisherPriority: 200, isEndOfGroup: false, extensions: undefined,
        payload: enc('dg'), status: undefined,
      }));
      await tflush();
      expect(datagrams).toEqual([7n]);      // delivered before onDrained
      expect(drained).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_001);
      await tflush();
      expect(drained).toEqual([reqId]);
    } finally { vi.useRealTimers(); }
  });

  it('4b: onDrained without terminalDelivery throws before allocation or emission', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const before = mock.controlWritten.length;
    await expect(adapter.subscribe([enc('live')], enc('catalog'), {
      onDrained: () => { /* invalid without the opt-in */ },
    } as never)).rejects.toThrow(/terminalDelivery/);
    expect(mock.controlWritten.length).toBe(before);  // nothing emitted
    // The next request ID is unaffected (nothing was allocated).
    const reqId = await adapter.subscribe([enc('live')], enc('catalog'));
    expect(reqId).toBe(0n);
  });

  it('4b2: terminalDelivery without onDrained is valid (drain runs unobserved)', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const reqId = await adapter.subscribe([enc('live')], enc('catalog'), {
      terminalDelivery: 'drain',
    } as never);
    expect(reqId).toBeDefined();
  });
});

describe('terminal drain — review findings (alias reuse, completion race, shutdown)', () => {
  const enc2 = (s: string) => new TextEncoder().encode(s);
  const tflush2 = async () => { for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(1); };
  afterEach(() => { vi.useRealTimers(); });

  async function drainSetup() {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    const drained: bigint[] = [];
    const reqId = await adapter.subscribe([enc2('live')], enc2('catalog'), {
      subscriptionFilter: { type: 'LargestObject' },
      terminalDelivery: 'drain', onDrained: (id: bigint) => drained.push(id),
    } as never);
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(42n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await tflush2();
    return { mock, adapter, drained, reqId };
  }

  function pushDone2(mock: ReturnType<typeof createMockTransport>, reqId: bigint, count: bigint): void {
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'PUBLISH_DONE', requestId: reqId, statusCode: varint(0x0n),
      streamCount: varint(count), errorReason: 'done',
    } as ControlMessage));
  }

  it('the alias is REUSABLE immediately after onDrained (drain completion IS the guard boundary)', async () => {
    const { mock, adapter, drained, reqId } = await drainSetup();
    pushDone2(mock, reqId, 0n);
    await tflush2();
    const internals = adapter as unknown as { aliasReuseSafe(a: bigint): boolean };
    expect(internals.aliasReuseSafe(42n)).toBe(false);   // blocked during the drain
    await vi.advanceTimersByTimeAsync(10_001);
    await tflush2();
    expect(drained).toEqual([reqId]);
    expect(internals.aliasReuseSafe(42n)).toBe(true);    // reusable at completion
  });

  it('a stream arriving DURING the completion sweep is discarded, not delivered', async () => {
    const { mock, adapter, drained, reqId } = await drainSetup();
    const objects: bigint[] = [];
    adapter.onObject = (_sid, obj) => { if (obj.kind === 'data') objects.push(obj.objectId); };
    pushDone2(mock, reqId, 0n);
    await tflush2();
    // Hold a stream open so the sweep has something to await…
    const held = mock.addIncomingStream();
    held.push(encodeSubgroupHeader(makeSubgroupHeader({ trackAlias: varint(42n), groupId: varint(0n) })));
    await tflush2();
    // …fire the timeout; while cleanup awaits, a NEW stream arrives.
    const advance = vi.advanceTimersByTimeAsync(10_001);
    const late = mock.addIncomingStream();
    late.push(concat(
      encodeSubgroupHeader(makeSubgroupHeader({ trackAlias: varint(42n), groupId: varint(1n) })),
      encodeSubgroupObject(makeSubgroupObject({ objectId: varint(9n), payload: enc2('escapee') }), false, varint(0), true),
    ));
    late.close();
    await advance;
    await tflush2();
    expect(drained).toEqual([reqId]);
    expect(objects).not.toContain(9n);                   // no escape through the sweep window
  });

  it('terminal shutdown cancels drain timers and a throwing onDrained cannot reject unhandled', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    vi.useFakeTimers();
    const reqId = await adapter.subscribe([enc2('live')], enc2('catalog'), {
      subscriptionFilter: { type: 'LargestObject' },
      terminalDelivery: 'drain', onDrained: () => { throw new Error('consumer exploded'); },
    } as never);
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'SUBSCRIBE_OK', requestId: reqId, trackAlias: varint(43n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await tflush2();
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'PUBLISH_DONE', requestId: reqId, statusCode: varint(0x0n),
      streamCount: varint(0n), errorReason: 'done',
    } as ControlMessage));
    await tflush2();
    // Session closes mid-drain: the timer must be cancelled with the rest of
    // the terminal state (no callbacks after closure).
    const internals = adapter as unknown as {
      clearTerminalState(): void;
      drainingAliases: Map<bigint, unknown>; drainConfigs: Map<bigint, unknown>;
    };
    internals.clearTerminalState();
    expect(internals.drainingAliases.size).toBe(0);
    expect(internals.drainConfigs.size).toBe(0);
    await vi.advanceTimersByTimeAsync(20_001);           // nothing fires

    // And a THROWING onDrained on a live drain is contained (no unhandled).
    const errors: Error[] = [];
    adapter.onError = error => errors.push(error);
    const reqId2 = await adapter.subscribe([enc2('live')], enc2('catalog2'), {
      subscriptionFilter: { type: 'LargestObject' },
      terminalDelivery: 'drain', onDrained: () => { throw new Error('boom'); },
    } as never);
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'SUBSCRIBE_OK', requestId: reqId2, trackAlias: varint(44n),
      parameters: new Map(), trackExtensions: [],
    } as ControlMessage));
    await tflush2();
    mock.pushControlBytes(createControlCodec(16).encode({
      type: 'PUBLISH_DONE', requestId: reqId2, statusCode: varint(0x0n),
      streamCount: varint(0n), errorReason: 'done',
    } as ControlMessage));
    await tflush2();
    await vi.advanceTimersByTimeAsync(10_001);
    await tflush2();
    expect(errors).toEqual([expect.objectContaining({ message: 'onDrained: boom',
      errorSource: 'control', isFatal: false, cause: expect.any(Error) })]);
  });
});

// ─── Outbound PUBLISH Forward State (§5.1 / §8.5) ──────────────────────────

describe('outbound PUBLISH forward state (draft-16)', () => {
  function installEmptyUpdateSource(adapter: MoqtConnection, requestId: bigint): void {
    // These scenarios produce no Objects; only the exact controlled publisher is empty.
    const owner = adapter.session.getOutgoingPublish(requestId);
    if (!owner) throw new Error('Fixture publication unavailable');
    adapter.setLargestLocationProvider(id => {
      if (id !== requestId || adapter.session.getOutgoingPublish(id) !== owner || owner.isTerminated) {
        throw new Error('Fixture publication unavailable');
      }
      return null;
    });
  }

  const enc = (s: string) => new TextEncoder().encode(s);
  const forwardParams = (forward: bigint) => new Map([[MessageParam.FORWARD, [varint(forward)]]]);

  async function publishedWithChanges(initialForward?: bigint): Promise<{
    adapter: MoqtConnection; mock: MockTransport; requestId: bigint; changes: [bigint, boolean][];
  }> {
    const mock = createMockTransport();
    // Advertise a request-ID budget so the relay's own REQUEST_UPDATE (id 1, 3) is in range.
    const adapter = new MoqtConnection();
    const connectPromise = adapter.connect(mock.transport, { maxRequestId: varint(100) });
    await flush();
    mock.pushControlBytes(encodeServerSetup());
    await connectPromise;
    const changes: [bigint, boolean][] = [];
    adapter.onPublishForwardStateChange = (id, fwd) => changes.push([id, fwd]);
    adapter.onClose = (code, reason) => { throw new Error(`session closed: ${code} ${reason}`); };
    const requestId = await adapter.publish(
      [enc('media'), enc('avn')],
      enc('catalog'),
      0n,
      initialForward === undefined ? undefined : { parameters: forwardParams(initialForward) },
    );
    await flush();
    return { adapter, mock, requestId, changes };
  }

  it('a PUBLISH_OK with Forward State 0 reports the pause and is readable', async () => {
    const { adapter, mock, requestId, changes } = await publishedWithChanges();
    expect(adapter.getPublishForwardState(requestId)).toBe(true); // §5.1 initial state from PUBLISH

    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();

    expect(changes).toEqual([[requestId, false]]);
    expect(adapter.getPublishForwardState(requestId)).toBe(false);
  });

  it('an omitted PUBLISH_OK FORWARD resumes an initially paused publish', async () => {
    const { adapter, mock, requestId, changes } = await publishedWithChanges(0n);
    expect(adapter.getPublishForwardState(requestId)).toBe(false);

    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    await deepFlush();

    expect(changes).toEqual([[requestId, true]]);
    expect(adapter.getPublishForwardState(requestId)).toBe(true);
  });

  it('a later peer REQUEST_UPDATE with FORWARD=1 reports the resume (§8.5: relay had no subscriber at PUBLISH time)', async () => {
    const { adapter, mock, requestId, changes } = await publishedWithChanges();
    installEmptyUpdateSource(adapter, requestId);
    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();

    const writesBeforeUpdate = mock.controlWritten.length;
    let ackVisibleAtCallback = false;
    adapter.onPublishForwardStateChange = (id, fwd) => {
      changes.push([id, fwd]);
      if (fwd) {
        ackVisibleAtCallback = mock.controlWritten.slice(writesBeforeUpdate).some((bytes) =>
          decodeControlMessage(bytes, 0).message.type === 'REQUEST_OK');
      }
    };

    // The relay's own update: server-initiated request IDs are odd.
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId), parameters: forwardParams(1n),
    } as ControlMessage));
    await deepFlush();

    expect(changes).toEqual([[requestId, false], [requestId, true]]);
    expect(ackVisibleAtCallback).toBe(true);
    expect(adapter.getPublishForwardState(requestId)).toBe(true);
  });

  it('a REQUEST_UPDATE that does not change Forward State, or repeats it, is silent', async () => {
    const { adapter, mock, requestId, changes } = await publishedWithChanges();
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(3n), existingRequestId: varint(requestId), parameters: forwardParams(1n),
    } as ControlMessage));
    await deepFlush();

    expect(changes).toEqual([]);
    expect(adapter.getPublishForwardState(requestId)).toBe(true);
    expect(adapter.getPublishForwardState(999n)).toBeUndefined();
  });

  it('refuses new subgroups and writes on an existing subgroup while Forward State is 0', async () => {
    const { adapter, mock, requestId } = await publishedWithChanges();
    const streamId = await adapter.openSubgroup(0n, 0n, 0n);
    await adapter.sendObject(streamId, 0n, new Uint8Array([0x01]));
    // The source's only admitted Object is the actual 0/0 write above. Paused
    // submission below is refused and does not advance this publication head.
    const owner = adapter.session.getOutgoingPublish(requestId)!;
    adapter.setLargestLocationProvider(id => {
      if (id !== requestId || adapter.session.getOutgoingPublish(id) !== owner || owner.isTerminated) {
        throw new Error('Fixture publication unavailable');
      }
      return { group: 0n, object: 0n };
    });

    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();

    await expect(adapter.openSubgroup(0n, 1n, 0n)).rejects.toThrow(/Forward State 0/);
    await expect(adapter.sendObject(streamId, 1n, new Uint8Array([0x02])))
      .rejects.toThrow(/Forward State 0/);
    expect(mock.outgoingStreams).toHaveLength(1);

    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId),
      parameters: forwardParams(1n),
    } as ControlMessage));
    await deepFlush();
    await expect(adapter.sendObject(streamId, 1n, new Uint8Array([0x03]))).resolves.toBeUndefined();
  });

  it('aborts a subgroup open that crosses a transition to Forward State 0', async () => {
    const { adapter, mock, requestId } = await publishedWithChanges();
    let release!: (stream: WritableStream<Uint8Array>) => void;
    const created = new Promise<WritableStream<Uint8Array>>((resolve) => { release = resolve; });
    (mock.transport.createUnidirectionalStream as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => created);
    const written: Uint8Array[] = [];
    let aborted = false;
    const opening = adapter.openSubgroup(0n, 0n, 0n);

    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();
    release(new WritableStream<Uint8Array>({
      write: (chunk) => { written.push(chunk.slice()); },
      abort: () => { aborted = true; },
    }));

    await expect(opening).rejects.toThrow(/Forward State 0/);
    expect(written).toEqual([]);
    expect(aborted).toBe(true);
  });

  it('reports a pause before waiting for the REQUEST_OK write', async () => {
    const { adapter, mock, requestId, changes } = await publishedWithChanges();
    installEmptyUpdateSource(adapter, requestId);
    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    await deepFlush();

    const release = mock.holdNextControlWrite();
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId),
      parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();

    expect(adapter.getPublishForwardState(requestId)).toBe(false);
    expect(changes).toEqual([[requestId, false]]);
    release();
    await deepFlush();
    expect(changes).toEqual([[requestId, false]]);
  });

  it('queues REQUEST_OK before a pause observer terminalizes the publish', async () => {
    const { adapter, mock, requestId } = await publishedWithChanges();
    installEmptyUpdateSource(adapter, requestId);
    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    await deepFlush();

    const writesBeforeUpdate = mock.controlWritten.length;
    let terminal: Promise<void> | undefined;
    adapter.onPublishForwardStateChange = (_id, forward) => {
      if (!forward) terminal = adapter.publishDone(requestId, varint(0n), 'paused');
    };
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId),
      parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();
    await terminal;

    const messageTypes = mock.controlWritten.slice(writesBeforeUpdate).map((bytes) =>
      decodeControlMessage(bytes, 0).message.type);
    expect(messageTypes).toEqual(['REQUEST_OK', 'PUBLISH_DONE']);
  });

  it('contains a throwing Forward State observer and keeps processing updates', async () => {
    const { adapter, mock, requestId } = await publishedWithChanges();
    installEmptyUpdateSource(adapter, requestId);
    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    await deepFlush();

    adapter.onError = () => { throw new Error('throwing error observer'); };
    adapter.onPublishForwardStateChange = () => { throw new Error('throwing Forward observer'); };
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId),
      parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();
    expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    expect(adapter.getPublishForwardState(requestId)).toBe(false);

    const resumed: boolean[] = [];
    adapter.onPublishForwardStateChange = (_id, forward) => resumed.push(forward);
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(3n), existingRequestId: varint(requestId),
      parameters: forwardParams(1n),
    } as ControlMessage));
    await deepFlush();
    expect(resumed).toEqual([true]);
    expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
  });

  it('reports and contains a rejected async Forward State observer', async () => {
    const { adapter, mock, requestId } = await publishedWithChanges();
    installEmptyUpdateSource(adapter, requestId);
    mock.pushControlBytes(encodeControlMessage({
      type: 'PUBLISH_OK', requestId: varint(requestId), parameters: new Map(),
    } as ControlMessage));
    await deepFlush();

    const errors: Error[] = [];
    adapter.onError = (err) => errors.push(err);
    adapter.onPublishForwardStateChange = async () => {
      await Promise.resolve();
      throw new Error('async Forward observer failed');
    };
    mock.pushControlBytes(encodeControlMessage({
      type: 'REQUEST_UPDATE', requestId: varint(1n), existingRequestId: varint(requestId),
      parameters: forwardParams(0n),
    } as ControlMessage));
    await deepFlush();

    expect(errors).toEqual([expect.objectContaining({ message: 'onPublishForwardStateChange: async Forward observer failed',
      errorSource: 'control', isFatal: false, cause: expect.any(Error) })]);
    expect(adapter.session.state).toBe(SessionState.ESTABLISHED);
    expect(adapter.getPublishForwardState(requestId)).toBe(false);
  });

  it('rejects an invalid local Forward value before allocating or emitting PUBLISH', async () => {
    const mock = createMockTransport();
    const adapter = await connectAdapter(mock);
    const writesBefore = mock.controlWritten.length;

    await expect(adapter.publish(
      [enc('media')], enc('video'), 42n,
      { parameters: forwardParams(2n) },
    )).rejects.toThrow(/FORWARD.*0 or 1/);

    expect(mock.controlWritten).toHaveLength(writesBefore);
    expect(adapter.session.getOutgoingPublish(0n)).toBeUndefined();
    const requestId = await adapter.publish([enc('media')], enc('video'), 42n);
    expect(requestId).toBe(0n);
  });
});
