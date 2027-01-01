import { freezeStats } from './stats-teardown.js';
import { setSendOrder, schedulingWarnings } from './scheduling.js';
import { PublisherTerminalFailure, type PublisherTerminalOptions } from './topology/publisher-terminal.js';
import { RequestUpdateFailure, RequestUpdateError } from './request-update-confirmation.js';
/**
 * MoqtConnection — bridges stream/datagram transports to the sans-I/O Session.
 *
 * Manages the control stream lifecycle, framing, setup handshake,
 * control message routing, data stream processing, and datagram decoding.
 *
 * @see draft-ietf-moq-transport-16 §3, §10
 * @module
 */

import {
  Session,
  SessionState,
  EndpointRole,
  varint,
  createControlCodec,
  SessionError,
  getSubgroupIdMode,
  SubgroupIdMode,
  SubgroupFlags,
  SubgroupFlags18,
  ObjectStatus,
  ProtocolViolationError,
  encodeSubgroupHeader,
  encodeSubgroupObject,
  encodeSubgroupHeader18,
  encodeSubgroupObject18,
  encodeObjectDatagram18,
  encodeFetchHeader18,
  encodeFetchObject18,
  encodeFetchEndOfRange18,
  encodeFetchEndMarker23,
  createDataCodec,
  supportedPropertyFault,
  decodePropertyBlock,
  hasUnsupportedMandatoryTrackProperty,
  RequestError18,
  SubscriptionState,
  ForwardState,
  windowContains,
  MessageParam,
  decodeFillParameters,
  decodeSubscriptionFilter,
  resolveFillWindow,
  readLocation,
} from '@openmoq/transport';
import type { FillOptions, RequestOk, SubscriptionWindow } from '@openmoq/transport';
import type {
  EndpointRoleValue,
  ControlMessage,
  DecodedControlMessage,
  ControlCodec,
  DataCodec,
  StreamClass,
  DraftVersion,
  SendControlAction,
  OpenNamespaceStreamAction,
  CloseConnectionAction,
  SessionOutboundAction,
  Varint,
  DataStreamHeader,
  SubgroupHeader,
  FetchHeader,
  ObjectDatagram,
  FetchPriorContext,
  FetchObjectPrior18,
  GroupOrder,
  FetchObjectFields,
  QlogEvent,
  MoqtObject,
  MoqtObjectData,
  MoqtObjectGap,
  Subscribe,
  Publish,
  Fetch,
  JoiningFetch,
  TrackStatus,
  PublishNamespace,
  SubscribeNamespace,
  SubscribeTracks,
  Goaway,
  Parameters,
  TrackProperties,
  TrackPropertyValue,
  SubscriptionStateMachine,
  SessionStats,
} from '@openmoq/transport';
import type { SetupOptions, AuthorizationOptions, SubscribeOptions, RequestUpdateOptions, FetchOptions, JoiningFetchOptions, FetchAcceptOptions, TrackStatusAcceptOptions } from '@openmoq/transport';
import { AuthorizationSession, AuthorizationError, type ConnectionAuthorization, type AuthorizationContext } from './authorization.js';
import { ControlStreamFramer } from './framer.js';
import { createBidiControlTopology } from './topology/bidi-control.js';
import { Draft16ControlAcceptor } from './topology/draft16-control-acceptor.js';
import { createUniPairTopology, PeerSetupRejectedError, RequestCancelledError, RequestGoawayError, type UniPairTopology, type RequestStream } from './topology/uni-pair.js';
import { IncomingUniRouter, type RoutedIncomingUniStream } from './topology/incoming-uni.js';
import { InboundRequestStreamContext } from './topology/inbound-request.js';
import { MoqtConnectionError } from './adapter-error.js';
import { FetchReceiverState, type FetchReceiver } from './fetch-receiver.js';
import { ObjectReceiptObservers } from './object-receipts.js';
import type { ObjectReceipt, ObjectReceiptObservation, ObjectReceiptDiscard } from './object-receipts.js';
import { ObjectReceptionObservers, type ReceptionCarrier } from './object-reception.js';
import type { ObjectReception, ObjectReceptionEvent, ObjectReceptionOptions } from './object-reception.js';
import type { WebTransportLike, WebTransportBidirectionalStream, MoqtSetupRouting } from './types.js';
import { DEFAULT_DRAFT_VERSION, isDraft22, isDraft23, isRequestStreamDraft, isWiredDraft, requestStreamDraftOf } from '@openmoq/transport';
import type { FetchOk, FetchRangeKind, RequestStreamDraft } from '@openmoq/transport';



// ─── Track Subscription Types ─────────────────────────────────────────

/**
 * How an incoming data stream ended.
 *
 * - `'fin'`: the peer finished the stream gracefully. The ONLY positive
 *   completion evidence.
 * - `'reset'`: the peer reset it; the callback's `error` carries the code.
 * - `'local-discard'`: WE cancelled the reader.
 * - `'error'`: the read or its processing failed with no stream error code.
 *
 * Only `'reset'` carries a numeric code, so an ABSENT code spans three
 * outcomes and can never be read as completion (§10.4, §10.4.3).
 */
export type DataStreamTerminal =
  | 'fin'
  | 'reset'
  | 'local-discard'
  | 'error';

export interface ConnectOptions extends SetupOptions {
  /** Per-connection credential provider. Mutually exclusive with raw authTokens. */
  authorization?: ConnectionAuthorization;
}

/**
 * How a data-stream read loop ended, as seen from inside the loop. A protocol
 * violation throws instead, so no terminal is published for it.
 */
type DataStreamReadTerminal = 'peer-fin' | 'local-discard';

/** Widen a read-loop outcome into the public terminal classification. */
function terminalKind(terminal: DataStreamReadTerminal): DataStreamTerminal {
  return terminal === 'peer-fin' ? 'fin' : 'local-discard';
}

/** Options for connection.subscribeTrack(). */
export interface TrackSubscribeOptions extends AuthorizationOptions, RequestOwnershipOptions, TerminalDeliveryOptions {
  /**
   * Scheduling preference from 0 to 255. Lower values are more urgent.
   * Omit to send no preference. Delivery order is not guaranteed.
   */
  readonly subscriberPriority?: SubscribeOptions['subscriberPriority'];
  readonly groupOrder?: SubscribeOptions['groupOrder'];
  /** Subscription filter (LargestObject, NextGroupStart, AbsoluteStart, etc.). */
  readonly filter?: SubscribeOptions['subscriptionFilter'];
  /**
   * DELIVERY_TIMEOUT in milliseconds. Use a positive value or omit it to send
   * no parameter. On draft 16, zero causes a protocol violation (§9.2.2.2).
   * From draft 18, OBJECT_DELIVERY_TIMEOUT (0x02) accepts zero for no
   * subscriber timeout (§8, §10.2.4). Publisher limits still apply.
   * The effective timeout floors the terminal-alias guard (draft 18 §10.11).
   */
  readonly deliveryTimeout?: SubscribeOptions['deliveryTimeout'];
  /**
   * SUBGROUP_DELIVERY_TIMEOUT (0x06) in milliseconds on draft 18 and later
   * (§8, §10.2.3). To send no parameter, omit it. A value of zero sets no
   * subscriber timeout. Publisher limits still apply. On earlier drafts,
   * subscribeTrack() rejects with RangeError before request ID allocation
   * if this option is supplied.
   * The effective timeout floors the terminal-alias guard (draft 18 §10.11).
   */
  readonly subgroupDeliveryTimeout?: SubscribeOptions['subgroupDeliveryTimeout'];
  /**
   * draft-22 §3.4 FILL_PARAMETERS: the publisher also delivers the fill range on
   * a fill fetch stream. Its objects reach the connection's `onObject` like FETCH
   * objects; `onDataStream` announces the stream with `fill: true` and this
   * subscription's Request ID in the FETCH_HEADER.
   */
  readonly fill?: SubscribeOptions['fill'];
  /** Called for each object delivered on this subscription (stream-based only; datagrams excluded). */
  onObject?: (obj: MoqtObject) => void;
  /**
   * Called when a subgroup data stream of this subscription ends gracefully
   * (FIN). This is the only reliable end-of-subgroup signal when the
   * publisher does not set the subgroup header's END_OF_GROUP flag.
   */
  onSubgroupClosed?: (header: SubgroupHeader) => void;
}

/**
 * A track subscription with resolved alias and per-subscription object delivery.
 *
 * Returned by `connection.subscribeTrack()` after SUBSCRIBE_OK resolves.
 * The `onObject` callback is mutable — the connection reads it live on each delivery.
 */
export interface TrackSubscription {
  /** Request ID for this subscription. */
  readonly requestId: bigint;
  /** Track alias assigned by the publisher (resolved from SUBSCRIBE_OK). */
  readonly trackAlias: bigint;
  /** Immutable Largest Location from the initial accepted SUBSCRIBE_OK; null when absent.
   * A response-time publication observation, not a continuously current or cached head. */
  readonly initialLargestLocation: Readonly<{ groupId: bigint; objectId: bigint }> | null;
  /** SDK handles return a fresh deep copy of their initial accepted SUBSCRIBE_OK properties.
   * Empty Map means observed absence; undefined on external handles means unavailable provenance. */
  readonly initialTrackProperties?: ReadonlyMap<bigint, readonly TrackPropertyValue[]>;
  /** Called for each object — mutable, read live on each delivery. */
  onObject: ((obj: MoqtObject) => void) | null;
  /** Called on graceful FIN of a subgroup data stream — mutable, read live. */
  onSubgroupClosed: ((header: SubgroupHeader) => void) | null;
  /** Unsubscribe and clean up. */
  unsubscribe(): Promise<void>;
}

/** Internal state for a pending/active track subscription. */
interface RawSubState {
  readonly requestId: bigint;
  trackAlias: bigint | null;
  readonly sub: TrackSubscription;
  initialLargestLocation: TrackSubscription['initialLargestLocation'];
  initialTrackProperties?: TrackProperties;
  resolve: ((sub: TrackSubscription) => void) | null;
  reject: ((err: Error) => void) | null;
  /** Objects already delivered while the alias is shared, for deduplication (bounded). */
  seen?: Set<string>;
}

function copyInitialTrackProperties(properties: ReadonlyMap<bigint, readonly TrackPropertyValue[]> | undefined): TrackProperties {
  const copy: TrackProperties = new Map();
  if (properties) for (const [type, values] of properties) {
    copy.set(type, Array.from(values, value => typeof value === 'bigint' ? value : new Uint8Array(value)));
  }
  return copy;
}

/** Bound on the per-subscription dedup set of a shared Track Alias. */
const SHARED_ALIAS_SEEN_LIMIT = 4096;

/** Whether any Location of `group` falls inside `window`. */
function windowCoversGroup(window: SubscriptionWindow, group: bigint): boolean {
  return group >= window.start.group && (window.end === undefined || group <= window.end.group);
}

type PendingAliasEvent = {
  readonly kind: 'object';
  readonly receivedAtMs?: number | undefined;
  readonly streamId: bigint;
  readonly object: MoqtObject;
  readonly ownerGeneration: bigint;
} | {
  readonly kind: 'close';
  readonly header: SubgroupHeader;
  readonly ownerGeneration: bigint;
};

interface PublishHold {
  pub?: IncomingPublish;
  events: PendingAliasEvent[];
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAliasReplay {
  readonly requestId: bigint;
  readonly raw: RawSubState | null;
  readonly events: PendingAliasEvent[];
  timer: ReturnType<typeof setTimeout> | undefined;
  bytes: number;
}

/**
 * A GOAWAY the session has ACCEPTED, with the scope the wire cannot express.
 *
 * A control-stream GOAWAY migrates the whole session; one on a request stream
 * migrates only that request and "leaves the rest of the session in place"
 * (draft-22 §6.6.1, draft-18 §10.4). Scope therefore comes from which stream
 * carried the message, never from a wire field: draft-18's control-stream
 * Request ID is a processing boundary (the smallest peer request that may not
 * have been handled), not an affected request, and draft-22 removed the field
 * entirely (§9.2).
 *
 * Delivered only after the message is validated and its protocol state applied,
 * so an invalid or duplicate GOAWAY never reaches a migration decision.
 *
 * @see draft-ietf-moq-transport-16 §9.4
 * @see draft-ietf-moq-transport-18 §10.4
 * @see draft-ietf-moq-transport-22 §9.2
 */
export type GoawayNotice = {
  /** Empty string means "reuse the current session URI". */
  readonly newSessionUri: string;
  /** Peer drain hint in ms (draft-18/22 only; absent on draft-14/16, which have
   *  no Timeout field). A hint, not a lease — the peer MAY close earlier. */
  readonly timeoutMs?: bigint;
} & (
  | { readonly scope: 'session'; readonly requestId?: never }
  | { readonly scope: 'request'; readonly requestId: bigint }
);

/** Snapshot a session-scope notice from an accepted control-stream GOAWAY. The
 *  draft-18 wire Request ID is deliberately NOT copied — it is a processing
 *  boundary, not an affected request. */
function sessionGoawayNotice(msg: Goaway): GoawayNotice {
  return msg.timeout === undefined
    ? { scope: 'session', newSessionUri: msg.newSessionUri }
    : { scope: 'session', newSessionUri: msg.newSessionUri, timeoutMs: msg.timeout };
}

/** Snapshot a request-scope notice. `requestId` comes from the stream context
 *  that carried the message, never from the wire. */
function requestGoawayNotice(requestId: bigint, msg: Goaway): GoawayNotice {
  return msg.timeout === undefined
    ? { scope: 'request', requestId, newSessionUri: msg.newSessionUri }
    : { scope: 'request', requestId, newSessionUri: msg.newSessionUri, timeoutMs: msg.timeout };
}

/** Local source cancellation outcome; never a peer acknowledgement. */
export interface MalformedSourceCancellationResult { readonly status: 'cancel-issued' | 'already-terminal' }

/** Local publisher terminal outcome; the first terminal fixes the DONE code. */
export interface MalformedPublicationTerminationResult { readonly status: 'done-written' | 'already-terminal' }

/**
 * A PUBLISH received from a peer publisher on a new inbound bidi stream
 * (draft-18 §10.10). Set `onObject` and `onSubgroupClosed` to receive the
 * track's data-plane lifecycle (delivered via the bound Track Alias), then
 * accept/reject via the connection.
 */
export interface IncomingPublish {
  /**
   * Initial PUBLISH Track Properties, available before acceptance and after termination.
   * Captured before semantic message observers run. SDK handles return a fresh
   * deep copy on every read. An empty Map means observed
   * absence (including drafts 14/16); undefined on external handles means unavailable
   * provenance. Mutating a returned Map, value array or byte array cannot affect the handle.
   */
  readonly initialTrackProperties?: ReadonlyMap<bigint, readonly TrackPropertyValue[]>;
  /** Monotonic receive head; each read returns a fresh frozen snapshot. */
  readonly largestLocation: Readonly<{ groupId: bigint; objectId: bigint }> | null;
  /** Resolves once at logical termination, including refusal and session closure. */
  readonly closed: Promise<Readonly<{ largestLocation: IncomingPublish['largestLocation'] }>>;
  readonly requestId: bigint;
  readonly trackNamespace: Uint8Array[];
  readonly trackName: Uint8Array;
  readonly trackAlias: bigint;
  /** Called for each object on the published track — mutable, read live. */
  onObject: ((obj: MoqtObject) => void) | null;
  /** Called when a subgroup data stream ends gracefully — mutable, read live. */
  onSubgroupClosed: ((header: SubgroupHeader) => void) | null;
}

/**
 * MoQT connection over WebTransport or native-QUIC I/O.
 *
 * Handles control stream, incoming data streams (§10.4), and datagrams (§10.3).
 *
 * Usage:
 * ```
 * const connection = new MoqtConnection();
 * connection.onObject = (streamId, obj) => { ... };
 * await connection.connect(transport, { path: '/moq' });
 * ```
 */
/**
 * Map a negotiated WT-Available-Protocols string to a supported DraftVersion.
 *
 * Returns undefined for an absent protocol OR a `moqt-N` token we do not support
 * (e.g. 'moqt-17'), so the caller falls back to the current configuration rather
 * than trying to construct a codec for an unwired draft.
 *
 * @see draft-ietf-moq-transport-16 §3.1
 * - 'moqt-23' → 23, 'moqt-22' → 22, 'moqt-18' → 18, 'moqt-16' → 16
 * - 'moq-00' → 14 (pre-15 convention)
 * - '' / undefined / unsupported token → undefined (use constructor version)
 */
function protocolToDraftVersion(protocol: string | undefined): DraftVersion | undefined {
  if (!protocol) return undefined;
  if (protocol === 'moq-00') return 14;
  const match = protocol.match(/^moqt-(\d+)$/);
  if (!match) return undefined;
  const n = parseInt(match[1]!, 10);
  return isWiredDraft(n) ? n : undefined;
}

/**
 * Pre-send request-ownership option, accepted by {@link MoqtConnection.subscribe},
 * {@link MoqtConnection.fetch}, {@link MoqtConnection.joiningFetch} and
 * {@link MoqtConnection.trackStatus}.
 *
 * A response can legally arrive before the caller's `await` continuation runs,
 * so ownership must be registrable BEFORE any bytes go out. `onRequestId` is
 * invoked synchronously between request-ID allocation and wire emission, and is
 * stripped before the options reach Session.
 *
 * Failure semantics (the transaction, mirroring subscribeTrack()):
 * - callback throws → the session request is rolled back (no bytes were sent,
 *   no phantom request remains) and the error is rethrown on the same call;
 * - the send itself fails → the session request is rolled back WITH retained
 *   cancellation provenance (bytes may have reached the peer — a crossed
 *   response is then tolerated as known-cancelled), the error is rethrown, and
 *   on draft-14/16 a control-stream write failure additionally closes the
 *   session (a broken MOQT control stream is unrecoverable, so no response can
 *   arrive on this connection at all).
 */
export interface RequestOwnershipOptions {
  onRequestId?: (requestId: bigint) => void;
}

/**
 * Terminal-delivery options for {@link MoqtConnection.subscribe}.
 *
 * PUBLISH_DONE is not a delivery barrier — the drafts expect it to precede
 * late objects and even late-opening streams, and recommend retaining
 * subscription state (d14 §9.12, d16 §9.15, d18 §10.11, d22 §9.9).
 * By default, routing stays alive for late streams and datagrams until a
 * exact Stream Count (including zero) is fully processed, or the bounded window
 * `max(terminatedAliasTtlMs, effective alias delivery timeout)` expires.
 * A default subscription ends immediately if a live sibling still shares its alias.
 * This applies to every PUBLISH_DONE status. `terminalDelivery: 'discard'`
 * opts out: cancel open streams immediately and discard late arrivals.
 * Unsubscribe stops delivery to that request immediately and awaits its cleanup
 * and onDrained; shared streams stay open while another subscriber needs them.
 *
 * Rules:
 * - Explicit `terminalDelivery: 'drain'` retains its timeout-only default.
 *   Add `terminalDeliveryCompletion: 'streams'` for exact stream completion.
 *   Explicit drain retains zero counts; unknown and unmet counts always wait. Stream completion
 *   is not a datagram delivery guarantee; use explicit timeout-only drain to
 *   retain datagrams for the full window.
 * - At the timeout, still-open streams are cancelled (STOP_SENDING) and their
 *   cleanup awaited before completion. If a cancellation never settles, the
 *   drain remains safely blocked — fail-closed by design.
 * - The track alias is not reusable until the drain completes.
 * - `onDrained` requires `terminalDelivery: 'drain'`; providing it alone throws
 *   before any request allocation or wire emission.
 */
export interface TerminalDeliveryOptions {
  terminalDelivery?: 'drain' | 'discard';
  /** Drain only these PUBLISH_DONE status codes; omitted means every status. Adapter-local, never encoded. */
  terminalDeliveryStatuses?: readonly bigint[];
  /** With explicit drain, opt in to exact processed-stream completion instead of timeout-only. */
  terminalDeliveryCompletion?: 'streams';
  onDrained?: (requestId: bigint) => void;
}

/** Per-alias live drain state (§ terminal drain). */
interface AliasDrainState {
  requestId: bigint;
  /** Additional streams the announced Stream Count still allows; null = uncapped. */
  acceptRemaining: bigint | null;
  cancelTimer: () => void;
  drained: boolean;
  exactStreams: bigint | null;
}

/** Strip adapter-level ownership fields so Session never sees them. */
function splitOwnership<T extends object>(
  options: (T & RequestOwnershipOptions) | undefined,
): { sessionOptions: T | undefined; onRequestId: ((requestId: bigint) => void) | undefined } {
  if (!options) return { sessionOptions: undefined, onRequestId: undefined };
  const { onRequestId, ...rest } = options;
  return { sessionOptions: rest as T, onRequestId };
}

/** draft-22 FILL_PARAMETERS message parameter (§9.20.15). */
const FILL_PARAMETERS = 0x23n;

/** A request we publish on whose Forward State a message may change. */
interface ForwardTarget {
  readonly kind: 'publish' | 'subscribe';
  readonly requestId: bigint;
  readonly before: boolean;
}

/**
 * Gap status for a FETCH End of Range marker. Every Object from the last one
 * serialized through the marker's Location, inclusive, either does not exist
 * (0x8C) or has unknown status (0x10C). Neither says where a Group ends, so a
 * Non-Existent Range is OBJECT_DOES_NOT_EXIST (as a draft-14 FETCH status
 * object already reports it), never END_OF_GROUP; an Unknown Range stays 0x0.
 *
 * @see draft-ietf-moq-transport-16 §10.4.4, draft-18 §11.4.4.2, draft-22 §11.4.1.2
 */
function fetchRangeGapStatus(nonExistent: boolean): bigint {
  return nonExistent ? ObjectStatus.OBJECT_DOES_NOT_EXIST : ObjectStatus.NORMAL;
}

export class MoqtConnection {
  /** The underlying sans-I/O session state machine. Set by {@link configureForVersion}. */
  session!: Session;

  /** Draft version this connection was created with. */
  get draftVersion(): DraftVersion {
    return this.session.draftVersion;
  }

  /** Observed binding metadata only; no transport handle or credentials. */
  get transportInfo(): { readonly kind: 'webtransport' | 'quic'; readonly protocol: string | null } | null {
    return this.transport ? { kind: this.transportKind, protocol: this.transport.protocol || null } : null;
  }

  /** @experimental Optional on-demand browser statistics; see WebTransportLike.getConnectionStats.
   * Absent when the binding cannot read them; never exposes the transport handle. */
  readonly getConnectionStats?: WebTransportLike['getConnectionStats'];

  /**
   * @experimental Detached receive and send snapshot, built only on call; omission means unavailable.
   * Totals count every decoded object (subgroup, datagram, standalone/joining FETCH and fill),
   * including receipts without a live owner, and peer-reset subgroup streams once.
   * Subscriptions count only their delivered subgroup objects and datagrams; FETCH/fill stay in totals.
   * Ended summaries retain the latest 32 removals; totals never lose their contributions.
   * Requests count constructed sends and received requests, with at most one outcome each;
   * refusal and PUBLISH_DONE code maps retain 16 names per direction plus overflow.
   * Send totals include ended publications; publications count fulfilled writes (handed to
   * transport, not delivered), payload bytes, header writes, FINs, resets sent and Object refusals.
   * On drafts 18+, sendTotals also includes fetchObjectsSent and fetchPayloadBytesSent.
   * Publications and objectsSent/payloadBytesSent exclude FETCH and fill.
   * Live publications also expose current state, forwarding, priority and backlog gauges.
   * sendGauges holds current session backlog, including streams/writes settling after removal;
   * ended publications omit gauges. Send totals can still grow as writes settle after close.
   * Close is null until the final report, or local close; reads never change state.
   */
  readonly getStats?: () => SessionStats = () => {
    const stats = { ...this.session.getReceiveStats(), ...this.session.getSendStats() };
    const open = new Map<bigint, number>();
    let openSubgroupStreams = 0;
    for (const state of this.gaugedSubgroups) {
      if (!state.headerFulfilled || state.finFulfilled || !state.sendOwner) continue;
      const id = state.sendOwner.requestId;
      open.set(id, (open.get(id) ?? 0) + 1);
      openSubgroupStreams++;
    }
    for (const publication of stats.publications) {
      const owner = this.session.publicationSendOwner(publication.requestId)!;
      Object.assign(publication, { openSubgroupStreams: open.get(publication.requestId) ?? 0,
        objectsInFlight: this.publicationObjectsInFlight.get(owner) ?? 0 });
    }
    return { ...stats, sendGauges: { openSubgroupStreams, objectsInFlight: this.objectsInFlight },
      close: this._closeEmitted && this._terminalReport
        ? { code: this._terminalReport.code, reason: this._terminalReport.reason } : null };
  };

  /** Wire format codec for the active negotiated draft version. Set by {@link configureForVersion}. */
  private codec!: ControlCodec;

  /** Data-plane decoder for the active negotiated draft version (14/16/18). Set by {@link configureForVersion}. */
  private dataCodec!: DataCodec | null;

  /** draft-18 control/request stream topology. Null for draft-14/16. */
  private uniPair: UniPairTopology | null = null;
  /** draft-18 owner of the shared incoming unidirectional stream source. */
  private incomingUniRouter: IncomingUniRouter | null = null;

  private framer!: ControlStreamFramer;
  private controlWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private transport: WebTransportLike | null = null;
  private authorization: AuthorizationSession | null = null;
  private readonly authorizationUpdateTails = new Map<bigint, Promise<void>>();
  private pendingAuthorizationUpdates = 0;
  /** Omitted `kind` remains WebTransport for API compatibility. */
  private transportKind: 'webtransport' | 'quic' = 'webtransport';
  private nextStreamId = 0n;

  /**
   * Map from requestId → namespace bidi stream writer, for future cancellation.
   * @see draft-ietf-moq-transport-16 §6.1
   */
  private namespaceStreams = new Map<bigint, WritableStreamDefaultWriter<Uint8Array>>();
  // Namespace response readers retained for STOP_SENDING on cancellation (d16 §6.1).
  private namespaceReaders = new WeakMap<WritableStreamDefaultWriter<Uint8Array>, ReadableStreamDefaultReader<Uint8Array>>();

  /**
   * Map from streamId → readable stream reader, for STOP_SENDING.
   *
   * §10.4.3: "A subscriber MAY send a QUIC STOP_SENDING frame for a
   * subgroup stream if the Group or Subgroup is no longer of interest."
   *
   * In WebTransport, calling reader.cancel() sends STOP_SENDING.
   * @see draft-ietf-moq-transport-16 §10.4.3
   */
  private dataStreamReaders = new Map<bigint, ReadableStreamDefaultReader<Uint8Array>>();
  /**
   * Readers WE cancelled. A pending `read()` settles as `{ done: true }`
   * before `reader.cancel()` resolves, so a local discard is otherwise
   * indistinguishable from a peer FIN. Keyed by the reader itself, this cannot
   * be confused by a later stream-id reuse. Only `discardLocalReader()` adds.
   *
   * Membership is a DELIVERY GATE, not just a terminal label: `cancel()` can
   * fail and leave the reader usable, and application callbacks (`onQlogEvent`,
   * object delivery) can tear the stream down re-entrantly. Every decoder
   * therefore re-checks this at each loop boundary and after each external
   * callback, before the next decode or delivery. Once a reader is in here, no
   * further byte from it reaches a consumer.
   */
  private locallyDiscardedReaders = new WeakSet<ReadableStreamDefaultReader<Uint8Array>>();

  /** Opt-in local consumer ownership for an issued FETCH. */
  private fetchReceivers?: Map<bigint, FetchReceiverState>;

  /**
   * Map from fetch requestId → data stream ID, for STOP_SENDING on cancel.
   *
   * §5.2: "If the data stream is already open, it MAY send STOP_SENDING
   * for the data stream along with FETCH_CANCEL, but MUST send FETCH_CANCEL."
   *
   * Set when a FETCH_HEADER is decoded in processDataStream().
   * @see draft-ietf-moq-transport-16 §5.2, §10.4.4
   */
  private fetchStreams = new Map<bigint, bigint>();
  /**
   * Fetch request IDs we (the fetcher) recently CANCELLED — a marker so a data stream
   * the peer already had in flight when our cancellation crossed it is DISCARDED
   * (STOP_SENDING), whether it is a NEW stream (FETCH_HEADER handler) or ALREADY OPEN
   * (readFetchObjects18 stops delivering mid-stream). Installed SYNCHRONOUSLY at
   * cancel (before any await) and CONSUMED one-shot when its stream is handled.
   *
   * LOSSLESS — no cap, no eviction: a late data stream may be arbitrarily delayed, so
   * this is the SOLE provenance distinguishing "a stream for a fetch WE cancelled"
   * (→ discard) from "a stream for a request that is not a live FETCH" (→ §9.1/§10.12.3
   * PROTOCOL_VIOLATION: unknown request, wrong request kind, or a second response
   * stream for a completed fetch). A capped marker would evict a valid cancellation
   * and either false-close a still-crossing late stream or forgive a genuine
   * violation. The only cost is memory for a cancellation whose late stream never
   * arrives — the same lossless trade-off the Session makes for crossed-terminal
   * shadows; the entry is otherwise reclaimed the instant its one late stream lands.
   */
  // Retain only the delivery mode for a late stream, never the receiver.
  private recentlyCancelledFetches = new Map<bigint, boolean>();

  /**
   * Requested Group Order per FETCH request ID (draft-18). The fetch-object
   * decoder needs it to interpret Group ID Deltas; Ascending is the default.
   */
  private fetchGroupOrder = new Map<bigint, GroupOrder>();

  /** Track subscriptions by requestId (pending alias resolution). */
  private rawSubscriptions = new Map<bigint, RawSubState>();
  /** Track subscriptions by trackAlias (active, alias resolved). */
  private rawAliasMaps = new Map<bigint, RawSubState>();
  /**
   * draft-22 §3.1: every subscription sharing a Track Alias (two or more, same
   * track), in binding order. `rawAliasMaps` keeps the first as the alias owner
   * for the terminal machinery; objects go to each member whose filter matches.
   */
  private readonly sharedAliasSubs = new Map<bigint, RawSubState[]>();
  /** Generic subscribe() requests awaiting SUBSCRIBE_OK / REQUEST_ERROR. */
  private pendingGenericSubscriptions = new Set<bigint>();
  /** Local monotonic ownership generation for every unanswered SUBSCRIBE. */
  private pendingSubscriptionGenerations = new Map<bigint, bigint>();
  private nextPendingSubscriptionGeneration = 0n;
  /**
   * Data events that arrived before the SUBSCRIBE_OK that binds
   * their track alias (control and data streams are not ordered relative to
   * each other, so a fast publisher can deliver before the subscriber has
   * processed its own SUBSCRIBE_OK). Each event snapshots the latest local
   * subscription generation that could own it, so a request created afterward
   * can never inherit it. See
   * {@link bufferPendingAlias} for the ownership/limit/staleness rules and
   * {@link clearPendingAlias} for the single centralized cleanup path.
   */
  private pendingAliasEvents = new Map<bigint, PendingAliasEvent[]>();
  /** Running payload-byte total per buffered alias (FIN events carry none). */
  private pendingAliasBytes = new Map<bigint, number>();
  /** Per-alias TTL: clears the whole bucket if no SUBSCRIBE_OK claims it in time (mirrors {@link expireParkedJoin}). */
  private pendingAliasTimers = new Map<bigint, ReturnType<typeof setTimeout>>();
  /** Deferred FIFO replay gates, kept live until the subscriber can install mutable callbacks. */
  private pendingAliasReplays = new Map<bigint, PendingAliasReplay>();
  /** Running total across every buffered alias — the global counterpart to the per-alias cap below. */
  private pendingAliasTotalBytes = 0;
  private static readonly MAX_PENDING_EVENTS_PER_ALIAS = 256;
  /** Caps how many distinct not-yet-bound aliases can be buffering at once. */
  private static readonly MAX_PENDING_ALIASES = 64;
  /** Caps total buffered payload bytes across all pending aliases (peer-controlled data — must fail closed, not grow unbounded). */
  private static readonly MAX_PENDING_TOTAL_BYTES = 8 * 1024 * 1024;

  /** Inbound PUBLISH (draft-18 §10.10) stream contexts, keyed by Request ID. */
  private inboundRequestContexts = new Map<bigint, InboundRequestStreamContext>();
  private draft16ControlAcceptor: Draft16ControlAcceptor | null = null;
  private draft16NamespaceReader: ReadableStreamDefaultReader<WebTransportBidirectionalStream> | null = null;
  private readonly draft16NamespaceContexts = new Set<InboundRequestStreamContext>();
  /** Inbound PUBLISH tracks by Track Alias, for routing data objects. */
  private publishAliasMaps = new Map<bigint, IncomingPublish[]>();
  private subscriberObjectHistory = new WeakMap<SubscriptionStateMachine, Set<string>>();

  /** Requested Group Order per inbound FETCH Request ID (default ascending). */
  private inboundFetchGroupOrder = new Map<bigint, GroupOrder>();

  /**
   * draft-18 §10.12.2: Joining Fetches referencing a PENDING subscription are
   * buffered "until either the Subscription is established or the request
   * times out." Keyed by the joined subscription's request ID; released on
   * acceptSubscribe, rejected (INVALID_JOINING_REQUEST_ID) on rejectSubscribe,
   * and rejected (TIMEOUT) after joiningFetchTimeoutMs. Standalone FETCH is
   * never buffered.
   */
  private readonly pendingJoinFetches = new Map<bigint, Array<{
    requestId: bigint;
    fetch: Fetch;
    timer: ReturnType<typeof setTimeout>;
  }>>();
  private readonly joiningFetchTimeoutMs: number;

  /**
   * §10.8 response ordering: REQUEST_OKs for updates that raced a pending
   * SUBSCRIBE, deferred until the SUBSCRIBE's own first response is written.
   * Keyed by the subscription's request ID; flushed FIFO on accept/reject.
   */
  private readonly deferredUpdateResponses = new Map<bigint, ControlMessage[]>();
  /** Inbound SUBSCRIBEs whose resume is reported once those responses are written. */
  private readonly deferredForwardResumes = new Set<bigint>();
  /** Bound for deferred update acks per pending subscription (§10.8 flood guard). */
  private static readonly MAX_DEFERRED_UPDATE_RESPONSES = 4;
  /** Outgoing FETCH response data streams, keyed by synthetic stream ID. */
  private fetchOutgoingStreams = new Map<bigint, {
    orderWritable: WritableStream<Uint8Array> | undefined;
    requestId: bigint;
    writer: WritableStreamDefaultWriter<Uint8Array>;
    groupOrder: GroupOrder;
    prior: FetchObjectPrior18 | undefined;
    isFirstObject: boolean;
    closing?: Promise<void>;
    /** A draft-22 fill stream: the Request ID of the subscription it fills. */
    fillOf?: bigint;
    fillWindow?: SubscriptionWindow;
  }>();
  private static readonly MAX_PENDING_FILLS = 256;
  /** Inbound draft-22 fills awaiting an application response stream. */
  private readonly inboundFillRequests = new Map<bigint, {
    subscriptionId: bigint;
    options: FillOptions;
    window?: SubscriptionWindow;
  }>();
  /** Fills with a reserved or open response stream, mapped to their subscription. */
  private readonly servedFills = new Map<bigint, bigint>();

  /**
   * Called for each application-relevant control message received after setup.
   * This is the APPLICATION channel, not raw wire observability: responses the
   * connection consumes internally are not surfaced — a SUBSCRIBE_OK that resolves
   * a subscribeTrack() (delivered via that promise instead), and a response
   * (SUBSCRIBE_OK / REQUEST_ERROR) crossing a §5.1 cancellation the session ignores.
   * For the raw, unfiltered message stream use the qlog channel (onQlogEvent),
   * which observes every parsed control message including the ones suppressed here.
   */
  onMessage?: (msg: ControlMessage) => void;

  /**
   * Synchronous advisory notification of the first sendOrder probe or setter
   * failure for a writable stream. `stream` is for identification only:
   * do not lock, write to, or abort it.
   * `requestId` is undefined for control streams or an inbound request whose
   * opener has not yet been decoded. `error` is the original thrown value,
   * passed through without inspection. No warning is emitted for absent support.
   *
   * Callback exceptions are contained. Explicit application actions such as
   * close still take effect; a callback cannot revive a retired owner. Register
   * before connect to observe setup failures; later registration does not replay
   * warnings. Warnings do not disable later setter attempts. Clearing the callback
   * stops notifications; stream identities are held weakly for deduplication.
   */
  onSchedulingWarning?: (warning: { stream: WritableStream<Uint8Array>; requestId: bigint | undefined; error: unknown }) => void;
  private readonly setSendOrder = (writable: WritableStream<Uint8Array> | undefined, rank: number, requestId?: bigint) =>
    setSendOrder(writable, rank, this.session, requestId);
  /**
   * Called for an ACCEPTED GOAWAY, carrying the scope the wire cannot express.
   *
   * Ordering, for GOAWAY only: the session validates the message and applies its
   * protocol state first, then `onMessage` observes it, then this fires. A GOAWAY
   * the session rejects (duplicate, a client's non-empty New Session URI at a
   * server, draft-18 wrong-parity Request ID) reaches neither callback and stays
   * visible on the qlog channel. A session-scope notice arrives after the session
   * is DRAINING, so an observer that starts a request synchronously is refused.
   *
   * Migration is the owner's decision; the connection neither reconnects nor
   * re-issues anything.
   */
  onGoawayNotice?: (notice: GoawayNotice, connection: MoqtConnection) => void;

  /**
   * Called after the Forward State of one of our live outbound PUBLISHes changes
   * through PUBLISH_OK / d18 REQUEST_OK or a peer REQUEST_UPDATE. A pause is
   * reported immediately after the state changes, before any awaited response
   * write, so the application can stop producing Objects promptly. A resume is
   * reported only after any required acknowledgement is written. Use
   * {@link getPublishForwardState} to read the current state.
   *
   * Exceptions from this observer are reported to `onError` and contained; they
   * never interrupt protocol processing.
   */
  onPublishForwardStateChange?: (
    requestId: bigint,
    forward: boolean,
  ) => void | Promise<void>;

  /**
   * Called after the subscriber changes the Forward State of a live inbound
   * SUBSCRIBE with REQUEST_UPDATE (draft-14 SUBSCRIBE_UPDATE). It follows the
   * rules of {@link onPublishForwardStateChange}: a pause is reported before any
   * awaited response write, a resume only after any required acknowledgement is
   * written. For a SUBSCRIBE not accepted yet, that is after its response.
   *
   * The initial state is not reported: read it with
   * {@link getSubscribeForwardState}, from `onSubscribe` on.
   *
   * Exceptions from this observer are reported to `onError` and contained; they
   * never interrupt protocol processing.
   */
  onSubscribeForwardStateChange?: (
    requestId: bigint,
    forward: boolean,
  ) => void | Promise<void>;

  /** Called when the control stream or connection closes. */
  onClose?: (error?: number, reason?: string) => void;

  /** Called when the session encounters a protocol error. */
  onError?: (error: Error) => void;

  /**
   * Request-stream failures surface through TWO paths — the response consumer
   * ({@link consumeRequestStream}) and the topology's `onStreamError` hook — both
   * carrying the SAME Error instance (uni-pair rejects `response` and `closed`
   * with one `failure`). De-dupe by identity so a single stream failure fires
   * `onError` exactly once. A no-waiter failure reaches only the `onStreamError`
   * path and is still reported once.
   */
  private readonly reportedStreamErrors = new WeakSet<Error>();

  /**
   * True once the single terminal shutdown has run (fatal error, session close,
   * or transport close). Guards {@link terminate} so shutdown is exactly-once.
   */
  private _terminated = false;
  /** A clean local close leaves control-stream termination with the transport. */
  private localCloseIsGraceful = false;
  /** The close report to emit; upgraded from preliminary→authoritative before it fires. */
  private _terminalReport: { code: number; reason: string; authoritative: boolean } | null = null;
  /** True once onClose has actually fired (emission is deferred one microtask). */
  private _closeEmitted = false;
  /** Fallback timer that emits a preliminary (synthetic) report if no authoritative transport.closed arrives. */
  private _closeReportTimer: ReturnType<typeof setTimeout> | undefined;
  /** How long a preliminary read-failure report waits for transport.closed to own it (constructor option). */
  private readonly closeReportFallbackMs: number;

  /**
   * THE terminal coordinator. Every terminal path — a session-generated
   * close_connection ({@link notifyClose}), an adapter-detected fatal violation
   * (control / request-stream / data-stream / datagram, via
   * {@link closeSessionFatal}), and the transport `closed` promise settling —
   * funnels through here. It runs the shutdown EXACTLY ONCE: close the session
   * if still open, reject every pending public operation, clear all timers and
   * routing state, then fire onClose a single time. Concurrent causes (e.g. the
   * control-loop error and `transport.closed` settling together) collapse to one
   * terminal event.
   *
   * The session ALWAYS ends CLOSED, so no operation can allocate state against a
   * dead transport afterward. `closeSession` chooses HOW: when this endpoint is
   * declaring a violation (the transport is still alive) it closes the session,
   * emitting a CONNECTION_CLOSE capsule; otherwise (a remote/failed transport
   * close) it transitions the session to CLOSED state-only, with no capsule.
   *
   * Shutdown is SEPARATE from reporting. The terminal side effects (state,
   * pending rejection, cleanup) run once, synchronously, on the FIRST cause. The
   * onClose EMISSION is chosen by the cause's authority:
   *   - `authoritative` (transport.closed — the peer's real code/reason): emit
   *     promptly and let it override a not-yet-emitted preliminary report;
   *   - `preliminary` (a raw stream/control READ FAILURE with only a SYNTHETIC
   *     code): DON'T emit yet — start a bounded fallback timer so an authoritative
   *     transport.closed settling in a LATER task still owns the report; the timer
   *     emits the synthetic report only if none arrives;
   *   - otherwise (a DECLARED protocol close with a meaningful code): emit on the
   *     next microtask (prompt), still upgradable by a same-tick authoritative.
   * onClose fires exactly once regardless.
   */
  private terminate(
    code: number,
    reason: string,
    opts: {
      closeSession?: boolean;
      authoritative?: boolean;
      preliminary?: boolean;
      /** Session Error code for the wire close capsule. Defaults to
       *  PROTOCOL_VIOLATION; a LOCAL failure (e.g. a writer we cannot reset)
       *  must not blame the peer and passes INTERNAL_ERROR instead. */
      sessionErrorCode?: Varint;
    } = {},
  ): void {
    if (this._terminated) {
      // A later AUTHORITATIVE cause overrides a preliminary report not yet emitted.
      if (!this._closeEmitted && opts.authoritative && this._terminalReport && !this._terminalReport.authoritative) {
        this._terminalReport = { code, reason, authoritative: true };
        if (this._closeReportTimer !== undefined) { clearTimeout(this._closeReportTimer); this._closeReportTimer = undefined; }
        this.emitClose(); // authoritative info arrived — report it now
      }
      return;
    }
    freezeStats(this);
    this._terminated = true;
    if (this.session.state !== SessionState.CLOSED) {
      if (opts.closeSession) {
        void this.executeActions(this.session.close(
          opts.sessionErrorCode ?? SessionError.PROTOCOL_VIOLATION, reason));
      } else {
        // Remote/failed transport close — move to CLOSED without sending a
        // capsule on a transport that is already gone. New requests then reject.
        this.session.handleTransportClosed();
      }
    }
    // Reject any pending subscribeTrack()/request promise so no caller hangs.
    this.failPendingRawSubscriptions(reason);
    // Clear every bounded timer + routing map exactly once.
    this.clearTerminalState();
    this._terminalReport = { code, reason, authoritative: opts.authoritative ?? false };
    this.notifyCloseObservers();
    if (opts.authoritative) {
      this.emitClose(); // the peer's real reason — report immediately
    } else if (opts.preliminary) {
      // Synthetic code from a read failure — give transport.closed a bounded
      // window to provide the real code/reason before falling back to this.
      const timer = setTimeout(() => { this._closeReportTimer = undefined; this.emitClose(); }, this.closeReportFallbackMs);
      (timer as { unref?: () => void }).unref?.();
      this._closeReportTimer = timer;
    } else {
      // A declared protocol close — emit promptly (one microtask, so a same-tick
      // authoritative transport.closed can still upgrade the code/reason first).
      queueMicrotask(() => this.emitClose());
    }
  }

  /** Fire onClose exactly once with the final (possibly upgraded) close report. */
  private emitClose(): void {
    if (this._closeEmitted || !this._terminalReport) return;
    this._closeEmitted = true;
    if (this._closeReportTimer !== undefined) { clearTimeout(this._closeReportTimer); this._closeReportTimer = undefined; }
    this.onClose?.(this._terminalReport.code, this._terminalReport.reason);
  }

  /**
   * Cancel every outstanding timer and drop / abort ALL owned state exactly
   * once: parked-join timers, alias tombstones, publisher accounting, deferred
   * update responses, inbound-request contexts, publish/fetch routing, data
   * readers and writers, and the topology's request-stream contexts. Nothing
   * owned by the connection outlives the terminal shutdown. On a clean local
   * close, release control streams so the transport owns their termination.
   */
  private clearTerminalState(graceful = false): void {
    this.draft16ControlAcceptor?.retire(new Error('Connection closed during setup'), { graceful });
    this.draft16ControlAcceptor = null;
    const namespaceReader = this.draft16NamespaceReader;
    this.draft16NamespaceReader = null;
    // The transport closes its aggregate source; release only our read ownership.
    try { namespaceReader?.releaseLock(); } catch { /* already released */ }
    for (const ctx of this.draft16NamespaceContexts) this.swallow(() => ctx.abort());
    this.draft16NamespaceContexts.clear();
    // Attempts still in flight end here, before any later close notification.
    const reception = this.objectReception;
    this.objectReception = undefined;
    reception?.closeAll();
    this.objectReceiptObservers = undefined;
    this.reboundSubscribers = undefined;
    this.reboundAliases = undefined;
    this.authorization?.close();
    this.authorizationUpdateTails.clear();
    const incomingUniRouter = this.incomingUniRouter;
    this.incomingUniRouter = null;
    // The transport owns the aggregate incoming-stream readable's terminal
    // transition. Retire our classifier and child readers, but leave that source
    // for transport.close(); some backends close its controller from onClose.
    incomingUniRouter?.retire(new Error('session terminated'), { graceful });
    this.pendingGenericSubscriptions.clear();
    this.pendingSubscriptionGenerations.clear();
    this.clearAllPendingAliases();
    // Terminal-drain timers/callbacks must not survive connection closure.
    for (const drain of this.drainingAliases.values()) drain.cancelTimer();
    this.drainingAliases.clear();
    this.drainConfigs.clear();
    // Parked joining-fetch timers.
    for (const parked of this.pendingJoinFetches.values()) {
      for (const e of parked) clearTimeout(e.timer);
    }
    this.pendingJoinFetches.clear();
    for (const record of this.publishFillDiscards.values()) record.cancelTimer?.();
    this.publishFillDiscards.clear();
    // Receiver terminal tracker (tombstone TTL timers) + seen counts.
    for (const alias of [...this.terminatedAliases.keys()]) this.clearTerminatedAlias(alias);
    this.aliasStreamsSeen.clear();
    this.aliasTerminalTotals.clear();
    for (const retained of this.terminalSubscribers.values()) retained.cancelTimer();
    this.terminalSubscribers.clear();
    this.aliasDeliveryTimeoutMs.clear();
    this.aliasPublisherTimeout.clear();
    this.inboundPublishTimeouts.clear();
    // Publisher-side accounting. The TERMINAL flag goes first: any operation
    // holding a captured generation must read the cleared maps as
    // cancelled/terminal, never as the default current generation — a late
    // completion aborts its fresh writer and repopulates nothing.
    this.publisherOpsTerminal = true;
    for (const requests of this.publisherAliasRequests.values()) for (const id of requests) this.publisherTerminals.set(id, Promise.resolve());
    this.publisherAliasRequests.clear();
    this.retiredPublisherAliases.clear();
    this.openSubgroupsByRequest.clear();
    this.pendingPublishOps.clear();
    for (const waiters of this.publishOpWaiters.values()) {
      for (const w of waiters) w();       // barrier settles with the terminal outcome
    }
    this.publishOpWaiters.clear();
    this.publisherGeneration.clear();
    this.terminatingPublisherRequests.clear();
    this.failedUpdateTerminations.clear();
    this.incomingSubgroupAliases.clear();
    this.deferredUpdateResponses.clear();
    this.deferredForwardResumes.clear();
    // Inbound request-stream contexts — abort each, then drop. abort() may
    // reject ASYNCHRONOUSLY, so swallow the promise (a sync try/catch would not
    // observe it, leaving an unhandled rejection during terminal teardown).
    const reason = new Error('session terminated');
    for (const ctx of this.inboundRequestContexts.values()) this.swallow(() => ctx.abort());
    this.inboundRequestContexts.clear();
    // Inbound PUBLISH / FETCH routing + group-order state.
    this.settleEndedUpdates();
    this.settlePublicationLifetimes();
    this.publishAliasMaps.clear();
    this.fetchGroupOrder.clear();
    this.inboundFetchGroupOrder.clear();
    this.fetchServeReserved.clear();
    this.inboundFillRequests.clear();
    this.servedFills.clear();
    this.fetchStreams.clear();
    if (this.fetchReceivers) {
      const receivers = [...this.fetchReceivers.values()];
      this.fetchReceivers.clear();
      for (const receiver of receivers) {
        if (receiver.exclusive) receiver.respond(reason);
        receiver.finish(receiver.exclusive ? 'error' : 'local-discard');
      }
    }
    this.fillStreams.clear();
    for (const pending of this.pendingFillHeaders.values()) pending.finish(false);
    this.pendingFillHeaders.clear();
    this.recentlyCancelledFetches.clear();
    // Incoming data-stream readers — cancel each, then drop. This is a LOCAL
    // teardown: route it through the ownership primitive so a read parked in
    // `read()` cannot report its `done` as a peer FIN. The helper marks and
    // unregisters before its first await, so not awaiting here is safe.
    for (const [streamId, r] of [...this.dataStreamReaders]) {
      this.swallow(() => this.discardLocalReader(streamId, r, reason));
    }
    this.dataStreamReaders.clear();
    // Outgoing data-stream / fetch / namespace writers — abort each, then drop.
    for (const st of this.outgoingStreams.values()) {
      st.cancelDeliveryTimer?.();
      this.swallow(() => this.observePublisherReset(st, reason, () => st.writer.abort(reason)));
    }
    this.outgoingStreams.clear();
    for (const st of this.fetchOutgoingStreams.values()) this.swallow(() => st.writer.abort(reason));
    this.fetchOutgoingStreams.clear();
    for (const w of this.namespaceStreams.values()) this.swallow(() => w.abort(reason));
    this.namespaceStreams.clear();
    // Topology request-stream contexts (outbound + continuing).
    this.uniPair?.shutdown({ transportClosing: true, graceful });
  }

  /**
   * Await every promise in `ops`, but never longer than `ms`. Returns true only
   * if all settled inside the window AND every one reported success. Each
   * promise already reports its own outcome as a boolean and never rejects, so
   * an abandoned wait surfaces nothing.
   */
  private async allFulfilledWithin(ops: Array<Promise<boolean>>, ms: number): Promise<boolean> {
    if (ops.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.all(ops).then((results) => results.every(Boolean), () => false);
    const outcome = await Promise.race([
      all,
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    clearTimeout(timer);
    return outcome;
  }

  /**
   * Run a fire-and-forget teardown thunk, swallowing BOTH a synchronous throw
   * and an asynchronous rejection — the thunk is invoked INSIDE the try, so a
   * sync throw from cancel()/abort() cannot escape and abort the terminal
   * coordinator mid-cleanup.
   */
  private swallow(fn: () => Promise<unknown> | undefined): void {
    try { void Promise.resolve(fn()).catch(() => { /* teardown races are expected */ }); } catch { /* sync throw */ }
  }

  /** The request-stream draft (18, 22 or 23) of the current session's wire rules. */
  private requestStreamDraft(): RequestStreamDraft {
    return requestStreamDraftOf(this.session.draftVersion);
  }

  /**
   * The session close code for a violation: draft 23's more specific code when
   * the detector supplied one (§12.2), else PROTOCOL_VIOLATION (0x3).
   */
  private violationCode(code: number | undefined): number {
    return code !== undefined && isDraft23(this.session.draftVersion) ? code : 0x3;
  }

  /**
   * A fatal violation this endpoint detected (control-stream, request-stream,
   * data-stream, or datagram). Closes the local session and runs the one-shot
   * terminal shutdown. Idempotent via {@link terminate}.
   */
  private closeSessionFatal(reason: string, code: number = 0x3): void {
    this.terminate(code, reason, { closeSession: true, sessionErrorCode: varint(code) });
  }

  /**
   * A fatal LOCAL failure — this endpoint could not complete an operation it
   * owns (a writer that refuses to reset, a terminal that will not settle).
   * The peer did nothing wrong, so the wire close carries INTERNAL_ERROR
   * rather than PROTOCOL_VIOLATION.
   */
  private closeSessionInternalError(reason: string): void {
    this.terminate(Number(SessionError.INTERNAL_ERROR), reason, {
      closeSession: true,
      sessionErrorCode: SessionError.INTERNAL_ERROR,
    });
  }

  /**
   * §5.1.1 ("MUST reset any open streams associated with the SUBSCRIBE"):
   * reset every open publisher stream for `requestId` and, if the reset cannot
   * be PROVEN, fail closed. Centralized so no cancellation path can silently
   * leave an unreset stream behind — an unreachable JS writer is still an open
   * transport stream, and only closing the session resets it.
   *
   * @returns true when every stream was proven reset.
   */
  private async resetPublisherStreamsOrFail(requestId: bigint, context: string): Promise<boolean> {
    const allReset = await this.abortPublisherStreamsForRequest(requestId);
    if (!allReset) {
      this.closeSessionInternalError(
        `${context}: could not prove the open streams for request ${requestId} were reset within `
        + `${MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS}ms — closing the session so the transport resets them (§5.1.1)`,
      );
    }
    return allReset;
  }

  /** Await `op`, contained, but never longer than `ms`. True if it settled. */
  private async opSettledWithin(op: Promise<void>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      op.then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    clearTimeout(timer);
    return settled;
  }

  /**
   * Watch the transport `closed` promise for a remote session close.
   * On fulfillment the real close code/reason are preserved into onClose; on
   * rejection a fatal transport error is surfaced. Ignores a settle from a
   * stale/non-current transport (after migration), and collapses with any
   * concurrent fatal cause through the one-shot {@link terminate}.
   */
  private async watchTransportClosed(transport: WebTransportLike): Promise<void> {
    try {
      const info = await transport.closed;
      if (this.transport !== transport) return; // stale/migrated transport — ignore
      const code = typeof info?.closeCode === 'number' ? info.closeCode : 0;
      // Authoritative: the peer's real close code/reason override any preliminary
      // stream/control-failure report that fired first in the same tick.
      this.terminate(code, info?.reason ?? '', { authoritative: true });
    } catch (err) {
      if (this.transport !== transport) return;
      const message = err instanceof Error ? err.message : String(err);
      // Surface the transport failure (fatal) before the close notification.
      if (!this._terminated) {
        this.onError?.(new MoqtConnectionError(message, {
          errorSource: 'transport', isFatal: true, ...(err instanceof Error ? { cause: err } : {}),
        }));
      }
      // Authoritative too: a rejected transport.closed is the real transport
      // failure — it owns the report over any preliminary read-failure guess,
      // and is never silently suppressed even when it settles later.
      this.terminate(0x2, message, { authoritative: true });
    }
  }

  /** Fire `onError` for a request/stream failure at most once per Error instance. */
  private reportStreamError(error: Error, source: 'control' | 'data' = 'control', requestId?: bigint): void {
    if (this.reportedStreamErrors.has(error)) return;
    this.reportedStreamErrors.add(error);
    const isFatal = error instanceof ProtocolViolationError;
    if (!isFatal && requestId !== undefined && this.fetchReceivers?.get(requestId)?.exclusive) return;
    const protocolCode = isFatal ? this.violationCode(error.code)
      : (error as Error & { streamErrorCode?: number }).streamErrorCode;
    // Draft 18 §3.3.2 / draft 22 §6.4.2.3: a reset ends only its request.
    // Commit a violation close before application code can replace it (§3.5).
    if (isFatal) this.closeSessionFatal(error.message, protocolCode);
    this.onError?.(new MoqtConnectionError(error.message, {
      errorSource: isFatal ? 'control' : source, isFatal, cause: error,
      ...(typeof protocolCode === 'number' ? { protocolCode } : {}),
    }));
  }

  /** Called when a data stream header is decoded (§10.4). */
  onDataStream?: (streamId: bigint, header: DataStreamHeader) => void;

  /**
   * Called for each eligible object receipt (§10.4.2, §10.4.4). Same-track
   * alias reuse may deliver an immutable object more than once; consumers must
   * suppress replays by their own location/timeline state.
   */
  onObject?: (streamId: bigint, object: MoqtObject) => void;

  /**
   * Called when a data stream closes.
   *
   * `error` alone cannot distinguish a peer FIN from our own cancellation or a
   * generic failure — all three leave it undefined — so `terminal` is required
   * at every emission site. Only `'fin'` is evidence the peer finished the
   * stream.
   */
  onStreamClosed?: (
    streamId: bigint,
    error: number | undefined,
    terminal: DataStreamTerminal,
  ) => void;

  /**
   * Called when a subgroup stream ends by **graceful FIN**, with the header as
   * finally resolved (FIRST_OBJECT subgroup IDs included).
   *
   * Connection-level and diagnostic; distinct from the per-subscription
   * `onSubgroupClosed`, which fires for a subscription's own streams.
   *
   * `onStreamClosed` now classifies its own terminal, so it CAN be told apart
   * from a read failure. This hook remains the subgroup-specific one, and the
   * only place the resolved header is available — which is what completes an
   * END_OF_GROUP-bearing subgroup.
   *
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  onSubgroupFin?: (streamId: bigint, header: SubgroupHeader) => void;

  /**
   * Called for each eligible datagram receipt (§10.3), including repeated copies
   * of the same immutable object. This is not an exactly-once delivery API.
   */
  onDatagram?: (datagram: ObjectDatagram) => void;

  /** Called for each message on a namespace discovery stream (§6.1). */
  onNamespaceMessage?: (requestId: bigint, msg: ControlMessage) => void;

  /** Called for each PUBLISH_BLOCKED on a SUBSCRIBE_TRACKS response stream (§10.20). */
  onPublishBlocked?: (requestId: bigint, msg: ControlMessage) => void;

  /**
   * Called when a SUBSCRIBE arrives from a remote subscriber.
   * The publisher should respond via acceptSubscribe() or rejectSubscribe().
   * @see draft-ietf-moq-transport-16 §9.5
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onSubscribe?: (
    requestId: bigint,
    namespace: Uint8Array[],
    trackName: Uint8Array,
    parameters: Map<bigint, any>,
  ) => void;

  /**
   * Called (draft-18) when an accepted inbound SUBSCRIBE's request stream is closed
   * or reset by the subscriber — i.e. the subscriber unsubscribed (§3.3.2; draft-18
   * removed the UNSUBSCRIBE message, so cancellation IS a request-stream teardown).
   * The session's per-subscription state is already removed. Notification precedes
   * the reset wait so the publisher can stop queued work promptly; an unproven
   * reset can still close the session (§5.1.1). A publisher (e.g. a relay)
   * uses it to drop just that subscription — without waiting for the whole connection
   * to close — which is what ABR quality-switching needs. Mirrors
   * {@link onSubscribeNamespaceClosed} / {@link onSubscribeTracksClosed}.
   */
  onSubscribeClosed?: (requestId: bigint) => void;

  /**
   * Called when a PUBLISH arrives on a new inbound bidi stream (draft-18 §10.10).
   * Set `publish.onObject` to receive the track's objects, then respond via
   * acceptSubscribe(publish.requestId, publish.trackAlias) / rejectSubscribe().
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onPublish?: (publish: IncomingPublish) => void;

  /**
   * Called when a FETCH arrives on a new inbound bidi stream (draft-18 §10.12).
   * Inspect the Fetch and respond via acceptFetch(requestId, …) / rejectFetch().
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onFetch?: (requestId: bigint, fetch: Fetch) => void;

  /**
   * Called when a TRACK_STATUS arrives on a new inbound bidi stream (draft-18
   * §10.14). One-shot: respond via acceptTrackStatus(requestId, params?) /
   * rejectTrackStatus(requestId, errorCode, reason); the stream then FINs.
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onTrackStatus?: (requestId: bigint, msg: TrackStatus) => void;

  /**
   * Called when a PUBLISH_NAMESPACE arrives on a new inbound bidi stream
   * (draft-18 §10.15) after the session auto-acknowledges it (REQUEST_OK on the
   * same stream). The stream stays open; withdrawal arrives as a FIN/reset.
   */
  onPublishNamespace?: (requestId: bigint, msg: PublishNamespace) => void;

  /**
   * Called when an inbound PUBLISH_NAMESPACE stream is withdrawn by the peer
   * (FIN or reset, draft-18 §3.3.2) after local/session state is cleaned up.
   */
  onPublishNamespaceClosed?: (requestId: bigint) => void;

  /**
   * Called when a SUBSCRIBE_NAMESPACE arrives on a new inbound bidi stream
   * (draft-18 §10.18) after validation. We are the publisher — answer via
   * acceptSubscribeNamespace / rejectSubscribeNamespace, then announce matching
   * namespaces with sendNamespace / sendNamespaceDone on the same stream.
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onSubscribeNamespace?: (requestId: bigint, msg: SubscribeNamespace) => void;

  /**
   * Called when an inbound SUBSCRIBE_NAMESPACE stream is cancelled by the peer
   * (FIN or reset, draft-18 §10.18) after publisher-side state is removed.
   */
  onSubscribeNamespaceClosed?: (requestId: bigint) => void;

  /**
   * Called when a SUBSCRIBE_TRACKS arrives on a new inbound bidi stream
   * (draft-18 §10.19) after validation. We are the publisher — answer via
   * acceptSubscribeTracks / rejectSubscribeTracks, then optionally report
   * unservable tracks with sendPublishBlocked on the same stream.
   * If unset, an unanswered request is refused with NOT_SUPPORTED when delivered.
   * To answer later, set this hook (even just to record the request), then use
   * the accept or reject calls above.
   */
  onSubscribeTracks?: (requestId: bigint, msg: SubscribeTracks) => void;

  /**
   * Called when an inbound SUBSCRIBE_TRACKS stream is cancelled by the peer
   * (FIN or reset, draft-18 §10.19) after publisher-side state is removed.
   */
  onSubscribeTracksClosed?: (requestId: bigint) => void;

  /**
   * Called for each qlog-spec event (opt-in tracing).
   *
   * When set, the connection emits structured qlog events at each
   * protocol observation point. When null/undefined, zero overhead —
   * no event objects are allocated.
   *
   * @see draft-pardue-moq-qlog-moq-events-06
   */
  onQlogEvent?: (event: QlogEvent) => void;

  private qlogObservers: Set<(event: QlogEvent) => void | Promise<void>> | undefined;
  private objectReceiptObservers: ObjectReceiptObservers | undefined;
  private objectReception: ObjectReceptionObservers | undefined;
  /** Arrival identity of delivered Objects whose reception was observed; weak, and kept after the last listener leaves. */
  private receptionTokens: WeakMap<object, ObjectReception> | undefined;

  /**
   * Observe copied scalar receipt metadata without replacing application data
   * callbacks. Tokens identify actual callback objects, never equal-numbered
   * wire locations. No receipt state is allocated without this explicit opt-in.
   * FETCH receipts carry requestId/streamId and a null trackAlias; inspect
   * origin before interpreting the receipt as subscription-alias evidence.
   */
  observeObjectReceipts(listener: (event: ObjectReceiptObservation) => void | Promise<void>): () => void {
    if (typeof listener !== 'function') throw new TypeError('Expected an object receipt observer');
    const observers = this.objectReceiptObservers ??= new ObjectReceiptObservers();
    const remove = observers.observe(listener);
    return () => {
      remove();
      if (this.objectReceiptObservers === observers && observers.empty) this.objectReceiptObservers = undefined;
    };
  }

  /** Explicit policy discards, correlated to their receipt without retaining media. */
  observeObjectDiscards(listener: (event: ObjectReceiptDiscard) => void | Promise<void>): () => void {
    if (typeof listener !== 'function') throw new TypeError('Expected an object discard observer');
    const observers = this.objectReceiptObservers ??= new ObjectReceiptObservers();
    const remove = observers.observeDiscards(listener);
    return () => {
      remove();
      if (this.objectReceiptObservers === observers && observers.empty) this.objectReceiptObservers = undefined;
    };
  }

  /** Exact object identity only; unobserved objects have no receipt or invented history. */
  objectReceiptFor(object: object): ObjectReceipt | undefined {
    return this.objectReceiptObservers?.receiptFor(object);
  }

  /**
   * Observe Objects while they are received, separately from application
   * delivery. For each stream Object whose first bytes arrive after attachment:
   * a `header` event as soon as its complete header has parsed, without waiting
   * for the remaining payload (an Object received whole gets its header and end
   * together), `progress` events with cumulative payload bytes (at most one per
   * read, only while the Object is incomplete), and exactly one `end`, complete
   * or interrupted. A whole datagram is one complete `end`. Reads are unchanged
   * and nothing is buffered for observation.
   *
   * Times are `performance.now()` milliseconds at which this JavaScript realm
   * observed the read that carried the bytes; they are not packet-arrival
   * times, and bytes delivered by one read share one time. Callbacks may run
   * later than that observation. Header metadata is pre-transform and not yet
   * verified by the application: it establishes neither payload completeness,
   * decoding, nor authenticity. Property bytes are opaque and copied per
   * listener only when `includeProperties` is set.
   *
   * A receive outcome is settled before any listener sees it: a listener that
   * tears the stream or connection down from a callback may stop later
   * delivery, but an Object already received completely still ends complete,
   * and an interrupted one reports every byte already received.
   *
   * Listener errors and rejected promises are contained. Detaching ends that
   * listener's evidence: it receives no later events, including terminals.
   * While nobody observes, no reception events, clock samples or per-reader
   * observation state are created (the decoders' shared header parse is built
   * regardless). Arrival identities already captured stay available through
   * {@link objectReceptionFor} and receipts after the last listener leaves.
   */
  observeObjectReception(
    listener: (event: ObjectReceptionEvent) => void | Promise<void>,
    options?: ObjectReceptionOptions,
  ): () => void {
    if (typeof listener !== 'function') throw new TypeError('Expected an object reception observer');
    const tokens = this.receptionTokens ??= new WeakMap();
    const observers = this.objectReception ??= new ObjectReceptionObservers(undefined, tokens);
    const remove = observers.observe(listener, options);
    return () => {
      remove();
      if (this.objectReception === observers && observers.empty) this.objectReception = undefined;
    };
  }

  /**
   * The receive attempt of this exact delivered Object instance (the original
   * object, not a remapped copy), when its reception was observed. Kept weakly
   * for the connection's lifetime, including after the last listener detaches.
   */
  objectReceptionFor(object: object): ObjectReception | undefined {
    return this.receptionTokens?.get(object);
  }

  private subgroupReceptionCarrier(streamId: bigint, header: SubgroupHeader, unresolvedFirstObject: boolean): ReceptionCarrier {
    return {
      origin: 'subgroup', streamId, trackAlias: header.trackAlias as bigint, requestId: null,
      groupId: header.groupId as bigint, subgroupId: header.subgroupId as bigint,
      publisherPriority: header.publisherPriority ?? null,
      subgroupFromFirstObject: unresolvedFirstObject && getSubgroupIdMode(header.typeByte) === SubgroupIdMode.FIRST_OBJECT,
    };
  }

  private fetchReceptionCarrier(streamId: bigint, header: FetchHeader): ReceptionCarrier {
    const fill = this.fillStreams.get(header.requestId as bigint)?.streamId === streamId;
    return {
      origin: fill ? 'fill' : 'fetch', streamId, trackAlias: null, requestId: header.requestId as bigint,
      groupId: null, subgroupId: null, publisherPriority: null, subgroupFromFirstObject: false,
    };
  }

  private closeObservers: Set<() => void> | undefined;
  /** @experimental Notify once, synchronously after terminal cleanup, with the session closed.
   * Listeners may safely call close(); they never replace onClose, and exceptions are contained.
   * Unsubscribe releases the listener. Registration after terminal entry is a no-op.
   */
  observeClose(listener: () => void): () => void {
    if (typeof listener !== 'function') throw new TypeError('Expected a close observer');
    if (this._terminated || this.session.state === SessionState.CLOSED) return () => {};
    const observers = this.closeObservers ??= new Set();
    observers.add(listener);
    return () => { observers.delete(listener); };
  }
  private notifyCloseObservers(): void {
    const observers = this.closeObservers;
    this.closeObservers = undefined;
    for (const listener of observers ?? []) {
      try { listener(); } catch { /* Observers cannot interrupt terminal cleanup. */ }
    }
  }

  /**
   * Add an independent observation channel without replacing application qlog
   * callbacks. Each listener receives its own copy; failure cannot affect the
   * protocol. No detailed events are constructed when both channels are absent.
   * The returned unsubscribe is idempotent and releases the listener immediately.
   */
  observeQlogEvents(listener: (event: QlogEvent) => void | Promise<void>): () => void {
    if (typeof listener !== 'function') throw new TypeError('Expected a qlog observer');
    const observers = this.qlogObservers ??= new Set();
    observers.add(listener);
    return () => {
      observers.delete(listener);
      if (this.qlogObservers === observers && observers.size === 0) this.qlogObservers = undefined;
    };
  }

  private get observedQlogEvent(): ((event: QlogEvent) => void) | undefined {
    return this.qlogObservers ? this.dispatchObservedQlog : this.onQlogEvent;
  }

  private dispatchObservedQlog(event: QlogEvent): void {
    const observers = this.qlogObservers;
    if (observers) for (const listener of [...observers]) {
      if (!observers.has(listener)) continue;
      try {
        const pending = listener(structuredClone(event));
        if (pending) void Promise.resolve(pending).catch(() => {});
      } catch { /* Optional diagnostics cannot affect protocol processing. */ }
    }
    this.onQlogEvent?.(event);
  }


  /**
   * Synthetic stream ID for the control stream in qlog events.
   *
   * WebTransport does not expose QUIC stream IDs to JavaScript.
   * We use 0 for the control stream (matching QUIC client-initiated
   * bidi stream 0) and the nextStreamId counter for data streams.
   */
  private static readonly CONTROL_STREAM_QLOG_ID = 0n;

  /**
   * Open outgoing data streams for publishing.
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  private outgoingStreams = new Map<bigint, {
    orderWritable: WritableStream<Uint8Array> | undefined;
    writer: WritableStreamDefaultWriter<Uint8Array>;
    groupId: bigint;
    hasExtensions: boolean;
    previousObjectId: bigint;
    isFirstObject: boolean;
    /** Captured owner survives removal while a write or FIN is pending. */
    sendOwner?: SubscriptionStateMachine;
    /** The subscription this stream serves, when its alias is associated. */
    subscriptionRequestId?: bigint;
    /** The in-flight FIN, if one has been initiated. While set, the stream
     *  stays REGISTERED (so the §10.11 publishDone gate still counts it and
     *  terminal teardown can still reach it) and admits no further writes.
     *  Concurrent closeSubgroup() callers await THIS promise, so every caller
     *  observes the same success or failure. */
    closing?: Promise<void>;
    resetting?: Promise<void>;
    fin?: Promise<void>;
    finFulfilled?: boolean;
    headerFulfilled?: boolean;
    /** A failed write cannot complete an SDK reset that is still settling. */
    resetObserved?: boolean;
    publisherSubgroupTimeoutMs: number;
    timeoutPropertiesRead?: boolean;
    cancelDeliveryTimer?: () => void;
    deliveryFailure?: MoqtConnectionError;
  }>();

  /** Gauge ownership survives removal from the operational stream registry. */
  private readonly gaugedSubgroups = new Set<{ headerFulfilled?: boolean; finFulfilled?: boolean; sendOwner?: SubscriptionStateMachine }>();
  private objectsInFlight = 0;
  private readonly publicationObjectsInFlight = new WeakMap<SubscriptionStateMachine, number>();

  private changeObjectsInFlight(owner: SubscriptionStateMachine | undefined, delta: number): void {
    if (!owner) return;
    this.objectsInFlight += delta;
    this.publicationObjectsInFlight.set(owner, (this.publicationObjectsInFlight.get(owner) ?? 0) + delta);
  }

  private readonly publisherResetProofs = new WeakSet<WritableStreamDefaultWriter<Uint8Array>>();

  private observePublisherReset(state: { writer: WritableStreamDefaultWriter<Uint8Array>; sendOwner?: SubscriptionStateMachine; finFulfilled?: boolean; resetObserved?: boolean }, reason: unknown, reset: () => Promise<void>): Promise<void> {
    // Errored/erroring writers and released locks cannot prove a new reset.
    let healthy = false;
    try { healthy = state.writer.desiredSize !== null; } catch { /* released lock */ }
    const counted = healthy && !this.publisherResetProofs.has(state.writer);
    // W3C WebTransport uses 0 when the abort reason has no stream error code.
    const code = counted && reason && typeof reason === 'object' && 'streamErrorCode' in reason
      && typeof reason.streamErrorCode === 'number' ? reason.streamErrorCode : 0;
    if (counted) this.publisherResetProofs.add(state.writer);
    state.resetObserved = true;
    let proof: Promise<void>;
    try { proof = reset(); }
    catch (error) { this.gaugedSubgroups.delete(state); throw error; }
    void proof.then(() => {
      this.gaugedSubgroups.delete(state);
      if (counted && state.sendOwner && !state.finFulfilled) this.session.recordSubgroupResetSent(state.sendOwner, code);
    }, () => { this.gaugedSubgroups.delete(state); });
    return proof;
  }

  private readonly publisherSubgroupTimeouts = new WeakMap<SubscriptionStateMachine, number>();

  /** Counter for synthetic outgoing stream IDs. */
  private nextOutgoingStreamId = 0n;

  /**
   * Publisher-side Track Alias → subscription Request ID for ACTIVE
   * subscriptions we assigned via acceptSubscribe() / advertised via publish().
   * Associates the data-plane APIs (openSubgroup / sendDatagram) with their
   * subscription for §10.11 Stream Count accounting and terminal enforcement.
   * On termination the entry is RETIRED (moved to {@link retiredPublisherAliases}),
   * so this map tracks only live subscriptions.
   */
  private publisherAliasRequests = new Map<bigint, Set<bigint>>();

  /**
   * BOUNDED LRU of recently-RETIRED publisher alias → request ID. A send on a
   * just-terminated alias is still refused (terminal enforcement), but the set
   * is capped so cumulative subscription churn cannot grow unboundedly for the
   * session lifetime — the oldest retired alias is evicted past the cap.
   */
  private retiredPublisherAliases = new Map<bigint, bigint>();
  private static readonly MAX_RETIRED_PUBLISHER_ALIASES = 256;

  /**
   * OPEN outgoing subgroup stream IDs per subscription Request ID. §10.11:
   * PUBLISH_DONE is refused while any of these remain open (its Stream Count
   * must cover every stream, and the terminal message ends the data plane).
   */
  private openSubgroupsByRequest = new Map<bigint, Set<bigint>>();

  /**
   * Incoming subgroup data streams by Track Alias (streamId → alias). Lets the
   * PUBLISH_DONE receive path take the explicit early-discard route: it
   * STOP_SENDINGs every data stream still open for the terminated
   * subscription instead of merely dropping routing state (§10.11).
   */
  private incomingSubgroupAliases = new Map<bigint, bigint>();

  /**
   * In-flight publisher data-plane operations (subgroup opens / datagram
   * writes) per subscription Request ID. Reserved SYNCHRONOUSLY before the
   * first await of the operation and released when it settles, so
   * publishDone() can refuse atomically: either the terminal message sees the
   * finished operation in its Stream Count, or the operation is refused —
   * never a stream/datagram slipping out after the DONE.
   */
  private pendingPublishOps = new Map<bigint, number>();
  /** Resolvers waiting for a request's reserved publisher operations to
   *  settle (the failed-update termination barrier). */
  private readonly publishOpWaiters = new Map<bigint, Array<() => void>>();
  /** Per-request TERMINATING latch — installed synchronously at cancellation/
   *  termination entry, before any await. beginPublishOp AND sendObject
   *  reject from that instant. Bounded FIFO (the retired-alias LRU keeps
   *  refusing after eviction). */
  private readonly terminatingPublisherRequests = new Set<bigint>();
  /**
   * Bound on waiting for publisher writer aborts during terminalization. Web
   * Streams DEFER abort() until an in-flight close() settles, so a subgroup
   * whose FIN hangs would otherwise block the abort forever — and with it every
   * terminal outcome.
   *
   * Exceeding this bound does NOT mean the stream is safely gone: local
   * bookkeeping has been detached (so nothing can be resurrected through the
   * adapter), but the TRANSPORT stream is still open and its deferred FIN could
   * yet reach the peer. §5.1.1 therefore forbids proceeding to PUBLISH_DONE —
   * the caller must fail closed (see {@link resetPublisherStreamsOrFail}), and
   * closing the session is what actually resets the stream.
   */
  private static readonly PUBLISHER_ABORT_DEADLINE_MS = 1000;

  private static readonly MAX_TERMINATING_PUBLISHER_REQUESTS = 64;
  /** Set at terminal shutdown BEFORE the publisher maps are cleared: a stale
   *  captured generation must never read a cleared map as "current". */
  private publisherOpsTerminal = false;
  /** Single-flight failed-update terminations (concurrent invocations join
   *  the in-flight transaction — one PUBLISH_DONE, no duplicate close). */
  private readonly failedUpdateTerminations = new Map<bigint, Promise<void>>();

  /**
   * Publisher-op GENERATION per subscription Request ID. Cancellation /
   * termination bumps it synchronously; a data-plane operation captures the
   * generation before its first await and, once the transport stream resolves,
   * checks it: a bump in the meantime means the subscription was cancelled
   * mid-open, so the freshly-created stream is aborted and rejected WITHOUT
   * writing a header, registering, or counting it. This closes the window a
   * deletion-only scheme leaves open — a stream created after cancellation
   * escaping onto the wire.
   */
  private publisherGeneration = new Map<bigint, number>();

  /**
   * Receiver-side §10.11 terminal tracker. `aliasStreamsSeen` counts every
   * subgroup stream observed per Track Alias; when PUBLISH_DONE arrives, the
   * difference to its Stream Count becomes a BOUNDED tombstone in
   * `terminatedAliases`: late streams for the alias are early-discarded
   * (STOP_SENDING) and datagrams dropped, until the announced count has been
   * observed or `terminatedAliasTtlMs` expires — never retained indefinitely.
   */
  private aliasStreamsSeen = new Map<bigint, bigint>();
  private readonly aliasTerminalTotals = new Map<bigint, bigint | null>();
  private readonly terminalSubscribers = new Map<bigint, {
    sub: SubscriptionStateMachine;
    cancelTimer: () => void;
  }>();
  /**
   * Per-alias tombstone. `remaining` is how many late streams are still expected
   * (bigint, counted down as they arrive); `null` means the count is UNKNOWN —
   * the publisher set the 2^62-1 sentinel (§9.15) — so the tombstone relies on
   * the TTL alone and never auto-clears by counting. A tombstone always carries
   * a TTL timer so it is bounded even when `remaining` never reaches 0.
   */
  private terminatedAliases = new Map<bigint, {
    remaining: bigint | null;
    reason?: Error;
    /** Cancels the (possibly chunked) guard-clear timer — see {@link armGuardTimer}. */
    cancelTimer: () => void;
    /**
     * STRICT tombstones come from a PUBLISH_DONE Stream Count; NON-strict ones
     * are ordinary-unsubscribe / peer-close TTL-only guards. Ordinary guards permit proven same-track reuse;
     * conflicting or unknown identities remain guarded (§11.1). Strict guards
     * permit reuse only when their old stream count is complete.
     */
    strict: boolean;
    /** Full track identity from our request; null means unknown or conflicting. */
    trackKey: string | null;
  }>();
  /**
   * Terminal-alias-guard lifetime (constructor option, default 10s). §10.11: a late
   * stream should be discarded for at least the effective delivery timeout after
   * termination. This is the DEFAULT floor; when a subscription's §8 EFFECTIVE
   * delivery timeout exceeds it, {@link armTerminatedAlias} extends the guard to that
   * value via {@link aliasDeliveryTimeoutMs} — so a guard cannot expire while the
   * publisher is still legitimately delivering old-alias streams.
   */
  private readonly terminatedAliasTtlMs: number;

  /** Subscriptions opted into terminal drain, by request ID (§ terminal drain). */
  private readonly drainConfigs = new Map<bigint, { onDrained: ((requestId: bigint) => void) | null; statuses: ReadonlySet<bigint> | null;
    completion: 'streams' | undefined; implicit: boolean }>();

  private terminalDrainSelected(requestId: bigint, status: bigint): boolean {
    const cfg = this.drainConfigs.get(requestId);
    const alias = this.session.getSubscription(requestId)?.trackAlias;
    // d22 §3.1: an implicit drain must not credit a live sibling's future Objects.
    if (cfg?.implicit && alias !== undefined && this.aliasHasOtherSubscriber(alias, requestId)) return false;
    return cfg !== undefined && (cfg.statuses === null || cfg.statuses.has(BigInt(status)));
  }
  /** Live per-alias drain state; presence also blocks alias reuse. */
  private readonly drainingAliases = new Map<bigint, AliasDrainState>();
  /**
   * Alias → §8 EFFECTIVE delivery timeout (ms) for the subscription that owns it —
   * combining the publisher's OBJECT_DELIVERY_TIMEOUT (0x02) / SUBGROUP_DELIVERY_TIMEOUT
   * (0x06) Track Properties (both generically decoded) with the subscriber's Message
   * Parameters, per {@link effectiveDeliveryTimeoutMs}. Populated at SUBSCRIBE_OK bind;
   * consumed by {@link armTerminatedAlias} to floor the guard TTL, and dropped by
   * {@link clearTerminatedAlias} when the guard clears.
   */
  private aliasDeliveryTimeoutMs = new Map<bigint, number>();
  /**
   * Alias → the PUBLISHER's raw OBJECT/SUBGROUP delivery-timeout values (ms), kept so
   * a later REQUEST_UPDATE carrying a new SUBSCRIBER timeout (§8) can re-derive the
   * alias's effective guard timeout via {@link combineDeliveryTimeoutMs}. Cleared
   * with {@link aliasDeliveryTimeoutMs}.
   */
  private aliasPublisherTimeout = new Map<bigint, { obj: number; sub: number }>();
  /**
   * Inbound-PUBLISH request ID → the publisher's raw OBJECT/SUBGROUP delivery-timeout
   * Track Properties (ms), captured at bind so acceptSubscribe can COMBINE them with
   * OUR PUBLISH_OK Message Parameters (§8) into the alias's effective timeout. Dropped
   * once combined or when the inbound PUBLISH is torn down.
   */
  private inboundPublishTimeouts = new Map<bigint, { obj: number; sub: number }>();
  /**
   * Inbound-FETCH request IDs that have already opened their ONE response stream
   * (§11.4.4). Reserved atomically in openFetchStream and RETAINED after the stream
   * FINs — a request cannot open a second stream, nor reopen after close. Released
   * only when the inbound FETCH is torn down (reject / cancel / request-stream close).
   */
  private fetchServeReserved = new Set<bigint>();
  /** §9.15 sentinel: publisher could not set an exact Stream Count. */
  private static readonly STREAM_COUNT_UNKNOWN = (1n << 62n) - 1n;
  /**
   * draft-22 §3.4 fill fetch streams, by the Request ID that asked for the fill
   * (the SUBSCRIBE's, or a REQUEST_UPDATE's), with the subscription they fill.
   * Kept apart from `fetchStreams`: a fill has no FETCH of its own, and ending
   * it must not touch the subscription's request stream.
   */
  private fillStreams = new Map<bigint, { streamId: bigint; subscriptionId: bigint; groupOrder: GroupOrder }>();
  private readonly pendingFillHeaders = new Map<bigint, { streamId: bigint; finish: (accepted: boolean) => void }>();
  /** setTimeout's safe upper bound (2^31-1 ms); longer durations are chunked. */
  private static readonly MAX_TIMER_MS = 2_147_483_647;

  /** Version explicitly requested in constructor, if any. */
  private readonly _requestedVersion: DraftVersion | undefined;

  /** Endpoint role — determines Request ID parity (CLIENT even / SERVER odd). */
  private readonly _role: EndpointRoleValue;

  /**
   * Create a MOQT connection.
   *
   * @param version Draft version to use. When omitted:
   *   - Browser WebTransport may expose `transport.protocol`, allowing
   *     draft auto-detection ('moqt-16' → 16, 'moq-00' → 14).
   *   - Node/headless/polyfill WebTransport often has `protocol` undefined.
   *   - When `protocol` is undefined, the connection defaults to draft 16
   *     (`DEFAULT_DRAFT_VERSION`).
   *   - **v14 callers MUST pass `new MoqtConnection(14)`**, because the first
   *     CLIENT_SETUP bytes are draft-specific and cannot be retried.
   * @param options.role Endpoint role (default `'client'`). The role sets
   *   Request ID parity (client = even, server = odd, §10.1). Almost all
   *   deployments are clients; `'server'` exists so two endpoints can be paired
   *   in-process (e.g. an in-memory loopback for tests).
   */
  constructor(
    version?: DraftVersion,
    options?: {
      role?: 'client' | 'server';
      joiningFetchTimeoutMs?: number;
      terminatedAliasTtlMs?: number;
      closeReportFallbackMs?: number;
    },
  ) {
    this._requestedVersion = version;
    this._role = options?.role === 'server' ? EndpointRole.SERVER : EndpointRole.CLIENT;
    this.joiningFetchTimeoutMs = options?.joiningFetchTimeoutMs ?? 10_000;
    this.terminatedAliasTtlMs = options?.terminatedAliasTtlMs ?? 10_000;
    this.closeReportFallbackMs = options?.closeReportFallbackMs ?? 2_000;
    // Initialize with the requested version (or the default, 16). May be reconfigured
    // in connect() if WT protocol negotiation selects a different draft.
    this.configureForVersion(version ?? DEFAULT_DRAFT_VERSION);
  }

  /**
   * (Re)configure all version-bound state for a draft version: the sans-I/O
   * Session, the control/data codecs + control framer, and the stream topology.
   *
   * Centralizes what the constructor and connect()'s negotiation path both need,
   * so the draft-18 uni-pair wiring can never drift from the auto-negotiated
   * path. Called once from the constructor, and again from connect() when
   * `transport.protocol` selects a different draft than the constructor default.
   *
   * - draft-18: uni control-stream pair + per-request bidi streams. Data still
   *   flows on incoming uni streams + datagrams (draft-18 vi64 data codec).
   * - draft-14/16: a single bidi control stream (BidiControlTopology); no uniPair.
   */
  private configureForVersion(
    version: DraftVersion,
    transportKind: 'webtransport' | 'quic' = this.transportKind,
  ): void {
    this.incomingUniRouter?.abort(new Error('connection reconfigured'));
    this.incomingUniRouter = null;
    this.transportKind = transportKind;
    this.uniPair = null;
    // PATH/AUTHORITY are forbidden over WebTransport but carry native-QUIC
    // routing information. The sans-I/O gate enforces the selected binding.
    this.session = new Session(this._role, version, { webtransport: transportKind === 'webtransport' });
    schedulingWarnings.set(this.session, (stream, requestId, error) => this.onSchedulingWarning?.({ stream, requestId, error }));
    if (isRequestStreamDraft(version)) {
      this.codec = createControlCodec(version);
      this.framer = new ControlStreamFramer(this.codec);
      this.dataCodec = createDataCodec(version);
      this.uniPair = createUniPairTopology(this.session);
      this.uniPair.onSetupCreated = (message, length) => this.containObserver('onQlogEvent', () => this.observedQlogEvent?.({
        type: 'control_message_created', stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
        message: structuredClone(message), length,
      }));
      this.uniPair.onSetupParsed = message => this.containObserver('onQlogEvent', () => this.observedQlogEvent?.({
        type: 'control_message_parsed', stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
        message: structuredClone(message) as ControlMessage,
      }));
      // Surface request-stream failures (unsolicited/wrong-typed response) at once,
      // de-duped against the response-consumer path (same Error instance).
      this.uniPair.onStreamError = (err, id) => this.reportStreamError(err, 'control', id);
      // A peer REQUEST_UPDATE on an open outbound PUBLISH stream (§10.9).
      this.uniPair.onPeerRequestUpdate = (originalRequestId, message) =>
        this.handleOutboundPublishPeerUpdate(originalRequestId, message);
      // A peer FIN/reset of an outbound request stream (§11.4.1) terminates that
      // request — clean session AND adapter-owned state for it.
      this.uniPair.onRequestClosed = (requestId, disposition) => this.handleOutboundRequestClosed(requestId, disposition);
      // A GOAWAY on a request stream (§10.4) — a per-request migration signal,
      // surfaced for BOTH pending and already-established requests (empty queue).
      this.uniPair.onRequestGoaway = (err) => this.handleRequestStreamGoaway(err);
      // A second GOAWAY on one request stream (§10.4) is session-fatal. It is
      // still observed once on the raw channel before the session closes.
      this.uniPair.onRequestGoawayViolation = (reason, message) => {
        this.qlogGoaway(message as Goaway);
        // Draft 23 §9.2: duplicate request-stream GOAWAY is UNEXPECTED_MESSAGE.
        this.handleControlStreamViolation(reason, isDraft23(version) ? Number(SessionError.UNEXPECTED_MESSAGE) : undefined);
      };
      // A later control-stream message (draft-18 GOAWAY, §10.4): feed it to the
      // session (→ DRAINING, or close on a violation) and surface it to the app.
      this.uniPair.onControlMessage = (message) => this.handleControlStreamMessage(message);
      // A post-SETUP control-stream lifecycle violation (wrong-stream message,
      // decode failure, or FIN, §3.3 and §10 Table 5) is fatal: close with
      // PROTOCOL_VIOLATION.
      this.uniPair.onControlStreamViolation = (reason, code) => this.handleControlStreamViolation(reason, code);
    } else {
      const topology = createBidiControlTopology(version);
      this.codec = topology.control;
      this.dataCodec = topology.data;
      this.framer = topology.framer;
      this.uniPair = null;
    }
  }

  private async authorize<T extends AuthorizationOptions>(
    context: Omit<AuthorizationContext, 'relayUrl' | 'signal' | 'draftVersion'>,
    options?: T,
  ): Promise<T & AuthorizationOptions> {
    const snapshot = { ...options } as T;
    const parameters = (snapshot as T & { parameters?: Parameters }).parameters;
    if (snapshot.authTokens !== undefined || parameters?.has(MessageParam.AUTHORIZATION_TOKEN)) {
      throw new AuthorizationError('Specify a credential provider or explicit authorization tokens, not both');
    }
    const authorization = this.authorization!;
    const authTokens = await authorization.resolve({ ...context, draftVersion: this.session.draftVersion });
    if (this._terminated || this.authorization !== authorization) throw new AuthorizationError('Authorization connection closed');
    return { ...snapshot, authTokens };
  }

  private readonly fetchUpdateTargets = new WeakMap<object, { namespace: Uint8Array[]; trackName: Uint8Array }>();

  private authorizationTarget(requestId: bigint): { owner: object; namespace: Uint8Array[]; trackName?: Uint8Array } {
    const fetch = this.session.getFetch(requestId);
    const track = fetch && this.fetchUpdateTargets.get(fetch);
    if (fetch && !fetch.isCompleted && track) return { owner: fetch, ...track };
    const outbound = this.session.getSubscription(requestId);
    const inbound = this.session.getIncomingSubscription(requestId);
    const sub = outbound ?? (inbound?.isPublishInitiated ? inbound : undefined);
    if (sub && !sub.isTerminated && sub.trackNamespace && sub.trackName) {
      return { owner: sub, namespace: sub.trackNamespace, trackName: sub.trackName };
    }
    const ns = this.session.getNamespaceSubscription(requestId);
    if (ns && !ns.isTerminated) return { owner: ns, namespace: ns.namespacePrefix };
    const tracks = this.session.getTrackSubscription(requestId);
    if (tracks && tracks.state !== 'terminated') return { owner: tracks, namespace: tracks.trackNamespacePrefix };
    throw new AuthorizationError('Authorization target no longer exists');
  }

  /**
   * Connect over WebTransport or native QUIC. Acquires optional SETUP
   * credentials, exchanges SETUP, then starts the control and data readers.
   * @param transport WebTransport session, native QUIC facade, or mock
   * @param options Setup parameters and optional credential provider
   * @see draft-ietf-moq-transport-16 §3.3
   */
  async connect(
    transport: WebTransportLike,
    options: ConnectOptions = {},
  ): Promise<void> {
    // connect() owns the supplied transport from entry, including preflight
    // failures. A caller can always tear it down through close().
    this.transport = transport;
    Object.assign(this, { getConnectionStats: transport.getConnectionStats?.bind(transport) });
    const transportKind = transport.kind ?? 'webtransport';
    let selectedVersion = this.session.draftVersion;
    let nativeRouting: MoqtSetupRouting | undefined;

    if (transportKind === 'quic') {
      if (this._role !== EndpointRole.CLIENT) {
        throw new Error('native QUIC server binding is not supported');
      }
      // Native QUIC support starts at draft 18. Unlike the historical
      // WebTransport fallback, ALPN is mandatory and must identify the exact
      // wire draft before any MOQT stream is opened.
      const negotiated = protocolToDraftVersion(transport.protocol);
      const nativeDraft = negotiated !== undefined && isRequestStreamDraft(negotiated) ? negotiated : undefined;
      if (nativeDraft === undefined) {
        throw new ProtocolViolationError(
          `native QUIC negotiated ALPN ${JSON.stringify(transport.protocol ?? '')}; expected "moqt-18", "moqt-22" or "moqt-23"`,
        );
      }
      if (this._requestedVersion !== undefined && this._requestedVersion !== nativeDraft) {
        throw new Error(`native QUIC negotiated draft ${nativeDraft}, but this connection was created for draft ${this._requestedVersion}`);
      }
      if (!Number.isSafeInteger(transport.maxDatagramSize) || transport.maxDatagramSize! <= 0) {
        throw new Error('native QUIC requires negotiated QUIC datagram support');
      }
      const routing = transport.setupOptions;
      if (!routing || typeof routing.authority !== 'string' || routing.authority.length === 0
          || typeof routing.path !== 'string') {
        throw new Error('native QUIC transport is missing its URI-derived SETUP routing');
      }
      if ((options.authority !== undefined && options.authority !== routing.authority)
          || (options.path !== undefined && options.path !== routing.path)) {
        throw new Error('native QUIC SETUP routing conflicts with the transport URI');
      }
      nativeRouting = routing;
      selectedVersion = nativeDraft;
    } else if (transportKind !== 'webtransport') {
      throw new Error(`unsupported transport kind: ${String(transportKind)}`);
    } else if (this._requestedVersion === undefined && transport.protocol) {
      selectedVersion = protocolToDraftVersion(transport.protocol) ?? selectedVersion;
    }

    if (selectedVersion !== this.session.draftVersion || transportKind !== this.transportKind) {
      this.configureForVersion(selectedVersion, transportKind);
    }

    // Observe peer closure while credential acquisition is pending as well as
    // during setup and playback. Otherwise a dead connection could retain a
    // provider until its acquisition deadline.
    void this.watchTransportClosed(transport);

    const { authorization, ...setup } = options;
    options = setup;
    if (authorization !== undefined) {
      if (!authorization || typeof authorization !== 'object') throw new AuthorizationError('Invalid authorization configuration');
      if (this._role !== EndpointRole.CLIENT) throw new AuthorizationError('Credential providers are client-only');
      if (setup.authTokens !== undefined) throw new AuthorizationError('Specify authorization or authTokens, not both');
      this.authorization = new AuthorizationSession(authorization);
      const authTokens = await this.authorization.resolve({ operation: 'SETUP', draftVersion: selectedVersion });
      if (this._terminated || this.transport !== transport) throw new AuthorizationError('Authorization connection closed');
      options = { ...setup, authTokens };
    }

    if (isRequestStreamDraft(this.session.draftVersion)) {
      // draft-18: open the uni control-stream pair and exchange SETUP. Request
      // responses arrive on their own bidi streams (see subscribe()), so no
      // shared control read loop is started. SETUP, subgroup, FETCH, and
      // PADDING can arrive on independent unidirectional streams in any order,
      // so one classifier owns the stream source and parks data until SETUP is
      // accepted.
      // WebTransport carries the path in the URL, so never put PATH in SETUP.
      // AUTHORITY over WebTransport is prohibited by draft-18 §10.3.1.1, but
      // some tenant-routed deployments require it; preserve it only when the
      // caller explicitly opts into that interop deviation.
      let setupOptions = nativeRouting === undefined
        ? options
        : { ...options, authority: nativeRouting.authority, path: nativeRouting.path };
      if (transportKind === 'webtransport') {
        const { path, ...withoutPath } = options;
        void path;
        setupOptions = withoutPath;
      }
      let localSetupFailure: unknown;
      const localSetup = this.uniPair!.openControlStream(transport, setupOptions).catch((error) => {
        localSetupFailure = error;
        throw error;
      });
      const router = new IncomingUniRouter({
        onSetup: (stream) => this.uniPair!.acceptControlStream(stream),
        onData: (stream) => {
          const streamId = this.nextStreamId++;
          void this.processRoutedDataStream(stream, streamId);
        },
        onViolation: (reason, error) => this.handleIncomingUniViolation(reason, error),
        onTransportError: (error) => this.handleIncomingUniTransportError(error),
        onRead: (reader, bytes) => { this.objectReception?.streamRead(reader, bytes); },
      });
      this.incomingUniRouter = router;
      try {
        await Promise.all([
          localSetup,
          router.start(transport.incomingUnidirectionalStreams),
        ]);
        router.releaseData();
      } catch (error) {
        router.retire(error);
        if (this.incomingUniRouter === router) this.incomingUniRouter = null;
        if (error === localSetupFailure && !this._terminated) {
          this.closeSessionInternalError(
            `local SETUP failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        throw error;
      }
      this.runDatagramLoop(transport);
      this.runIncomingBidiLoop(transport);
      return;
    }

    // WebTransport carries the path in the URL, so never put PATH in SETUP.
    // AUTHORITY over WebTransport is prohibited by draft-16 §9.3.1.1, but
    // some tenant-routed deployments require it; preserve it only when the
    // caller explicitly opts into that interop deviation.
    const { path, ...cleanOptions } = options;
    void path;

    // draft-14/16 single-bidi control stream. The role decides who opens it:
    // the client opens it and sends CLIENT_SETUP; the server accepts the client's
    // stream and replies SERVER_SETUP. (draft-18's server path is the uni-pair
    // classifier above; this is the legacy equivalent.)
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    if (this._role === EndpointRole.SERVER) {
      const incoming = transport.incomingBidirectionalStreams;
      if (!incoming) {
        throw new ProtocolViolationError('server connect: transport has no incomingBidirectionalStreams');
      }
      if (this.session.draftVersion === 16) {
        const acceptor = new Draft16ControlAcceptor();
        this.draft16ControlAcceptor = acceptor;
        try {
          const control = await acceptor.start(incoming);
          this.setSendOrder(control.stream.writable, 1024);
          if (this._terminated) {
            if (!this.localCloseIsGraceful) {
              this.swallow(() => control.reader.cancel());
              this.swallow(() => control.stream.writable.abort());
            }
            try { control.reader.releaseLock(); } catch { /* already released */ }
            throw new Error('Connection closed during setup: Control stream retired during scheduling hint');
          }
          this.controlWriter = control.stream.writable.getWriter();
          reader = control.reader;
          for (const chunk of control.prefix) this.framer.push(chunk);
        } catch (error) {
          if (!this._terminated) {
            if (error instanceof ProtocolViolationError) this.closeSessionFatal(error.message);
            else this.closeSessionInternalError(error instanceof Error ? error.message : String(error));
          }
          throw error;
        } finally {
          if (this.draft16ControlAcceptor === acceptor) this.draft16ControlAcceptor = null;
        }
      } else {
        const incomingReader = incoming.getReader();
        const { value: bidiStream, done } = await incomingReader.read();
        incomingReader.releaseLock();
        if (done || !bidiStream) throw new ProtocolViolationError('server connect: no control stream from client');
        this.setSendOrder(bidiStream.writable, 1024);
        this.controlWriter = bidiStream.writable.getWriter();
        reader = bidiStream.readable.getReader();
      }
      let replying = false;
      try {
        // Read until CLIENT_SETUP is processed, then reply with SERVER_SETUP.
        let clientSetupSeen = false;
        while (!clientSetupSeen) {
          let frames = this.framer.drain();
          if (frames.length === 0) {
            const { value, done: rDone } = await reader.read();
            if (rDone) throw new ProtocolViolationError('Control stream closed before CLIENT_SETUP');
            this.framer.push(value);
            frames = this.framer.drain();
          }
          for (const { message } of frames) {
            // Closed before the observer ran: not an observation-driven close.
            if (this._terminated) throw new Error('Connection closed during setup');
            this.containObserver('onQlogEvent', () => this.observedQlogEvent?.({ type: 'control_message_parsed',
              stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID, message: structuredClone(message) as ControlMessage }));
            if (this._terminated) throw new Error('Connection closed during setup observation');
            await this.executeActions(this.session.handleControlMessage(message));
            if (message.type === 'CLIENT_SETUP') clientSetupSeen = true;
          }
        }
        replying = true;
        await this.executeActions(this.session.completeSetup(cleanOptions));
      } catch (error) {
        if (this.session.draftVersion === 16) {
          this.containObserver('setup failure handler', () => {
            if (replying) this.closeSessionInternalError(`SERVER_SETUP failed: ${error instanceof Error ? error.message : String(error)}`);
            else this.closeSessionFatal(`CLIENT_SETUP failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          if (!this.localCloseIsGraceful) this.swallow(() => reader.cancel());
          try { reader.releaseLock(); } catch { /* already released */ }
        }
        throw error;
      }
    } else {
      // Open control stream (first client-initiated bidirectional stream).
      const bidiStream = await transport.createBidirectionalStream();
      this.setSendOrder(bidiStream.writable, 1024);
      this.controlWriter = bidiStream.writable.getWriter();
      reader = bidiStream.readable.getReader();
      await this.executeActions(this.session.initiateSetup(cleanOptions)); // CLIENT_SETUP
      // Read until SERVER_SETUP completes the handshake.
      while (this.session.state === SessionState.SETUP_PENDING) {
        const { value, done } = await reader.read();
        if (done) throw new ProtocolViolationError('Control stream closed before setup complete');
        this.framer.push(value);
        for (const { message } of this.framer.drain()) {
          // Closed before the observer ran: not an observation-driven close.
          if (this._terminated) throw new Error('Connection closed during setup');
          this.containObserver('onQlogEvent', () => this.observedQlogEvent?.({ type: 'control_message_parsed',
            stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID, message: structuredClone(message) as ControlMessage }));
          if (this._terminated) throw new Error('Connection closed during setup observation');
          await this.executeActions(this.session.handleControlMessage(message));
        }
      }
    }

    // §9.3: Setup must complete successfully before normal exchange.
    if (this.session.state !== SessionState.ESTABLISHED) {
      throw new Error(
        `Setup failed: session in state "${this.session.state}" (expected "established")`,
      );
    }

    // Start background loops
    this.runControlReadLoop(reader);
    if (this.session.draftVersion === 16) void this.runDraft16NamespaceLoop(transport);
    this.runIncomingStreamLoop(transport);
    this.runDatagramLoop(transport);
  }

  /**
   * Subscribe to a track. draft-14/16 send SUBSCRIBE on the control stream;
   * draft-18 opens a per-request bidi stream and the response correlates by it.
   * @returns The request ID for this subscription.
   */
  async subscribe(
    namespace: Uint8Array[],
    name: Uint8Array,
    options?: SubscribeOptions & RequestOwnershipOptions & TerminalDeliveryOptions,
  ): Promise<bigint> {
    // Terminal-delivery validation runs BEFORE any allocation or emission:
    // silently ignoring a dangling onDrained would hide bugs.
    if (options?.terminalDelivery !== undefined && options.terminalDelivery !== 'drain' && options.terminalDelivery !== 'discard') {
      throw new TypeError('terminalDelivery must be drain or discard when supplied');
    }
    if ((options?.onDrained || options?.terminalDeliveryStatuses !== undefined || options?.terminalDeliveryCompletion !== undefined)
        && options.terminalDelivery !== 'drain') {
      throw new Error("terminal delivery options require terminalDelivery: 'drain'");
    }
    if (options?.terminalDeliveryCompletion !== undefined && options.terminalDeliveryCompletion !== 'streams') {
      throw new TypeError('terminalDeliveryCompletion must be streams when supplied');
    }
    const statuses = options?.terminalDeliveryStatuses;
    if (statuses !== undefined && (!Array.isArray(statuses) || statuses.length > 32
        || statuses.some(code => typeof code !== 'bigint' || code < 0n))) {
      throw new TypeError('terminalDeliveryStatuses must be an array of at most 32 unsigned bigint codes');
    }
    const statusSet = statuses === undefined ? null : new Set(statuses);
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      name = Uint8Array.from(name);
      options = await this.authorize({ operation: 'SUBSCRIBE', namespace, trackName: name }, options);
    }
    const { sessionOptions, onRequestId } = splitOwnership(options);
    const { terminalDelivery, terminalDeliveryStatuses: _statuses, terminalDeliveryCompletion, onDrained, ...restSession } =
      (sessionOptions ?? {}) as SubscribeOptions & TerminalDeliveryOptions;
    const { requestId, actions } = this.session.subscribe(namespace, name, restSession as SubscribeOptions);
    this.pendingGenericSubscriptions.add(requestId);
    this.registerPendingSubscription(requestId);
    if (terminalDelivery !== 'discard') {
      this.drainConfigs.set(requestId, { onDrained: onDrained ?? null, statuses: statusSet, implicit: terminalDelivery === undefined,
        completion: terminalDelivery === undefined ? 'streams' : terminalDeliveryCompletion });
    }
    try {
      this.invokeOwnershipCallback(requestId, onRequestId);
      await this.emitRequestOrRollback(requestId, () => this.sendSubscribeActions(actions));
    } catch (err) {
      this.drainConfigs.delete(requestId);
      this.pendingGenericSubscriptions.delete(requestId);
      this.settlePendingAliasOwnership(requestId);
      throw err;
    }
    return requestId;
  }

  /** Validate raw terminal delivery before authorization or allocation. */
  private validateTerminalDeliveryOptions(options: TerminalDeliveryOptions | undefined): ReadonlySet<bigint> | null {
    if (options?.terminalDelivery !== undefined && options.terminalDelivery !== 'drain' && options.terminalDelivery !== 'discard') {
      throw new TypeError('terminalDelivery must be drain or discard when supplied');
    }
    if ((options?.onDrained || options?.terminalDeliveryStatuses !== undefined || options?.terminalDeliveryCompletion !== undefined)
        && options.terminalDelivery !== 'drain') {
      throw new Error("terminal delivery options require terminalDelivery: 'drain'");
    }
    if (options?.terminalDeliveryCompletion !== undefined && options.terminalDeliveryCompletion !== 'streams') {
      throw new TypeError('terminalDeliveryCompletion must be streams when supplied');
    }
    const statuses = options?.terminalDeliveryStatuses;
    if (statuses !== undefined && (!Array.isArray(statuses) || statuses.length > 32
        || statuses.some(code => typeof code !== 'bigint' || code < 0n))) {
      throw new TypeError('terminalDeliveryStatuses must be an array of at most 32 unsigned bigint codes');
    }
    return statuses === undefined ? null : new Set(statuses);
  }

  /** Run the pre-send ownership callback; a throw rolls back and propagates. */
  private invokeOwnershipCallback(
    requestId: bigint,
    onRequestId: ((requestId: bigint) => void) | undefined,
    stillOwnsRequest?: () => boolean,
  ): void {
    if (!onRequestId) return;
    try {
      onRequestId(requestId);
    } catch (err) {
      // Cancellation may have reclaimed the ID and installed a different request.
      if (stillOwnsRequest && !stillOwnsRequest()) throw err;
      // No bytes were sent — ordinary rollback, no provenance needed.
      if (!this.session.rollbackUnsentRequest(requestId) && !isRequestStreamDraft(this.session.draftVersion)) {
        this.closeSessionInternalError('Unsent request ID cannot be reclaimed after reentrant allocation');
      }
      throw err;
    }
  }

  /**
   * Emit a request's bytes; on failure roll back WITH retained cancellation
   * provenance (the failure is ambiguous — bytes may have reached the peer) and,
   * on draft-14/16, close the session: those drafts carry requests on the shared
   * control stream, and a broken control stream is unrecoverable, which is what
   * makes "the failed transport cannot deliver a response" true by construction.
   * (draft-18 requests ride their own stream; its open/write failures are
   * per-request and already rolled back inside openD18Request.)
   */
  private async emitRequestOrRollback(requestId: bigint, send: () => Promise<void>): Promise<void> {
    try {
      await send();
    } catch (err) {
      this.session.rollbackRequest(requestId, { retainCancellationProvenance: true });
      if (!isRequestStreamDraft(this.session.draftVersion)) {
        this.closeSessionFatal(
          `control-stream write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    }
  }

  /**
   * Emit a draft-14/16 PUBLISH as a two-phase transaction. Encoding happens
   * before the control writer is touched, so a local encode failure can roll
   * back without closing an otherwise healthy session. Once write() begins the
   * outcome is ambiguous; retain cancellation provenance and fail closed because
   * those drafts share one mandatory control stream.
   */
  private async emitLegacyPublishOrRollback(
    requestId: bigint,
    trackAlias: bigint,
    actions: SessionOutboundAction[],
  ): Promise<void> {
    let bytes: Uint8Array;
    try {
      const send = actions.length === 1 && actions[0]?.type === 'send_control'
        ? actions[0] as SendControlAction
        : undefined;
      if (!send || send.message.type !== 'PUBLISH') {
        throw new Error('PUBLISH produced an unexpected outbound action');
      }
      bytes = this.codec.encode(send.message);
      this.observedQlogEvent?.({
        type: 'control_message_created',
        stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
        length: bytes.byteLength,
        message: send.message,
      });
    } catch (err) {
      this.removePublisherAliasRequest(trackAlias, requestId);
      if (!this.session.rollbackUnsentPublish(requestId)) {
        this.closeSessionFatal(
          `could not preserve the request sequence after PUBLISH ${requestId} failed before emission`,
        );
      }
      throw err instanceof Error ? err : new Error(String(err));
    }

    try {
      await this.controlWriter!.write(bytes);
    } catch (err) {
      this.removePublisherAliasRequest(trackAlias, requestId);
      this.session.rollbackRequest(requestId, { retainCancellationProvenance: true });
      this.closeSessionFatal(
        `control-stream write failed while publishing request ${requestId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Send the outbound SUBSCRIBE produced by `session.subscribe()`. draft-18 opens
   * the SUBSCRIBE's own bidi request stream (response correlates by it); draft-14/16
   * write it on the shared control stream. Split out so {@link subscribeTrack} can
   * register its response resolver BEFORE any bytes go out — a zero-latency peer
   * may answer (e.g. a §3.2 reserved-namespace REQUEST_ERROR) synchronously.
   */
  private async sendSubscribeActions(actions: SessionOutboundAction[]): Promise<void> {
    if (isRequestStreamDraft(this.session.draftVersion)) {
      const subscribeMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
      const requestId = (subscribeMsg as { requestId: bigint }).requestId;
      // The delivery IS the topology's wire-order barrier: the read loop awaits
      // it before touching the next frame, so a PUBLISH_DONE coalesced behind
      // the SUBSCRIBE_OK can never reach a still-PENDING subscription.
      await this.openD18Request(requestId, subscribeMsg);
      return;
    }
    await this.executeActions(actions);
  }

  /**
   * Open a draft-18 per-request bidi stream for `message`, write it, and attach the
   * response handler. On stream-open (or write) FAILURE, roll back the Session's
   * request state (§11.4.1) plus any adapter-side state (`onRollback`), then
   * re-throw. Without this a failed open leaves a phantom request that the peer
   * never learned of — one that could still authorize outbound data (e.g. a fetch's
   * group-order entry) or leave a caller's promise/subscription pending. The single
   * transaction boundary for every d18 request opener.
   */
  private async openD18Request(
    requestId: bigint,
    message: ControlMessage,
    onRollback?: () => void,
  ): Promise<void> {
    try {
      const stream = await this.uniPair!.openRequest(
        this.transport!, message,
        (m) => this.deliverRequestResponse(m, requestId),
      );
      this.routeRequestResponse(stream); // always attach a handler (no unhandled rejection)
    } catch (err) {
      onRollback?.();
      await this.executeActions(this.session.handleOutboundRequestClosed(requestId));
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Initiate an outbound PUBLISH: push a track to the peer. Draft 14/16 write the
   * request on the control stream; draft 18 opens a bidi request stream and keeps
   * it open for the response and PUBLISH_DONE. Object data is sent through
   * openSubgroup / sendObject / sendDatagram keyed by `trackAlias`.
   *
   * @param namespace Track namespace tuple
   * @param name Track name bytes
   * @param trackAlias Track Alias to advertise (full uint64-capable bigint)
   * @param options Optional PUBLISH parameters
   * @returns The request ID for this publish
   * @see draft-ietf-moq-transport-14 §9.13
   * @see draft-ietf-moq-transport-16 §9.13
   * @see draft-ietf-moq-transport-18 §10.10
   */
  async publish(
    namespace: Uint8Array[],
    name: Uint8Array,
    trackAlias: bigint,
    options?: AuthorizationOptions & {
      parameters?: Parameters;
      trackProperties?: TrackProperties;
      /** draft-22: inherit delivery settings from this accepted SUBSCRIBE_TRACKS. */
      subscribeTracksRequestId?: bigint;
    },
  ): Promise<bigint> {
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      name = Uint8Array.from(name);
      options = await this.authorize({ operation: 'PUBLISH', namespace, trackName: name }, options);
    }
    const { requestId, actions } = this.session.publish(namespace, name, trackAlias, options);
    // Associate the advertised alias with this publish for §10.11 Stream Count
    // accounting and terminal enforcement on the data-plane APIs.
    this.addPublisherAliasRequest(trackAlias, requestId);
    this.rememberPublisherSubgroupTimeout(requestId, actions);
    if (isRequestStreamDraft(this.session.draftVersion)) {
      const publishMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
      // Roll back the publisher-alias authority too (so openSubgroup can't publish
      // on an alias the peer never learned) if the request-stream open fails.
      await this.openD18Request(requestId, publishMsg, () => this.removePublisherAliasRequest(trackAlias, requestId));
      return requestId;
    }
    await this.emitLegacyPublishOrRollback(requestId, trackAlias, actions);
    return requestId;
  }

  /**
   * Attach a background handler to a draft-18 request stream's response, routing
   * it through the adapter's normal pipeline (qlog → raw subscription resolution
   * → onMessage → session). Always attached, even for plain subscribe(), so a
   * REQUEST_ERROR / malformed response / stream reset never becomes an unhandled
   * rejection.
   */
  private routeRequestResponse(stream: RequestStream): void {
    // Single guarded background handler: a response rejection, a delivery error,
    // or an executeActions rejection are ALL funneled through one catch, so
    // nothing escapes as an unhandled promise rejection.
    void this.consumeRequestStream(stream);
  }

  private async consumeRequestStream(stream: RequestStream): Promise<void> {
    try {
      // Delivery already ran INSIDE the topology's read loop (the wire-order
      // barrier registered at openRequest/sendUpdate) — here we only await the
      // settled result so failures are funneled through one catch.
      await stream.response;
    } catch (err) {
      // A LOCAL cancellation (fetchCancel) tears down the stream on purpose — it
      // is not a failure, so do not reject the caller or fire onError.
      if (err instanceof RequestCancelledError) return;
      // §10.4: a GOAWAY on this request stream is a per-request MIGRATION signal,
      // already handled by the topology's onRequestGoaway callback (which fires for
      // pending AND established requests). The pending first-response waiter is
      // rejected with this typed error only to unblock THIS consumer — do not
      // double-handle it here (no onError, no second settle).
      if (err instanceof RequestGoawayError) return;
      const error = err instanceof Error ? err : new Error(String(err));
      // Reject a still-pending subscribeTrack for this request (no-op if already
      // resolved), then surface the error.
      const raw = this.rawSubscriptions.get(stream.requestId);
      this.cancelPendingAliasReplaysForRequest(stream.requestId);
      if (raw?.reject) {
        raw.reject(error);
        raw.resolve = null;
        raw.reject = null;
        this.removeRawSubscription(raw);
      }
      this.pendingGenericSubscriptions.delete(stream.requestId);
      this.settlePendingAliasOwnership(stream.requestId);
      // De-duped: the topology's onStreamError path carries the same Error.
      this.reportStreamError(error, 'control', stream.requestId);
    }
  }

  /**
   * Handle a GOAWAY received on an OUTBOUND request stream (§10.4). The peer asks
   * us to migrate THIS one request; the draft says the receiver SHOULD re-issue it
   * and close the old stream. We parse and surface it as a well-formed per-request
   * signal, but do NOT auto-reissue (no timers/reconnect/session-migration machinery
   * — that remains application policy), and we do NOT close the session.
   *
   * Invoked via the topology's `onRequestGoaway` callback for BOTH a still-pending
   * request (first response not yet delivered) AND an already-established one (FIFO
   * queue empty) — so onMessage fires in either case. What we do:
   *   - pending subscribeTrack(): reject it with a controlled, non-fatal
   *     MoqtConnectionError (the caller decides whether to re-issue);
   *   - established subscribe: nothing to reject (resolve/reject already nulled);
   *   - always: surface the GOAWAY via onMessage, consistent with control-stream GOAWAY.
   * The old request stream is being torn down by the topology; per-request
   * session/alias/fetch cleanup runs through onRequestClosed → handleOutboundRequestClosed.
   */
  private handleRequestStreamGoaway(err: RequestGoawayError): void {
    const goaway = err.goaway as Goaway;
    // Snapshot the notice before any observer sees the message, then record it
    // raw. WebTransport does not expose QUIC stream IDs to JavaScript, so the
    // record carries the same synthetic control-stream identity the adapter
    // already uses for request-stream control messages.
    const notice = requestGoawayNotice(err.requestId, goaway);
    this.qlogGoaway(goaway);
    // Validate BEFORE any application callback. A failure must CLOSE the session
    // rather than throw: the topology marks the stream cancelled before invoking
    // this hook and its catch suppresses every exception, so a thrown violation
    // would be silently absorbed as a local cancellation.
    const violation = this.requestGoawayViolation(goaway);
    if (violation) {
      // Draft 23 §9.2: a server cannot be redirected by GOAWAY.
      this.handleControlStreamViolation(violation, isDraft23(this.session.draftVersion)
        && this.session.role === EndpointRole.SERVER && goaway.newSessionUri !== ''
        ? Number(SessionError.ROLE_VIOLATION) : undefined);
      return;
    }
    // Per-request settlement. This is NOT a subscription-state change: §10.4 and
    // §9.2 both state a GOAWAY does not impact subscription state, so only the
    // addressed request's own pending machinery is settled here.
    const raw = this.rawSubscriptions.get(err.requestId);
    this.cancelPendingAliasReplaysForRequest(err.requestId);
    if (raw?.reject) {
      raw.reject(new MoqtConnectionError(
        `Request ${err.requestId} received GOAWAY on its request stream; re-issue is application policy (automatic reissue not implemented)`,
        { errorSource: 'control', isFatal: false },
      ));
      raw.resolve = null;
      raw.reject = null;
      this.removeRawSubscription(raw);
    }
    this.pendingGenericSubscriptions.delete(err.requestId);
    this.settlePendingAliasOwnership(err.requestId);
    // Surface the GOAWAY to the application (same channel as control-stream
    // GOAWAY), then the scoped notice.
    this.containObserver('onMessage', () => this.onMessage?.(err.goaway as ControlMessage));
    this.deliverGoawayNotice(notice);
  }

  /**
   * Role and wire-shape rules that apply to a GOAWAY on a REQUEST stream.
   * Returns a violation reason, or undefined when the message is acceptable.
   *
   * The session's own GOAWAY validation is deliberately not used: it transitions
   * the session to DRAINING, which a per-request migration must never do.
   *
   * @see draft-ietf-moq-transport-18 §10.4
   * @see draft-ietf-moq-transport-22 §9.2
   */
  private requestGoawayViolation(goaway: Goaway): string | undefined {
    // "If a server receives a GOAWAY with a non-zero New Session URI Length it
    // MUST close the session with a PROTOCOL_VIOLATION." Not limited to the
    // control stream: a client cannot direct a server's connections anywhere.
    if (this.session.role === EndpointRole.SERVER && goaway.newSessionUri !== '') {
      return 'Server received a request-stream GOAWAY with a non-empty New Session URI';
    }
    // "Request ID: Present only when sent on the control stream." draft-22
    // removed the field outright, so it is never valid here on either draft.
    if (goaway.requestId !== undefined) {
      return 'Request-stream GOAWAY carries a control-stream-only Request ID';
    }
    return undefined;
  }

  /** Read a control message's Track Properties (canonical `trackProperties`, or
   *  the deprecated `trackExtensions` alias). */
  private trackPropsOf(message: DecodedControlMessage): TrackProperties {
    const m = message as { trackProperties?: TrackProperties; trackExtensions?: TrackProperties };
    return m.trackProperties ?? m.trackExtensions ?? new Map();
  }

  /** Read a varint Track Property value (ms), or undefined if absent/non-numeric. */
  private trackPropMs(props: TrackProperties, type: bigint): number | undefined {
    const v = props.get(type)?.[0];
    return typeof v === 'bigint' ? Number(v) : undefined;
  }

  /** §8 per-type rule: both non-zero → the SMALLER; one zero → the other; both zero → 0. */
  private static minNonzeroMs(a: number, b: number): number {
    return a > 0 && b > 0 ? Math.min(a, b) : Math.max(a, b);
  }

  /**
   * Combine the §8 delivery timeouts (ms) into the effective value the terminal-alias
   * guard must outlive. Each of OBJECT_DELIVERY_TIMEOUT (0x02) and
   * SUBGROUP_DELIVERY_TIMEOUT (0x06) is carried by the PUBLISHER as a Track Property
   * AND by the SUBSCRIBER as a Message Parameter; the effective value per type is the
   * smaller non-zero of the two, and the guard must cover the LARGER of the two
   * effective timeouts (a late Object may arrive within either window).
   */
  private combineDeliveryTimeoutMs(pubObj: number, pubSub: number, subObj: number, subSub: number): number {
    return Math.max(
      MoqtConnection.minNonzeroMs(pubObj, subObj),
      MoqtConnection.minNonzeroMs(pubSub, subSub),
    );
  }

  /** d18 §8, d22/d23 §5.2: retain the publisher property in the emitted response/PUBLISH. */
  private rememberPublisherSubgroupTimeout(requestId: bigint, actions: SessionOutboundAction[]): void {
    if (!isRequestStreamDraft(this.session.draftVersion)) return;
    const sub = this.publisherSubscriptionForRequest(requestId);
    const action = actions.find(a => a.type === 'send_control'
      && (a.message.type === 'SUBSCRIBE_OK' || a.message.type === 'PUBLISH'));
    if (sub && action?.type === 'send_control') {
      this.publisherSubgroupTimeouts.set(sub, this.trackPropMs(this.trackPropsOf(action.message), 0x06n) ?? 0);
    }
  }

  /** Read a varint delivery-timeout Message Parameter (ms) from a Parameters map. */
  private paramTimeoutMs(params: Parameters | undefined, type: bigint): number {
    const v = params?.get(type)?.[0];
    return typeof v === 'bigint' ? Number(v) : 0;
  }

  /**
   * Effective §8 delivery timeout for a SUBSCRIBE-initiated subscription: the peer's
   * Track Properties (in the SUBSCRIBE_OK `okMsg`) combined with OUR requested
   * Message Parameters: the object timeout (DELIVERY_TIMEOUT / OBJECT_DELIVERY_TIMEOUT,
   * 0x02) and, from draft 18, the subgroup timeout (SUBGROUP_DELIVERY_TIMEOUT, 0x06).
   * An absent value is 0.
   */
  private effectiveDeliveryTimeoutMs(subObjectMs: number | undefined, okMsg: DecodedControlMessage, subSubgroupMs?: number): number {
    const props = this.trackPropsOf(okMsg);
    return this.combineDeliveryTimeoutMs(
      this.trackPropMs(props, 0x02n) ?? 0, this.trackPropMs(props, 0x06n) ?? 0,
      subObjectMs ?? 0, subSubgroupMs ?? 0,
    );
  }

  /**
   * §8: re-derive `alias`'s effective terminal-guard timeout from the subscription's
   * CURRENTLY-COMMITTED delivery timeouts (a REQUEST_UPDATE commits them on REQUEST_OK,
   * not at send) combined with the retained publisher Track-Property values. Called
   * just before the guard is armed at teardown, so it reflects any accepted update.
   * No-op if the alias's subscription is gone (the last cached value then stands).
   */
  private refreshAliasDeliveryTimeout(alias: bigint): void {
    const reqId = this.rawAliasMaps.get(alias)?.requestId
      ?? this.publishAliasMaps.get(alias)?.[0]?.requestId;
    if (reqId === undefined || reqId === null) return;
    const sub = this.session.getSubscription(reqId) ?? this.session.getIncomingSubscription(reqId);
    if (!sub) return;
    const pub = this.aliasPublisherTimeout.get(alias) ?? { obj: 0, sub: 0 };
    const eff = this.combineDeliveryTimeoutMs(
      pub.obj, pub.sub, sub.requestedDeliveryTimeoutMs ?? 0, sub.requestedSubgroupDeliveryTimeoutMs ?? 0,
    );
    if (eff > 0) this.aliasDeliveryTimeoutMs.set(alias, eff);
    else this.aliasDeliveryTimeoutMs.delete(alias);
  }

  /**
   * Classify a Track Properties block that this endpoint MUST NOT process/forward:
   * an unsupported Mandatory Track Property (§2.5.1) or a data-Object-only Property
   * (§2.5). Returns the REQUEST_ERROR code + reason, or null if acceptable.
   */
  private trackPropertyFault(message: DecodedControlMessage): { code: Varint; reason: string } | null {
    const props = this.trackPropsOf(message);
    if (hasUnsupportedMandatoryTrackProperty(props, this.session.draftVersion)) {
      return { code: RequestError18.UNSUPPORTED_EXTENSION, reason: 'an unsupported Mandatory Track Property (§2.5.1)' };
    }
    const reason = supportedPropertyFault(props, 'track', this.session.draftVersion);
    if (reason) return { code: RequestError18.MALFORMED_TRACK, reason };
    return null;
  }

  private objectPropertyFault(properties: Uint8Array | undefined): string | null {
    if (!isRequestStreamDraft(this.session.draftVersion) || !properties?.length) return null;
    const { entries } = decodePropertyBlock(properties, 0, { profile: 'd18-delta-vi64' });
    const props = new Map<bigint, unknown[]>();
    for (const { id, value } of entries) {
      const values = props.get(id) ?? [];
      values.push(value);
      props.set(id, values);
    }
    return supportedPropertyFault(props, 'object', this.session.draftVersion);
  }

  private assertLocalObjectProperties(properties: Uint8Array | undefined): void {
    const fault = this.objectPropertyFault(properties);
    if (fault) throw new MoqtConnectionError(fault, { errorSource: 'data', isFatal: false });
  }

  private async cancelMalformedObjectOwners(reason: string, alias?: bigint, fetchId?: bigint): Promise<void> {
    const requestId = fetchId ?? (alias === undefined ? undefined : this.session.getSubscriberRequestsForAlias(alias)[0]?.requestId);
    if (requestId !== undefined) await this.executeActions(this.session.handleMalformedTrack(requestId));
    this.onError?.(new MoqtConnectionError(`Malformed track: ${reason}`, { errorSource: 'data', isFatal: false }));
  }

  /**
   * Current Forward State of one of our outbound PUBLISHes: `true` when the
   * subscriber wants Objects, `false` when it set Forward State 0, `undefined`
   * when `requestId` is not a live outbound PUBLISH.
   */
  getPublishForwardState(requestId: bigint): boolean | undefined {
    const pub = this.session.getOutgoingPublish(requestId);
    return pub === undefined ? undefined : pub.forwardState === ForwardState.ACTIVE;
  }

  /**
   * Current Forward State of an inbound SUBSCRIBE: `true` when the subscriber
   * wants Objects, `false` when it set Forward State 0, `undefined` when
   * `requestId` is not a live inbound SUBSCRIBE. Readable from `onSubscribe` on,
   * before the SUBSCRIBE is accepted.
   */
  getSubscribeForwardState(requestId: bigint): boolean | undefined {
    const sub = this.session.getIncomingSubscription(requestId);
    // An inbound PUBLISH is tracked here too, but there we are the subscriber.
    return sub === undefined || sub.isPublishInitiated || sub.isTerminated
      ? undefined : sub.forwardState === ForwardState.ACTIVE;
  }

  /**
   * The outbound PUBLISH or inbound SUBSCRIBE whose Forward State `message` may
   * change, with its state now, or undefined. A PUBLISH_OK / REQUEST_OK names a
   * PUBLISH by requestId; a REQUEST_UPDATE names either by existingRequestId
   * (already stamped by the request stream from draft-18 on).
   */
  private forwardTarget(message: {
    type: string;
    requestId?: bigint;
    existingRequestId?: bigint;
  }): ForwardTarget | undefined {
    const update = message.type === 'REQUEST_UPDATE';
    const requestId = update ? message.existingRequestId
      : (message.type === 'PUBLISH_OK' || message.type === 'REQUEST_OK') ? message.requestId : undefined;
    if (requestId === undefined) return undefined;
    const publish = this.getPublishForwardState(requestId);
    if (publish !== undefined) return { kind: 'publish', requestId, before: publish };
    const subscribe = update ? this.getSubscribeForwardState(requestId) : undefined;
    return subscribe === undefined ? undefined : { kind: 'subscribe', requestId, before: subscribe };
  }

  /** Return the new Forward State when it moved from the target's earlier one. */
  private changedForwardState(target: ForwardTarget | undefined): boolean | undefined {
    if (target === undefined) return;
    const after = target.kind === 'publish' ? this.getPublishForwardState(target.requestId)
      : this.getSubscribeForwardState(target.requestId);
    return after !== undefined && after !== target.before ? after : undefined;
  }

  /** Deliver a Forward-State transition without letting observers poison I/O. */
  private notifyForwardChange(target: Pick<ForwardTarget, 'kind' | 'requestId'>, forward: boolean): void {
    // The connection may have closed while a resume's acknowledgement was written.
    if (this._terminated || this.session.state === SessionState.CLOSED) return;
    const name = target.kind === 'publish' ? 'onPublishForwardStateChange' : 'onSubscribeForwardStateChange';
    // A resume still waiting for its acknowledgement was never reported, so a
    // pause that overtakes it leaves the observer's last value correct.
    if (target.kind === 'subscribe' && !forward && this.deferredForwardResumes.delete(target.requestId)) return;
    // The subscription may have ended while a resume's acknowledgement was written.
    if (target.kind === 'subscribe' && this.getSubscribeForwardState(target.requestId) !== forward) return;
    const observer = this[name];
    if (!observer) return;
    try {
      const result = observer(target.requestId, forward);
      if (result) void Promise.resolve(result).catch((err) => { this.reportCallbackError(name, err); });
    } catch (err) {
      this.reportCallbackError(name, err);
    }
  }

  private async deliverRequestResponse(received: DecodedControlMessage, requestId: bigint): Promise<void> {
    // draft-23 §9.3: a FETCH is answered with REQUEST_OK. Hand the rest of the
    // stack (and the application) the FETCH_OK it stands for.
    const message: DecodedControlMessage = received.type === 'REQUEST_OK'
      ? this.session.fetchOkFromRequestOk(requestId, { ...received, requestId } as RequestOk) ?? received
      : received;
    // Stamp the stream-derived Request ID (codec leaves it absent on responses).
    const stamped = { ...message, requestId } as ControlMessage;
    // qlog is the RAW observation channel — emit BEFORE any semantic handling
    // (track-property fault, session reject, guarded-alias refuse, crossed-response
    // drop) so every parsed response is observed even when it is not surfaced to
    // the application via onMessage.
    this.observedQlogEvent?.({
      type: 'control_message_parsed',
      stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
      message: stamped,
    });

    // §2.4.2 / §2.5.1: a SUBSCRIBE_OK / FETCH_OK whose Track Properties carry an
    // unsupported Mandatory Track Property or a data-Object-only Property MUST NOT
    // be processed. Unsupported mandatory Track properties refuse only this
    // request; malformed Track semantics cancel its corresponding exact-Track
    // owners. Neither case closes the session.
    if (message.type === 'SUBSCRIBE_OK' || message.type === 'FETCH_OK'
        || message.type === 'REQUEST_OK' && this.session.getPendingTrackStatus(requestId) !== undefined) {
      const fault = this.trackPropertyFault(message);
      if (fault) {
        const alias = message.type === 'SUBSCRIBE_OK'
          ? BigInt((message as { trackAlias: bigint }).trackAlias)
          : undefined;
        await this.failRejectedTrack(message.type, requestId, fault.reason, alias, fault.code === RequestError18.MALFORMED_TRACK);
        return;
      }
    }

    // SUBSCRIBE_OK binds a Track Alias and resolves the public subscribeTrack()
    // promise. Ordered handling (§10.8 / §11.1): the SESSION validates FIRST
    // (unknown request / true simultaneous duplicate alias → session close),
    // THEN alias-reuse safety is checked and a guarded reuse is refused via the
    // draft-specific cancel — nothing is bound or resolved until both pass. See
    // handleSubscribeOkOrdered.
    if (message.type === 'SUBSCRIBE_OK') {
      await this.handleSubscribeOkOrdered(message, requestId);
      return;
    }

    if (message.type === 'FETCH_OK') {
      await this.handleFetchOkOrdered({ ...message, requestId } as FetchOk);
      return;
    }

    // §5.1: a response (e.g. REQUEST_ERROR) crossing a cancellation is consumed by
    // the session as a superseded-request reclaim — suppress it from the application
    // onMessage for consistency with the crossed-SUBSCRIBE_OK path (qlog above stays raw).
    const receiverErrorActions = message.type === 'REQUEST_ERROR' && this.fetchReceivers?.has(requestId)
      ? this.session.handleControlMessage(message, { requestId }) : undefined;
    const suppress = this.handleRawSubControlMessage(stamped)
      || this.session.isCancelledRequest(requestId);
    if (!suppress) this.onMessage?.(stamped);
    const fwdTarget = this.forwardTarget(stamped as { type: string; requestId?: bigint });
    const refreshOrder = this.priorityChange(requestId);
    const actions = receiverErrorActions ?? this.session.handleControlMessage(message, { requestId });
    refreshOrder();
    this.settleUpdateResponse(stamped);
    this.settleFillHeaders();
    await this.executeActions(actions);
    const fwdAfter = this.changedForwardState(fwdTarget);
    if (fwdTarget !== undefined && fwdAfter !== undefined) {
      this.notifyForwardChange(fwdTarget, fwdAfter);
    }
  }

  private async handleFetchOkOrdered(message: FetchOk): Promise<void> {
    // d14/16 §9.17, d18 §10.13, d22 §9.12: validate before application
    // cancellation can turn an invalid range into a tolerated crossed response.
    const crossed = this.session.isCancelledRequest(message.requestId);
    const actions = this.session.handleControlMessage(message);
    const close = actions.find((action) => action.type === 'close_connection');
    if (close || actions.some((action) => action.type === 'cancel_request')) {
      await this.executeActions(actions);
      if (close) this.notifyClose(close, 'FETCH_OK rejected');
      return;
    }
    const receiver = this.fetchReceivers?.get(message.requestId);
    if (receiver?.exclusive && !crossed) {
      if (receiver.closed) this.fetchReceivers!.delete(message.requestId);
      receiver.respond(message);
    }
    const suppress = receiver?.exclusive || this.handleRawSubControlMessage(message) || crossed;
    if (!suppress) this.onMessage?.(message);
    this.settleFillHeaders();
    await this.executeActions(actions);
    await this.closeCompletedFetchRequest(message.requestId);
  }

  /**
   * §10.13: once BOTH the FETCH_OK and the data stream are done (the Session has
   * reclaimed the outgoing fetch), FIN the fetcher's request bidi stream so its
   * topology context is reclaimed. No-op if the fetch is still in flight (one side
   * outstanding) or the stream is already gone.
   */
  private async closeCompletedFetchRequest(requestId: bigint): Promise<void> {
    if (this.session.getFetch(requestId) !== undefined) return;
    if (!this.uniPair?.hasRequestStream(requestId)) return;
    await this.uniPair.finishRequest(requestId);
  }

  /**
   * Ordered SUBSCRIBE_OK handling shared by the draft-18 request-stream path and
   * the draft-14/16 control loop, so BOTH enforce the same rules (§10.8 / §11.1):
   *   (1) SESSION validation FIRST — unknown request ID and a TRUE simultaneous
   *       duplicate alias get their session-level close here (through the terminal
   *       coordinator); nothing is bound or resolved on rejection;
   *   (2) alias-reuse policy — if a prior generation's guard is still live,
   *       refuse binding and cancel via the DRAFT-SPECIFIC mechanism (draft-14/16
   *       UNSUBSCRIBE, draft-18 request-stream reset), never binding routing;
   *   (3) only on acceptance: clear a complete guard, bind routing, resolve.
   */
  private async handleSubscribeOkOrdered(message: DecodedControlMessage, requestId: bigint): Promise<void> {
    // (1) Validate in the session first.
    const actions = this.session.handleControlMessage(message, { requestId });
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      // The session rejected it (e.g. DUPLICATE_TRACK_ALIAS, unknown request) —
      // do NOT bind or resolve. The terminal coordinator rejects the pending
      // subscribeTrack().
      await this.executeActions(actions);
      this.notifyClose(closeAction, 'SUBSCRIBE_OK rejected');
      return;
    }
    // §5.1: a SUBSCRIBE_OK crossing a cancellation is IGNORED by the session (the
    // local subscription was already superseded/removed). It is not a live
    // response — drop it BEFORE alias-reuse checks, guard clearing, binding, and
    // application (onMessage) delivery. (qlog already observed it raw at the caller;
    // qlog is the raw channel, onMessage is application-level.) Incidental actions
    // still run.
    if (this.session.getSubscription(requestId) === undefined) {
      this.pendingGenericSubscriptions.delete(requestId);
      this.settlePendingAliasOwnership(requestId);
      await this.executeActions(actions);
      return;
    }
    // (2) The session accepted + registered the alias. If a prior terminal guard
    // is still live, reusing the alias risks misdelivering an old stream to this
    // new track — refuse (per-track, non-fatal) via the draft-specific cancel.
    const alias = BigInt((message as { trackAlias: bigint }).trackAlias);
    if (!this.aliasReuseSafe(alias, requestId)) {
      await this.refuseAliasReuse(requestId, alias,
        `track alias ${alias} is still guarded by a terminating prior subscription (§11.1) — reuse refused`);
      return;
    }
    // (3) Accepted — bind routing, resolve, surface, and run replenish actions.
    const stampedOk = { ...message, requestId } as ControlMessage;
    // The old generation's complete guard (if any) is safe to clear now.
    if (this.terminatedAliases.get(alias)?.strict === false) {
      this.markRebound(alias, this.session.getSubscription(requestId)!);
    }
    this.clearTerminatedAlias(alias, true);
    const suppress = this.handleRawSubControlMessage(stampedOk);
    if (!suppress) {
      this.pendingGenericSubscriptions.delete(requestId);
      const replay = this.settlePendingAliasOwnership(requestId, alias);
      this.beginPendingAliasReplay(alias, requestId, null, replay);
      this.onMessage?.(stampedOk);
    }
    this.settleFillHeaders();
    await this.executeActions(actions);
  }

  /**
   * Refuse a guarded alias reuse for a just-established subscription: reject its
   * pending subscribeTrack() promise, terminate the session subscription (which
   * unregisters the alias), and cancel through the DRAFT-SPECIFIC mechanism —
   * draft-14/16 emit UNSUBSCRIBE, draft-18 resets the request stream. Never binds
   * adapter routing. Per-track failure, NOT a session close. `uniPair` is only
   * touched on draft-18 (it does not exist on draft-14/16).
   */
  private async refuseAliasReuse(requestId: bigint, alias: bigint, reason: string): Promise<void> {
    this.poisonConflictingAlias(alias, requestId);
    const err = new MoqtConnectionError(reason, { errorSource: 'control', isFatal: false });
    const raw = this.rawSubscriptions.get(requestId);
    if (raw) {
      this.removeRawSubscription(raw);
      raw.reject?.(err);
      raw.resolve = null;
      raw.reject = null;
    }
    this.pendingGenericSubscriptions.delete(requestId);
    this.settlePendingAliasOwnership(requestId, alias);
    // A refused/failed subscription can never PUBLISH_DONE — reclaim its
    // drain opt-in so the config map cannot leak.
    this.drainConfigs.delete(requestId);
    // session.unsubscribe: draft-14/16 → UNSUBSCRIBE control action + alias
    // unregister; draft-18 → no control action + alias unregister.
    await this.executeActions(this.session.unsubscribe(requestId));
    if (isRequestStreamDraft(this.session.draftVersion)) await this.uniPair!.cancelRequest(requestId);
    this.onError?.(err);
  }

  /**
   * Whether Track Alias `alias` is safe to (re)bind to a new subscription.
   * Unsafe while a prior terminal guard is still live and could route a late old
   * stream to the new track (§11.1): an incomplete or unknown-count STRICT
   * tombstone, or an ordinary guard without matching full-track identity. Safe when there
   * is no guard, a complete strict guard, or a proven ordinary same-track retry.
   */
  private aliasReuseSafe(alias: bigint, requestId?: bigint): boolean {
    if (this.drainingAliases.has(alias)) return false; // drain window in progress
    const live = this.session.getSubscriberRequestsForAlias(alias);
    for (const { sub } of this.terminalSubscribers.values()) {
      if (sub.trackAlias === alias && !live.some((owner) => owner.trackKey === sub.trackKey)) return false;
    }
    const t = this.terminatedAliases.get(alias);
    if (!t) return true;
    if (t.strict) return t.remaining === 0n;
    const successor = requestId === undefined ? undefined
      : this.session.getSubscription(requestId) ?? this.session.getIncomingSubscription(requestId);
    return t.trackKey !== null && successor?.trackKey === t.trackKey;
  }

  /** A refused, proven different track can already have put data on the alias. */
  private poisonConflictingAlias(alias: bigint, requestId: bigint): void {
    const guard = this.terminatedAliases.get(alias);
    const successor = this.session.getSubscription(requestId) ?? this.session.getIncomingSubscription(requestId);
    if (guard && !guard.strict && guard.trackKey !== null
        && successor?.trackKey !== undefined && successor.trackKey !== guard.trackKey) {
      guard.trackKey = null;
    }
  }

  /**
   * Reject a SUBSCRIBE_OK / FETCH_OK whose Track Properties this endpoint must not
   * process (malformed track §2.4.2 or unsupported Mandatory Track Property
   * §2.5.1). The track is cancelled — NOT the session: fail the pending
   * subscribeTrack (if any), terminate local request state, and RESET the request's
   * own bidi stream (§3.3.2). Surfaced via onError as a per-track failure.
   */
  private async failRejectedTrack(
    type: 'SUBSCRIBE_OK' | 'FETCH_OK' | 'REQUEST_OK',
    requestId: bigint,
    reason: string,
    alias?: bigint,
    malformed = true,
  ): Promise<void> {
    const err = new MoqtConnectionError(
      `Track rejected: ${type} carried ${reason} — request reset`,
      { errorSource: 'control', isFatal: false },
    );
    // Reject a still-pending subscribeTrack for this request (no-op otherwise).
    const raw = this.rawSubscriptions.get(requestId);
    if (raw?.reject) {
      raw.reject(err);
      raw.resolve = null;
      raw.reject = null;
      this.removeRawSubscription(raw);
    }
    this.pendingGenericSubscriptions.delete(requestId);
    this.settlePendingAliasOwnership(requestId, alias);
    const cancelled = malformed ? this.executeActions(this.session.handleMalformedTrack(requestId)) : undefined;
    if (!malformed) this.session.rollbackRequest(requestId, { retainCancellationProvenance: true });
    const receiver = this.fetchReceivers?.get(requestId);
    if (!malformed && receiver?.exclusive) {
      const stopped = this.fenceFetchCancellation(requestId, receiver.closed);
      receiver.respond(err);
      this.finishFetchReceiver(receiver, 'error');
      await this.cancelFetchTransport(requestId, stopped);
      return;
    }
    this.onError?.(err);
    if (cancelled) await cancelled;
    await this.uniPair!.cancelRequest(requestId); // request-local refusal or semantic cancellation
  }

  /**
   * Reject and clear all pending raw subscription state on a terminal control
   * failure or session close. Without this a draft-14/16 `subscribeTrack()` whose
   * response never arrived (the shared control stream closed mid-response) would
   * hang forever. A still-pending entry is rejected with a fatal control error;
   * settled entries (no `reject` callback) are skipped, so this is idempotent.
   * Alias routing is dropped too — the session is gone, nothing more can deliver.
   */
  private failPendingRawSubscriptions(reason: string): void {
    for (const raw of this.rawSubscriptions.values()) {
      if (raw.reject) {
        raw.reject(new MoqtConnectionError(reason, { errorSource: 'control', isFatal: true }));
        raw.resolve = null;
        raw.reject = null;
      }
    }
    this.rawSubscriptions.clear();
    this.rawAliasMaps.clear();
    this.sharedAliasSubs.clear();
    this.pendingGenericSubscriptions.clear();
    this.pendingSubscriptionGenerations.clear();
    this.clearAllPendingAliases();
  }

  /**
   * Handle a peer REQUEST_UPDATE on an open OUTBOUND PUBLISH request stream
   * (§10.9). Same stamped-pipeline pattern as an inbound PUBLISH: the wire Request
   * ID is the update's OWN id; the Existing Request ID is the original PUBLISH
   * (stream context). The session applies it (e.g. FORWARD) and we answer
   * REQUEST_OK / REQUEST_ERROR on the SAME stream — no new stream, no uni control.
   * If handling produces a session close, close and do NOT also write a response.
   */
  private async handleOutboundPublishPeerUpdate(
    originalRequestId: bigint,
    message: DecodedControlMessage,
  ): Promise<void> {
    // §10.11: PUBLISH_DONE — the publisher's terminal message on OUR
    // subscription's request stream. Stamp the subscription's request ID,
    // let the session terminate the subscription, surface to the app. This
    // receiver takes the EXPLICIT early-discard path: every data stream still
    // open for the terminated subscription's alias is STOP_SENDINGed — related
    // streams are actively stopped, not merely unrouted. The topology FINs our
    // send direction and drains to the publisher's FIN.
    if (message.type === 'PUBLISH_DONE') {
      // A subscription sharing its alias ends alone: the alias, its streams and
      // their terminal accounting stay with the other subscriptions (draft-22 §3.1).
      const doneRaw = this.rawSubscriptions.get(originalRequestId);
      const subscription = this.session.getSubscription(originalRequestId);
      const alias = subscription?.trackAlias;
      const aliasStillShared = alias !== undefined && this.aliasHasOtherSubscriber(alias, originalRequestId);
      if (doneRaw) this.detachSharedAlias(doneRaw);
      // Capture the alias BEFORE the session reclaims the subscription.
      const doneAlias = aliasStillShared ? undefined : alias;
      const ownCount = (message as { streamCount?: bigint }).streamCount ?? 0n;
      const streamCount = alias === undefined ? ownCount : this.recordSubscriberTerminal(alias, ownCount);
      const stampedDone = { ...message, requestId: originalRequestId } as ControlMessage;
      // Terminal drain: arm SYNCHRONOUSLY, BEFORE the application callback —
      // no callback may observe a DONE'd subscription without the drain pending.
      const draining = this.terminalDrainSelected(originalRequestId, BigInt(message.statusCode)) && alias !== undefined;
      if (!draining) this.drainConfigs.delete(originalRequestId);
      if (draining && subscription) this.retainTerminalSubscriber(subscription);
      const cancelFills = draining ? Promise.resolve() : this.cancelFill(originalRequestId);
      const aliasDraining = draining || (doneAlias !== undefined && [...this.terminalSubscribers.values()].some(({ sub }) => sub.trackAlias === doneAlias));
      if (aliasDraining && doneAlias !== undefined) this.applyTerminalDrain(doneAlias, BigInt(streamCount), originalRequestId);
      // Non-drained terminal application starts BEFORE the callback, like the
      // drain above: its arm runs before the first await, so a reentrant
      // close() inside the callback CLEARS the terminal state instead of having
      // its cleanup undone by an arm that follows it.
      const discard = !aliasDraining && doneAlias !== undefined
        ? this.applyTerminalStreamCount(doneAlias, BigInt(streamCount), originalRequestId)
        : Promise.resolve();
      await this.executeActions(this.session.handleControlMessage(stampedDone));
      this.onMessage?.(stampedDone);
      await cancelFills;
      await discard;
      return;
    }
    // draft-22 §9.10: the publisher's report on OUR subscription's request stream.
    // Stamp the subscription's request ID, let the session apply it (Largest
    // Location; an out-of-scope parameter closes the session), surface to the app.
    if (message.type === 'PUBLISH_STATE_NOTIFY') {
      const stampedNotify = { ...message, requestId: originalRequestId } as ControlMessage;
      this.onMessage?.(stampedNotify);
      await this.executeActions(this.session.handleControlMessage(stampedNotify));
      return;
    }
    const updateId = (message as { requestId: bigint }).requestId;
    const stamped = { ...message, existingRequestId: originalRequestId } as ControlMessage;
    this.onMessage?.(stamped);
    const fwdTarget = this.forwardTarget(stamped as { type: string; existingRequestId?: bigint });
    const refreshOrder = this.priorityChange(originalRequestId);
    const actions = this.session.handleControlMessage(stamped, {
      requestId: updateId,
      existingRequestId: originalRequestId,
    });
    refreshOrder();
    if (this._terminated) return;
    const fwdAfter = this.changedForwardState(fwdTarget);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      this.notifyClose(closeAction, 'REQUEST_UPDATE on PUBLISH rejected');
      return;
    }
    const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
    // Queue the response before invoking application code. A reentrant observer
    // may send PUBLISH_DONE, which must remain behind this update response on
    // the request stream. Do not await yet: Forward=0 must still be reported
    // promptly when the transport write is blocked.
    if (isDraft22(this.session.draftVersion) && send?.message.type === 'REQUEST_OK') {
      if (!this.rememberInboundFill(updateId, originalRequestId, (message as { parameters: Parameters }).parameters)) return;
      this.finalizeInboundFill(updateId, send.message.parameters);
    }
    const responseWrite = send
      ? this.uniPair!.writeOnRequest(originalRequestId, send.message)
      : Promise.resolve();
    if (fwdTarget !== undefined && fwdAfter === false) this.notifyForwardChange(fwdTarget, false);
    await responseWrite;
    await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
    // A resume is exposed only after REQUEST_OK is on the wire. A rejected
    // update leaves the Forward State unchanged and produces no transition.
    if (send?.message.type !== 'REQUEST_ERROR' && fwdTarget !== undefined && fwdAfter === true) {
      this.notifyForwardChange(fwdTarget, true);
    }
    // d18 §10.11: a FAILED subscription update terminates the subscription —
    // the adapter-owned transaction sends PUBLISH_DONE(UPDATE_FAILED) on this
    // same publish request stream and seals it.
    if (send?.message.type === 'REQUEST_ERROR'
        && this.session.getOutgoingPublish(originalRequestId) !== undefined) {
      await this.completeFailedSubscriptionUpdate(originalRequestId,
        (send.message as { errorReason?: string }).errorReason ?? 'subscription update failed');
    }
  }

  /**
   * A peer FIN/reset of an OUTBOUND request stream terminates that request
   * (§11.4.1: Subscription / Fetch / Track Status / Publish / Publish Namespace).
   * The session drops its state (and unregisters a SUBSCRIBE's Track Alias); here
   * we drop the adapter-owned per-request maps. For a SUBSCRIBE we ALSO drop the
   * Track-Alias routing entry and arm a bounded late-object guard: the
   * subscription is terminated, so late data on that alias MUST NOT be delivered.
   * (An inbound PUBLISH that ends is torn down the same bounded way — its routing
   * is early-discarded, not retained indefinitely; §11.1.)
   */
  private async handleOutboundRequestClosed(requestId: bigint, disposition: 'fin' | 'reset' | 'goaway'): Promise<void> {
    // §5.2 / §10.12: a FETCH's response (FETCH_OK) and its object data ride
    // INDEPENDENT streams with no cross-stream ordering, so a clean FIN of the request
    // stream AFTER FETCH_OK does NOT end the fetch — its data stream lives on. RETAIN
    // the fetch only in that exact case; the data-stream FIN drives reclamation (the
    // data-FIN finally deletes the group-order entry, reclaims the Session fetch, and
    // FINs the request stream via closeCompletedFetchRequest — a no-op here since the
    // stream is already closed; the topology FINned our writable half on the clean FIN).
    //
    // Every OTHER close is terminal and must reclaim (fall through), or the fetch would
    // leak forever:
    //   - a clean FIN BEFORE FETCH_OK — no response can arrive on a closed stream, so
    //     the fetch cannot complete (§11.4.1); leaving it PENDING would leak it;
    //   - a RESET at any point — a terminal stream error (§11.4.1); leaving it after a
    //     post-FETCH_OK reset would leak it TRANSFERRING;
    //   - a GOAWAY on the request stream — the close is clean, but it is a LOCAL
    //     cancellation for a request the peer is migrating, not a peer FIN that
    //     leaves a live data stream behind. Retaining it would leak the fetch
    //     TRANSFERRING forever when no data stream ever finishes it.
    // A locally cancelled/errored fetch is already reclaimed in the Session
    // (getFetch === undefined) and also falls through.
    const outgoingFetch = this.session.getFetch(requestId);
    if (outgoingFetch !== undefined && !outgoingFetch.isFetcherComplete
        && disposition === 'fin' && outgoingFetch.responseReceived) {
      return;
    }
    const receiver = this.fetchReceivers?.get(requestId);
    if (receiver) {
      const stopped = this.fenceFetchCancellation(requestId, outgoingFetch?.dataFinished ?? false);
      this.finishFetchReceiver(receiver, disposition === 'reset' ? 'reset' : 'error');
      this.swallow(() => this.cancelFetchTransport(requestId, stopped));
    }
    // §5.1.1: capture the alias and arm terminal protection SYNCHRONOUSLY —
    // before the session-teardown await below — via the centralized path, so a
    // late object cannot slip through to the generic onObject hook. Only if this
    // request STILL owns the alias routing: a delayed peer-close after the alias
    // was legitimately reused by a new subscription must not re-tombstone it.
    const raw = this.rawSubscriptions.get(requestId);
    // A subscription sharing its alias leaves it to the others (draft-22 §3.1).
    if (raw) this.detachSharedAlias(raw);
    const alias = this.session.getSubscription(requestId)?.trackAlias ?? raw?.trackAlias;
    const retained = this.terminalSubscribers.has(requestId)
      || alias != null && this.drainingAliases.get(alias)?.requestId === requestId;
    if (alias != null && this.session.getSubscription(requestId)) this.recordSubscriberTerminal(alias, null);
    const teardownAlias = !retained && alias != null
      && !this.deliverySubscribers22(alias).some((sub) => sub.requestId !== requestId)
      && (!raw || this.rawAliasMaps.get(alias) === raw) ? alias : null;
    if (teardownAlias !== null) this.armSubscriberAliasTeardown(teardownAlias);
    if (!retained) this.cancelPendingAliasReplaysForRequest(requestId);
    const cancelledFills = !retained && (alias == null || !this.drainingAliases.has(alias)) ? this.cancelFill(requestId) : Promise.resolve();
    const closeActions = this.session.handleOutboundRequestClosed(requestId);
    await cancelledFills;
    await this.executeActions(closeActions);
    if (teardownAlias !== null) await this.discardOpenStreamsForAlias(teardownAlias);
    if (raw && !retained) {
      this.removeRawSubscription(raw);
      // Defensive: a still-pending subscribeTrack() (no SUBSCRIBE_OK yet) must not
      // hang when its request stream closes before the response (peer FIN/reset, or
      // a request-stream GOAWAY whose handler raced this cleanup). No-op once the
      // subscribe has resolved/rejected (resolve+reject are nulled out then).
      raw.reject?.(new MoqtConnectionError(
        `Request ${requestId} stream closed before completion`,
        { errorSource: 'control', isFatal: false },
      ));
    }
    this.pendingGenericSubscriptions.delete(requestId);
    this.settlePendingAliasOwnership(requestId);
    // §5.1.1: if this was an outbound PUBLISH whose subscriber cancelled (peer
    // reset the PUBLISH request stream), RESET our open data streams for it too.
    await this.resetPublisherStreamsOrFail(requestId, 'peer stream close');
    this.fetchGroupOrder.delete(requestId);
  }

  /**
   * Handle a draft-18 control-stream message received AFTER setup — currently
   * GOAWAY (§10.4). The session validates FIRST and the state transition is
   * applied before any application callback: a valid GOAWAY moves the session to
   * DRAINING (no actions, so new local requests are refused) and is then observed
   * once on `onMessage` and once as a session-scope {@link GoawayNotice}; a
   * violation (duplicate GOAWAY, server receiving a non-empty URI, or a
   * missing/wrong-parity Request ID) returns a close, closes the connection, and
   * reaches NEITHER application callback — it stays visible on the qlog channel.
   * This does NOT auto-migrate, reconnect, or start timers.
   */
  private async handleControlStreamMessage(message: DecodedControlMessage): Promise<void> {
    await this.handleSessionGoawayOrdered(message);
  }

  /**
   * Control-stream GOAWAY with protocol state applied before any application
   * callback. Shared by the draft-18/22 control stream and the draft-14/16
   * control read loop so both drafts deliver a validated notice.
   */
  private async handleSessionGoawayOrdered(message: DecodedControlMessage): Promise<void> {
    // Snapshot the notice FIRST, before any observer — diagnostic or
    // application — holds a mutable reference to the message, then record it
    // raw. Both happen ahead of validation so a rejected GOAWAY is still
    // visible on the qlog channel.
    const notice = message.type === 'GOAWAY'
      ? sessionGoawayNotice(message as Goaway)
      : undefined;
    if (message.type === 'GOAWAY') this.qlogGoaway(message as Goaway);
    const actions = this.session.handleControlMessage(message as ControlMessage);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    await this.executeActions(actions);
    if (closeAction) {
      this.notifyClose(closeAction, 'control-stream GOAWAY violation');
      return;
    }
    this.containObserver('onMessage', () => this.onMessage?.(message as ControlMessage));
    if (notice) this.deliverGoawayNotice(notice);
  }

  /**
   * Deliver an accepted GOAWAY notice, re-checking terminal state first: an
   * `onMessage` observer may have closed the connection reentrantly, and a
   * notice must never launch migration work on a session that just died.
   */
  private deliverGoawayNotice(notice: GoawayNotice): void {
    if (this._terminated) return;
    this.containObserver('onGoawayNotice', () => this.onGoawayNotice?.(notice, this));
  }

  /**
   * Record one raw qlog entry for a parsed GOAWAY, whatever becomes of it: an
   * accepted notice, a semantic rejection, or a fatal duplicate. `onMessage`
   * withholds a rejected GOAWAY, so this is the only channel on which a consumer
   * can see that one arrived.
   *
   * Two separate protections apply, guarding different things. A SHALLOW COPY is
   * handed out so an observer cannot rewrite what VALIDATION then reads from the
   * message — turning a legal GOAWAY into a rejected one, or the reverse. The
   * fields the notice DELIVERS are protected independently, by snapshotting the
   * notice before any observer runs. The call is also contained, so a throwing
   * observer cannot abort validation, change its error code, or suppress the
   * notice that follows.
   */
  private qlogGoaway(goaway: Goaway): void {
    if (!this.observedQlogEvent) return;
    const snapshot: Goaway = { ...goaway };
    this.containObserver('onQlogEvent', () => this.observedQlogEvent?.({
      type: 'control_message_parsed',
      stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
      message: snapshot as ControlMessage,
    }));
  }

  private reportCallbackError(name: string, err: unknown): void {
    const cause = err instanceof Error ? err : new Error(String(err));
    try {
      this.onError?.(new MoqtConnectionError(`${name}: ${cause.message}`, {
        errorSource: 'control', isFatal: false, cause,
      }));
    } catch { /* application observers cannot interrupt protocol processing */ }
  }

  /**
   * Run an application observer so a throw cannot interrupt protocol work.
   * The failure is reported to `onError` and contained, matching the documented
   * contract for the other observers. Without this, a throwing `onMessage` would
   * swallow the GOAWAY notice that follows it, and on a request stream the
   * topology's cancellation catch would absorb the exception silently.
   */
  private containObserver(name: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.reportCallbackError(name, err);
    }
  }

  /**
   * A draft-18 control-stream lifecycle violation AFTER setup (§3.3 and §10
   * Table 5): a wrong-stream message, a decode failure, or a FIN of the control
   * stream. This is fatal — close the session with PROTOCOL_VIOLATION and fire
   * onClose. No-op if the session is already closed (e.g. a local close FIN'd
   * the stream first), so we never double-close.
   */
  private handleControlStreamViolation(reason: string, code?: number): void {
    if (this.session.state === SessionState.CLOSED) return;
    this.closeSessionFatal(reason, this.violationCode(code)); // centralized: close + reject pending + onClose
  }

  /**
   * Subscribe to a raw track with per-subscription object delivery.
   *
   * Sends SUBSCRIBE and awaits SUBSCRIBE_OK. Returns a TrackSubscription
   * with the resolved trackAlias. Objects delivered to sub.onObject
   * starting from the return point (stream-based only; datagrams excluded).
   *
   * @param namespace Track namespace tuple
   * @param name Track name bytes
   * @param options Subscribe options (filter, onObject callback)
   * @returns Resolved TrackSubscription after SUBSCRIBE_OK
   * @throws On REQUEST_ERROR from the publisher
   * @see draft-ietf-moq-transport-16 §9.9 (SUBSCRIBE)
   */
  async subscribeTrack(
    namespace: Uint8Array[],
    name: Uint8Array,
    options?: TrackSubscribeOptions,
  ): Promise<TrackSubscription> {
    const statusSet = this.validateTerminalDeliveryOptions(options);
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      name = Uint8Array.from(name);
      options = await this.authorize({ operation: 'SUBSCRIBE', namespace, trackName: name }, options);
    }
    const subscribeOpts: SubscribeOptions = {};
    if (options?.authTokens !== undefined) subscribeOpts.authTokens = options.authTokens;
    if (options?.filter) {
      subscribeOpts.subscriptionFilter = options.filter;
    }
    if (options?.subscriberPriority !== undefined) subscribeOpts.subscriberPriority = options.subscriberPriority;
    if (options?.groupOrder !== undefined) subscribeOpts.groupOrder = options.groupOrder;
    if (options?.deliveryTimeout !== undefined) {
      subscribeOpts.deliveryTimeout = options.deliveryTimeout;
    }
    if (options?.subgroupDeliveryTimeout !== undefined) {
      subscribeOpts.subgroupDeliveryTimeout = options.subgroupDeliveryTimeout;
    }
    if (options?.fill !== undefined) {
      subscribeOpts.fill = options.fill;
    }
    const { requestId, actions } = this.session.subscribe(namespace, name, subscribeOpts);
    const reqIdBigint = BigInt(requestId);
    const request = this.session.getSubscription(reqIdBigint);
    this.registerPendingSubscription(reqIdBigint);

    // Register the raw owner and drain policy before application reentry or I/O.
    let raw!: RawSubState;
    const sub: TrackSubscription = {
      requestId: reqIdBigint,
      trackAlias: 0n, // placeholder, updated when SUBSCRIBE_OK arrives
      get initialLargestLocation() { return raw.initialLargestLocation; },
      get initialTrackProperties() { return copyInitialTrackProperties(raw.initialTrackProperties); },
      onObject: options?.onObject ?? null,
      onSubgroupClosed: options?.onSubgroupClosed ?? null,
      unsubscribe: async () => {
        // Delegate to the centralized alias protection and cancellation path.
        await this.unsubscribe(reqIdBigint);
      },
    };
    const result = new Promise<TrackSubscription>((resolve, reject) => {
      raw = { requestId: reqIdBigint, trackAlias: null, sub, initialLargestLocation: null, resolve, reject };
      this.rawSubscriptions.set(reqIdBigint, raw);
    });
    // Close/cancel may reject the raw result while the request write is pending.
    // The public async operation still returns that outcome once its send settles.
    void result.catch(() => {});
    const drainConfig = options?.terminalDelivery !== 'discard'
      ? { onDrained: options?.onDrained ?? null, statuses: statusSet, implicit: options?.terminalDelivery === undefined,
        completion: options?.terminalDelivery === undefined ? 'streams' as const : options.terminalDeliveryCompletion }
      : null;
    if (drainConfig) this.drainConfigs.set(reqIdBigint, drainConfig);
    try {
      this.invokeOwnershipCallback(reqIdBigint, options?.onRequestId,
        () => request !== undefined && this.session.getSubscription(reqIdBigint) === request);
      const subscription = this.session.getSubscription(reqIdBigint);
      if (this._terminated || this.rawSubscriptions.get(reqIdBigint) !== raw || !subscription || subscription !== request || subscription.isTerminated) {
        throw new MoqtConnectionError('Subscription retired before request emission', { errorSource: 'control', isFatal: false });
      }
      await this.emitRequestOrRollback(reqIdBigint, () => this.sendSubscribeActions(actions));
    } catch (err) {
      if (drainConfig && this.drainConfigs.get(reqIdBigint) === drainConfig) this.drainConfigs.delete(reqIdBigint);
      if (this.rawSubscriptions.get(reqIdBigint) === raw) {
        this.removeRawSubscription(raw);
        this.settlePendingAliasOwnership(reqIdBigint);
      }
      raw.reject?.(err instanceof Error ? err : new Error(String(err)));
      raw.resolve = null;
      raw.reject = null;
      throw err;
    }
    return result;
  }

  /**
   * Check if an object belongs to a track subscription and route it.
   * Returns true if the object was claimed by a track subscription.
   * Called from data stream handlers before this.onObject.
   */
  /**
   * Bind a subscription's route at SUBSCRIBE_OK. On draft 22 a publisher MAY give
   * concurrent subscriptions to one track the same alias (§3.1); the session has
   * already verified it is the same track, so the subscription joins the alias's
   * group instead of replacing the route.
   */
  private bindRawAlias(alias: bigint, raw: RawSubState): void {
    if (!isDraft22(this.session.draftVersion)) {
      this.rawAliasMaps.set(alias, raw);
      return;
    }
    const current = this.rawAliasMaps.get(alias);
    if (current === undefined || current === raw) {
      this.rawAliasMaps.set(alias, raw);
      return;
    }
    const group = this.sharedAliasSubs.get(alias) ?? [current];
    if (!group.includes(raw)) group.push(raw);
    this.sharedAliasSubs.set(alias, group);
  }

  private readonly publications = new WeakSet<IncomingPublish>();
  private readonly cancelledPublications = new WeakSet<SubscriptionStateMachine>();
  private readonly sourceCancellations = new WeakMap<IncomingPublish, Promise<MalformedSourceCancellationResult>>();

  /**
   * Cancel an accepted incoming PUBLISH on drafts 18 and 22, using the genuine
   * onPublish handle. Retires delivery and resolves `closed` synchronously, then
   * resets the request and stops its receive direction and exclusively owned
   * data streams with CANCELLED (0x1). Shared draft-22 streams remain usable.
   * `cancel-issued` means local cancellation completion, not peer acknowledgement;
   * a retired genuine handle returns `already-terminal`. Concurrent calls join.
   * Missing or throwing createStreamError rejects before changing ownership.
   * Unproven request cancellation after the one-second bound closes the session
   * with INTERNAL_ERROR; data-reader cancellation failure rejects locally.
   * Late streams are discarded only during the existing bounded alias guard.
   * @see draft-ietf-moq-transport-18 §2.4.2
   * @see draft-ietf-moq-transport-22 §12.1
   */
  cancelMalformedIncomingPublish(publication: IncomingPublish): Promise<MalformedSourceCancellationResult> {
    if (!this.publications.has(publication)) return Promise.reject(new Error('Unknown incoming publication handle'));
    const pending = this.sourceCancellations.get(publication);
    if (pending) return pending;
    const id = publication.requestId, alias = publication.trackAlias;
    const owner = this.session.getIncomingSubscription(id);
    if (!owner) return Promise.resolve({ status: 'already-terminal' });
    if (!isRequestStreamDraft(this.session.draftVersion) || owner.isPending) return Promise.reject(new Error('Publication is not accepted'));
    let reason: Error;
    try {
      if (!this.transport?.createStreamError) throw new Error('createStreamError is unavailable');
      reason = this.transport.createStreamError(1, new Error('Malformed source'));
    } catch (error) { return Promise.reject(error); }
    this.cancelledPublications.add(owner);
    const ctx = this.inboundRequestContexts.get(id)!;
    this.inboundRequestContexts.delete(id);
    const exclusive = !this.aliasHasOtherSubscriber(alias, id);
    if (exclusive) this.armTerminatedAlias(alias, null, false);
    this.session.handleInboundRequestClosed(id);
    this.removePublishAliasMember(alias, id);
    const readers: Promise<boolean>[] = [];
    if (exclusive) {
      this.terminatedAliases.get(alias)!.reason = reason;
      for (const [sid, a] of this.incomingSubgroupAliases) {
        const reader = this.dataStreamReaders.get(sid);
        if (a === alias && reader) readers.push(this.discardLocalReader(sid, reader, reason, true).then(() => true, () => false));
      }
    }
    const operation = Promise.all([
      this.allFulfilledWithin([ctx.abort(reason, this.transport?.resetSendStream?.bind(this.transport)).then(() => true, () => false)], MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS),
      this.allFulfilledWithin(readers, MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS),
    ]).then(([request, data]) => {
      if (!request) this.closeSessionInternalError('Incoming PUBLISH cancellation could not be proven');
      if (!request || !data) throw new Error('Incoming PUBLISH cancellation could not be proven');
      return { status: 'cancel-issued' } as const;
    }).finally(() => { this.sourceCancellations.delete(publication); });
    this.sourceCancellations.set(publication, operation);
    return operation;
  }

  private readonly publishLifetimes = new Map<bigint, { owner: SubscriptionStateMachine; finish(): void }>();

  private publicationLifetime(requestId: bigint, properties: TrackProperties): Pick<IncomingPublish, 'largestLocation' | 'closed' | 'initialTrackProperties'> {
    const initial = copyInitialTrackProperties(properties);
    const owner = this.session.getIncomingSubscription(requestId)!;
    let final: IncomingPublish['largestLocation'] | undefined;
    const snapshot = () => {
      const head = final === undefined ? owner.largestLocation : final;
      return head ? Object.freeze({ ...head }) : null;
    };
    let resolve!: (value: Readonly<{ largestLocation: IncomingPublish['largestLocation'] }>) => void;
    const closed = new Promise<Readonly<{ largestLocation: IncomingPublish['largestLocation'] }>>(yes => { resolve = yes; });
    this.publishLifetimes.set(requestId, { owner, finish: () => {
      final = snapshot();
      this.publishLifetimes.delete(requestId);
      if (owner.trackAlias !== undefined && this.publishHolds.get(owner.trackAlias)?.pub?.requestId === requestId) {
        this.clearPublishHold(owner.trackAlias)!.events.length = 0;
      }
      resolve(Object.freeze({ largestLocation: final }));
    } });
    return { get largestLocation() { return snapshot(); }, closed,
      get initialTrackProperties() { return copyInitialTrackProperties(initial); } };
  }

  // Draft 23 §§3.4.1, 9.8–9.9: a fill header can arrive after PUBLISH retirement.
  private readonly publishFillDiscards = new Map<bigint, { seen: boolean; cancelTimer?: () => void }>();

  private settlePublicationLifetimes(): void {
    for (const [id, record] of this.publishFillDiscards) {
      if (!record.cancelTimer && !this.session.getIncomingSubscription(id)) {
        record.cancelTimer = this.armGuardTimer(this.terminatedAliasTtlMs, () => this.publishFillDiscards.delete(id));
      }
    }
    for (const [id, life] of this.publishLifetimes) {
      if (this._terminated || life.owner.isTerminated || this.session.getIncomingSubscription(id) !== life.owner) life.finish();
    }
  }

  // d16 §10.4.2, d18 §11.4.2, d22 §3.1.3: bounded reordering before PUBLISH.
  private publishHoldTotalBytes = 0;
  private static readonly MAX_PUBLISH_HOLD_BYTES = 8 * 1024 * 1024;
  private readonly publishHolds = new Map<bigint, PublishHold>();

  private clearPublishHold(alias: bigint): PublishHold | undefined {
    const hold = this.publishHolds.get(alias);
    if (!hold) return;
    this.publishHolds.delete(alias);
    clearTimeout(hold.timer);
    this.publishHoldTotalBytes -= hold.bytes;
    hold.bytes = 0;
    return hold;
  }

  private retainPublishEvent(alias: bigint, event: PendingAliasEvent, pub?: IncomingPublish): boolean {
    let hold = this.publishHolds.get(alias);
    if (pub && hold?.pub !== pub) return false;
    const bytes = event.kind === 'object' && event.object.kind === 'data'
      ? event.object.payload.byteLength + (event.object.properties?.byteLength ?? event.object.extensions?.byteLength ?? 0)
      : 0;
    if ((hold?.events.length ?? 0) >= MoqtConnection.MAX_PENDING_EVENTS_PER_ALIAS
        || this.publishHoldTotalBytes + bytes > MoqtConnection.MAX_PUBLISH_HOLD_BYTES) {
      this.releasePublishHold(alias);
      return false; // Overflow restores live delivery, including the retained prefix.
    }
    if (!hold) {
      if (pub || event.kind === 'close' || this.session.draftVersion === 14
          || this.publishHolds.size + this.pendingAliasTimers.size + this.pendingAliasReplays.size >= MoqtConnection.MAX_PENDING_ALIASES) return false;
      const timer = setTimeout(() => this.releasePublishHold(alias), this.joiningFetchTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
      hold = { events: [], bytes: 0, timer };
      this.publishHolds.set(alias, hold);
    }
    hold.events.push(event);
    hold.bytes += bytes;
    this.publishHoldTotalBytes += bytes;
    return true;
  }

  private deliverPublishEvent(pub: IncomingPublish, event: PendingAliasEvent, owners?: readonly SubscriptionStateMachine[]): void {
    if (this.retainPublishEvent(pub.trackAlias, event, pub)) return;
    if (this._terminated || !this.publishAliasMaps.get(pub.trackAlias)?.includes(pub)) return;
    if (isDraft22(this.session.draftVersion)) {
      const owner = this.deliverySubscribers22(pub.trackAlias).find(sub => sub.requestId === pub.requestId);
      if (!owner) return;
      const window = owner.locationWindow;
      if (event.kind === 'object') {
        if (window && !windowContains(window, event.object.groupId, event.object.objectId)) return;
        if (this.hasDeliveredObject(owner, event.object)) return;
      } else if (window && !windowCoversGroup(window, event.header.groupId)) return;
    }
    if (event.kind === 'object') {
      const owner = owners ? owners.find(sub => sub.requestId === pub.requestId) : this.session.getIncomingSubscription(pub.requestId);
      if (owner && event.receivedAtMs !== undefined) owner.recordObjectReceived(event.object.kind === 'data' ? event.object.payload.byteLength : 0, event.receivedAtMs);
      pub.onObject?.(event.object);
    }
    else pub.onSubgroupClosed?.(event.header);
  }

  private releasePublishHold(alias: bigint): void {
    const hold = this.clearPublishHold(alias);
    if (!hold) return;
    try {
      if (hold.pub) for (const event of hold.events) this.deliverPublishEvent(hold.pub, event);
    } finally { hold.events.length = 0; }
  }

  private acceptPublishHold(requestId: bigint, alias: bigint): void {
    const hold = this.publishHolds.get(alias);
    if (hold?.pub?.requestId !== requestId) return;
    clearTimeout(hold.timer);
    // Let the continuation after await acceptSubscribe install its handlers.
    hold.timer = setTimeout(() => {
      if (this.publishHolds.get(alias) === hold) this.releasePublishHold(alias);
    }, 0);
    (hold.timer as { unref?: () => void }).unref?.();
  }

  private bindPublishAlias(pub: IncomingPublish): void {
    this.publications.add(pub);
    const hold = this.publishHolds.get(pub.trackAlias);
    if (hold && !hold.pub) hold.pub = pub;
    const members = isDraft22(this.session.draftVersion) ? this.publishAliasMaps.get(pub.trackAlias) ?? [] : [];
    members.push(pub);
    this.publishAliasMaps.set(pub.trackAlias, members);
  }

  private publishAliasForRequest(requestId: bigint): bigint | undefined {
    for (const [alias, members] of this.publishAliasMaps) {
      if (members.some((pub) => pub.requestId === requestId)) return alias;
    }
    return undefined;
  }

  private removePublishAliasMember(alias: bigint, requestId: bigint): void {
    this.publishLifetimes.get(requestId)?.finish();
    const members = this.publishAliasMaps.get(alias)?.filter((pub) => pub.requestId !== requestId) ?? [];
    if (members.length > 0) this.publishAliasMaps.set(alias, members);
    else this.publishAliasMaps.delete(alias);
  }

  private aliasHasOtherSubscriber(alias: bigint, requestId: bigint): boolean {
    return isDraft22(this.session.draftVersion)
      && this.session.getSubscriberRequestsForAlias(alias).some((sub) => sub.requestId !== requestId);
  }

  private deliverySubscribers22(alias: bigint): SubscriptionStateMachine[] {
    return [
      ...this.session.getSubscriberRequestsForAlias(alias),
      ...[...this.terminalSubscribers.values()].filter(({ sub }) => sub.trackAlias === alias).map(({ sub }) => sub),
    ];
  }

  private recordSubscriberTerminal(alias: bigint, count: bigint | null): bigint {
    if (!isDraft22(this.session.draftVersion)) return count ?? MoqtConnection.STREAM_COUNT_UNKNOWN;
    const unknown = 0xffffffffffffffffn;
    const prior = this.aliasTerminalTotals.get(alias);
    const total = prior === null || count === null || count === unknown ? null : (prior ?? 0n) + count;
    this.aliasTerminalTotals.set(alias, total);
    return total === null || total >= unknown ? unknown : total;
  }

  private retainTerminalSubscriber(sub: SubscriptionStateMachine): void {
    if (!isDraft22(this.session.draftVersion) || this.terminalSubscribers.has(sub.requestId)) return;
    const ttl = Math.max(this.terminatedAliasTtlMs, this.aliasDeliveryTimeoutMs.get(sub.trackAlias!) ?? 0);
    const cancelTimer = this.armGuardTimer(ttl, () => {
      // An alias drain owns its deadline and all stream cancellation. An older
      // member's timer must neither rush that deadline nor notify independently.
      const alias = sub.trackAlias;
      if (alias !== undefined && this.drainingAliases.has(alias)) return;
      void this.finishTerminalSubscriber(sub.requestId);
    });
    this.terminalSubscribers.set(sub.requestId, { sub, cancelTimer });
  }

  private async finishTerminalSubscriber(requestId: bigint): Promise<void> {
    const retained = this.terminalSubscribers.get(requestId);
    if (!retained) return;
    this.terminalSubscribers.delete(requestId);
    retained.cancelTimer();
    await this.cancelFill(requestId);
    if (this._terminated) return;
    const raw = this.rawSubscriptions.get(requestId);
    if (raw) this.removeRawSubscription(raw);
    if (retained.sub.trackAlias !== undefined) this.pruneReboundAlias(retained.sub.trackAlias);
    const cfg = this.drainConfigs.get(requestId);
    this.drainConfigs.delete(requestId);
    try { cfg?.onDrained?.(requestId); }
    catch (err) {
      this.reportCallbackError('onDrained', err);
    }
  }

  private hasDeliveredObject(sub: SubscriptionStateMachine, obj: MoqtObject): boolean {
    const key = `${obj.groupId}/${obj.subgroupId ?? ''}/${obj.objectId}`;
    let seen = this.subscriberObjectHistory.get(sub);
    if (seen?.has(key)) return true;
    if (!seen) this.subscriberObjectHistory.set(sub, seen = new Set());
    seen.add(key);
    if (seen.size > SHARED_ALIAS_SEEN_LIMIT) seen.delete(seen.values().next().value!);
    return false;
  }

  /**
   * draft-22 §3.1: an object on a shared alias could belong to any of the
   * subscriptions; each receives it when its filter matches, at most once (the
   * publisher sends one copy per matching subscription).
   */
  private deliverToSharedAlias(group: readonly RawSubState[], obj: MoqtObject, atMs?: number, owners: readonly SubscriptionStateMachine[] = []): void {
    const groupId = BigInt(obj.groupId);
    const objectId = BigInt(obj.objectId);
    const key = `${groupId}/${String(obj.subgroupId ?? '')}/${objectId}`;
    for (const raw of [...group]) {
      if (this.rawSubscriptions.get(raw.requestId) !== raw) continue;
      const window = this.session.getSubscription(raw.requestId)?.locationWindow;
      if (window && !windowContains(window, groupId, objectId)) continue;
      const seen = raw.seen ??= new Set<string>();
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > SHARED_ALIAS_SEEN_LIMIT) seen.delete(seen.values().next().value!);
      this.countDeliveredObject(obj, atMs, owners, raw.requestId);
      raw.sub.onObject?.(obj);
    }
  }

  /**
   * Take `raw` out of its alias group. True when other subscriptions still use
   * the alias, so the caller must leave the alias route and its streams alone.
   */
  private detachSharedAlias(raw: RawSubState): boolean {
    const alias = raw.trackAlias;
    if (alias === null) return false;
    const group = this.sharedAliasSubs.get(alias);
    if (!group || !group.includes(raw)) return false;
    const rest = group.filter((r) => r !== raw);
    if (rest.length > 1) this.sharedAliasSubs.set(alias, rest);
    else this.sharedAliasSubs.delete(alias);
    if (this.rawAliasMaps.get(alias) === raw) this.rawAliasMaps.set(alias, rest[0]!);
    return true;
  }

  // Reusing an alias can admit late copies from the same immutable track. Raw
  // callbacks remain per receipt; consumers own replay suppression. The new
  // subscription's range and Forward State still delimit eligible receipts.
  // The fence lasts for that state machine's lifetime; unfenced raw subscriptions
  // retain their existing per-receipt behavior. No history or timer is retained
  // after the owner is reclaimed.
  private reboundSubscribers: WeakSet<SubscriptionStateMachine> | undefined;
  /**
   * Aliases that may still have a rebound owner, so objects on every other
   * alias skip the owner lookup. An alias leaves once no owner is rebound.
   */
  private reboundAliases: Set<bigint> | undefined;

  private markRebound(alias: bigint, owner: SubscriptionStateMachine): void {
    (this.reboundSubscribers ??= new WeakSet()).add(owner);
    (this.reboundAliases ??= new Set()).add(alias);
  }

  /** Reclaim quiet aliases without removing a paused or shared successor's fence. */
  private pruneReboundAlias(alias: bigint): void {
    if (this.reboundAliases?.has(alias)
        && !this.session.getSubscriberRequestsForAlias(alias).some(owner => this.reboundSubscribers?.has(owner))) {
      this.reboundAliases.delete(alias);
    }
  }

  private reboundAllowsObject(alias: bigint, group: bigint, object: bigint): boolean {
    const rebound = this.reboundSubscribers;
    if (!rebound || this.reboundAliases?.has(alias) !== true) return true;
    const owners = this.session.getSubscriberRequestsForAlias(alias);
    if (!owners.some(owner => rebound.has(owner))) {
      this.reboundAliases.delete(alias);
      return true;
    }
    return owners.some(owner => owner.isActive
      && (!owner.locationWindow || windowContains(owner.locationWindow, group, object)));
  }

  private countDeliveredObject(obj: MoqtObject, atMs: number | undefined,
    owners: readonly SubscriptionStateMachine[], requestId?: bigint): void {
    if (atMs === undefined || this._terminated) return; // Synthetic group-end events are not decoded objects.
    const bytes = obj.kind === 'data' ? obj.payload.byteLength : 0;
    for (const owner of owners) {
      if (requestId === undefined || owner.requestId === requestId) owner.recordObjectReceived(bytes, atMs);
    }
  }

  private routeToTrackSubscription(streamId: bigint, obj: MoqtObject, atMs?: number, owners: readonly SubscriptionStateMachine[] = []): boolean {
    const alias = BigInt(obj.trackAlias);
    if (!this.reboundAllowsObject(alias, obj.groupId, obj.objectId)) {
      this.objectReceiptObservers?.discard(obj, 'subscription policy');
      return true;
    }
    const replay = this.pendingAliasReplays.get(alias);
    if (replay) {
      return this.appendPendingAliasReplay(replay, {
        kind: 'object', streamId, object: obj, ownerGeneration: 0n, receivedAtMs: atMs,
      });
    }
    if (isDraft22(this.session.draftVersion)) {
      const members = this.deliverySubscribers22(alias);
      if (members.length > 0) {
        const generic: SubscriptionStateMachine[] = [];
        for (const member of members) {
          if (this._terminated || !this.deliverySubscribers22(alias).includes(member)) continue;
          const window = member.locationWindow;
          if (window && !windowContains(window, obj.groupId, obj.objectId)) continue;
          if (member.isPublishInitiated) {
            const pub = this.publishAliasMaps.get(alias)?.find(pub => pub.requestId === member.requestId);
            if (pub) this.deliverPublishEvent(pub, { kind: 'object', streamId, object: obj, ownerGeneration: 0n, receivedAtMs: atMs }, owners);
            continue;
          }
          if (this.hasDeliveredObject(member, obj)) continue;
          const raw = this.rawSubscriptions.get(member.requestId);
          this.countDeliveredObject(obj, atMs, owners, member.requestId);
          if (raw) raw.sub.onObject?.(obj);
          else generic.push(member);
        }
        if (!this._terminated && generic.some((sub) => this.deliverySubscribers22(alias).includes(sub))) this.onObject?.(streamId, obj);
        return true;
      }
      if (this.drainingAliases.has(alias)) return true;
    }
    const shared = this.sharedAliasSubs.get(alias);
    if (shared) {
      this.deliverToSharedAlias(shared, obj, atMs, owners);
      return true;
    }
    const rawSub = this.rawAliasMaps.get(alias);
    if (rawSub) {
      if (isDraft22(this.session.draftVersion)) this.deliverToSharedAlias([rawSub], obj, atMs, owners);
      else { this.countDeliveredObject(obj, atMs, owners, rawSub.requestId); rawSub.sub.onObject?.(obj); }
      return true;
    }
    // draft-18 §10.10: objects for an accepted inbound PUBLISH route by alias.
    const pub = this.publishAliasMaps.get(alias)?.[0];
    if (pub) {
      this.deliverPublishEvent(pub, { kind: 'object', streamId, object: obj, ownerGeneration: 0n, receivedAtMs: atMs }, owners);
      return true;
    }
    // §11.1: the alias is tombstoned — its route was torn down synchronously,
    // but streams already open on it keep producing until their readers are
    // cancelled. CLAIM those objects and drop them; falling through would hand
    // a dead subscription's data to the connection-wide callback.
    //
    // Ahead of the Session fallback below: a live tombstone is authoritative,
    // and a legitimately reused alias has already cleared it before binding.
    if (this.terminatedAliases.has(alias)) {
      this.objectReceiptObservers?.discard(obj, 'late');
      return true;
    }
    // An established generic subscribe() intentionally uses the connection-wide
    // onObject callback. A pending raw subscription elsewhere must not steal it.
    if (this.session.getTrackByAlias(alias) !== undefined) { this.countDeliveredObject(obj, atMs, owners); return false; }
    // The publisher may deliver objects before its SUBSCRIBE_OK is processed
    // (control and data streams are not ordered relative to each other, §10.4);
    // dropping them would permanently starve the subscription of anything it
    // published up front (init segments, catalogs). We cannot yet know WHICH
    // pending subscribeTrack() this alias belongs to, so buffer tentatively
    // while any is pending and replay once the alias binds — see
    // {@link bufferPendingAlias} for why this refuses aliases already claimed
    // by a torn-down subscription (§11.1) and fails closed on any limit.
    if (this.bufferPendingAlias(alias, obj, undefined, streamId, atMs)) return true;
    this.retainPublishEvent(alias, { kind: 'object', streamId, object: obj, ownerGeneration: 0n, receivedAtMs: atMs });
    return false;
  }

  private hasPendingRawSubscription(): boolean {
    for (const raw of this.rawSubscriptions.values()) {
      if (raw.resolve !== null) return true;
    }
    return false;
  }

  /** Notify the owning subscription that one of its subgroup streams ended gracefully. */
  private routeSubgroupClosed(header: SubgroupHeader): void {
    const alias = BigInt(header.trackAlias);
    const replay = this.pendingAliasReplays.get(alias);
    if (replay) {
      this.appendPendingAliasReplay(replay, {
        kind: 'close', header, ownerGeneration: 0n,
      });
      return;
    }
    if (isDraft22(this.session.draftVersion)) {
      const members = this.deliverySubscribers22(alias);
      if (members.length > 0) {
        for (const member of members) {
          if (this._terminated || !this.deliverySubscribers22(alias).includes(member)) continue;
          const window = member.locationWindow;
          if (window && !windowCoversGroup(window, header.groupId)) continue;
          const raw = this.rawSubscriptions.get(member.requestId);
          if (raw) raw.sub.onSubgroupClosed?.(header);
          else {
            const pub = this.publishAliasMaps.get(alias)?.find(pub => pub.requestId === member.requestId);
            if (pub) this.deliverPublishEvent(pub, { kind: 'close', header, ownerGeneration: 0n });
          }
        }
        return;
      }
    }
    const shared = this.sharedAliasSubs.get(alias);
    if (shared) {
      const group = BigInt(header.groupId);
      for (const raw of shared) {
        if (this.rawSubscriptions.get(raw.requestId) !== raw) continue;
        const window = this.session.getSubscription(raw.requestId)?.locationWindow;
        if (window && !windowCoversGroup(window, group)) continue;
        raw.sub.onSubgroupClosed?.(header);
      }
      return;
    }
    const rawSub = this.rawAliasMaps.get(alias);
    if (rawSub) {
      rawSub.sub.onSubgroupClosed?.(header);
      return;
    }
    const publications = this.publishAliasMaps.get(alias);
    if (publications) {
      for (const pub of [...publications]) this.deliverPublishEvent(pub, { kind: 'close', header, ownerGeneration: 0n });
      return;
    }
    if (this.session.getTrackByAlias(alias) !== undefined) return;
    if (!this.bufferPendingAlias(alias, undefined, header)) this.retainPublishEvent(alias, { kind: 'close', header, ownerGeneration: 0n });
  }

  private registerPendingSubscription(requestId: bigint): void {
    this.nextPendingSubscriptionGeneration += 1n;
    this.pendingSubscriptionGenerations.set(requestId, this.nextPendingSubscriptionGeneration);
  }

  private latestPendingSubscriptionGeneration(): bigint | undefined {
    let latest: bigint | undefined;
    for (const generation of this.pendingSubscriptionGenerations.values()) {
      if (latest === undefined || generation > latest) latest = generation;
    }
    return latest;
  }

  private pendingAliasEventBytes(event: PendingAliasEvent): number {
    return event.kind === 'object' && event.object.kind === 'data'
      ? event.object.payload.byteLength
      : 0;
  }

  /**
   * Tentatively buffer one object or graceful subgroup-close FIN for `alias`
   * while a SUBSCRIBE_OK that could bind it is still outstanding. Refuses
   * (returns false — caller falls through to the generic unrouted-object
   * path, never silently drops while pretending to have handled it) when:
   *  - no subscribeTrack() is currently pending at all (nothing could ever
   *    claim this alias, buffering it would just leak);
   *  - a terminal tombstone (`terminatedAliases`) is currently live for this
   *    alias. Objects reaching {@link routeToTrackSubscription} are already
   *    claimed and dropped by the tombstone before this helper is consulted;
   *    this arm covers the other callers. §11.1 explicitly permits late
   *    objects after a subscription tears down, so such an object is a known
   *    straggler from THAT subscription, not fresh data for whichever one
   *    eventually reuses the alias next. The tombstone is only ever armed for
   *    an alias that was previously bound (see every armTerminatedAlias call
   *    site), so this can never false-positive on a genuinely new alias;
   *  - any global or per-alias limit (distinct aliases, total bytes,
   *    per-alias event count) would be exceeded — fails closed rather than
   *    growing unbounded on peer-controlled data.
   * Starts a per-alias TTL that clears the whole bucket via
   * {@link clearPendingAlias} if no SUBSCRIBE_OK claims it in time, mirroring
   * {@link expireParkedJoin}'s per-entry TTL for the analogous Joining-Fetch
   * parking structure.
   */
  private bufferPendingAlias(
    alias: bigint,
    obj: MoqtObject | undefined,
    closeHeader: SubgroupHeader | undefined,
    streamId: bigint = 0n,
    atMs?: number,
  ): boolean {
    const replay = this.pendingAliasReplays.get(alias);
    if (replay) {
      const event: PendingAliasEvent = obj !== undefined
        ? { kind: 'object', streamId, object: obj, ownerGeneration: 0n, receivedAtMs: atMs }
        : { kind: 'close', header: closeHeader!, ownerGeneration: 0n };
      return this.appendPendingAliasReplay(replay, event);
    }
    if (!this.hasPendingRawSubscription()) return false;
    if (this.terminatedAliases.has(alias)) return false;
    if (this.publishAliasMaps.has(alias)) return false;
    if (this.session.getTrackByAlias(alias) !== undefined) return false;

    const ownerGeneration = this.latestPendingSubscriptionGeneration();
    if (ownerGeneration === undefined) return false;

    const isNewAlias = !this.pendingAliasTimers.has(alias);
    const objectBytes = obj !== undefined && obj.kind === 'data' ? obj.payload.byteLength : 0;
    const currentAliasBytes = this.pendingAliasBytes.get(alias) ?? 0;
    const currentAliasEventCount = this.pendingAliasEvents.get(alias)?.length ?? 0;

    if (isNewAlias
        && this.pendingAliasTimers.size + this.pendingAliasReplays.size >= MoqtConnection.MAX_PENDING_ALIASES) return false;
    if (this.pendingAliasTotalBytes + objectBytes > MoqtConnection.MAX_PENDING_TOTAL_BYTES) return false;
    if (currentAliasEventCount >= MoqtConnection.MAX_PENDING_EVENTS_PER_ALIAS) return false;

    if (isNewAlias) {
      const timer = setTimeout(() => this.clearPendingAlias(alias), this.joiningFetchTimeoutMs);
      (timer as { unref?: () => void }).unref?.();
      this.pendingAliasTimers.set(alias, timer);
    }
    const pending = this.pendingAliasEvents.get(alias) ?? [];
    pending.push(obj !== undefined
      ? { kind: 'object', streamId, object: obj, ownerGeneration, receivedAtMs: atMs }
      : { kind: 'close', header: closeHeader!, ownerGeneration });
    this.pendingAliasEvents.set(alias, pending);
    this.pendingAliasBytes.set(alias, currentAliasBytes + objectBytes);
    this.pendingAliasTotalBytes += objectBytes;
    return true;
  }

  private appendPendingAliasReplay(replay: PendingAliasReplay, event: PendingAliasEvent): boolean {
    const bytes = this.pendingAliasEventBytes(event);
    if (replay.events.length >= MoqtConnection.MAX_PENDING_EVENTS_PER_ALIAS
        || this.pendingAliasTotalBytes + bytes > MoqtConnection.MAX_PENDING_TOTAL_BYTES) {
      this.cancelPendingAliasReplay(BigInt(
        event.kind === 'object' ? event.object.trackAlias : event.header.trackAlias,
      ));
      this.closeSessionFatal('Pending alias replay exceeded its bounded event or byte limit');
      return true;
    }
    replay.events.push(event);
    replay.bytes += bytes;
    this.pendingAliasTotalBytes += bytes;
    return true;
  }

  /**
   * Single centralized cleanup for one buffered alias's pending objects/closes,
   * TTL timer, and byte accounting — called from every settlement and
   * cancellation path (SUBSCRIBE_OK bind, REQUEST_ERROR, subscribeTrack() send
   * failure, session teardown, and this bucket's own TTL expiry) instead of
   * each path clearing state ad hoc. Returns what was buffered (for the bind
   * path to replay) or undefined if nothing was buffered for this alias.
   */
  private clearPendingAlias(alias: bigint): PendingAliasEvent[] | undefined {
    const timer = this.pendingAliasTimers.get(alias);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pendingAliasTimers.delete(alias);
    }
    const events = this.pendingAliasEvents.get(alias);
    this.pendingAliasEvents.delete(alias);
    const bytes = this.pendingAliasBytes.get(alias);
    if (bytes !== undefined) {
      this.pendingAliasTotalBytes -= bytes;
      this.pendingAliasBytes.delete(alias);
    }
    return events;
  }

  private replacePendingAliasEvents(alias: bigint, events: PendingAliasEvent[]): void {
    if (events.length === 0) {
      this.clearPendingAlias(alias);
      return;
    }
    const oldBytes = this.pendingAliasBytes.get(alias) ?? 0;
    const newBytes = events.reduce((total, event) => total + this.pendingAliasEventBytes(event), 0);
    this.pendingAliasEvents.set(alias, events);
    this.pendingAliasBytes.set(alias, newBytes);
    this.pendingAliasTotalBytes += newBytes - oldBytes;
  }

  /**
   * Settle one subscription request's claim on every parked event. A bound alias
   * receives only events whose generation includes this request; events that
   * predate it can never leak into it. Events with no remaining candidate are
   * discarded.
   */
  private settlePendingAliasOwnership(requestId: bigint, boundAlias?: bigint): PendingAliasEvent[] {
    if (boundAlias !== undefined && !this.publishHolds.get(boundAlias)?.pub) {
      const hold = this.clearPublishHold(boundAlias);
      if (hold) hold.events.length = 0;
    }
    const requestGeneration = this.pendingSubscriptionGenerations.get(requestId);
    if (requestGeneration === undefined) return [];
    this.pendingSubscriptionGenerations.delete(requestId);
    let oldestPendingGeneration: bigint | undefined;
    for (const generation of this.pendingSubscriptionGenerations.values()) {
      if (oldestPendingGeneration === undefined || generation < oldestPendingGeneration) {
        oldestPendingGeneration = generation;
      }
    }
    let claimed: PendingAliasEvent[] = [];
    for (const alias of [...this.pendingAliasTimers.keys()]) {
      const events = this.pendingAliasEvents.get(alias) ?? [];
      if (boundAlias !== undefined && alias === boundAlias) {
        this.clearPendingAlias(alias);
        claimed = events.filter((event) => requestGeneration <= event.ownerGeneration);
        continue;
      }
      const retained = oldestPendingGeneration === undefined
        ? []
        : events.filter((event) => oldestPendingGeneration! <= event.ownerGeneration);
      this.replacePendingAliasEvents(alias, retained);
    }
    return claimed;
  }

  private beginPendingAliasReplay(
    alias: bigint,
    requestId: bigint,
    raw: RawSubState | null,
    events: PendingAliasEvent[],
  ): void {
    if (events.length === 0) return;
    this.cancelPendingAliasReplay(alias);
    const bytes = events.reduce((total, event) => total + this.pendingAliasEventBytes(event), 0);
    const replay: PendingAliasReplay = { requestId, raw, events, timer: undefined, bytes };
    this.pendingAliasTotalBytes += bytes;
    this.pendingAliasReplays.set(alias, replay);
    replay.timer = setTimeout(() => this.drainPendingAliasReplay(alias, replay), 0);
    (replay.timer as { unref?: () => void }).unref?.();
  }

  private drainPendingAliasReplay(alias: bigint, replay: PendingAliasReplay): void {
    if (this.pendingAliasReplays.get(alias) !== replay) return;
    try {
      while (replay.events.length > 0 && this.pendingAliasReplays.get(alias) === replay) {
        if (replay.raw !== null
            && (this.rawSubscriptions.get(replay.requestId) !== replay.raw
              || this.rawAliasMaps.get(alias) !== replay.raw)) {
          break;
        }
        if (replay.raw === null
            && this.session.getSubscription(replay.requestId)?.trackAlias !== alias) {
          break;
        }
        const event = replay.events.shift()!;
        const bytes = this.pendingAliasEventBytes(event);
        replay.bytes -= bytes;
        this.pendingAliasTotalBytes -= bytes;
        if (event.kind === 'object') {
          if (!this.reboundAllowsObject(alias, event.object.groupId, event.object.objectId)) {
            this.objectReceiptObservers?.discard(event.object, 'subscription policy');
            continue;
          }
          this.countDeliveredObject(event.object, event.receivedAtMs, this.session.getSubscriberRequestsForAlias(alias), replay.requestId);
          if (replay.raw) replay.raw.sub.onObject?.(event.object);
          else this.onObject?.(event.streamId, event.object);
        } else if (replay.raw) {
          replay.raw.sub.onSubgroupClosed?.(event.header);
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      try { this.reportStreamError(error, 'data'); } catch { /* application error handlers are isolated from the replay task */ }
    } finally {
      if (this.pendingAliasReplays.get(alias) === replay) {
        this.pendingAliasReplays.delete(alias);
        if (replay.timer !== undefined) clearTimeout(replay.timer);
        this.pendingAliasTotalBytes -= replay.bytes;
        replay.bytes = 0;
      }
      this.maybeCompleteStreamDrain(alias);
    }
  }

  private cancelPendingAliasReplay(alias: bigint, requestId?: bigint): void {
    const replay = this.pendingAliasReplays.get(alias);
    if (!replay || (requestId !== undefined && replay.requestId !== requestId)) return;
    this.pendingAliasReplays.delete(alias);
    if (replay.timer !== undefined) clearTimeout(replay.timer);
    this.pendingAliasTotalBytes -= replay.bytes;
    replay.bytes = 0;
    replay.events.length = 0;
  }

  private cancelPendingAliasReplaysForRequest(requestId: bigint): void {
    for (const [alias, replay] of this.pendingAliasReplays) {
      if (replay.requestId === requestId) this.cancelPendingAliasReplay(alias, requestId);
    }
  }

  private removeRawSubscription(raw: RawSubState): void {
    this.detachSharedAlias(raw);
    if (this.rawSubscriptions.get(raw.requestId) === raw) this.rawSubscriptions.delete(raw.requestId);
    if (raw.trackAlias !== null && this.rawAliasMaps.get(raw.trackAlias) === raw) {
      this.rawAliasMaps.delete(raw.trackAlias);
    }
    this.cancelPendingAliasReplaysForRequest(raw.requestId);
  }

  /** Clears every currently-buffered pending alias (session teardown, or the last pending subscribeTrack() settling). */
  private clearAllPendingAliases(): void {
    for (const alias of this.publishHolds.keys()) this.clearPublishHold(alias)!.events.length = 0;
    for (const alias of [...this.pendingAliasTimers.keys()]) this.clearPendingAlias(alias);
    for (const alias of [...this.pendingAliasReplays.keys()]) this.cancelPendingAliasReplay(alias);
  }

  // ── receiver §10.11 terminal tracker (bounded, Stream-Count-driven) ──

  /** STOP_SENDING one incoming subgroup stream and drop its receiver state. */
  private async stopIncomingSubgroupStream(streamId: bigint): Promise<void> {
    this.incomingSubgroupAliases.delete(streamId);
    const reader = this.dataStreamReaders.get(streamId);
    if (reader) {
      await this.discardLocalReader(
        streamId, reader, new Error('subscription terminated by PUBLISH_DONE — early discard'),
      );
    }
  }

  /**
   * SYNCHRONOUS first step of a subscriber-alias teardown (ordinary unsubscribe /
   * peer-close): arm a bounded TTL-only tombstone (no Stream Count is known) and
   * drop the routing entry, in one synchronous step with NO await between. This
   * closes the window in which a stream/object arriving during a later await
   * (session teardown, request-stream reset) would find no route and leak to the
   * generic onObject hook — {@link routeToTrackSubscription} claims and drops
   * objects for a live tombstone.
   *
   * Already-open readers are NOT cancelled here. Outside a drain, draft-14/16
   * unsubscribe() leaves them running until the peer FINs or resets. The tombstone,
   * not reader teardown, is what keeps their objects from being delivered. The
   * request-stream paths that DO early-discard open streams use
   * {@link discardOpenStreamsForAlias} afterward.
   */
  private armSubscriberAliasTeardown(alias: bigint): void {
    this.refreshAliasDeliveryTimeout(alias); // §8: reflect any accepted REQUEST_UPDATE before arming
    this.armTerminatedAlias(alias, null, /* strict */ false); // TTL-only, with same-track identity proof
    this.rawAliasMaps.delete(alias);
    this.sharedAliasSubs.delete(alias);
  }

  /** Early-discard (STOP_SENDING) every incoming subgroup stream open on `alias`. */
  private async discardOpenStreamsForAlias(alias: bigint): Promise<void> {
    for (const [sid, a] of [...this.incomingSubgroupAliases]) {
      if (a === alias) await this.stopIncomingSubgroupStream(sid);
    }
  }

  /** Clear a retired generation. Binding a fresh alias must retain streams that overtook its response. */
  private clearTerminatedAlias(alias: bigint, binding = false): void {
    const t = this.terminatedAliases.get(alias);
    if (t) { t.cancelTimer(); this.terminatedAliases.delete(alias); }
    // Preserve the index while a paused or shared rebound owner remains.
    this.pruneReboundAlias(alias);
    if (!t && isDraft22(this.session.draftVersion) && this.deliverySubscribers22(alias).length > 1) return;
    if (!binding || t) this.aliasStreamsSeen.delete(alias);
    this.aliasTerminalTotals.delete(alias);
    this.aliasDeliveryTimeoutMs.delete(alias);
    this.aliasPublisherTimeout.delete(alias);
  }

  /**
   * Schedule `onElapsed` after `totalMs`, re-arming in ≤ {@link MAX_TIMER_MS} chunks
   * so an effective delivery timeout larger than setTimeout's 32-bit range (e.g. a
   * 2^62-1 varint) does NOT overflow into an immediate ~1 ms fire (§8 / finding).
   * `totalMs` is clamped to a safe integer. Returns a cancel function. All timers
   * are unref'd so they never keep the process alive.
   */
  private armGuardTimer(totalMs: number, onElapsed: () => void): () => void {
    let remaining = Math.max(0, Math.min(totalMs, Number.MAX_SAFE_INTEGER));
    let handle: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      if (remaining <= 0) { onElapsed(); return; }
      const chunk = Math.min(remaining, MoqtConnection.MAX_TIMER_MS);
      remaining -= chunk;
      handle = setTimeout(tick, chunk);
      (handle as { unref?: () => void }).unref?.();
    };
    tick();
    return () => clearTimeout(handle);
  }

  /**
   * Arm (or refresh) a bounded terminal tombstone for `alias`, installed
   * SYNCHRONOUSLY: the routing is dropped and the tombstone recorded before any
   * await, so a late stream/datagram racing the STOP_SENDING that follows is
   * already covered. `remaining` counts expected late streams (bigint), or
   * `null` when the count is unknown (2^62-1 sentinel) — then only the TTL clears
   * it. `strict` marks a PUBLISH_DONE Stream-Count tombstone vs an
   * ordinary-teardown guard; see {@link aliasReuseSafe} for same-track reuse. The flag
   * governs count-driven clearing and the no-downgrade rule below. A tombstone
   * always carries a TTL so it is bounded regardless.
   */
  private armTerminatedAlias(alias: bigint, remaining: bigint | null, strict: boolean): void {
    // No more objects routed for this alias — drop BOTH routing maps (an alias
    // lives in one or the other): the inbound-PUBLISH map AND the outbound-
    // subscribe map (the latter matters for a legacy control-stream PUBLISH_DONE,
    // where no request-stream close tears rawAliasMaps down separately).
    this.publishAliasMaps.delete(alias);
    const hold = this.clearPublishHold(alias);
    if (hold) hold.events.length = 0;
    this.rawAliasMaps.delete(alias);
    this.sharedAliasSubs.delete(alias);
    this.cancelPendingAliasReplay(alias);
    const existing = this.terminatedAliases.get(alias);
    // Do NOT downgrade a STRICT Stream-Count tombstone (which tracks outstanding
    // old streams for §11.1) to a non-strict ordinary-teardown guard: the
    // request-stream FIN that follows a PUBLISH_DONE would otherwise clobber the
    // count and let a reused alias misdeliver the old stream.
    if (existing?.strict && !strict) return;
    if (existing) existing.cancelTimer();
    // §10.11: the guard must outlive the effective delivery timeout — floor its TTL
    // by the alias's §8 effective delivery timeout when that exceeds the default.
    // Chunked so a huge (but valid) timeout cannot overflow setTimeout to ~1 ms.
    const ttlMs = Math.max(this.terminatedAliasTtlMs, this.aliasDeliveryTimeoutMs.get(alias) ?? 0);
    const cancelTimer = this.armGuardTimer(ttlMs, () => this.clearTerminatedAlias(alias));
    const owners = this.session.getSubscriberRequestsForAlias(alias);
    const key = owners[0]?.trackKey;
    const currentKey = key !== undefined && owners.every(owner => owner.trackKey === key) ? key : null;
    const trackKey = existing === undefined ? currentKey
      : existing.trackKey !== null && existing.trackKey === currentKey ? currentKey : null;
    this.terminatedAliases.set(alias, { remaining, cancelTimer, strict, trackKey });
  }

  /**
   * Apply a PUBLISH_DONE Stream Count to `alias` on the RECEIVER (§10.11 / §9.15).
   * The tombstone is installed SYNCHRONOUSLY first (so a stream/datagram arriving
   * during the STOP_SENDING awaits below is already discarded), THEN every stream
   * currently open for the alias is early-discarded. Late streams beyond those
   * already seen are counted down as they arrive; the tombstone clears once the
   * announced count is met OR the TTL expires. A 2^62-1 Stream Count means the
   * publisher could not give an exact count — the tombstone then relies on the
   * TTL alone (never auto-clears by counting). Bounded either way.
   */
  /**
   * Arm the terminal DRAIN for `alias` (§ terminal drain): keep routing alive,
   * cap further stream acceptance at the announced Stream Count, and complete
   * at the effective timeout or opted-in exact stream completion. Armed before any application
   * callback observes the PUBLISH_DONE.
   */
  private applyTerminalDrain(alias: bigint, streamCount: bigint, owningRequestId: bigint): void {
    const owner = this.rawAliasMaps.get(alias)?.requestId
      ?? this.publishAliasMaps.get(alias)?.[0]?.requestId;
    if (owner !== undefined && owner !== owningRequestId) return; // crossed OLD DONE on a reused alias
    if (this.drainingAliases.has(alias)) return; // already draining — exactly-once
    // §8: reflect any accepted REQUEST_UPDATE in the effective timeout first.
    this.refreshAliasDeliveryTimeout(alias);
    const UNKNOWN_COUNT = isDraft22(this.session.draftVersion) ? 0xffffffffffffffffn : MoqtConnection.STREAM_COUNT_UNKNOWN;
    const seen = this.aliasStreamsSeen.get(alias) ?? 0n;
    const acceptRemaining = streamCount === UNKNOWN_COUNT
      ? null
      : (streamCount > seen ? streamCount - seen : 0n);
    const ttlMs = Math.max(this.terminatedAliasTtlMs, this.aliasDeliveryTimeoutMs.get(alias) ?? 0);
    const state: AliasDrainState = { requestId: owningRequestId, acceptRemaining, cancelTimer: () => { /* set below */ }, drained: false,
      // d14 §9.12, d16 §9.15, d18 §10.11, d22 §9.9: zero processed streams also match zero.
      exactStreams: (streamCount > 0n || this.drainConfigs.get(owningRequestId)?.implicit)
        && streamCount !== UNKNOWN_COUNT ? streamCount : null };
    state.cancelTimer = this.armGuardTimer(ttlMs, () => { void this.completeDrain(alias); });
    this.drainingAliases.set(alias, state);
    // Let the DONE callback install the application's hold before releasing it.
    queueMicrotask(() => this.maybeCompleteStreamDrain(alias));
  }

  private maybeCompleteStreamDrain(alias: bigint): void {
    const state = this.drainingAliases.get(alias);
    if (!state || state.drained || state.exactStreams === null
        || this.drainConfigs.get(state.requestId)?.completion !== 'streams'
        || (this.aliasStreamsSeen.get(alias) ?? 0n) !== state.exactStreams
        || this.pendingAliasReplays.has(alias)) return;
    // Counting headers is insufficient: every accepted stream must finish processing.
    if ([...this.incomingSubgroupAliases.values()].includes(alias)) return;
    if ([...this.terminalSubscribers.values()].some(({ sub }) => sub.trackAlias === alias
        && this.drainConfigs.get(sub.requestId)?.completion !== 'streams')) return;
    void this.completeDrain(alias);
  }

  /** Sweep and notify exactly once, after the timeout or exact processed-stream evidence. */
  private async completeDrain(alias: bigint): Promise<void> {
    const state = this.drainingAliases.get(alias);
    if (!state || state.drained) return;
    // `drained` flips delivery OFF: from here the data path DISCARDS streams
    // for this alias (see the subgroup-header handler), so nothing can slip
    // through the sweep's await window below.
    state.drained = true;
    state.cancelTimer();
    await this.cancelFill(state.requestId);
    // Cancel still-open streams and AWAIT their cleanup (fail-closed: a
    // cancellation that never settles keeps the drain safely blocked).
    await this.discardOpenStreamsForAlias(alias);
    // Revalidate after the awaits: clearTerminalState() (session shutdown) may
    // have run meanwhile — re-arming callbacks/state after shutdown is the
    // teardown race this guards.
    if (this.drainingAliases.get(alias) !== state) return;
    this.drainingAliases.delete(alias);
    this.aliasStreamsSeen.delete(alias);
    this.aliasTerminalTotals.delete(alias);
    for (const [id, retained] of [...this.terminalSubscribers]) {
      if (retained.sub.trackAlias === alias) await this.finishTerminalSubscriber(id);
    }
    this.pruneReboundAlias(alias);
    const raw = this.rawSubscriptions.get(state.requestId);
    if (raw) this.removeRawSubscription(raw);
    // Deliberately NO tombstone: the drain window WAS the §10.11 retention.
    // The alias is now free, and a same-alias stream arriving next may be the
    // REUSED alias's first data (racing its SUBSCRIBE_OK) — it must reach the
    // application (which parks unbound-alias traffic and binds it on the new
    // SUBSCRIBE_OK), never be silently discarded here.
    const cfg = this.drainConfigs.get(state.requestId);
    this.drainConfigs.delete(state.requestId);
    // A throwing public callback must neither break the adapter nor become an
    // unhandled rejection (completeDrain runs from a timer, fire-and-forget) —
    // and neither may a throwing onError consumer.
    try {
      cfg?.onDrained?.(state.requestId);
    } catch (err) {
      this.reportCallbackError('onDrained', err);
    }
  }

  private async applyTerminalStreamCount(alias: bigint, streamCount: bigint, owningRequestId: bigint): Promise<void> {
    // Generation ownership: only tear down / guard the alias when its CURRENT
    // route still belongs to the terminating request. A crossed OLD PUBLISH_DONE
    // whose alias was already reused by a newer subscription must NOT erase the
    // new route (§11.1). `undefined` owner (no live route) is the terminating
    // request's own already-partly-torn-down subscription — proceed.
    const owner = this.rawAliasMaps.get(alias)?.requestId
      ?? this.publishAliasMaps.get(alias)?.[0]?.requestId;
    if (owner !== undefined && owner !== owningRequestId) return;

    // 1) Install terminal state synchronously (before any await).
    // §8: re-derive the effective delivery timeout from the subscription's COMMITTED
    // state (an accepted REQUEST_UPDATE commits on REQUEST_OK) BEFORE arming — else
    // the guard uses a stale/default timeout and can expire while late streams for
    // the updated window are still valid.
    this.refreshAliasDeliveryTimeout(alias);
    const seen = this.aliasStreamsSeen.get(alias) ?? 0n;
    const unknown = isDraft22(this.session.draftVersion) ? 0xffffffffffffffffn : MoqtConnection.STREAM_COUNT_UNKNOWN;
    const remaining: bigint | null = streamCount === unknown
      ? null // §9.15 sentinel: exact count unknown — rely on the TTL only
      : (streamCount - seen > 0n ? streamCount - seen : 0n);
    this.armTerminatedAlias(alias, remaining, /* strict */ true);
    // 2) Early-discard every stream currently open for the alias.
    for (const [sid, a] of [...this.incomingSubgroupAliases]) {
      if (a === alias) await this.stopIncomingSubgroupStream(sid);
    }
  }

  /**
   * Handle control messages for track subscriptions.
   * Returns true if the message was consumed (suppress onMessage).
   */
  private handleRawSubControlMessage(msg: ControlMessage): boolean {
    if (msg.type === 'REQUEST_ERROR' && 'requestId' in msg) {
      const id = BigInt(msg.requestId);
      const receiver = this.fetchReceivers?.get(id);
      if (receiver) {
        // Session processing already reclaimed the request. A retained closed
        // receiver saw FIN, so there is no outstanding stream to discard.
        const stopped = this.fenceFetchCancellation(id, receiver.closed);
        receiver.respond(msg);
        this.finishFetchReceiver(receiver, 'error');
        this.swallow(() => this.cancelFetchTransport(id, stopped));
        if (receiver.exclusive) return true;
      }
    }
    // A request refused with REQUEST_ERROR can never PUBLISH_DONE — reclaim its
    // drain opt-in here (this interceptor sits on every response path: the
    // draft-14/16 control loop and both draft-18 stream pipelines), or the
    // entry would persist for the session.
    if (msg.type === 'REQUEST_ERROR' && 'requestId' in msg) {
      this.drainConfigs.delete(BigInt((msg as { requestId: bigint | number }).requestId));
    }
    if (msg.type === 'SUBSCRIBE_OK' && 'requestId' in msg && 'trackAlias' in msg) {
      const reqId = BigInt((msg as any).requestId);
      const raw = this.rawSubscriptions.get(reqId);
      if (raw) {
        const alias = BigInt((msg as any).trackAlias);
        // Alias-reuse safety and the complete-guard clear were already handled by
        // handleSubscribeOkOrdered — AFTER the session validated + registered the
        // alias, just before this call. Here we only bind routing + resolve.
        // Session validation has accepted this exact initial ACK. Read the
        // message itself: the session's live Largest may already include data.
        const value = msg.parameters.get(MessageParam.LARGEST_OBJECT)?.[0];
        const largest = value instanceof Uint8Array ? readLocation(value, 0).value : value;
        raw.initialLargestLocation = largest !== null && typeof largest === 'object'
          && 'group' in largest && 'object' in largest
          ? Object.freeze({ groupId: largest.group, objectId: largest.object }) : null;
        const initialProperties = msg.trackProperties ?? msg.trackExtensions;
        if (initialProperties?.size) raw.initialTrackProperties = copyInitialTrackProperties(initialProperties);
        raw.trackAlias = alias;
        (raw.sub as { trackAlias: bigint }).trackAlias = alias;
        this.bindRawAlias(alias, raw);
        // Claim only events that named this exact request while it was pending.
        // Callback delivery remains deferred until after raw.resolve() below.
        // onObject/onSubgroupClosed are documented "mutable, read live on each delivery":
        // resolve() only settles the promise, it does not run the caller's own
        // `await subscribeTrack()` continuation synchronously (that's a later microtask) -
        // replaying inline here, before that continuation has had a chance to swap in
        // its real handler, would deliver buffered data into whatever onObject was at
        // call time, not the "live" one the contract promises.
        const replay = this.settlePendingAliasOwnership(reqId, alias);
        // §8/§10.11: record the EFFECTIVE delivery timeout for this alias so a later
        // teardown's guard outlives the window in which the publisher may still
        // deliver old-alias streams — combining the publisher's Track Properties
        // (in this SUBSCRIBE_OK) with the subscriber's requested Message Parameters.
        // Retain the publisher's raw values so a later REQUEST_UPDATE (§8) can
        // re-derive the effective timeout with a new subscriber value.
        const okProps = this.trackPropsOf(msg);
        this.aliasPublisherTimeout.set(alias, {
          obj: this.trackPropMs(okProps, 0x02n) ?? 0, sub: this.trackPropMs(okProps, 0x06n) ?? 0,
        });
        const requested = this.session.getSubscription(reqId);
        const eff = this.effectiveDeliveryTimeoutMs(
          requested?.requestedDeliveryTimeoutMs, msg, requested?.requestedSubgroupDeliveryTimeoutMs,
        );
        if (eff > 0) this.aliasDeliveryTimeoutMs.set(alias, eff);
        raw.resolve?.(raw.sub);
        raw.resolve = null;
        raw.reject = null;
        // A macrotask is required: subscribeTrack() adds another promise-unwrapping
        // microtask after raw.resolve(), and callers may install their live callback
        // only in that continuation. The replay gate also queues any data arriving
        // after binding, so it cannot overtake these parked events.
        this.beginPendingAliasReplay(alias, reqId, raw, replay);
        return true; // suppress onMessage
      }
    }
    if (msg.type === 'REQUEST_ERROR' && 'requestId' in msg) {
      const reqId = BigInt((msg as any).requestId);
      const raw = this.rawSubscriptions.get(reqId);
      if (raw) {
        const errMsg = msg as any;
        raw.reject?.(new Error(`Subscribe failed: ${errMsg.errorReason} (${errMsg.errorCode})`));
        raw.resolve = null;
        raw.reject = null;
        this.removeRawSubscription(raw);
        this.pendingGenericSubscriptions.delete(reqId);
        this.settlePendingAliasOwnership(reqId);
        return true;
      }
      this.pendingGenericSubscriptions.delete(reqId);
      this.settlePendingAliasOwnership(reqId);
    }
    return false;
  }

  /**
   * Send REQUEST_UPDATE to modify an existing subscription.
   *
   * Used for pause (forward:0) and resume (forward:1).
   * The forward state is not updated locally until REQUEST_OK is received.
   *
   * @param existingRequestId The request ID of the subscription to update
   * @param options Update options (forward, subscriberPriority, etc.)
   * @returns The request ID allocated for the update
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE)
   * @see draft-ietf-moq-transport-16 §9.2.2.8 (FORWARD parameter)
   */
  async requestUpdate(
    existingRequestId: bigint,
    options?: RequestUpdateOptions,
  ): Promise<bigint> {
    if (this.authorization) return this.authorizedRequestUpdate(existingRequestId, options);
    return this.sendRequestUpdate(existingRequestId, options);
  }

  private readonly updateDispatchChecks = new Map<bigint, () => void>();
  private readonly updateWaits = new Set<{
    target: bigint; owner: object; id?: bigint; sent: boolean;
    fail(cause: unknown): void;
    accept(parameters: Parameters): void;
  }>();

  /** Wait for the matching accepted update. Timeout/abort after dispatch leaves
   * protocol processing alive: a late OK still applies to its live owner. */
  async requestUpdateConfirmed(existingRequestId: bigint,
    options: RequestUpdateOptions & { timeoutMs: number; signal?: AbortSignal; onRequestId?(id: bigint): void },
  ): Promise<{ requestId: bigint; parameters: Parameters }> {
    const { timeoutMs, signal, onRequestId, ...update } = options;
    let owner: object;
    try {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be finite and positive');
      if (this.session.draftVersion === 14) throw new Error('Draft 14 has no update acknowledgement');
      if (signal?.aborted) throw new DOMException('Update aborted', 'AbortError');
      if (this._terminated) throw new Error('Connection closed');
      if (this.updateWaits.size >= 64) throw new Error('Too many pending confirmed updates');
      owner = this.authorizationTarget(existingRequestId).owner;
    } catch (error) { throw new RequestUpdateFailure('not-sent', error); }
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        this.updateWaits.delete(wait);
      };
      const wait: { target: bigint; owner: object; id?: bigint; sent: boolean;
        fail(cause: unknown): void; accept(parameters: Parameters): void } = {
        target: existingRequestId, owner, sent: false,
        fail: cause => {
          if (done) return;
          finish();
          reject(cause instanceof RequestUpdateError ? cause : new RequestUpdateFailure(wait.sent ? 'possibly-sent' : 'not-sent', cause));
        },
        accept: parameters => {
          if (done) return;
          finish(); resolve({ requestId: wait.id!, parameters: structuredClone(parameters) });
        },
      };
      const abort = () => wait.fail(new DOMException('Update aborted', 'AbortError'));
      const timer = setTimeout(() => wait.fail(new DOMException('Update timed out', 'TimeoutError')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.updateWaits.add(wait);
      const check = () => {
        if (done) throw new Error('Update wait ended before dispatch');
        if (this._terminated || this.authorizationTarget(existingRequestId).owner !== owner) throw new Error('Update owner ended');
      };
      const admit = (id: bigint) => {
        check();
        const result: unknown = onRequestId?.(id);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(() => {});
          throw new TypeError('onRequestId must be synchronous');
        }
        check(); wait.id = id;
      };
      const send = this.authorization ? this.authorizedRequestUpdate(existingRequestId, update, admit, check)
        : this.sendRequestUpdate(existingRequestId, update, admit, check);
      void send.catch(wait.fail);
    });
  }

  private settleUpdateResponse(message: ControlMessage): void {
    if (message.type !== 'REQUEST_OK' && message.type !== 'REQUEST_ERROR') return;
    for (const wait of this.updateWaits) if (wait.id === message.requestId) {
      if (message.type === 'REQUEST_OK') wait.accept(message.parameters ?? new Map());
      else wait.fail(new RequestUpdateError(message.requestId, message.errorCode, message.errorReason, message.retryInterval ?? 0n));
      break;
    }
  }

  private settleEndedUpdates(): void {
    for (const wait of this.updateWaits) {
      try {
        if (!this._terminated && this.authorizationTarget(wait.target).owner === wait.owner) continue;
      } catch { /* terminal owner */ }
      wait.fail(new Error('Update owner ended'));
    }
  }

  private admitUpdate(id: bigint, admit?: (id: bigint) => void): void {
    try { admit?.(id); }
    catch (error) {
      if (!this.session.rollbackRequestUpdate(id, true) && this.draftVersion <= 16) this.closeSessionInternalError('Unsent update ID cannot be reclaimed after reentrant allocation');
      throw error;
    }
  }

  private markUpdateDispatched(id: bigint): void {
    for (const wait of this.updateWaits) if (wait.id === id) wait.sent = true;
  }

  private async authorizedRequestUpdate(existingRequestId: bigint, options?: RequestUpdateOptions, admit?: (id: bigint) => void, check?: () => void): Promise<bigint> {
    if (this.pendingAuthorizationUpdates >= 64) throw new AuthorizationError('Too many pending authorized updates');
    const authorization = this.authorization!;
    const target = this.authorizationTarget(existingRequestId);
    const prefix = options?.trackNamespacePrefix?.map(field => Uint8Array.from(field));
    const previous = this.authorizationUpdateTails.get(existingRequestId);
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    this.authorizationUpdateTails.set(existingRequestId, turn);
    this.pendingAuthorizationUpdates++;
    // Acquire concurrently, but consume failures immediately and wait for the
    // preceding invocation before either sending or releasing this turn.
    const credentials = this.authorize({ operation: 'REQUEST_UPDATE', existingRequestId,
      namespace: prefix ?? target.namespace, ...(target.trackName ? { trackName: target.trackName } : {}) },
    { ...options, ...(prefix ? { trackNamespacePrefix: prefix } : {}) }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    try {
      await previous;
      const acquired = await credentials;
      if (!acquired.ok) throw acquired.error;
      if (this._terminated || this.authorization !== authorization) throw new AuthorizationError('Authorization connection closed');
      if (this.authorizationTarget(existingRequestId).owner !== target.owner) {
        throw new AuthorizationError('Authorization target no longer exists');
      }
      // sendRequestUpdate synchronously queues the write before its first await.
      // Release the turn there, not when the peer acknowledges the update.
      return this.sendRequestUpdate(existingRequestId, acquired.value, admit, check);
    } finally {
      this.pendingAuthorizationUpdates--;
      release();
      if (this.authorizationUpdateTails.get(existingRequestId) === turn) this.authorizationUpdateTails.delete(existingRequestId);
    }
  }

  private async sendRequestUpdate(existingRequestId: bigint, options?: RequestUpdateOptions, admit?: (id: bigint) => void, check?: () => void): Promise<bigint> {
    check?.();
    if (isRequestStreamDraft(this.session.draftVersion)) {
      // Local REQUEST_UPDATE is only valid for an inbound PUBLISH (we are the
      // subscriber there). For an inbound SUBSCRIBE we are the publisher — the
      // peer updates that subscription, not us — so it is NOT eligible here.
      const inboundCtx = this.inboundRequestContexts.get(existingRequestId);
      if (inboundCtx && inboundCtx.openerKind === 'publish') {
        // The update rides the inbound PUBLISH stream; its REQUEST_OK /
        // REQUEST_ERROR is matched FIFO by the context.
        const { requestId, actions } = this.session.updateIncomingSubscription(existingRequestId, options);
        this.admitUpdate(requestId, admit);
        this.markUpdateDispatched(requestId);
        const updateMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
        // The delivery runs INSIDE the context's read loop (wire-order barrier)
        // so a PUBLISH_DONE coalesced behind the REQUEST_OK is applied after it.
        // On a write failure the peer never received the update — roll back the
        // pending record (the topology drops its own FIFO slot) so no response is
        // mis-correlated to an update that never went out.
        try {
          await inboundCtx.sendUpdate(updateMsg, (m) => this.deliverRequestResponse(m, requestId));
        } catch (err) {
          this.session.rollbackRequestUpdate(requestId);
          // §11.4.1: the update write failed → the inbound PUBLISH request stream is
          // dead. Use the SAME owner-checked inbound-PUBLISH teardown as a failed
          // acceptance: aborting the context alone suppresses onClosed, so we must
          // ALSO drop publishAliasMaps and arm the terminal-alias guard — otherwise
          // the route stays live and a late/independent data stream on the alias
          // would keep reaching the application.
          const pubAlias = this.publishAliasForRequest(existingRequestId);
          if (pubAlias !== undefined) {
            await this.rollbackFailedAcceptance(existingRequestId, pubAlias, /* isPublishInitiated */ true);
          } else {
            await this.executeActions(this.session.handleInboundRequestClosed(existingRequestId));
            this.inboundRequestContexts.delete(existingRequestId);
            try { await inboundCtx.abort(); } catch { /* already torn down */ }
          }
          throw err instanceof Error ? err : new Error(String(err));
        }
        return requestId;
      }
      // draft-18 §10.9.2: an outbound SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS rides
      // a CONTINUING request stream. A prefix update is written on it and matched
      // FIFO to its REQUEST_OK / REQUEST_ERROR (which still interleave with
      // NAMESPACE / PUBLISH_BLOCKED continuations).
      if (this.uniPair!.hasContinuingRequest(existingRequestId)) {
        const { requestId, actions } = this.session.requestUpdate(existingRequestId, options);
        this.admitUpdate(requestId, admit);
        this.markUpdateDispatched(requestId);
        const updateMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
        try {
          await this.uniPair!.sendUpdateOnContinuing(
            existingRequestId, updateMsg,
            (m) => this.deliverRequestResponse(m, requestId), // stamps + applies REQUEST_OK, in wire order
          );
        } catch (err) {
          this.session.rollbackRequestUpdate(requestId);
          throw err instanceof Error ? err : new Error(String(err));
        }
        return requestId;
      }
      // draft-18: the REQUEST_UPDATE is sent on the EXISTING request stream that
      // targets existingRequestId — not a new stream. Guard clearly if none.
      if (!this.uniPair!.hasRequestStream(existingRequestId)) {
        throw new Error(`requestUpdate: no open draft-18 request stream for request ${existingRequestId}`);
      }
      const { requestId, actions } = this.session.requestUpdate(existingRequestId, options);
      this.admitUpdate(requestId, admit);
      this.markUpdateDispatched(requestId);
      const updateMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
      // The response (REQUEST_OK/REQUEST_ERROR) correlates to the UPDATE's own
      // requestId, not the original — routeRequestResponse stamps with handle.requestId.
      let stream: RequestStream;
      try {
        stream = await this.uniPair!.sendUpdate(
          existingRequestId, updateMsg,
          (m) => this.deliverRequestResponse(m, requestId),
        );
      } catch (err) {
        // The write failed: the peer never received the update. Roll back the
        // pending record (the topology already dropped its FIFO slot in send()).
        this.session.rollbackRequestUpdate(requestId);
        throw err instanceof Error ? err : new Error(String(err));
      }
      this.routeRequestResponse(stream);
      return requestId;
    }
    if (this._terminated) throw new Error('Connection closed');
    const owner = this.session.getSubscription(existingRequestId);
    const before = owner && { currentPriority: owner.currentPriority, currentFilter: owner.currentFilter,
      locationWindow: owner.locationWindow, requestedDeliveryTimeoutMs: owner.requestedDeliveryTimeoutMs };
    const forward = owner?.forwardState;
    const { requestId, actions } = this.session.requestUpdate(existingRequestId, options);
    this.admitUpdate(requestId, admit);
    if (check) this.updateDispatchChecks.set(requestId, check);
    try {
      await this.executeActions(actions);
    } catch (error) {
      this.updateDispatchChecks.delete(requestId);
      this.session.rollbackRequestUpdate(requestId);
      if (this.session.draftVersion === 14 && owner && before && !owner.isTerminated) {
        Object.assign(owner, before);
        owner.updateForwardState(forward!);
      }
      throw error;
    }
    return requestId;
  }

  /**
   * Unsubscribe from an established subscription.
   *
   * §2.4.2: "When a subscriber detects a Malformed Track, it MUST
   * UNSUBSCRIBE any subscription [...] for that Track from that publisher."
   *
   * draft-14/16 send an UNSUBSCRIBE control message; draft-18 removed it, so
   * cancellation is request-stream teardown (RESET_STREAM + STOP_SENDING, §3.3.2)
   * plus local state cleanup.
   *
   * @param requestId The request ID of the subscription to unsubscribe
   * @see draft-ietf-moq-transport-16 §2.4.2 (Malformed Track), draft-18 §3.3.2
   */
  async unsubscribe(requestId: bigint): Promise<void> {
    // d22 §3.1: retire one member; shared streams and the existing deadline belong to the survivors.
    const terminalAlias = this.terminalSubscribers.get(requestId)?.sub.trackAlias
      ?? [...this.drainingAliases].find(([, drain]) => drain.requestId === requestId)?.[0];
    if (terminalAlias !== undefined) {
      const drain = this.drainingAliases.get(terminalAlias);
      const sibling = this.deliverySubscribers22(terminalAlias).find(sub => sub.requestId !== requestId);
      if (sibling) {
        if (drain?.requestId === requestId) drain.requestId = sibling.requestId;
        return this.finishTerminalSubscriber(requestId);
      }
      // d14 §9.12, d16 §9.15, d18 §10.11, d22 §9.9: the last uninterested member may stop retention.
      this.applyTerminalDrain(terminalAlias, 0n, requestId);
      this.armSubscriberAliasTeardown(terminalAlias);
      return this.completeDrain(terminalAlias);
    }
    // An unsubscribed subscription can never PUBLISH_DONE — reclaim its
    // terminal-drain opt-in so the config map cannot leak.
    this.drainConfigs.delete(requestId);
    this.pendingGenericSubscriptions.delete(requestId);
    this.settlePendingAliasOwnership(requestId);
    this.cancelPendingAliasReplaysForRequest(requestId);
    // §5.1.1: arm terminal alias protection SYNCHRONOUSLY — before session
    // teardown, the request-stream reset, or dropping routing — so a late object
    // arriving during any of those awaits is discarded, never routed to the
    // generic onObject hook. Centralized in armSubscriberAliasTeardown so this
    // direct API, the TrackSubscription wrapper, and the peer-close path all
    // arm at the same point and cannot diverge.
    const raw = this.rawSubscriptions.get(requestId);
    const alias = this.session.getSubscription(requestId)?.trackAlias ?? raw?.trackAlias;
    // A subscription sharing its alias leaves it to the others (draft-22 §3.1).
    const aliasStillShared = alias != null && isDraft22(this.session.draftVersion)
      && this.deliverySubscribers22(alias).some((sub) => sub.requestId !== requestId);
    if (alias != null && this.session.getSubscription(requestId)) this.recordSubscriberTerminal(alias, null);
    if (raw) this.detachSharedAlias(raw);
    if (!aliasStillShared && alias != null) this.armSubscriberAliasTeardown(alias);

    // draft-22 §3.4: the fill ends with its subscription.
    const cancelledFills = this.cancelFill(requestId);
    const actions = this.session.unsubscribe(requestId); // Retire before any callback can resume.
    await cancelledFills;
    await this.executeActions(actions);
    if (isRequestStreamDraft(this.session.draftVersion)) {
      // Reset the subscribe request stream; this is the draft-18 cancellation
      // signal (a LOCAL cancel — the response handler ignores the resulting
      // RequestCancelledError, so it surfaces no onError).
      await this.uniPair!.cancelRequest(requestId);
      if (!aliasStillShared && alias != null) {
        // Tombstone already armed above; now early-discard open streams.
        await this.discardOpenStreamsForAlias(alias);
      }
    }
    // Drop the raw subscription for EVERY draft: draft-14/16 has no request-stream
    // close to reclaim it, so without this the subscription object + its onObject
    // callback would leak after unsubscribe.
    if (raw) this.removeRawSubscription(raw);
  }

  /**
   * Close the session. Sends close_connection to the transport.
   *
   * A quiet, intentional local close: it does NOT fire onClose (there is no
   * remote event to report), but it MARKS the connection terminated so the
   * ensuing `transport.closed` fulfillment — which our watcher observes when we
   * close the transport — does not race in a duplicate onClose.
   */
  async close(error?: Varint, reason?: string): Promise<void> {
    // A fatal path may already have closed the transport before application
    // teardown calls close(). Keep one owner for the terminal transport close;
    // concurrent/repeated callers leave that already-owned shutdown untouched.
    if (this._terminated) return;
    // Mark terminated + emitted FIRST so the transport-close watcher stays quiet
    // (a quiet local close fires no onClose, and cannot be upgraded into one).
    freezeStats(this);
    this._terminated = true;
    this._closeEmitted = true;
    this._terminalReport = { code: Number(error ?? 0n), reason: reason ?? '', authoritative: true };
    this.localCloseIsGraceful = error === undefined || BigInt(error) === 0n;
    const actions = this.session.close(error, reason);
    this.failPendingRawSubscriptions(reason ?? 'Session closed');
    // Start transport shutdown before retiring local I/O, while still making
    // every reader and publisher inert before this method first yields.
    const transportClose = this.executeActions(actions);
    // Clean local close leaves control streams to the transport's termination.
    this.clearTerminalState(this.localCloseIsGraceful);
    this.notifyCloseObservers();
    await transportClose;
  }

  /**
   * Send a GOAWAY on the control stream (§10.4) to begin draining the session.
   * This only WRITES the message: it does NOT migrate, reconnect, or start a
   * timeout timer — those remain application/timer concerns. A server MAY supply a
   * `newSessionUri`; a client MUST leave it empty. For draft-18, `requestId` (the
   * smallest peer Request ID that may be unprocessed) is required by the receiver
   * and MUST match the peer's request-id parity. Draft 22 omits this field.
   * @see draft-ietf-moq-transport-18 §10.4
   * @see draft-ietf-moq-transport-22 §9.2
   */
  async sendGoaway(options: { newSessionUri?: string; timeout?: bigint; requestId?: bigint } = {}): Promise<void> {
    const newSessionUri = options.newSessionUri ?? '';

    if (isRequestStreamDraft(this.session.draftVersion)) {
      if (this._role === EndpointRole.CLIENT && newSessionUri.length > 0) {
        throw new MoqtConnectionError(`sendGoaway (draft-${this.session.draftVersion}): a client MUST send a zero-length New Session URI`, { errorSource: 'control', isFatal: false });
      }
      let requestId: bigint | undefined;
      if (!isDraft22(this.session.draftVersion)) {
        if (options.requestId === undefined) {
          throw new MoqtConnectionError('sendGoaway (draft-18): a control-stream GOAWAY requires a Request ID', { errorSource: 'control', isFatal: false });
        }
        // Draft 18 refers to the receiver's requests: server-to-client is even,
        // client-to-server is odd. Draft 22 has no Request ID in GOAWAY.
        const expectedParity = this._role === EndpointRole.SERVER ? 0n : 1n;
        if ((options.requestId & 1n) !== expectedParity) {
          throw new MoqtConnectionError(
            `sendGoaway (draft-18): Request ID ${options.requestId} has the wrong parity for the peer (expected ${expectedParity === 0n ? 'even' : 'odd'})`,
            { errorSource: 'control', isFatal: false },
          );
        }
        requestId = options.requestId;
      }
      const message: Goaway = {
        type: 'GOAWAY', newSessionUri, timeout: options.timeout ?? 0n,
        ...(requestId !== undefined ? { requestId } : {}),
      };
      await this.uniPair!.sendControl(message); // draft-18 control stream is the uni pair
      return;
    }

    // draft-14/16: URI-only GOAWAY on the bidi control stream (unchanged).
    const message: Goaway = {
      type: 'GOAWAY',
      newSessionUri,
      ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    };
    await this.executeActions([{ type: 'send_control', message }]);
  }

  /**
   * Subscribe to a namespace prefix for dynamic track discovery.
   *
   * Opens a new bidirectional stream, sends SUBSCRIBE_NAMESPACE, and
   * starts a background read loop for responses (REQUEST_OK/REQUEST_ERROR,
   * NAMESPACE, NAMESPACE_DONE).
   *
   * @param namespacePrefix The namespace prefix to subscribe to
   * @param subscribeOptions Subscribe options (default: 0)
   * @returns The request ID for this namespace subscription
   * @see draft-ietf-moq-transport-16 §6.1
   */
  async subscribeNamespace(
    namespacePrefix: Uint8Array[],
    subscribeOptions?: Varint,
    options?: AuthorizationOptions,
  ): Promise<bigint> {
    if (this.authorization) {
      namespacePrefix = namespacePrefix.map(field => Uint8Array.from(field));
      options = await this.authorize({ operation: 'SUBSCRIBE_NAMESPACE', namespace: namespacePrefix }, options);
    }
    const { requestId, actions } = this.session.subscribeNamespace(
      namespacePrefix,
      subscribeOptions,
      options,
    );
    if (isRequestStreamDraft(this.session.draftVersion)) {
      // draft-18 §10.18: SUBSCRIBE_NAMESPACE opens a CONTINUING request stream.
      // The first response (REQUEST_OK / REQUEST_ERROR) goes through the normal
      // stamped pipeline; subsequent NAMESPACE / NAMESPACE_DONE are routed to
      // onNamespaceMessage + session.handleNamespaceStreamMessage. The handler is
      // awaited per message, so the first REQUEST_OK fully transitions the
      // subscription to ACTIVE before any NAMESPACE is processed.
      const action = actions.find((a) => a.type === 'open_namespace_stream') as OpenNamespaceStreamAction;
      let closed: Promise<void>;
      try {
        ({ closed } = await this.uniPair!.openContinuingRequest(
          this.transport!,
          action.message,
          (rid, msg, kind) => {
            if (kind === 'first') return this.deliverRequestResponse(msg, rid);
            this.onNamespaceMessage?.(rid, msg as ControlMessage);
            return this.executeActions(this.session.handleNamespaceStreamMessage(rid, msg as ControlMessage));
          },
        ));
      } catch (err) {
        // Request-stream open failed → reclaim the pending namespace subscription.
        await this.executeActions(this.session.handleNamespaceStreamClosed(requestId));
        throw err instanceof Error ? err : new Error(String(err));
      }
      void this.handleNamespaceStreamClosed(requestId, closed);
      return requestId;
    }
    await this.executeActions(actions);
    return requestId;
  }

  /**
   * Background handler for a draft-18 SUBSCRIBE_NAMESPACE response stream ending.
   * FIN or reset retires namespace discovery (§10.18); a stream-ordering
   * PROTOCOL_VIOLATION closes the whole session; any other error is surfaced.
   */
  private async handleNamespaceStreamClosed(requestId: bigint, closed: Promise<void>): Promise<void> {
    try {
      await closed;
    } catch (err) {
      if (err instanceof ProtocolViolationError) {
        this.closeSessionFatal(err.message, this.violationCode(err.code));
        return;
      }
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'control', isFatal: false, ...(err instanceof Error ? { cause: err } : {}),
          ...(err instanceof Error && 'streamErrorCode' in err && typeof err.streamErrorCode === 'number' ? { protocolCode: err.streamErrorCode } : {}) },
      ));
    } finally {
      await this.executeActions(this.session.handleNamespaceStreamClosed(requestId));
    }
  }

  /**
   * Subscribe to tracks within matching namespaces (draft-18 §10.19, draft-18
   * only). Like subscribeNamespace, this opens a CONTINUING bidi request stream:
   * the first REQUEST_OK / REQUEST_ERROR goes through the stamped pipeline, and
   * follow-up PUBLISH_BLOCKED messages are routed to onPublishBlocked +
   * session.handleSubscribeTracksStreamMessage. PUBLISH for matched tracks
   * arrives on its own inbound bidi stream (onPublish), not on this stream.
   *
   * @param namespacePrefix The namespace prefix to match.
   * @returns The request ID for this track subscription.
   */
  async subscribeTracks(namespacePrefix: Uint8Array[], options?: AuthorizationOptions): Promise<bigint> {
    if (this.authorization) {
      namespacePrefix = namespacePrefix.map(field => Uint8Array.from(field));
      options = await this.authorize({ operation: 'SUBSCRIBE_TRACKS', namespace: namespacePrefix }, options);
    }
    const { requestId, actions } = this.session.subscribeTracks(namespacePrefix, options);
    const msg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
    let closed: Promise<void>;
    try {
      ({ closed } = await this.uniPair!.openContinuingRequest(
        this.transport!,
        msg,
        (rid, m, kind) => {
          if (kind === 'first') return this.deliverRequestResponse(m, rid);
          this.onPublishBlocked?.(rid, m as ControlMessage);
          return this.executeActions(this.session.handleSubscribeTracksStreamMessage(rid, m as ControlMessage));
        },
      ));
    } catch (err) {
      // Request-stream open failed → reclaim the pending track subscription.
      await this.executeActions(this.session.handleSubscribeTracksStreamClosed(requestId));
      throw err instanceof Error ? err : new Error(String(err));
    }
    void this.handleSubscribeTracksStreamClosed(requestId, closed);
    return requestId;
  }

  /** Background handler for a SUBSCRIBE_TRACKS response stream ending. */
  private async handleSubscribeTracksStreamClosed(requestId: bigint, closed: Promise<void>): Promise<void> {
    try {
      await closed;
      await this.executeActions(this.session.handleSubscribeTracksStreamClosed(requestId));
    } catch (err) {
      if (err instanceof ProtocolViolationError) {
        this.closeSessionFatal(err.message, this.violationCode(err.code));
        return;
      }
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'control', isFatal: false, ...(err instanceof Error ? { cause: err } : {}),
          ...(err instanceof Error && 'streamErrorCode' in err && typeof err.streamErrorCode === 'number' ? { protocolCode: err.streamErrorCode } : {}) },
      ));
    }
  }

  /**
   * Cancel a namespace subscription.
   *
   * Draft-16 §6.1: Close the bidi stream with FIN.
   * Draft-14 §9.31: Send UNSUBSCRIBE_NAMESPACE on the control stream.
   *
   * @param requestId The request ID of the namespace subscription to cancel
   * @see draft-ietf-moq-transport-16 §6.1
   * @see draft-ietf-moq-transport-14 §9.31
   */
  async cancelNamespace(requestId: bigint): Promise<void> {
    if (this.codec.version === 14) {
      // Draft-14: send UNSUBSCRIBE_NAMESPACE on the control stream
      const actions = this.session.cancelNamespace(requestId);
      await this.executeActions(actions);
      return;
    }

    if (isRequestStreamDraft(this.session.draftVersion)) {
      // draft-18 §10.18: gracefully close the continuing request stream.
      await this.uniPair!.closeContinuingRequest(requestId);
      return;
    }

    // Draft-16: close the bidi stream
    const writer = this.namespaceStreams.get(requestId as bigint);
    if (!writer) return;
    this.namespaceStreams.delete(requestId as bigint);
    this.swallow(() => this.namespaceReaders.get(writer)?.cancel());

    try {
      await writer.close();
    } catch {
      // Stream may already be closed — ignore
    }
    await this.executeActions(this.session.handleNamespaceStreamClosed(requestId));
  }

  /**
   * Cancel a SUBSCRIBE_TRACKS subscription (draft-18 §10.19). Mirrors
   * {@link cancelNamespace}: gracefully closes the continuing request stream
   * (FIN our writable + STOP_SENDING the readable), ending PUBLISH_BLOCKED /
   * PUBLISH continuation. SUBSCRIBE_TRACKS is draft-18-only, so there is no
   * draft-14/16 path. No-op if no such stream is open.
   *
   * @param requestId The request ID of the track subscription to cancel
   */
  async cancelTracks(requestId: bigint): Promise<void> {
    if (isRequestStreamDraft(this.session.draftVersion)) {
      await this.uniPair!.closeContinuingRequest(requestId);
    }
  }

  /**
   * Fetch a range of already-published objects from a track.
   *
   * draft-14/16: sends a Standalone FETCH on the control stream.
   * draft-18: opens its own bidi request stream (like SUBSCRIBE); the FETCH_OK /
   * REQUEST_ERROR reply correlates by stream and is stamped with this requestId.
   *
   * @param namespace Track namespace
   * @param name Track name
   * @param options Fetch range (startGroup, startObject, endGroup, endObject)
   * @returns The request ID for this fetch
   * @see draft-ietf-moq-transport-16 §9.16, draft-ietf-moq-transport-18 §10.12
   */
  async fetch(
    namespace: Uint8Array[],
    name: Uint8Array,
    options: FetchOptions & RequestOwnershipOptions & { receiver?: FetchReceiver },
  ): Promise<bigint> {
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      name = Uint8Array.from(name);
      options = await this.authorize({ operation: 'FETCH', namespace, trackName: name }, options);
    }
    const { receiver, ...ownedOptions } = options;
    const { sessionOptions, onRequestId } = splitOwnership(ownedOptions);
    const { requestId, actions } = this.session.fetch(namespace, name, sessionOptions as FetchOptions);
    this.fetchUpdateTargets.set(this.session.getFetch(requestId)!, { namespace: namespace.map(x => x.slice()), trackName: name.slice() });
    return this.startFetchRequest(requestId, actions, options.groupOrder, onRequestId, receiver);
  }

  private async startFetchRequest(
    requestId: bigint,
    actions: SessionOutboundAction[],
    groupOrder: GroupOrder | undefined,
    onRequestId: RequestOwnershipOptions['onRequestId'],
    receiver: FetchReceiver | undefined,
  ): Promise<bigint> {
    const request = this.session.getFetch(requestId);
    const owner = receiver ? new FetchReceiverState(requestId, receiver) : undefined;
    if (owner) (this.fetchReceivers ??= new Map()).set(requestId, owner);
    try {
      this.invokeOwnershipCallback(requestId, onRequestId,
        () => request !== undefined && this.session.getFetch(requestId) === request);
      // The ownership callback may synchronously cancel or close this request.
      if (owner?.closed) return requestId;
      if (owner) owner.requestStarted = true;
      if (isRequestStreamDraft(this.session.draftVersion)) {
        // draft-18: FETCH opens its own bidi request stream rather than travelling
        // on the control stream. Same machinery as subscribe(). Remember the
        // requested Group Order so the fetch-object decoder can read deltas.
        this.fetchGroupOrder.set(requestId, groupOrder ?? 'ascending');
        const fetchMsg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
        // Roll back the outbound group-order entry on open failure (else a phantom
        // fetch could shape a later object decode / authorize unsolicited data).
        await this.openD18Request(requestId, fetchMsg, () => this.fetchGroupOrder.delete(requestId));
        return requestId;
      }
      await this.emitRequestOrRollback(requestId, async () => {
        try { await this.executeActions(actions); }
        catch (error) {
          if (owner) this.finishFetchReceiver(owner, 'error');
          throw error;
        }
      });
      return requestId;
    } catch (error) {
      if (owner) this.finishFetchReceiver(owner, 'error');
      throw error;
    }
  }

  /**
   * Create a Joining Fetch (§9.16.2 / draft-18 §10.12.2) referencing one of
   * our subscriptions in PENDING or ESTABLISHED state. The publisher derives
   * namespace, name, and range from the referenced subscription's Largest
   * Location, contiguous with (never overlapping) the live delivery.
   *
   * draft-18: opens its own bidi request stream, like {@link fetch}.
   * draft-14/16: travels on the shared control stream.
   *
   * @returns The request ID for this fetch (cancel with {@link fetchCancel}).
   * @throws {SessionError} INVALID_STATE if `joiningRequestId` is not one of
   *   our PENDING/ESTABLISHED subscriptions — nothing is emitted on the wire.
   */
  async joiningFetch(options: JoiningFetchOptions & RequestOwnershipOptions & { receiver?: FetchReceiver }): Promise<bigint> {
    if (this.authorization) {
      const target = this.authorizationTarget(options.joiningRequestId);
      options = await this.authorize({ operation: 'FETCH', existingRequestId: options.joiningRequestId,
        namespace: target.namespace, ...(target.trackName ? { trackName: target.trackName } : {}) }, options);
      if (this.authorizationTarget(options.joiningRequestId).owner !== target.owner) {
        throw new AuthorizationError('Authorization target no longer exists');
      }
    }
    const { receiver, ...ownedOptions } = options;
    const { sessionOptions, onRequestId } = splitOwnership(ownedOptions);
    const { requestId, actions } = this.session.joiningFetch(sessionOptions as JoiningFetchOptions);
    const target = this.authorizationTarget(options.joiningRequestId);
    this.fetchUpdateTargets.set(this.session.getFetch(requestId)!, { namespace: target.namespace.map(x => x.slice()), trackName: target.trackName!.slice() });
    return this.startFetchRequest(requestId, actions, options.groupOrder, onRequestId, receiver);
  }

  /**
   * Resolve an incoming Joining Fetch against the subscription's SAVED
   * Joining Location — the Largest Location this publisher communicated in
   * SUBSCRIBE_OK (§9.16.2.1 / d18 §5.1). Back-fills the session's fetch
   * range and returns the standalone-equivalent range in the FETCH wire
   * convention (endLocation.object is one-past the last delivered object) —
   * serve exactly `[startLocation, endLocation)` then {@link acceptFetch}
   * with this `endLocation`. Throws when no Joining Location was ever
   * communicated: the compliant answer to such a join is REQUEST_ERROR
   * INVALID_RANGE, never a range derived from a later head.
   */
  resolveJoiningFetch(
    requestId: bigint,
  ): { startLocation: { group: bigint; object: bigint }; endLocation: { group: bigint; object: bigint } } {
    return this.session.resolveIncomingJoiningFetch(requestId);
  }

  /** Publisher-side: supply the CURRENT Largest Location per subscription —
   *  required on draft-18 so a Forward 0→1 REQUEST_UPDATE_OK can communicate
   *  (and the session save) the new Joining Location (§5.1). */
  setFetchLargestLocationProvider(provider: (fetchRequestId: bigint) => { group: bigint; object: bigint } | null): void {
    this.session.setFetchLargestLocationProvider(provider);
  }

  setLargestLocationProvider(provider: (subscriptionRequestId: bigint) => { group: bigint; object: bigint } | null): void {
    this.session.setLargestLocationProvider(provider);
  }

  /**
   * Stop a draft-22 fill (§3.4) without touching its subscription: STOP_SENDING on
   * the fill fetch stream if it is open, or discard it when it arrives. The
   * subscription keeps delivering live objects.
   *
   * @param requestId the Request ID that asked for the fill (a SUBSCRIBE's or a
   *   REQUEST_UPDATE's); a SUBSCRIBE's Request ID stops every fill of that subscription
   */
  async cancelFill(requestId: bigint): Promise<void> {
    const targets = new Set<bigint>([requestId, ...this.session.expectedFillsOf(requestId)]);
    for (const [fillId, fill] of this.fillStreams) {
      if (fill.subscriptionId === requestId) targets.add(fillId);
    }
    const discards: Promise<void>[] = [];
    for (const fillId of targets) {
      const open = this.fillStreams.get(fillId);
      if (open === undefined) {
        // One-shot marker: the FETCH_HEADER handler discards the late fill stream.
        if (this.session.cancelFillRequest(fillId)) this.recentlyCancelledFetches.set(fillId, false);
        this.pendingFillHeaders.get(fillId)?.finish(false);
        continue;
      }
      this.fillStreams.delete(fillId);
      const reader = this.dataStreamReaders.get(open.streamId);
      if (reader) discards.push(this.discardLocalReader(open.streamId, reader, new Error('fill cancelled')));
    }
    await Promise.all(discards);
  }

  private settleFillHeaders(): void {
    for (const [requestId, pending] of this.pendingFillHeaders) {
      if (!this.session.isFillResponsePending(requestId)) {
        pending.finish(this.session.fillSubscriptionFor(requestId) !== undefined);
      }
    }
  }

  private async waitForFillResponse(requestId: bigint, streamId: bigint): Promise<boolean> {
    if (this.pendingFillHeaders.has(requestId)) throw new ProtocolViolationError(`Second fill stream for request ${requestId}`);
    if (this.pendingFillHeaders.size >= MoqtConnection.MAX_PENDING_ALIASES) return false;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), this.joiningFetchTimeoutMs);
      const finish = (accepted: boolean): void => {
        clearTimeout(timer);
        this.pendingFillHeaders.delete(requestId);
        resolve(accepted);
      };
      this.pendingFillHeaders.set(requestId, { streamId, finish });
    });
  }

  private finishFetchReceiver(owner: FetchReceiverState, terminal: DataStreamTerminal): void {
    if (this.fetchReceivers?.get(owner.requestId) !== owner) return;
    this.fetchReceivers.delete(owner.requestId);
    owner.finish(terminal);
  }

  private finishFetchReceiverData(owner: FetchReceiverState, streamId: bigint, terminal: DataStreamTerminal): void {
    if (this.fetchReceivers?.get(owner.requestId) !== owner) return;
    if (this.fetchStreams.get(owner.requestId) === streamId) {
      this.fetchStreams.delete(owner.requestId);
      this.fetchGroupOrder.delete(owner.requestId);
      this.session.handleFetchStreamFinished(owner.requestId);
    }
    // Data may finish before the response. Keep only the response registration.
    if (owner.exclusive && this.session.getFetch(owner.requestId)) {
      owner.finish(terminal);
      if (terminal !== 'fin') this.swallow(() => this.fetchCancel(owner.requestId));
    } else this.finishFetchReceiver(owner, terminal);
    this.swallow(() => this.closeCompletedFetchRequest(owner.requestId));
  }

  private async failFetchReceiver(owner: FetchReceiverState): Promise<void> {
    if (this.fetchReceivers?.get(owner.requestId) !== owner) return;
    const fetch = this.session.getFetch(owner.requestId);
    const actions = fetch ? this.session.fetchCancel(owner.requestId) : [];
    const stopped = this.fenceFetchCancellation(owner.requestId, fetch?.dataFinished ?? false);
    this.finishFetchReceiver(owner, 'error');
    try { await this.executeActions(actions); }
    finally { await this.cancelFetchTransport(owner.requestId, stopped); }
  }



  /** Receipt identity belongs to the parsed Object and actual FETCH stream. */
  private observeFetchObject(requestId: bigint, streamId: bigint, object: MoqtObject,
    reader: ReadableStreamDefaultReader<Uint8Array>, receiver?: FetchReceiverState): boolean {
    const receipts = this.objectReceiptObservers;
    if (!receipts) return true;
    receipts.receiveFetch(object, requestId, streamId, this.receptionTokens?.get(object) ?? null);
    // Receipt observers are external callbacks: cancellation/close must win
    // before either request-owned or generic delivery, including buffered data.
    if (this._terminated || this.locallyDiscardedReaders.has(reader)
        || this.recentlyCancelledFetches.has(requestId) || receiver?.closed) {
      receipts.discard(object, 'late');
      return false;
    }
    return true;
  }

  private async receiveFetchObject(owner: FetchReceiverState, object: MoqtObject): Promise<boolean> {
    const result = await owner.receive(object);
    if (result.kind === 'read-error') throw result.error;
    if (result.kind === 'failed') {
      this.swallow(() => this.failFetchReceiver(owner));
      return false;
    }
    return result.kind === 'accepted' && !owner.closed;
  }

  /**
   * Cancel an ordinary fetch. Draft-14/16 sends FETCH_CANCEL and stops its data
   * stream. Draft-18/22 cancels the request and data streams without a control
   * message. Use cancelFill() for a draft-22 fill, which has no FETCH request.
   */
  async fetchCancel(requestId: bigint): Promise<void> {
    const unsentReceiver = this.fetchReceivers?.get(requestId);
    if (unsentReceiver && !unsentReceiver.requestStarted) {
      if (!this.session.rollbackUnsentRequest(requestId)) this.session.rollbackRequest(requestId);
      this.finishFetchReceiver(unsentReceiver, 'local-discard');
      return;
    }
    // §5.2: the fetch may already have ended (its data stream FIN'd/reset → reclaimed
    // by handleFetchStreamFinished, or a REQUEST_ERROR). Cancelling a fetch that is
    // already gone is a NO-OP, not an error — makes fetchCancel idempotent and safe
    // to call racing the terminal.
    const fetch = this.session.getFetch(requestId);
    if (fetch === undefined) return;
    const dataFinished = fetch.dataFinished;
    // Revoke core ownership before backend cancellation can reenter this method.
    const actions = this.session.fetchCancel(requestId);
    // §10.13: install the late-stream cancellation marker SYNCHRONOUSLY — BEFORE any
    // await below — so a data stream arriving during the teardown awaits is discarded
    // (see the FETCH_HEADER handler), never delivered to onObject. The marker is
    // LOSSLESS (no cap / no eviction): a late data stream may be arbitrarily delayed,
    // so forgetting a cancellation would turn its late stream into a §9.1 false close.
    // It is the SOLE provenance for "a stream for a fetch WE cancelled" — a missing
    // marker means the stream is NOT a cancelled fetch (completed / unknown / wrong
    // request kind) and is a protocol violation. Consumed one-shot on the late stream.
    const dataStop = this.fenceFetchCancellation(requestId, dataFinished);
    const receiver = this.fetchReceivers?.get(requestId);
    if (receiver) this.finishFetchReceiver(receiver, 'local-discard');
    await this.executeActions(actions);
    await this.cancelFetchTransport(requestId, dataStop);
  }

  private fenceFetchCancellation(requestId: bigint, dataFinished = false): { opened: boolean; stopped: Promise<void> } {
    if (!dataFinished) this.recentlyCancelledFetches.set(requestId, this.fetchReceivers?.get(requestId)?.exclusive ?? false);
    const streamId = this.fetchStreams.get(requestId);
    const reader = streamId === undefined ? undefined : this.dataStreamReaders.get(streamId);
    // Start physical cancellation before finalization can release/remove the reader.
    const stopped = streamId !== undefined && reader
      ? this.discardLocalReader(streamId, reader, new Error('FETCH cancelled')) : Promise.resolve();
    return { opened: streamId !== undefined, stopped };
  }

  private async cancelFetchTransport(requestId: bigint, dataStop: { opened: boolean; stopped: Promise<void> }): Promise<void> {
    if (isRequestStreamDraft(this.session.draftVersion)) {
      // A FETCH still waiting for its request stream is never sent, so no
      // data stream can come for it: drop the late-stream marker again.
      if (this.uniPair!.isRequestOpening(requestId)) this.recentlyCancelledFetches.delete(requestId);
      // §3.3.2: cancel the bidi request stream (STOP_SENDING + RESET_STREAM).
      // This is a LOCAL cancel, so the request-stream response handler ignores
      // the resulting RequestCancelledError (no onError, no unhandled rejection).
      await this.uniPair!.cancelRequest(requestId);
    }

    // Also STOP_SENDING the fetch DATA stream if one is open (both drafts).
    await dataStop.stopped;
    if (dataStop.opened) {
      this.fetchStreams.delete(requestId as bigint);
      // The known open response stream is torn down HERE, so the marker that guards a
      // NOT-yet-arrived late stream is redundant for it — CONSUME it. Cancelling a
      // reader blocked in read() ends the loop via `done` WITHOUT revisiting the
      // loop-top marker check, and the finalizer does not clear it either, so a
      // lossless marker would otherwise linger forever. Keep the marker only when NO
      // response stream has appeared yet (streamId === undefined) — then it is still
      // needed to discard the eventual late stream.
      this.recentlyCancelledFetches.delete(requestId as bigint);
    }
    // draft-18 per-request group-order state is no longer needed.
    this.fetchGroupOrder.delete(requestId as bigint);
  }

  /**
   * Query the status of a track without creating a subscription.
   *
   * draft-14/16: sends TRACK_STATUS on the control stream.
   * draft-18: TRACK_STATUS is the first and only message on its own bidi request
   * stream (§10.14); the topology FINs our writable after sending. The response
   * (REQUEST_OK — a.k.a. TRACK_STATUS_OK — or REQUEST_ERROR) correlates by stream
   * and is stamped with this requestId, then routed through the normal pipeline.
   *
   * @param namespace Track namespace
   * @param name Track name
   * @returns The request ID for this query
   * @see draft-ietf-moq-transport-16 §9.19, draft-ietf-moq-transport-18 §10.14
   */
  async trackStatus(
    namespace: Uint8Array[],
    name: Uint8Array,
    options?: AuthorizationOptions & RequestOwnershipOptions,
  ): Promise<bigint> {
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      name = Uint8Array.from(name);
      options = await this.authorize({ operation: 'TRACK_STATUS', namespace, trackName: name }, options);
    }
    // A response — or a GOAWAY on this very request stream — can legally arrive
    // before the caller's `await` continuation runs, so ownership must be
    // registrable BEFORE any bytes go out, as for subscribe() and fetch().
    const { sessionOptions, onRequestId } = splitOwnership(options);
    const { requestId, actions } = this.session.trackStatus(namespace, name, sessionOptions);
    this.invokeOwnershipCallback(requestId, onRequestId);
    if (isRequestStreamDraft(this.session.draftVersion)) {
      const msg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
      await this.openD18Request(requestId, msg);
      return requestId;
    }
    await this.executeActions(actions);
    return requestId;
  }

  /**
   * Send STOP_SENDING on an incoming data stream.
   *
   * §10.4.3: "A subscriber MAY send a QUIC STOP_SENDING frame for a
   * subgroup stream if the Group or Subgroup is no longer of interest
   * to it. The publisher SHOULD respond with RESET_STREAM."
   *
   * @param streamId The stream to stop receiving from
   * @param error Error code (e.g., CANCELLED=0x1)
   * @see draft-ietf-moq-transport-16 §10.4.3
   */
  async stopSending(streamId: bigint, error: Varint): Promise<void> {
    await this.executeActions([
      { type: 'stop_sending' as const, streamId, error },
    ]);
  }

  // ─── Publisher Operations ───────────────────────────────────────

  /**
   * Advertise a namespace that this endpoint can publish on.
   *
   * draft-14/16: sends PUBLISH_NAMESPACE on the control stream.
   * draft-18: PUBLISH_NAMESPACE opens its own bidi request stream (§10.15) and the
   * stream STAYS OPEN — unlike TRACK_STATUS it is not one-shot: §10.9 allows a
   * later REQUEST_UPDATE and §3.3.2 makes withdrawal a stream cancellation. The
   * response (REQUEST_OK — a.k.a. PUBLISH_NAMESPACE_OK — or REQUEST_ERROR) is
   * stamped with this requestId and routed through the normal pipeline.
   *
   * @param namespace The namespace to advertise
   * @returns The request ID for this namespace publication
   * @see draft-ietf-moq-transport-16 §6.2, draft-ietf-moq-transport-18 §10.15
   */
  async publishNamespace(namespace: Uint8Array[], options?: AuthorizationOptions): Promise<bigint> {
    if (this.authorization) {
      namespace = namespace.map(field => Uint8Array.from(field));
      options = await this.authorize({ operation: 'PUBLISH_NAMESPACE', namespace }, options);
    }
    const { requestId, actions } = this.session.publishNamespace(namespace, options);
    if (isRequestStreamDraft(this.session.draftVersion)) {
      const msg = (actions.find((a) => a.type === 'send_control') as SendControlAction).message;
      await this.openD18Request(requestId, msg);
      return requestId;
    }
    await this.executeActions(actions);
    return requestId;
  }

  /**
   * Withdraw an announced namespace — stops serving new subscriptions.
   * The namespace must have been accepted (REQUEST_OK / PUBLISH_NAMESPACE_OK).
   *
   * draft-14/16: emits PUBLISH_NAMESPACE_DONE on the control stream.
   * draft-18: PUBLISH_NAMESPACE_DONE was removed (§3.3.2) — withdrawal cancels the
   * PUBLISH_NAMESPACE request stream (RESET_STREAM + STOP_SENDING). No control
   * bytes are written; local state is terminated by the session.
   *
   * @param requestId The request ID from publishNamespace()
   * @see draft-ietf-moq-transport-16 §9.22, draft-ietf-moq-transport-18 §3.3.2
   */
  async publishNamespaceDone(requestId: bigint): Promise<void> {
    const actions = this.session.publishNamespaceDone(requestId);
    if (isRequestStreamDraft(this.session.draftVersion)) {
      // Terminate local state (no send_control action) and cancel the request
      // stream — that cancellation IS the draft-18 withdrawal signal.
      await this.executeActions(actions);
      await this.uniPair!.cancelRequest(requestId);
      return;
    }
    await this.executeActions(actions);
  }

  /**
   * Accept an incoming subscription request from a remote subscriber, sending
   * SUBSCRIBE_OK and transitioning the subscription to ESTABLISHED.
   *
   * draft-18 writes SUBSCRIBE_OK on the inbound SUBSCRIBE's own bidi request stream
   * (also the PUBLISH_OK shorthand for an inbound PUBLISH); draft-14/16 send it on
   * the control stream.
   *
   * `options` (draft-18) may carry SUBSCRIBE_OK `parameters` and `trackProperties`
   * (§2.5); non-empty Track Properties on draft-14/16 throw. The two-argument form
   * remains valid.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE
   * @param trackAlias The track alias to assign
   * @param options Optional `{ parameters?, trackProperties? }`
   * @see draft-ietf-moq-transport-16 §9.10, draft-ietf-moq-transport-18 §10.8
   */
  async acceptSubscribe(
    requestId: bigint,
    trackAlias: bigint,
    options?: { parameters?: Parameters; trackProperties?: TrackProperties },
  ): Promise<void> {
    if (this._terminated) throw new Error('Connection closed');
    // Role check: an inbound PUBLISH (publish-initiated) makes US the SUBSCRIBER —
    // accepting it must NOT authorize us to publish on its alias. Only an inbound
    // SUBSCRIBE (we are the publisher) grants publisher data-plane authority.
    const incoming = this.session.getIncomingSubscription(requestId);
    const isPublishInitiated = incoming?.isPublishInitiated ?? false;
    // For an inbound PUBLISH the alias is fixed by the publisher on the wire — the
    // acceptance MUST NOT rebind it to a different value.
    if (isPublishInitiated && incoming?.trackAlias !== undefined && trackAlias !== incoming.trackAlias) {
      throw new MoqtConnectionError(
        `acceptSubscribe alias ${trackAlias} does not match the PUBLISH's advertised alias ${incoming.trackAlias}`,
        { errorSource: 'control', isFatal: false },
      );
    }
    const actions = this.session.acceptSubscribe(requestId, trackAlias, options);
    this.finalizeInboundFill(requestId, options?.parameters);
    // §5.1: the acceptance may itself force a session close (e.g. the superseded-set
    // is at capacity, §5.1). Then there is no acceptance to report — execute the
    // close, settle parked joins as NOT accepted, and reject rather than resolving
    // as success.
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      this.notifyClose(closeAction, 'acceptSubscribe forced a session close');
      await this.settleParkedJoins(requestId, false);
      throw new MoqtConnectionError(
        `acceptSubscribe closed the session: ${closeAction.reason}`,
        { errorSource: 'control', isFatal: true },
      );
    }
    // §10.11: authorize publisher data-plane ops (openSubgroup / sendObject /
    // sendDatagram) on this alias ONLY for an inbound SUBSCRIBE we serve — never for
    // an inbound PUBLISH, where we are the subscriber.
    if (!isPublishInitiated) {
      this.addPublisherAliasRequest(trackAlias, requestId);
      this.rememberPublisherSubgroupTimeout(requestId, actions);
    }
    // §8: for an inbound PUBLISH (we are the subscriber), COMPUTE the effective
    // timeout by combining the publisher's Track-Property timeouts (captured at bind)
    // with OUR PUBLISH_OK Message Parameters — but DEFER committing it until the
    // PUBLISH_OK write SUCCEEDS. The provisional (publisher-only) value stays in
    // aliasDeliveryTimeoutMs meanwhile, so a rollback after a failed write arms the
    // guard with a value the publisher DID receive, not our unsent subscriber timeout.
    let commitTimeout: (() => void) | undefined;
    if (isPublishInitiated) {
      const pub = this.inboundPublishTimeouts.get(requestId);
      this.inboundPublishTimeouts.delete(requestId);
      if (pub) {
        const subObj = this.paramTimeoutMs(options?.parameters, 0x02n);
        const subSub = this.paramTimeoutMs(options?.parameters, 0x06n);
        const eff = this.combineDeliveryTimeoutMs(pub.obj, pub.sub, subObj, subSub);
        commitTimeout = () => {
          if (this.session.getIncomingSubscription(requestId) !== incoming) return;
          if (eff > 0) this.aliasDeliveryTimeoutMs.set(trackAlias, eff);
          else this.aliasDeliveryTimeoutMs.delete(trackAlias);
        };
      }
    }
    // §5.1: run the NON-response actions (e.g. a cancel_request tearing down a
    // local SUBSCRIBE this PUBLISH supersedes) BEFORE writing the acceptance. The
    // session has already deleted that local subscription synchronously, so if the
    // acceptance write below rejects, the adapter-side teardown (reject the pending
    // subscribeTrack(), reset its request stream) must still have run — otherwise
    // its promise and stream leak.
    const nonResponse = actions.filter((a) => a.type !== 'send_control');
    if (nonResponse.length > 0) await this.executeActions(nonResponse);
    // §10.8: the acceptance response (SUBSCRIBE_OK / REQUEST_OK) rides the inbound
    // request's OWN bidi stream on draft-18. The Session already transitioned the
    // subscription to ESTABLISHED, so if that write REJECTS the peer never received
    // acceptance — roll back to avoid a ghost established subscription with live
    // routing and a publisher-alias association, and PROPAGATE the failure (this
    // acceptance did not succeed).
    let handled: boolean;
    try {
      handled = await this.writeInboundRequestResponse(requestId, actions);
    } catch (err) {
      if (this.session.getIncomingSubscription(requestId) === incoming) await this.rollbackFailedAcceptance(requestId, trackAlias, isPublishInitiated);
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (handled) {
      if (incoming && this.cancelledPublications.has(incoming)) throw new Error('Publication cancelled during acceptance');
      commitTimeout?.(); // PUBLISH_OK reached the peer — now commit the combined timeout
      await this.flushDeferredUpdateResponses(requestId);
      await this.settleParkedJoins(requestId, true);
      this.acceptPublishHold(requestId, trackAlias);
      return;
    }
    // draft-14/16: the send_control response(s) ride the control stream (the
    // non-response actions already ran above — do not repeat them). The Session
    // has ALREADY transitioned this subscription to ESTABLISHED and installed
    // alias authority, so a control-stream write failure here is fail-closed,
    // not merely propagated: the peer never received the acceptance, and a
    // broken control stream cannot carry a correction. Roll the acceptance back
    // and close the session rather than leave a ghost established subscription
    // with live routing that the peer knows nothing about.
    try {
      await this.executeActions(actions.filter((a) => a.type === 'send_control'));
    } catch (err) {
      // Close the session FIRST and synchronously: rollback can await stream
      // cancellation (an inbound PUBLISH resets its request stream), and if
      // that hangs, a session we already know is unrecoverable must not stay
      // open waiting for it. Fail-closed means closed before anything awaited.
      this.closeSessionFatal(
        `control-stream write failed while accepting request ${requestId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.rollbackFailedAcceptance(requestId, trackAlias, isPublishInitiated);
      throw err instanceof Error ? err : new Error(String(err));
    }
    commitTimeout?.(); // control-stream PUBLISH_OK sent — commit the combined timeout
    await this.flushDeferredUpdateResponses(requestId);
    await this.settleParkedJoins(requestId, true);
    this.acceptPublishHold(requestId, trackAlias);
  }

  /**
   * Roll back an inbound subscription whose acceptance response failed to write
   * (§10.8). The peer never received SUBSCRIBE_OK / REQUEST_OK, so no established
   * subscription, publish routing, or publisher-alias association may survive:
   * terminate the request in the Session (§11.4.1), drop the publisher-alias
   * association, remove any inbound PUBLISH route (aborting the context suppresses
   * the normal onClosed cleanup that would otherwise remove it — without this, late
   * objects on the alias would keep reaching the application), and reset the stream.
   * The caller re-throws so the failed acceptance is not reported as success.
   */
  private async rollbackFailedAcceptance(requestId: bigint, trackAlias: bigint, isPublishInitiated: boolean): Promise<void> {
    this.removePublisherAliasRequest(trackAlias, requestId);
    // For an inbound PUBLISH, tear down its route AND arm a bounded late-object
    // guard SYNCHRONOUSLY (before the first await), exactly like the inbound-FIN
    // teardown — a subgroup opened BEFORE the failed PUBLISH_OK and delivered after
    // would otherwise fall through to the connection-level onObject. Owner-checked
    // so a reused alias's newer publication is untouched.
    const ownsRoute = isPublishInitiated && this.publishAliasForRequest(requestId) === trackAlias
      && !this.aliasHasOtherSubscriber(trackAlias, requestId);
    if (isPublishInitiated) this.removePublishAliasMember(trackAlias, requestId);
    if (ownsRoute) this.armTerminatedAlias(trackAlias, null, /* strict */ false); // drops route + installs guard
    this.inboundPublishTimeouts.delete(requestId);
    await this.executeActions(this.session.handleInboundRequestClosed(requestId));
    const ctx = this.inboundRequestContexts.get(requestId);
    this.inboundRequestContexts.delete(requestId);
    if (ownsRoute) await this.discardOpenStreamsForAlias(trackAlias);
    if (ctx) { try { await ctx.abort(); } catch { /* already torn down */ } }
  }

  /** Write update responses deferred behind the subscribe's first response (§10.8), FIFO. */
  private async flushDeferredUpdateResponses(subRequestId: bigint): Promise<void> {
    const queued = this.deferredUpdateResponses.get(subRequestId);
    if (!queued) return;
    this.deferredUpdateResponses.delete(subRequestId);
    const ctx = this.inboundRequestContexts.get(subRequestId);
    if (!ctx) { this.deferredForwardResumes.delete(subRequestId); return; } // stream already gone — nothing to write to
    for (const msg of queued) {
      try { await ctx.writeMessage(msg); }
      catch { this.deferredForwardResumes.delete(subRequestId); break; /* stream torn down */ }
    }
    if (this.deferredForwardResumes.delete(subRequestId)) this.notifyForwardChange({ kind: 'subscribe', requestId: subRequestId }, true);
  }

  /**
   * draft-18: if `requestId` names an inbound request stream, write its response
   * (SUBSCRIBE_OK / FETCH_OK / REQUEST_OK / REQUEST_ERROR) on THAT stream — not
   * the control stream — and return true. Otherwise return false so the caller
   * uses the normal path. When `finalize` is set (one-shot requests such as
   * TRACK_STATUS), FIN our writable, seal the stream, and drop the context.
   */
  private async writeInboundRequestResponse(
    requestId: bigint,
    actions: SessionOutboundAction[],
    finalize = false,
  ): Promise<boolean> {
    this.settlePublicationLifetimes();
    if (!isRequestStreamDraft(this.session.draftVersion)) return false;
    const ctx = this.inboundRequestContexts.get(requestId);
    if (!ctx) return false;
    const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
    if (!send) return false;
    await ctx.writeMessage(send.message);
    if (finalize) {
      ctx.seal();           // any further inbound message is a protocol violation
      await ctx.terminate(); // FIN our writable + STOP_SENDING the readable (§3.3.2)
      this.inboundRequestContexts.delete(requestId);
    }
    return true;
  }

  /**
   * Reject an incoming subscription request from a remote subscriber, sending
   * REQUEST_ERROR and transitioning the subscription to TERMINATED.
   *
   * draft-18 writes REQUEST_ERROR on the inbound request's own bidi stream (also
   * used to reject an inbound PUBLISH); draft-14/16 send it on the control stream.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE
   * @param errorCode Error code (see §13.4)
   * @param reason Human-readable error reason
   * @see draft-ietf-moq-transport-16 §9.8, draft-ietf-moq-transport-18 §10.6
   */
  async rejectSubscribe(requestId: bigint, errorCode: bigint, reason: string): Promise<void> {
    // Capture the context BEFORE any await: the subscriber may react to the
    // REQUEST_ERROR by FINning its side immediately, and that close event
    // removes the map entry mid-flow — the terminal FIN below must still run.
    const rejectedCtx = this.inboundRequestContexts.get(requestId);
    // §10.11: rejecting an inbound PUBLISH we are the subscriber of — tear down its
    // route AND arm a late-object guard SYNCHRONOUSLY (before session.rejectSubscribe
    // deletes the state and before the response-write await), so a subgroup object
    // in flight after the REQUEST_ERROR cannot reach the rejected publication
    // callback. Owner-checked so a reused alias's newer publication is untouched.
    const incoming = this.session.getIncomingSubscription(requestId);
    const pubAlias = incoming?.isPublishInitiated ? incoming.trackAlias : undefined;
    const ownsRoute = pubAlias !== undefined && this.publishAliasForRequest(requestId) === pubAlias
      && !this.aliasHasOtherSubscriber(pubAlias, requestId);
    if (pubAlias !== undefined) this.removePublishAliasMember(pubAlias, requestId);
    if (ownsRoute) this.armTerminatedAlias(pubAlias, null, /* strict */ false);
    const actions = this.session.rejectSubscribe(requestId, errorCode, reason);
    this.inboundPublishTimeouts.delete(requestId);
    if (await this.writeInboundRequestResponse(requestId, actions)) {
      // §10.8: REQUEST_ERROR is the subscription's first AND terminal response
      // — flush deferred update acknowledgements behind it, then close BOTH
      // directions (FIN our writable, STOP_SENDING the readable): a rejected
      // request stream must not stay half-open holding context or credit.
      await this.flushDeferredUpdateResponses(requestId);
      if (ownsRoute) await this.discardOpenStreamsForAlias(pubAlias);
      if (rejectedCtx) {
        rejectedCtx.seal();
        try { await rejectedCtx.terminate(); } catch { /* peer already tore it down */ }
        this.inboundRequestContexts.delete(requestId);
      }
      await this.settleParkedJoins(requestId, false);
      return;
    }
    await this.executeActions(actions);
    if (ownsRoute) await this.discardOpenStreamsForAlias(pubAlias);
    await this.flushDeferredUpdateResponses(requestId);
    await this.settleParkedJoins(requestId, false);
  }

  /**
   * Accept an incoming FETCH (§10.12). draft-18 writes FETCH_OK (no wire Request
   * ID) on the FETCH's own bidi request stream; draft-14/16 send it on the
   * control stream. Omitted metadata promises the known requested coverage;
   * pass the actual End Location for a shorter response, and explicit metadata
   * until a joining range is resolved. End Location may be full-uint64.
   * FETCH response data is sent separately
   * via openFetchStream / sendFetchObject / sendFetchEndOfRange.
   *
   * @param requestId The request ID from the incoming FETCH
   * @param options FETCH_OK metadata (endOfTrack, endLocation, parameters)
   * @see draft-ietf-moq-transport-18 §10.13
   */
  async acceptFetch(requestId: bigint, options?: FetchAcceptOptions): Promise<void> {
    const actions = this.session.acceptFetch(requestId, options);
    // §10.13: the Session has already transitioned the fetch to TRANSFERRING. On
    // draft-18 the FETCH_OK rides the fetch's OWN bidi request stream, so if that
    // write REJECTS the peer never received acceptance — roll back (drop the session
    // fetch, revoke openFetchStream authorization, abort any response stream already
    // opened before FETCH_OK) so no ghost accepted fetch survives, then propagate.
    try {
      if (await this.writeInboundRequestResponse(requestId, actions)) {
        await this.finishServedFetchRequest22(requestId);
        return;
      }
    } catch (err) {
      await this.rollbackFailedFetchAcceptance(requestId);
      throw err instanceof Error ? err : new Error(String(err));
    }
    await this.executeActions(actions);
  }

  private async finishServedFetchRequest22(requestId: bigint): Promise<void> {
    if (!isDraft22(this.session.draftVersion) || this.session.getIncomingFetch(requestId)) return;
    const ctx = this.inboundRequestContexts.get(requestId);
    if (!ctx || ctx.openerKind !== 'fetch') return;
    this.inboundFetchGroupOrder.delete(requestId);
    this.fetchServeReserved.delete(requestId);
    // Section 6.4.2.2: the responder FINs once its work is complete. Waiting
    // for the requester's FIN here can deadlock two otherwise finished peers.
    await ctx.finish();
    if (ctx.peerFinished && this.inboundRequestContexts.get(requestId) === ctx) {
      this.inboundRequestContexts.delete(requestId);
      await ctx.terminate();
    }
  }

  /**
   * Roll back an inbound FETCH whose FETCH_OK failed to write (§10.13). Mirrors
   * {@link rollbackFailedAcceptance}: the peer never saw acceptance, so revoke the
   * openFetchStream authorization, abort any response stream already opened (opening
   * before FETCH_OK is allowed, §10.12), terminate the fetch in the Session
   * (§11.4.1), and tear the request stream down. The caller re-throws.
   */
  private async rollbackFailedFetchAcceptance(requestId: bigint): Promise<void> {
    this.inboundFetchGroupOrder.delete(requestId);
    this.fetchServeReserved.delete(requestId);
    await this.abortFetchStreamsForRequest(requestId, 'fetch acceptance failed');
    await this.executeActions(this.session.handleInboundRequestClosed(requestId));
    const ctx = this.inboundRequestContexts.get(requestId);
    this.inboundRequestContexts.delete(requestId);
    if (ctx) { try { await ctx.abort(); } catch { /* already torn down */ } }
  }

  /**
   * SYNCHRONOUSLY detach every open FETCH response stream serving `requestId` from
   * the registry and return their writers. After this returns, sendFetchObject() /
   * closeFetchStream() for those streams find no entry and fail — so a cancellation
   * takes effect BEFORE any teardown await, closing the window in which a serve call
   * could still write to a cancelled fetch. The caller aborts the returned writers.
   */
  private detachFetchStreamsForRequest(requestId: bigint): WritableStreamDefaultWriter<Uint8Array>[] {
    const writers: WritableStreamDefaultWriter<Uint8Array>[] = [];
    for (const [streamId, st] of [...this.fetchOutgoingStreams]) {
      // §3.4.1: ending a subscription resets its open fill streams, including
      // those a REQUEST_UPDATE asked for under its own Request ID.
      if (st.requestId !== requestId && st.fillOf !== requestId) continue;
      this.removeOutgoingFetchStream(streamId);
      writers.push(st.writer);
    }
    return writers;
  }

  private removeOutgoingFetchStream(streamId: bigint): void {
    const state = this.fetchOutgoingStreams.get(streamId);
    this.fetchOutgoingStreams.delete(streamId);
    if (state?.fillOf !== undefined) {
      this.servedFills.delete(state.requestId);
      this.inboundFetchGroupOrder.delete(state.requestId);
      this.fetchServeReserved.delete(state.requestId);
      const open = this.openSubgroupsByRequest.get(state.fillOf);
      open?.delete(streamId);
      if (open?.size === 0) this.openSubgroupsByRequest.delete(state.fillOf);
    }
  }

  /** Detach (synchronously) + abort every open FETCH response stream for `requestId`. */
  private readonly fetchAborts = new Map<bigint, Promise<{ status: 'aborted' | 'already-terminal' }>>();
  private readonly fetchAbortReasons = new Map<bigint, Error>();
  private readonly retiredIncomingFetches = new Set<bigint>();

  private retireIncomingFetch(id: bigint): void {
    this.retiredIncomingFetches.add(id);
    if (this.retiredIncomingFetches.size > 256) this.retiredIncomingFetches.delete(this.retiredIncomingFetches.values().next().value!);
  }

  /**
   * Abort an accepted or accepting incoming FETCH on drafts 18 and 22. Revokes
   * further sends synchronously and resets its response and request directions,
   * including late response allocations. `streamErrorCode` is an unsigned 32-bit
   * code, defaulting to CANCELLED (0x1); use MALFORMED_TRACK (0x12) for that case.
   * `aborted` means local completion, not peer acknowledgement; a completed or
   * winning response FIN returns `already-terminal`. Concurrent calls join.
   * Unaccepted or unrelated IDs and invalid codes reject without mutation, as
   * does an absent or throwing createStreamError. An unproven reset or allocation
   * after the one-second bound closes the session with INTERNAL_ERROR. Sibling
   * requests and the live subscription of a Joining FETCH remain unaffected.
   * @see draft-ietf-moq-transport-18 §2.4.2
   * @see draft-ietf-moq-transport-22 §12.1
   */
  abortIncomingFetch(requestId: bigint, options?: { streamErrorCode?: number }): Promise<{ status: 'aborted' | 'already-terminal' }> {
    const pending = this.fetchAborts.get(requestId);
    if (pending) return pending;
    const code = options?.streamErrorCode ?? 1;
    if (!isRequestStreamDraft(this.session.draftVersion) || requestId < 0n || requestId > (1n << 64n) - 1n
        || !Number.isSafeInteger(code) || code < 0 || code > 0xffffffff) return Promise.reject(new Error('Invalid FETCH abort'));
    if (this.retiredIncomingFetches.has(requestId)) return Promise.resolve({ status: 'already-terminal' });
    if (!this.session.getIncomingFetch(requestId)?.responseSent) return Promise.reject(new Error('Request is not an accepted incoming FETCH'));
    let reason: Error;
    try {
      if (!this.transport?.createStreamError) throw new Error('createStreamError is unavailable');
      reason = this.transport.createStreamError(code, new Error('Incoming FETCH aborted'));
    } catch (error) { return Promise.reject(error); }
    this.fetchAbortReasons.set(requestId, reason);
    const ctx = this.inboundRequestContexts.get(requestId)!;
    let finWon = false;
    const closing = [...this.fetchOutgoingStreams.values()].some(state => state.requestId === requestId && state.closing);
    const data = this.failFetchUpdate(requestId, reason, () => { finWon = true; });
    let requestReset = false;
    const abortRequest = () => ctx.abort(reason, this.transport?.resetSendStream?.bind(this.transport), () => { requestReset = true; });
    const request = closing ? undefined : abortRequest();
    void request?.catch(() => {});
    const operation = data.then(async () => {
      if (this._terminated) throw new Error('Could not prove FETCH reset');
      if (finWon) return { status: 'already-terminal' } as const;
      this.inboundRequestContexts.delete(requestId);
      if (!await this.allFulfilledWithin([(request ?? abortRequest()).then(() => true, () => false)], MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
        if (!requestReset) this.closeSessionInternalError('Could not prove FETCH request reset');
        throw new Error('Could not prove FETCH request reset');
      }
      this.retireIncomingFetch(requestId);
      this.fetchServeReserved.delete(requestId);
      return { status: 'aborted' } as const;
    }).finally(() => {
      this.fetchAborts.delete(requestId);
      if (!this.openingFetches.has(requestId)) this.fetchAbortReasons.delete(requestId);
    });
    this.fetchAborts.set(requestId, operation);
    return operation;
  }

  private async failFetchUpdate(requestId: bigint, reason = new Error('FETCH update failed'), finWon?: () => void): Promise<void> {
    // d18 §10.9.1 / d22 §9.5.1: failed FETCH updates reset their data stream.
    this.session.handleInboundRequestClosed(requestId);
    this.inboundFetchGroupOrder.delete(requestId);
    const resets: Promise<boolean>[] = [];
    const opening = this.openingFetches.get(requestId);
    if (opening) resets.push(opening.then(() => true, () => true));
    for (const [id, state] of this.fetchOutgoingStreams) {
      if (state.requestId !== requestId) continue;
      this.removeOutgoingFetchStream(id);
      if (state.closing && finWon) resets.push(state.closing.then(() => { finWon(); return true; }, () => true));
      try {
        resets.push((this.transport?.resetSendStream
          ? this.transport.resetSendStream(state.writer, reason, state.closing)
          : state.writer.abort(reason)).then(() => true, () => false));
      } catch { resets.push(Promise.resolve(false)); }
    }
    if (!await this.allFulfilledWithin(resets, MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
      this.closeSessionInternalError('Failed FETCH update could not reset its data stream');
    }
  }

  private async abortFetchStreamsForRequest(requestId: bigint, reason: string): Promise<void> {
    for (const writer of this.detachFetchStreamsForRequest(requestId)) {
      try { await writer.abort(reason); } catch { /* already torn down */ }
    }
  }

  /**
   * Reject an incoming FETCH with REQUEST_ERROR (§10.6). draft-18 writes it on
   * the FETCH's own bidi request stream; draft-14/16 use the control stream.
   *
   * @param requestId The request ID from the incoming FETCH
   * @param errorCode Error code (see §13.4)
   * @param reason Human-readable error reason
   */
  async rejectFetch(requestId: bigint, errorCode: bigint, reason: string): Promise<void> {
    const actions = this.session.rejectFetch(requestId, errorCode, reason);
    // §10.13: rejection DEAUTHORIZES the FETCH — drop its group-order entry so a
    // later openFetchStream() for it is refused, AND abort any response stream the
    // application already opened. openFetchStream() is explicitly allowed BEFORE
    // FETCH_OK (§10.12), so a rejection must revoke an in-flight stream too — merely
    // blocking future opens would leave earlier ones writable and let unsolicited
    // fetch data reach a peer that received only REQUEST_ERROR.
    this.inboundFetchGroupOrder.delete(requestId);
    this.fetchServeReserved.delete(requestId);
    await this.abortFetchStreamsForRequest(requestId, 'fetch rejected');
    // finalize: a rejected FETCH's request stream is done — close both
    // directions rather than leaving the context and reader pending (§3.3.2).
    if (await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true)) return;
    await this.executeActions(actions);
  }

  /**
   * Accept an incoming TRACK_STATUS (§10.14, TRACK_STATUS_OK). draft-18 writes
   * REQUEST_OK on the TRACK_STATUS's own bidi request stream and then FINs it
   * (one-shot); draft-14/16 send it on the control stream.
   *
   * The second argument is backwards-compatible: it may be the legacy `Parameters`
   * map, or a {@link TrackStatusAcceptOptions} carrying `parameters` and/or
   * draft-18 `trackProperties` (§2.5). Non-empty Track Properties on draft-14/16
   * throw.
   *
   * @param requestId The request ID from the incoming TRACK_STATUS
   * @param paramsOrOptions REQUEST_OK parameters, or `{ parameters?, trackProperties? }`
   */
  async acceptTrackStatus(
    requestId: bigint,
    paramsOrOptions: Parameters | TrackStatusAcceptOptions = new Map(),
  ): Promise<void> {
    const actions = this.session.acceptTrackStatus(requestId, paramsOrOptions);
    if (await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true)) return;
    await this.executeActions(actions);
  }

  /**
   * Reject an incoming TRACK_STATUS with REQUEST_ERROR (§10.14). draft-18 writes
   * it on the TRACK_STATUS's own bidi request stream and then FINs it; draft-14/16
   * use the control stream.
   *
   * @param requestId The request ID from the incoming TRACK_STATUS
   * @param errorCode Error code (see §13.4)
   * @param reason Human-readable error reason
   */
  async rejectTrackStatus(requestId: bigint, errorCode: bigint, reason: string): Promise<void> {
    const actions = this.session.rejectTrackStatus(requestId, errorCode, reason);
    if (await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true)) return;
    await this.executeActions(actions);
  }

  /**
   * Accept an incoming SUBSCRIBE_NAMESPACE (§10.18). Writes REQUEST_OK on the
   * request's own bidi stream and KEEPS it open so NAMESPACE / NAMESPACE_DONE can
   * be announced via sendNamespace / sendNamespaceDone.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE_NAMESPACE
   * @param params REQUEST_OK parameters (usually empty)
   */
  async acceptSubscribeNamespace(requestId: bigint, params: Parameters = new Map()): Promise<void> {
    const actions = this.session.acceptSubscribeNamespace(requestId, params);
    if (await this.writeInboundRequestResponse(requestId, actions)) return;
    await this.executeActions(actions);
  }

  /**
   * Reject an incoming SUBSCRIBE_NAMESPACE (§10.18). Writes REQUEST_ERROR on the
   * request's own bidi stream, then FINs / seals / drops the context.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE_NAMESPACE
   * @param errorCode Error code (see §13.4)
   * @param reason Human-readable error reason
   */
  async rejectSubscribeNamespace(requestId: bigint, errorCode: bigint, reason: string): Promise<void> {
    const actions = this.session.rejectSubscribeNamespace(requestId, errorCode, reason);
    if (await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true)) return;
    await this.executeActions(actions);
  }

  /**
   * Announce a matching namespace on an accepted incoming SUBSCRIBE_NAMESPACE
   * stream (NAMESPACE, §10.18). Written on that request stream, not uni control;
   * the stream stays open for further announcements.
   *
   * @param requestId The request ID of the incoming SUBSCRIBE_NAMESPACE
   * @param suffix The namespace suffix (appended to the subscribed prefix)
   */
  async sendNamespace(requestId: bigint, suffix: Uint8Array[]): Promise<void> {
    const actions = this.session.sendNamespace(requestId, suffix);
    if (await this.writeInboundRequestResponse(requestId, actions)) return;
    await this.executeActions(actions);
  }

  /**
   * Publisher-side: write NAMESPACE_DONE for a previously announced suffix on the
   * existing SUBSCRIBE_NAMESPACE stream (d18 §10.17–10.18). Both endpoints withdraw
   * only that suffix; the subscription stays active for future namespace updates.
   *
   * @param requestId The request ID of the incoming SUBSCRIBE_NAMESPACE
   * @param suffix The namespace suffix to withdraw
   */
  async sendNamespaceDone(requestId: bigint, suffix: Uint8Array[]): Promise<void> {
    const actions = this.session.sendNamespaceDone(requestId, suffix);
    if (await this.writeInboundRequestResponse(requestId, actions)) return;
    await this.executeActions(actions);
  }

  /**
   * Accept an incoming SUBSCRIBE_TRACKS (§10.19). Writes REQUEST_OK on the
   * request's own bidi stream and KEEPS it open for PUBLISH / PUBLISH_BLOCKED.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE_TRACKS
   * @param params REQUEST_OK parameters (usually empty)
   */
  async acceptSubscribeTracks(requestId: bigint, params: Parameters = new Map()): Promise<void> {
    const actions = this.session.acceptSubscribeTracks(requestId, params);
    if (await this.writeInboundRequestResponse(requestId, actions)) return;
    await this.executeActions(actions);
  }

  /**
   * Reject an incoming SUBSCRIBE_TRACKS (§10.19). Writes REQUEST_ERROR on the
   * request's own bidi stream, then FINs / seals / drops the context.
   *
   * @param requestId The request ID from the incoming SUBSCRIBE_TRACKS
   * @param errorCode Error code (see §13.4)
   * @param reason Human-readable error reason
   */
  async rejectSubscribeTracks(requestId: bigint, errorCode: bigint, reason: string): Promise<void> {
    const actions = this.session.rejectSubscribeTracks(requestId, errorCode, reason);
    if (await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true)) return;
    await this.executeActions(actions);
  }

  /**
   * Report a Track that cannot be served within an accepted incoming
   * SUBSCRIBE_TRACKS (PUBLISH_BLOCKED, §10.20). Written on the request's own bidi
   * stream; the stream stays open. Throws if the request is not yet accepted.
   *
   * @param requestId The request ID of the incoming SUBSCRIBE_TRACKS
   * @param suffix The namespace suffix of the blocked track (appended to the prefix)
   * @param trackName The blocked track's name
   */
  async sendPublishBlocked(requestId: bigint, suffix: Uint8Array[], trackName: Uint8Array): Promise<void> {
    const actions = this.session.sendPublishBlocked(requestId, suffix, trackName);
    if (await this.writeInboundRequestResponse(requestId, actions)) return;
    await this.executeActions(actions);
  }

  /**
   * Send PUBLISH_DONE for an established subscription.
   *
   * Terminates the subscription from the publisher side, signalling
   * that no more objects will be sent.
   *
   * @param requestId The request ID of the subscription
   * @param statusCode Status code (see PublishDoneCode)
   * @param reason Human-readable reason
   * @see draft-ietf-moq-transport-16 §9.15
   */
  /**
   * d18 §10.11: an UNSUCCESSFUL subscription REQUEST_UPDATE terminates the
   * subscription with PUBLISH_DONE(UPDATE_FAILED) — a DETERMINISTIC
   * adapter-owned transaction:
   *  1. SYNCHRONOUS entry: the publisher generation is bumped, open subgroup
   *     streams are RESET, and the alias association is retired — from this
   *     point no new subgroup/datagram operation can reserve (beginPublishOp
   *     refuses a retired association) and any open already past its
   *     reservation self-invalidates when its transport stream resolves.
   *  2. Explicit per-request completion BARRIER: every already-reserved
   *     operation settles (or self-aborts) before the terminal — no
   *     event-loop polling, no arbitrary turn counts.
   *  3. Only then: PUBLISH_DONE(UPDATE_FAILED) with the truthful Stream
   *     Count, written and sealed on the correct request stream.
   * Failure policy: ONLY a proven already-terminated outcome (the session no
   * longer knows the subscription — a concurrent terminal won) is benign;
   * a missing DONE or an unproven send-side end closes the session. Once DONE
   * is written, a proven FIN or reset ends the request; receive-side cleanup
   * failures stay local (d22 §6.6).
   */
  private readonly publisherTerminals = new Map<bigint, Promise<void>>();
  private readonly malformedTerminations = new Map<bigint, Promise<MalformedPublicationTerminationResult>>();
  private readonly publisherResetReasons = new Map<bigint, Error>();

  /**
   * Terminate an accepted downstream SUBSCRIBE or outgoing PUBLISH on drafts
   * 18 and 22. Fences opens, resets its data streams with MALFORMED_TRACK (0x12),
   * then writes PUBLISH_DONE(MALFORMED_TRACK) and FIN. Concurrent calls join.
   * `done-written` means local write and FIN completion, not peer acknowledgement;
   * joining an active failed-update terminal also reports `done-written` with
   * that winning code. `already-terminal` joins an ordinary or completed terminal
   * without another DONE.
   * Unknown IDs and incoming PUBLISHes reject. An absent or throwing binding
   * createStreamError rejects before mutation. Unproven data resets or DONE
   * writes close the session with INTERNAL_ERROR. A failed FIN stays local if
   * reset proves that send direction ended; receive-only cleanup failure also
   * rejects locally. Cleanup waits are bounded by one second per phase.
   * @see draft-ietf-moq-transport-18 §2.4.2
   * @see draft-ietf-moq-transport-22 §12.1
   */
  terminateMalformedPublication(requestId: bigint): Promise<MalformedPublicationTerminationResult> {
    const pending = this.malformedTerminations.get(requestId);
    if (pending) return pending;
    const terminal = this.publisherTerminals.get(requestId) ?? this.failedUpdateTerminations.get(requestId);
    if (terminal) {
      const status = this.failedUpdateTerminations.has(requestId) ? 'done-written' : 'already-terminal';
      const joined = terminal.then<MalformedPublicationTerminationResult>(() => {
        if (status === 'done-written' && this.publisherOpsTerminal) throw new Error('Session closed during terminal');
        return { status };
      }).finally(() => { this.malformedTerminations.delete(requestId); });
      this.malformedTerminations.set(requestId, joined);
      return joined;
    }
    if (!isRequestStreamDraft(this.session.draftVersion) || this.publishAliasForRequest(requestId) !== undefined
        || this.publisherSubscriptionForRequest(requestId)?.state !== SubscriptionState.ESTABLISHED) return Promise.reject(new Error('Unknown downstream publication'));
    let reason: Error;
    try {
      if (!this.transport?.createStreamError) throw new Error('createStreamError is unavailable');
      reason = this.transport.createStreamError(0x12, new Error('Malformed track'));
    } catch (error) { return Promise.reject(error); }
    this.publisherResetReasons.set(requestId, reason);
    const operation = this.runFailedUpdateTermination(requestId, 'Malformed track', 0x12n).then(() => {
      if (this.publisherOpsTerminal) throw new Error('Session closed during malformed termination');
      return { status: 'done-written' } as const;
    }).finally(() => { this.malformedTerminations.delete(requestId); this.publisherResetReasons.delete(requestId); });
    this.malformedTerminations.set(requestId, operation);
    this.publisherTerminals.set(requestId, operation.then(() => {}));
    void this.publisherTerminals.get(requestId)!.catch(() => {});
    return operation;
  }

  private completeFailedSubscriptionUpdate(existingRequestId: bigint, reason: string): Promise<void> {
    // SINGLE-FLIGHT: a concurrent invocation joins the in-flight transaction
    // — exactly one PUBLISH_DONE, no duplicate close, no leaked waiter.
    const inFlight = this.failedUpdateTerminations.get(existingRequestId) ?? this.publisherTerminals.get(existingRequestId);
    if (inFlight) return inFlight;
    const writing = this.runFailedUpdateTermination(existingRequestId, reason);
    const txn = writing.catch(() => {}).finally(() => { this.failedUpdateTerminations.delete(existingRequestId); });
    this.failedUpdateTerminations.set(existingRequestId, txn);
    this.publisherTerminals.set(existingRequestId, writing);
    return txn;
  }

  private async runFailedUpdateTermination(existingRequestId: bigint, reason: string, statusCode = 0x8n): Promise<void> {
    // EVERY phase below is bounded: a reserved publisher operation that never
    // settles, or a terminal write that never completes, must not strand the
    // transaction — its only permitted outcomes are one PUBLISH_DONE or a
    // closed session.
    //
    // §5.1.1: "MUST NOT send it until it has closed all related streams." An
    // abort that rejected or never settled leaves an OPEN transport stream (an
    // unreachable JS writer is still open, and its deferred FIN could reach the
    // peer AFTER the terminal), so PUBLISH_DONE is forbidden. resetPublisher-
    // StreamsOrFail closes the session; return IMMEDIATELY rather than first
    // awaiting the operation barrier, which has nothing left to guard.
    if (!await this.resetPublisherStreamsOrFail(existingRequestId, 'failed-update termination')) return;
    if (!await this.opSettledWithin(
      this.awaitPublisherOpsSettled(existingRequestId), MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
      this.closeSessionInternalError(
        `failed-update termination for request ${existingRequestId}: reserved publisher operations did not `
        + `settle within ${MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS}ms — closing the session instead of `
        + `sending PUBLISH_DONE (§5.1.1)`,
      );
      return;
    }
    if (this.publisherOpsTerminal) return;   // barrier settled by terminal shutdown
    // REVALIDATE after the barrier: nothing related may remain before the
    // terminal — an operation that registered in the pre-latch window is
    // swept by a second synchronous pass.
    const leftovers = [...this.outgoingStreams].some(([, st]) => st.subscriptionRequestId === existingRequestId);
    if (leftovers || (this.openSubgroupsByRequest.get(existingRequestId)?.size ?? 0) > 0) {
      if (!await this.resetPublisherStreamsOrFail(existingRequestId, 'failed-update termination sweep')) return;
      if (!await this.opSettledWithin(
        this.awaitPublisherOpsSettled(existingRequestId), MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
        this.closeSessionInternalError(
          `failed-update termination for request ${existingRequestId}: swept publisher operations did not `
          + `settle within ${MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS}ms — closing the session (§5.1.1)`,
        );
        return;
      }
      if (this.publisherOpsTerminal) return;
    }
    // The benign-outcome proof is captured BEFORE the terminal runs:
    // session.publishDone removes the subscription before the stream write,
    // so checking afterwards would misread OUR OWN failed write as a
    // concurrent termination.
    const existedBefore = this.session.getIncomingSubscription(existingRequestId) !== undefined
      || this.session.getOutgoingPublish(existingRequestId) !== undefined;
    try {
      // Bounded: a terminal write that never settles leaves the peer believing
      // the subscription is established — split-brain — so treat not-settling
      // exactly like a write failure.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.writePublishDone(existingRequestId, varint(statusCode), reason, { reason: this.publisherResetReasons.get(existingRequestId) ?? new Error(reason), resetSendStream: this.transport?.resetSendStream?.bind(this.transport) }),
          new Promise<never>((_resolve, reject) => {
            if (!isRequestStreamDraft(this.session.draftVersion)) timer = setTimeout(
              () => reject(new Error(`PUBLISH_DONE did not settle within ${MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS}ms`)),
              MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (existedBefore && !(err instanceof PublisherTerminalFailure && err.ended)) {
        this.closeSessionInternalError(
          `failed-update termination could not complete for request ${existingRequestId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
      // else: PROVEN already terminated before we started — the goal state held.
    }
  }

  /**
   * Write PUBLISH_DONE and FIN after all data streams and opens have completed.
   * Completion is local, not peer acknowledgement. A failed write or FIN rejects
   * with its original error after initiating request-local reset and STOP_SENDING;
   * cleanup errors never replace it. Receive-only cleanup failure after a written
   * DONE and FIN is ignored. Cleanup waits are bounded; siblings remain usable.
   */
  publishDone(requestId: bigint, statusCode: Varint, reason: string): Promise<void> {
    if (this.malformedTerminations.has(requestId) || this.failedUpdateTerminations.has(requestId)) {
      return Promise.reject(new Error('Publication is terminating'));
    }
    let admitted = false;
    const completion = this.writePublishDone(requestId, statusCode, reason, {
      reason: new Error(reason), resetSendStream: this.transport?.resetSendStream?.bind(this.transport),
    }, () => { admitted = true; }).catch(error => {
      if (error instanceof PublisherTerminalFailure) {
        if (error.receiveOnly) return;
        throw error.original;
      }
      throw error;
    });
    if (admitted) this.publisherTerminals.set(requestId, completion);
    return completion;
  }

  private async writePublishDone(requestId: bigint, statusCode: Varint, reason: string, terminal?: PublisherTerminalOptions, admit?: () => void): Promise<void> {
    // §10.11: PUBLISH_DONE is the terminal message AND carries the total Stream
    // Count — it is refused while data streams for this subscription remain
    // open OR an open/datagram-write operation is still in flight (a
    // synchronous reservation, so this check cannot race a deferred stream
    // creation). Close/await them first; their count is already included.
    const open = this.openSubgroupsByRequest.get(requestId);
    const inFlight = this.pendingPublishOps.get(requestId) ?? 0;
    if ((open && open.size > 0) || inFlight > 0) {
      throw new MoqtConnectionError(
        `publishDone: ${(open?.size ?? 0)} open + ${inFlight} in-flight data operation(s) for request ${requestId} — finish them before PUBLISH_DONE (§10.11)`,
        { errorSource: 'control', isFatal: false },
      );
    }
    const actions = this.session.publishDone(requestId, statusCode, reason);
    admit?.();
    this.openSubgroupsByRequest.delete(requestId);
    // Terminal — retire the alias into the bounded LRU (a later send is still
    // refused) so per-subscription churn does not accumulate for the session.
    this.retirePublisherRequest(requestId);
    // draft-18 §10.11: PUBLISH_DONE has no wire Request ID — it is written on the
    // subscription's own bidi request stream (an accepted inbound SUBSCRIBE),
    // then the stream is sealed and fully closed (FIN + STOP_SENDING). Not the
    // uni control stream.
    if (isRequestStreamDraft(this.session.draftVersion)) {
      const ctx = this.inboundRequestContexts.get(requestId);
      if (ctx) {
        const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
        try {
          if (terminal && send) await ctx.finishPublisher(send.message, terminal);
          else {
            if (send) await ctx.writeMessage(send.message);
            ctx.seal();
            await ctx.terminate();
          }
        } finally { this.inboundRequestContexts.delete(requestId); }
        return;
      }
      // Outbound PUBLISH (§10.10): PUBLISH_DONE rides the PUBLISH request stream we
      // opened, then the stream is FIN'd and dropped. Not the uni control stream.
      if (this.uniPair!.hasRequestStream(requestId)) {
        const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
        await this.uniPair!.finishRequest(requestId, send?.message, terminal);
        return;
      }
    }
    await this.executeActions(actions);
  }

  /**
   * Resolve the publisher-side subscription serving `trackAlias`, when the
   * alias was associated via acceptSubscribe() / publish(). Returns undefined
   * for an unassociated alias (raw data-plane use with no subscription — the
   * legacy behavior, unaccounted). A known alias whose subscription is gone or
   * TERMINATED yields `sub: undefined` — the caller must refuse to send.
   */
  private publisherSubscriptionForAlias(
    trackAlias: bigint,
    selectedRequestId?: bigint,
  ): { requestId: bigint; sub: SubscriptionStateMachine | undefined } | undefined {
    const requests = this.publisherAliasRequests.get(trackAlias);
    if (selectedRequestId === undefined && requests && requests.size > 1) {
      throw new MoqtConnectionError(`Track alias ${trackAlias} is shared; specify requestId for publisher ownership`, { errorSource: 'data' });
    }
    const requestId = selectedRequestId ?? requests?.values().next().value;
    if (selectedRequestId !== undefined && !requests?.has(selectedRequestId)) {
      return { requestId: selectedRequestId, sub: undefined };
    }
    if (requestId === undefined) {
      // A recently-retired alias: still refuse sends (sub undefined) so a
      // post-termination open is rejected, until it ages out of the bounded LRU.
      const retired = this.retiredPublisherAliases.get(trackAlias);
      if (retired !== undefined) return { requestId: retired, sub: undefined };
      return undefined; // unassociated (never ours, or aged out) — legacy path
    }
    const sub = this.publisherSubscriptionForRequest(requestId);
    if (sub && sub.state === SubscriptionState.TERMINATED) return { requestId, sub: undefined };
    return { requestId, sub };
  }

  private addPublisherAliasRequest(alias: bigint, requestId: bigint): void {
    const requests = this.publisherAliasRequests.get(alias) ?? new Set<bigint>();
    requests.add(requestId);
    this.publisherAliasRequests.set(alias, requests);
    this.retiredPublisherAliases.delete(alias);
  }

  private removePublisherAliasRequest(alias: bigint, requestId: bigint): void {
    const requests = this.publisherAliasRequests.get(alias);
    requests?.delete(requestId);
    if (requests?.size === 0) this.publisherAliasRequests.delete(alias);
  }

  /** Publisher-side subscription state for an adapter-owned request ID. */
  private publisherSubscriptionForRequest(requestId: bigint): SubscriptionStateMachine | undefined {
    return this.session.getIncomingSubscription(requestId)
      ?? this.session.getOutgoingPublish(requestId);
  }

  /**
   * Retire a publisher subscription's alias on termination: move it from the
   * active map into the bounded retired LRU (still refused), and drop its
   * generation. Evicts the oldest retired alias past the cap so cumulative
   * subscription churn stays bounded.
   */
  private retirePublisherRequest(requestId: bigint): void {
    if (!this.publisherTerminals.has(requestId)) this.publisherTerminals.set(requestId, Promise.resolve());
    if (this.publisherTerminals.size > MoqtConnection.MAX_RETIRED_PUBLISHER_ALIASES) {
      this.publisherTerminals.delete(this.publisherTerminals.keys().next().value!);
    }
    this.revokePublisherFills(requestId);
    for (const [alias, requests] of this.publisherAliasRequests) {
      if (!requests.has(requestId)) continue;
      this.removePublisherAliasRequest(alias, requestId);
      if (requests.size > 0) continue;
      if (this.retiredPublisherAliases.size >= MoqtConnection.MAX_RETIRED_PUBLISHER_ALIASES) {
        const oldest = this.retiredPublisherAliases.keys().next().value;
        if (oldest !== undefined) this.retiredPublisherAliases.delete(oldest);
      }
      this.retiredPublisherAliases.set(alias, requestId);
      break;
    }
    // NOTE: publisherGeneration is NOT deleted here — an in-flight openSubgroup
    // captured before cancellation still checks it. It is bounded separately by
    // {@link boundPublisherGeneration}, which only evicts entries with no
    // pending op so an in-flight generation is never lost.
  }

  private revokePublisherFills(requestId: bigint): void {
    for (const [fillId, fill] of this.inboundFillRequests) {
      if (fill.subscriptionId === requestId) this.inboundFillRequests.delete(fillId);
    }
    for (const [fillId, subscriptionId] of this.servedFills) {
      if (subscriptionId !== requestId) continue;
      this.servedFills.delete(fillId);
      this.inboundFetchGroupOrder.delete(fillId);
      this.fetchServeReserved.delete(fillId);
    }
  }

  /** Cap publisherGeneration: evict the oldest entry that has no pending op. */
  private boundPublisherGeneration(): void {
    if (this.publisherGeneration.size <= MoqtConnection.MAX_RETIRED_PUBLISHER_ALIASES) return;
    for (const rid of this.publisherGeneration.keys()) {
      if (!this.pendingPublishOps.has(rid)) { this.publisherGeneration.delete(rid); break; }
    }
  }

  private readonly publisherRefusals = new WeakMap<Error, { reason: keyof SessionStats['sendTotals']['objectsRefusedByReason']; requestId: bigint }>();

  /** Preserve the guard's error; only Object callers consume its refusal metadata. */
  private publisherRefusal(error: MoqtConnectionError, reason: keyof SessionStats['sendTotals']['objectsRefusedByReason'] | undefined, requestId: bigint): MoqtConnectionError {
    if (reason) this.publisherRefusals.set(error, { reason, requestId });
    return error;
  }

  /**
   * Begin a publisher data-plane operation on `trackAlias`: refuse if the
   * subscription is terminated, terminating, or has Forward State 0, else
   * SYNCHRONOUSLY reserve the in-flight slot (so a concurrent publishDone sees
   * it and refuses) and return the association. Balanced by
   * {@link endPublishOp} in a finally.
   */
  private beginPublishOp(
    trackAlias: bigint,
    what: string,
    requestId?: bigint,
  ): { requestId: bigint; sub: SubscriptionStateMachine; generation: number } {
    const assoc = this.publisherSubscriptionForAlias(trackAlias, requestId);
    // The public API documents trackAlias as coming from acceptSubscribe() /
    // publish(). An UNKNOWN alias (never associated, or aged out of the retired
    // LRU) is rejected — never silently published with no accounting.
    if (!assoc) {
      throw new MoqtConnectionError(
        `${what}: unknown track alias ${trackAlias} — not from acceptSubscribe()/publish()`,
        { errorSource: 'data' },
      );
    }
    if (!assoc.sub) {
      const known = this.publisherAliasRequests.get(trackAlias)?.has(assoc.requestId)
        || this.retiredPublisherAliases.get(trackAlias) === assoc.requestId
        || this.session.publicationSendOwner(assoc.requestId)?.trackAlias === trackAlias;
      throw this.publisherRefusal(new MoqtConnectionError(
        `${what}: the subscription for track alias ${trackAlias} is terminated — no further objects (§10.11)`,
        { errorSource: 'data' },
      ), known ? 'ended' : undefined, assoc.requestId);
    }
    if (this.publisherOpsTerminal || this.terminatingPublisherRequests.has(assoc.requestId)) {
      throw this.publisherRefusal(new MoqtConnectionError(
        `${what}: the subscription for track alias ${trackAlias} is terminating — no further objects (§10.11)`,
        { errorSource: 'data' },
      ), 'ended', assoc.requestId);
    }
    if (assoc.sub.forwardState !== ForwardState.ACTIVE) {
      throw this.publisherRefusal(new MoqtConnectionError(
        `${what}: the subscription for track alias ${trackAlias} has Forward State 0 — no Objects may be sent (§5.1)`,
        { errorSource: 'data' },
      ), 'paused', assoc.requestId);
    }
    this.pendingPublishOps.set(assoc.requestId, (this.pendingPublishOps.get(assoc.requestId) ?? 0) + 1);
    // Capture the generation now — and SEED the entry so that a later missing
    // entry is unambiguous: it can only mean terminal teardown cleared the
    // map, which must read as NOT-current (never as the default generation).
    if (!this.publisherGeneration.has(assoc.requestId)) this.publisherGeneration.set(assoc.requestId, 0);
    const generation = this.publisherGeneration.get(assoc.requestId)!;
    return { requestId: assoc.requestId, sub: assoc.sub, generation };
  }

  /** Whether the captured op is still current and permitted to send Objects.
   *  A missing entry means terminal teardown cleared the map — STALE, never
   *  the default generation. A Forward=0 transition while an async open is
   *  pending also invalidates it before any Object data can be emitted. */
  private publisherOpCurrent(requestId: bigint, generation: number): boolean {
    if (this.publisherOpsTerminal) return false;
    const current = this.publisherGeneration.get(requestId);
    if (current === undefined) return false;
    const sub = this.publisherSubscriptionForRequest(requestId);
    return current === generation
      && !this.terminatingPublisherRequests.has(requestId)
      && sub !== undefined
      && sub.state !== SubscriptionState.TERMINATED
      && sub.forwardState === ForwardState.ACTIVE;
  }

  /** Release an in-flight publisher operation reserved by {@link beginPublishOp}. */
  private endPublishOp(requestId: bigint | undefined): void {
    if (requestId === undefined) return;
    const n = (this.pendingPublishOps.get(requestId) ?? 0) - 1;
    if (n > 0) {
      this.pendingPublishOps.set(requestId, n);
    } else {
      // Last in-flight op released — NOW the generation map may be bounded (its
      // entry no longer needs preserving to invalidate this op). Deferred here from
      // abortPublisherStreamsForRequest so a live reservation is never dropped early.
      this.pendingPublishOps.delete(requestId);
      this.boundPublisherGeneration();
      // The termination barrier (if armed) settles exactly here — every
      // reserved operation has completed or self-invalidated.
      const waiters = this.publishOpWaiters.get(requestId);
      if (waiters) {
        this.publishOpWaiters.delete(requestId);
        for (const w of waiters) w();
      }
    }
  }

  /**
   * DETERMINISTIC completion barrier: resolves once every already-reserved
   * publisher operation for `requestId` has settled (each self-invalidates
   * against a bumped generation on resolve). Never polls the event loop.
   */
  private awaitPublisherOpsSettled(requestId: bigint): Promise<void> {
    if ((this.pendingPublishOps.get(requestId) ?? 0) === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const w = this.publishOpWaiters.get(requestId) ?? [];
      w.push(resolve);
      this.publishOpWaiters.set(requestId, w);
    });
  }

  /**
   * §5.1.1: the subscriber cancelled a subscription — RESET_STREAM every
   * publisher subgroup stream still open for it and drop the stream accounting.
   * The alias→request association is retained so a subsequent openSubgroup /
   * sendDatagram is refused (terminated), never silently accepted.
   */
  /**
   * Reset every open publisher stream for `requestId` (§5.1.1) and report
   * whether ALL of them were proven reset within
   * {@link PUBLISHER_ABORT_DEADLINE_MS}.
   *
   * @returns true when every transport reset was proven — the only state in which
   *   PUBLISH_DONE is permitted (§5.1.1: "MUST NOT send it until it has closed
   *   all related streams"). false when a reset rejected or did not settle:
   *   an unreachable JS writer is still an OPEN transport stream whose pending
   *   FIN could reach the peer after the terminal, so the caller must fail
   *   closed rather than announce a clean end.
   */
  private async abortPublisherStreamsForRequest(requestId: bigint): Promise<boolean> {
    // ALL ownership transfer happens SYNCHRONOUSLY, before the first await:
    //  1. the TERMINATING latch — beginPublishOp/sendObject reject from this
    //     exact instant (an interleaved open during a held writer-abort must
    //     not slip in and capture the post-bump generation as "current");
    //  2. the generation bump — any open already past its reservation
    //     self-invalidates when its transport stream resolves;
    //  3. alias retirement — no alias→request association remains;
    //  4. the open-stream accounting is detached (entries removed) so a
    //     racing sendObject cannot find a writer.
    if (this.terminatingPublisherRequests.size >= MoqtConnection.MAX_TERMINATING_PUBLISHER_REQUESTS) {
      const oldest = this.terminatingPublisherRequests.values().next().value;
      if (oldest !== undefined) this.terminatingPublisherRequests.delete(oldest);
    }
    this.terminatingPublisherRequests.add(requestId);
    this.publisherGeneration.set(requestId, (this.publisherGeneration.get(requestId) ?? 0) + 1);
    this.retirePublisherRequest(requestId);
    const open = this.openSubgroupsByRequest.get(requestId);
    this.openSubgroupsByRequest.delete(requestId);
    const aborts: Array<Promise<boolean>> = [];
    if (open) {
      for (const sid of [...open]) {
        const st = this.outgoingStreams.get(sid) ?? this.fetchOutgoingStreams.get(sid);
        if (st) {
          if ('cancelDeliveryTimer' in st) st.cancelDeliveryTimer?.();
          if ('resetting' in st && st.resetting) {
            // §5.1.1: fulfilled FIN also proves the stream closed.
            aborts.push(st.resetting.then(() => true, () => Boolean('finFulfilled' in st && st.finFulfilled)));
            continue;
          }
          this.outgoingStreams.delete(sid);
          this.removeOutgoingFetchStream(sid);
          // INITIATE every cancellation before awaiting any individual one.
          // A backend can normalize its reset evidence (browser WebTransport
          // §7.4 rejects an interrupted FIN after a successful reset). Without
          // that contract, only abort fulfillment proves the reset (§5.1.1).
          const reason = this.publisherResetReasons.get(requestId) ?? new Error('subscription cancelled — RESET_STREAM (§5.1.1)');
          try {
            aborts.push(
              this.observePublisherReset(st, reason, () => this.transport?.resetSendStream
                ? this.transport.resetSendStream(st.writer, reason, 'fin' in st ? st.fin : st.closing)
                : st.writer.abort(reason))
                .then(() => true, () => Boolean('finFulfilled' in st && st.finFulfilled)),
            );
          } catch {
            aborts.push(Promise.resolve(false));
          }
        }
      }
    }
    // BOUNDED: see PUBLISHER_ABORT_DEADLINE_MS. A generic sink's hung FIN can
    // defer abort indefinitely; terminalization must still reach a terminal, but an
    // unproven reset forbids PUBLISH_DONE (§5.1.1), so report the outcome and
    // let the caller fail closed instead of claiming the streams are closed.
    const allReset = await this.allFulfilledWithin(aborts, MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS);
    // Do NOT delete pendingPublishOps here: an openSubgroup already past its
    // beginPublishOp but still awaiting createUnidirectionalStream holds a live
    // reservation. Preserving it keeps boundPublisherGeneration from evicting the
    // just-bumped generation. The op's own endPublishOp finally releases it —
    // after it has correctly seen the stale generation and aborted itself.
    this.boundPublisherGeneration();
    return allReset;
  }

  /**
   * Open a new outgoing subgroup data stream for publishing objects.
   *
   * Creates a unidirectional stream, writes the SUBGROUP_HEADER, and
   * returns a synthetic stream ID for use with sendObject/closeSubgroup.
   *
   * @param trackAlias Track alias (from acceptSubscribe)
   * @param groupId Group ID for this subgroup
   * @param subgroupId Subgroup ID
   * @param opts Optional: publisherPriority, hasExtensions, endOfGroup, defaultPriority, subgroupIdMode
   * @returns Synthetic stream ID for sendObject/closeSubgroup
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  async openSubgroup(
    trackAlias: bigint,
    groupId: bigint,
    subgroupId: bigint,
    opts?: {
      /** Required when concurrent subscriptions share this alias (draft 22). */
      requestId?: bigint;
      publisherPriority?: number;
      hasExtensions?: boolean;
      endOfGroup?: boolean;
      /** Use default priority (omit priority byte). §10.4.2 bit 5. */
      defaultPriority?: boolean;
      /** Subgroup ID mode. Default: EXPLICIT (field present). §10.4.2 bits 1-2. */
      subgroupIdMode?: number;
      /**
       * draft-18 only (FIRST_OBJECT, 0x40 — §10.4.2 bit 6): set when the first
       * object on this stream is the FIRST object ever published in this subgroup.
       * The Original Publisher opening a new subgroup MUST set it. draft-14/16 have
       * no such bit, so supplying it there throws.
       */
      firstObject?: boolean;
    },
  ): Promise<bigint> {
    // §10.4.2 bit 6: FIRST_OBJECT (0x40) is a draft-18-only header bit — reject the
    // option on draft-14/16 BEFORE opening a stream.
    if (opts?.firstObject && !isRequestStreamDraft(this.session.draftVersion)) {
      throw new MoqtConnectionError('openSubgroup: firstObject is a draft-18-only option', { errorSource: 'data' });
    }
    if (!this.transport?.createUnidirectionalStream) {
      throw new MoqtConnectionError(
        'Transport does not support createUnidirectionalStream',
        { errorSource: 'transport' },
      );
    }
    // §10.11: no new data streams for a terminated subscription. Reserve the
    // operation SYNCHRONOUSLY (before any await) so a concurrent publishDone
    // sees it in flight and refuses — the terminated check and the reservation
    // are one atomic step, not a pre-await check that a deferred stream
    // creation could slip past.
    const assoc = this.beginPublishOp(trackAlias, 'openSubgroup', opts?.requestId);
    try {
      let writable: WritableStream<Uint8Array>;
      try {
        writable = await this.transport.createUnidirectionalStream();
      } catch (err) {
        // Stream limit exhausted — relay hasn't granted enough MAX_STREAMS
        // or WT_MAX_STREAMS credit. This is not a protocol error; it means
        // the peer's flow control window is full.
        // @see draft-ietf-webtrans-http3-15 §5.3 (session-level stream limits)
        // @see RFC 9000 §4.6 (QUIC stream limits)
        throw new MoqtConnectionError(
          `Failed to open unidirectional stream for group ${groupId}: ${(err as Error).message ?? err}. ` +
          `The relay may not be granting enough stream credits (MAX_STREAMS / WT_MAX_STREAMS).`,
          { errorSource: 'transport', isFatal: false, ...(err instanceof Error ? { cause: err } : {}) },
        );
      }
      const orderWritable = this.setSendOrder(writable, 255 - Number(assoc?.sub.currentPriority ?? 128n), assoc?.requestId);
      const writer = writable.getWriter();

      // A cancellation or Forward=0 transition while the transport open was
      // pending makes this operation stale. Abort the fresh writer and reject
      // WITHOUT writing a header, registering the stream, or counting it as opened.
      if (assoc && !this.publisherOpCurrent(assoc.requestId, assoc.generation)) {
        const paused = this.publisherSubscriptionForRequest(assoc.requestId)?.forwardState === ForwardState.PAUSED;
        const reason = this.publisherResetReasons.get(assoc.requestId) ?? new Error('subgroup open no longer permitted before header (§5.1)');
        try {
          await this.observePublisherReset({ writer, sendOwner: assoc.sub }, reason,
            () => this.transport!.resetSendStream ? this.transport!.resetSendStream(writer, reason) : writer.abort(reason));
        } catch {
          if (this.failedUpdateTerminations.has(assoc.requestId) || this.malformedTerminations.has(assoc.requestId)) {
            this.closeSessionInternalError('Late publisher allocation could not be reset');
          }
        }
        throw new MoqtConnectionError(
          paused
            ? `openSubgroup: subscription for track alias ${trackAlias} changed to Forward State 0 while opening the stream (§5.1)`
            : `openSubgroup: subscription for track alias ${trackAlias} was cancelled while opening the stream (§5.1.1)`,
          { errorSource: 'data' },
        );
      }

      // §10.11: the transport stream now exists — count it toward the
      // subscription's PUBLISH_DONE Stream Count IMMEDIATELY, track it as OPEN,
      // and REGISTER the writer, all BEFORE writing the header. Registering the
      // writer first is what lets a cancellation DURING the header write find
      // and abort it (abortPublisherStreamsForRequest walks outgoingStreams) —
      // otherwise a stale open would resurrect the stream. If the header write
      // (or setup) fails or the op was cancelled, the stream is aborted and
      // removed from the OPEN set, but its Stream Count is retained (§10.11).
      const streamId = this.nextOutgoingStreamId++;
      this.outgoingStreams.set(streamId, {
        orderWritable, writer,
        groupId,
        publisherSubgroupTimeoutMs: assoc?.sub ? this.publisherSubgroupTimeouts.get(assoc.sub) ?? 0 : 0,
        hasExtensions: opts?.hasExtensions ?? false,
        previousObjectId: 0n,
        isFirstObject: true,
        ...(assoc ? { subscriptionRequestId: assoc.requestId, sendOwner: assoc.sub } : {}),
      });
      if (assoc?.sub) {
        assoc.sub.incrementStreamCount();
        let open = this.openSubgroupsByRequest.get(assoc.requestId);
        if (!open) {
          open = new Set();
          this.openSubgroupsByRequest.set(assoc.requestId, open);
        }
        open.add(streamId);
      }

      const state = this.outgoingStreams.get(streamId)!;
      this.gaugedSubgroups.add(state);
      const dropStreamKeepingCount = async (err: unknown): Promise<void> => {
        const reason = err instanceof Error ? err : new Error(String(err));
        try { await this.observePublisherReset(state, reason, () => writer.abort(reason)); } catch { /* already gone */ }
        if (assoc) {
          const open = this.openSubgroupsByRequest.get(assoc.requestId);
          if (open) {
            open.delete(streamId);
            if (open.size === 0) this.openSubgroupsByRequest.delete(assoc.requestId);
          }
        }
        this.outgoingStreams.delete(streamId);
      };

      try {
        // Build the type byte from flags. Bit 4 (SUBGROUP_MARKER 0x10) is always set;
        // bits 1-2 are the subgroup-ID mode. draft-18 renamed EXTENSIONS→PROPERTIES
        // (bit 0x01) vs draft-14/16 (0x20), so the flag bit differs by version.
        const mode = opts?.subgroupIdMode ?? SubgroupIdMode.EXPLICIT;
        const d18 = isRequestStreamDraft(this.session.draftVersion);
        let typeByte = SubgroupFlags.SUBGROUP_MARKER | (mode << 1);
        if (opts?.hasExtensions) typeByte |= d18 ? SubgroupFlags18.PROPERTIES : SubgroupFlags.EXTENSIONS;
        if (opts?.endOfGroup) typeByte |= d18 ? SubgroupFlags18.END_OF_GROUP : SubgroupFlags.END_OF_GROUP;
        if (opts?.defaultPriority) typeByte |= d18 ? SubgroupFlags18.DEFAULT_PRIORITY : SubgroupFlags.DEFAULT_PRIORITY;
        if (opts?.firstObject) typeByte |= SubgroupFlags18.FIRST_OBJECT; // d18-only; validated above

        const header: SubgroupHeader = {
          typeByte,
          trackAlias,
          groupId,
          subgroupId,
          // publisherPriority present unless DEFAULT_PRIORITY bit is set
          publisherPriority: opts?.defaultPriority ? undefined : (opts?.publisherPriority ?? 128),
          hasExtensions: opts?.hasExtensions ?? false,
          isEndOfGroup: opts?.endOfGroup ?? false,
          isFirstObjectInSubgroup: opts?.firstObject ?? false,
        };

        const headerBytes = d18 ? encodeSubgroupHeader18(header) : encodeSubgroupHeader(header);
        await writer.write(headerBytes);
        state.headerFulfilled = true;
        if (assoc) this.session.recordSubgroupSent(assoc.sub, false);

        // A cancellation or pause racing the header write must not leave a live
        // stream authorized to carry Objects. Recheck AFTER the write; if stale,
        // abort and reject (the Stream Count remains retained).
        if (assoc && !this.publisherOpCurrent(assoc.requestId, assoc.generation)) {
          const paused = this.publisherSubscriptionForRequest(assoc.requestId)?.forwardState === ForwardState.PAUSED;
          await dropStreamKeepingCount(new Error('subgroup open no longer permitted during header write (§5.1)'));
          throw new MoqtConnectionError(
            paused
              ? `openSubgroup: subscription for track alias ${trackAlias} changed to Forward State 0 while writing the header (§5.1)`
              : `openSubgroup: subscription for track alias ${trackAlias} was cancelled while writing the header (§5.1.1)`,
            { errorSource: 'data' },
          );
        }
        return streamId;
      } catch (err) {
        // Header encode/write failed (or the recheck above rejected): abort +
        // drop from the OPEN set (so PUBLISH_DONE is not blocked), keep the count.
        // If dropStreamKeepingCount already ran (recheck path), this is idempotent.
        if (this.outgoingStreams.has(streamId)) await dropStreamKeepingCount(err);
        throw err;
      }
    } finally {
      // The open is now recorded (open-stream set) or failed — release the
      // in-flight reservation either way.
      this.endPublishOp(assoc?.requestId);
    }
  }

  /**
   * Send an object on an open subgroup stream.
   *
   * Encodes the object with delta-encoded object IDs and writes it
   * to the stream.
   *
   * @param streamId Stream ID from openSubgroup()
   * @param objectId Object ID
   * @param payload Object payload bytes
   * @param extensions Optional extension header bytes
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  async sendObject(
    streamId: bigint,
    objectId: bigint,
    payload: Uint8Array,
    extensions?: Uint8Array,
  ): Promise<void> {
    const state = this.outgoingStreams.get(streamId);
    if (!state) {
      throw new MoqtConnectionError(
        `Unknown outgoing stream ${streamId}`,
        { errorSource: 'data' },
      );
    }
    // FIN already initiated: the stream is still registered (see closeSubgroup)
    // but no further object may join the group.
    if (state.closing || state.resetting) {
      throw new MoqtConnectionError(
        `Outgoing stream ${streamId} is closing — no further objects may be sent`,
        { errorSource: 'data' },
      );
    }
    // sendObject routes by STREAM id and bypasses beginPublishOp — the
    // terminating latch must reject its writes too (the stream accounting is
    // detached synchronously at termination entry, but a state reference
    // captured just before must not write either).
    if (this.publisherOpsTerminal
        || (state.subscriptionRequestId !== undefined
          && this.terminatingPublisherRequests.has(state.subscriptionRequestId))) {
      this.session.recordObjectRefused(state.sendOwner, 'ended');
      throw new MoqtConnectionError(
        `sendObject: stream ${streamId} belongs to a terminating subscription — no further objects (§10.11)`,
        { errorSource: 'data' },
      );
    }
    if (state.subscriptionRequestId !== undefined) {
      const sub = this.publisherSubscriptionForRequest(state.subscriptionRequestId);
      if (!sub || sub.state === SubscriptionState.TERMINATED) {
        this.session.recordObjectRefused(state.sendOwner, 'ended');
        throw new MoqtConnectionError(
          `sendObject: stream ${streamId} belongs to a terminated subscription — no further Objects (§10.11)`,
          { errorSource: 'data' },
        );
      }
      if (sub.forwardState !== ForwardState.ACTIVE) {
        this.session.recordObjectRefused(state.sendOwner, 'paused');
        throw new MoqtConnectionError(
          `sendObject: stream ${streamId} belongs to a subscription with Forward State 0 — no Objects may be sent (§5.1)`,
          { errorSource: 'data' },
        );
      }
      try { this.assertPublisherLocation(sub, state.groupId, objectId); }
      catch (error) { this.session.recordObjectRefused(state.sendOwner, 'outside-filter'); throw error; }
    }

    this.assertLocalObjectProperties(extensions);
    const payloadBytes = payload.byteLength;
    const obj = { objectId, extensions, payload, status: undefined };
    const objectBytes = isRequestStreamDraft(this.session.draftVersion)
      ? encodeSubgroupObject18(obj, state.hasExtensions, state.previousObjectId, state.isFirstObject)
      : encodeSubgroupObject(obj, state.hasExtensions, varint(state.previousObjectId), state.isFirstObject);

    // d22/d23 §5.2: only the first Object overrides the publisher's Track Property.
    if (isDraft22(this.session.draftVersion) && !state.timeoutPropertiesRead) {
      state.timeoutPropertiesRead = true;
      if (extensions && state.hasExtensions) {
        const { entries } = decodePropertyBlock(extensions, 0, { profile: 'd18-delta-vi64' });
        const value = entries.find(entry => entry.id === 0x06n)?.value;
        if (typeof value === 'bigint') state.publisherSubgroupTimeoutMs = Number(value);
      }
    }

    // d18 §8, d22/d23 §5.2: Object age cannot accumulate here; hand-off to
    // the transport is synchronous with application hand-off (no SDK queue).
    this.changeObjectsInFlight(state.sendOwner, 1);
    try { await state.writer.write(objectBytes); }
    catch (error) { if (!state.resetObserved && !state.resetting) this.gaugedSubgroups.delete(state); throw error; }
    finally { this.changeObjectsInFlight(state.sendOwner, -1); }
    if (state.sendOwner) this.session.recordObjectSent(state.sendOwner, payloadBytes, performance.now());

    state.previousObjectId = objectId as bigint;
    state.isFirstObject = false;
  }

  /**
   * Send a draft-18 OBJECT_DATAGRAM for an accepted subscription (§11.3.1).
   * Uses the assigned Track Alias and vi64 encoding. Narrow happy path: a plain
   * object datagram (no status, properties, or end-of-group flags).
   *
   * @param trackAlias Track alias (from acceptSubscribe)
   * @param groupId Group ID
   * @param objectId Object ID
   * @param payload Object payload bytes
   * @param opts Optional publisherPriority (default 128)
   * @see draft-ietf-moq-transport-18 §11.3.1
   */
  async sendDatagram(
    trackAlias: bigint,
    groupId: bigint,
    objectId: bigint,
    payload: Uint8Array,
    opts?: { publisherPriority?: number; requestId?: bigint },
  ): Promise<void> {
    if (!isRequestStreamDraft(this.session.draftVersion)) {
      throw new MoqtConnectionError('sendDatagram is draft-18 only', { errorSource: 'data' });
    }
    if (!this.transport?.datagrams) {
      throw new MoqtConnectionError('Transport does not support datagrams', { errorSource: 'transport' });
    }
    // §10.11: no datagrams for a terminated subscription; reserve the operation
    // synchronously so a concurrent publishDone refuses (see openSubgroup).
    let assoc: ReturnType<MoqtConnection['beginPublishOp']>;
    try { assoc = this.beginPublishOp(trackAlias, 'sendDatagram', opts?.requestId); }
    catch (error) {
      const refusal = error instanceof Error ? this.publisherRefusals.get(error) : undefined;
      if (refusal) this.session.recordObjectRefused(refusal.requestId, refusal.reason);
      throw error;
    }
    try {
      try { if (assoc?.sub) this.assertPublisherLocation(assoc.sub, groupId, objectId); }
      catch (error) { this.session.recordObjectRefused(assoc.sub, 'outside-filter'); throw error; }
      const payloadBytes = payload.byteLength;
      const bytes = encodeObjectDatagram18({
        typeByte: 0x00, // plain OBJECT_DATAGRAM: priority present, no flags
        trackAlias,
        groupId,
        objectId,
        publisherPriority: opts?.publisherPriority ?? 128,
        isEndOfGroup: false,
        extensions: undefined,
        payload,
        status: undefined,
      });
      const writer = this.transport.datagrams.writable?.getWriter();
      if (!writer) {
        throw new MoqtConnectionError('Transport datagrams are not writable', { errorSource: 'transport' });
      }
      this.changeObjectsInFlight(assoc?.sub, 1);
      try {
        // d18 §8, d22/d23 §5.2: synchronous hand-off leaves no SDK queue
        // in which the Object could age before it reaches the transport.
        await writer.write(bytes);
        if (assoc) this.session.recordObjectSent(assoc.sub, payloadBytes, performance.now(), true);
      } finally {
        this.changeObjectsInFlight(assoc?.sub, -1);
        writer.releaseLock();
      }
    } finally {
      this.endPublishOp(assoc?.requestId);
    }
  }

  private assertPublisherLocation(sub: SubscriptionStateMachine, group: bigint, object: bigint): void {
    if (isDraft22(this.session.draftVersion) && sub.locationWindow && !windowContains(sub.locationWindow, group, object)) {
      throw new MoqtConnectionError(`Object ${group}/${object} is outside the subscription Location Filter`, { errorSource: 'data' });
    }
  }

  /**
   * Reset one open outgoing subgroup with CANCELLED (0x1), on every supported
   * draft (14, 16, 18, 22). Other streams and the subscription remain usable.
   * Further sends reject; repeated resets join the active reset. closeSubgroup
   * joins an in-flight close first, otherwise the active reset.
   * Resolves after local reset completion, not peer acknowledgement. The stream
   * still counts in PUBLISH_DONE. An unproven reset closes the session with
   * INTERNAL_ERROR unless FIN fulfilled; an absent or throwing createStreamError
   * rejects before mutation.
   * @see draft-ietf-moq-transport-14 §10.4.3
   * @see draft-ietf-moq-transport-16 §10.4.3
   * @see draft-ietf-moq-transport-18 §11.4.3
   * @see draft-ietf-moq-transport-22 §11.3.2
   */
  resetSubgroup(streamId: bigint): Promise<void> {
    return this.resetSubgroupWithCode(streamId, 1, new Error('Subgroup cancelled'));
  }

  private resetSubgroupWithCode(streamId: bigint, code: number, cause: Error): Promise<void> {
    const state = this.outgoingStreams.get(streamId);
    if (!state) return Promise.reject(new Error(`Unknown outgoing stream ${streamId}`));
    if (state.resetting) return state.resetting;
    let reason: Error;
    try {
      if (!this.transport?.createStreamError) throw new Error('createStreamError is unavailable');
      reason = this.transport.createStreamError(code, cause);
    } catch (error) { return Promise.reject(error); }
    state.cancelDeliveryTimer?.();
    state.resetting = Promise.resolve().then(async () => {
      const reset = Promise.resolve().then(() => this.observePublisherReset(state, reason, () => this.transport?.resetSendStream
        ? this.transport.resetSendStream(state.writer, reason, state.fin)
        : state.writer.abort(reason))).then(() => true, () => false);
      if (!await this.allFulfilledWithin([reset], MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
        // d18 §8, d22/d23 §5.2: a fulfilled FIN already proves commitment.
        if (!state.finFulfilled) this.closeSessionInternalError('Could not prove subgroup reset');
        throw new Error('Could not prove subgroup reset');
      }
      this.outgoingStreams.delete(streamId);
      if (state.subscriptionRequestId !== undefined) {
        this.openSubgroupsByRequest.get(state.subscriptionRequestId)?.delete(streamId);
      }
    });
    return state.resetting;
  }

  /**
   * Close an outgoing subgroup stream (sends FIN).
   * A delivery timeout rejects with MoqtConnectionError, errorSource 'data',
   * protocolCode 0x2 and this streamId. An unprovable reset closes the session
   * unless FIN fulfilled; a fulfilled FIN resolves the close instead.
   *
   * @param streamId Stream ID from openSubgroup()
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  async closeSubgroup(streamId: bigint): Promise<void> {
    const state = this.outgoingStreams.get(streamId);
    // Unknown or already-reclaimed stream: closing is idempotent, not an error.
    if (!state) return;
    // A FIN is already in flight — JOIN it rather than closing the writer twice,
    // so a second caller stays pending until the FIN settles and observes the
    // same outcome (a caller must not be told the group was delivered while its
    // FIN is still pending, nor miss a later FIN failure).
    if (state.closing) return state.closing;
    if (state.resetting) return state.resetting;

    const fin = (async () => {
      let closed = false;
      try {
        // The stream stays REGISTERED in both maps until the FIN SETTLES. A
        // subgroup whose FIN is still in flight is not yet closed: §10.11's
        // publishDone gate must keep counting it (its Stream Count is not final
        // until the stream really ends), and terminal teardown must still be
        // able to reach a writer whose close() hangs.
        //
        // A FIN that did not reach the peer is a FAILURE, not a silent no-op: the
        // receiver cannot distinguish a completed group from a truncated one, so a
        // caller whose success criterion is "the group was delivered" (catalog
        // publication announcing readiness, for one) MUST be able to observe it.
        // Callers for whom the close is genuinely best-effort contain it locally.
        // d18 §8, d22/d23 §5.2: the application has finished the subgroup.
        // The drafts are silent on later updates; sample once at application close.
        const sub = state.subscriptionRequestId === undefined ? undefined
          : this.publisherSubscriptionForRequest(state.subscriptionRequestId);
        const timeoutMs = isRequestStreamDraft(this.session.draftVersion)
          ? MoqtConnection.minNonzeroMs(state.publisherSubgroupTimeoutMs, sub?.requestedSubgroupDeliveryTimeoutMs ?? 0) : 0;
        const deadline = timeoutMs > 0 ? new Promise<never>((_resolve, reject) => {
          state.cancelDeliveryTimer = this.armGuardTimer(timeoutMs, () => {
            state.deliveryFailure = new MoqtConnectionError('Subgroup delivery timeout', {
              errorSource: 'data', protocolCode: 0x2, streamId,
            });
            void this.resetSubgroupWithCode(streamId, 0x2, state.deliveryFailure)
              .then(() => reject(state.deliveryFailure), reject);
          });
        }) : undefined;
        state.fin = state.writer.close().then(() => {
          state.finFulfilled = true;
          this.gaugedSubgroups.delete(state);
          if (state.sendOwner) this.session.recordSubgroupSent(state.sendOwner, true);
        });
        await (deadline ? Promise.race([state.fin, deadline]) : state.fin);
        closed = true;
      } catch (error) {
        try {
          if (state.deliveryFailure) {
            if (!state.resetting) throw error;
            await state.resetting;
          } else if (this.outgoingStreams.has(streamId)) await this.resetSubgroup(streamId);
        } catch { if (!state.finFulfilled) this.closeSessionInternalError('Could not prove subgroup reset'); }
        if (state.finFulfilled) { closed = true; return; }
        throw state.deliveryFailure ?? error;
      } finally {
        // Precision is limited by transport close; W3C WebTransport §7.4 waits
        // for all data committed, whereas the native binding awaits writer.end().
        state.cancelDeliveryTimer?.();
        // Retain failed FIN ownership so a terminal must prove its reset.
        if (closed) this.outgoingStreams.delete(streamId);
        if (closed && state.subscriptionRequestId !== undefined) {
          const open = this.openSubgroupsByRequest.get(state.subscriptionRequestId);
          if (open) {
            open.delete(streamId);
            if (open.size === 0) this.openSubgroupsByRequest.delete(state.subscriptionRequestId);
          }
        }
      }
    })();
    state.closing = fin;
    return fin;
  }

  /**
   * Open a draft-18 FETCH response data stream for an admitted inbound FETCH
   * (§11.4.4). Opens a unidirectional stream, writes the FETCH_HEADER (type 0x05
   * + the FETCH Request ID), and returns a synthetic stream ID for
   * sendFetchObject / sendFetchEndOfRange / closeFetchStream.
   *
   * Works before OR after acceptFetch() — the spec allows FETCH_OK and object
   * delivery in either order (§10.12). The requested Group Order comes from the
   * inbound FETCH's parameters (default Ascending).
   *
   * @param requestId The Request ID of the admitted inbound FETCH.
   * @see draft-ietf-moq-transport-18 §11.4.4
   */
  private readonly openingFetches = new Map<bigint, Promise<unknown>>();

  async openFetchStream(requestId: bigint): Promise<bigint> {
    return this.openFetchWithPriority(requestId);
  }

  private async openFetchWithPriority(requestId: bigint, priority?: number): Promise<bigint> {
    if (this.openingFetches.has(requestId)) throw new Error('FETCH already has its one response stream');
    const opening = this.openFetchResponseStream(requestId, priority);
    this.openingFetches.set(requestId, opening);
    try { return await opening; }
    finally { this.openingFetches.delete(requestId); this.fetchAbortReasons.delete(requestId); }
  }

  private async openFetchResponseStream(requestId: bigint, priority?: number): Promise<bigint> {
    if (!isRequestStreamDraft(this.session.draftVersion)) {
      throw new MoqtConnectionError('openFetchStream is draft-18 only', { errorSource: 'data' });
    }
    const groupOrder = this.inboundFetchGroupOrder.get(requestId);
    if (groupOrder === undefined) {
      throw new MoqtConnectionError(`No admitted inbound FETCH for request ${requestId}`, { errorSource: 'data' });
    }
    if (!this.transport?.createUnidirectionalStream) {
      throw new MoqtConnectionError('Transport does not support createUnidirectionalStream', { errorSource: 'transport' });
    }
    // §11.4.4: a FETCH response uses EXACTLY ONE unidirectional stream. Reserve the
    // request ATOMICALLY (synchronously, before any await) so a concurrent second
    // open is refused, and the reservation is RETAINED after the stream FINs — a
    // request whose one stream is done cannot reopen. The reservation is released
    // only when the inbound FETCH itself is torn down (reject / cancel / close).
    if (this.fetchServeReserved.has(requestId)) {
      throw new MoqtConnectionError(`FETCH ${requestId} already has its one response stream (§11.4.4)`, { errorSource: 'data' });
    }
    this.fetchServeReserved.add(requestId);
    const fillOf = this.servedFills.get(requestId);
    let stream: WritableStream<Uint8Array>;
    try {
      stream = await this.transport.createUnidirectionalStream();
    } catch (err) {
      // Allocation did not create a response stream, so the one-stream allowance
      // remains available. Cancellation may already have revoked admission.
      this.fetchServeReserved.delete(requestId);
      throw err;
    }
    const orderWritable = this.setSendOrder(stream, 255 - (priority ?? Number(this.session.getIncomingFetch(requestId)?.currentPriority ?? 128n)), requestId);
    const writer = stream.getWriter();
    // §10.13: authorization was validated BEFORE the createUnidirectionalStream
    // await. A rejectFetch() or a request-stream close during that await
    // deauthorizes the FETCH SYNCHRONOUSLY (its group-order entry is dropped before
    // any teardown await). Re-check BEFORE writing the FETCH_HEADER — so a fetch
    // rejected/cancelled during stream creation transmits NOTHING and does not
    // RESURRECT itself. Abort the freshly-opened stream and refuse.
    if (!this.inboundFetchGroupOrder.has(requestId)) {
      this.fetchServeReserved.delete(requestId); // no stream established — release the reservation
      await this.abortFetchWriter(writer, this.fetchAbortReasons.get(requestId) ?? new Error('inbound FETCH deauthorized during stream open'), fillOf, this.fetchAbortReasons.has(requestId));
      throw new MoqtConnectionError(`No admitted inbound FETCH for request ${requestId}`, { errorSource: 'data' });
    }
    const streamId = this.nextOutgoingStreamId++;
    this.fetchOutgoingStreams.set(streamId, {
      requestId, orderWritable, writer, groupOrder, prior: undefined, isFirstObject: true,
      ...(fillOf === undefined ? {} : { fillOf }),
    });
    if (fillOf !== undefined) {
      this.publisherSubscriptionForRequest(fillOf)!.incrementStreamCount();
      const open = this.openSubgroupsByRequest.get(fillOf) ?? new Set<bigint>();
      open.add(streamId);
      this.openSubgroupsByRequest.set(fillOf, open);
    }
    try {
      await writer.write(encodeFetchHeader18(requestId));
    } catch (err) {
      // The FETCH_HEADER write failed: the stream is unusable — abort it so it is
      // not left half-open, and surface the failure (do not register a dead writer).
      await this.abortFetchWriter(writer, err instanceof Error ? err : new Error(String(err)), fillOf);
      this.removeOutgoingFetchStream(streamId);
      throw err instanceof Error ? err : new Error(String(err));
    }
    // Re-check once more after the header write (single-threaded: no await between
    // this and the register below, so they are atomic) — a cancellation could have
    // landed during the header write itself.
    if (!this.inboundFetchGroupOrder.has(requestId)) {
      this.fetchServeReserved.delete(requestId);
      await this.abortFetchWriter(writer, this.fetchAbortReasons.get(requestId) ?? new Error('inbound FETCH deauthorized during stream open'), fillOf, this.fetchAbortReasons.has(requestId));
      this.removeOutgoingFetchStream(streamId);
      throw new MoqtConnectionError(`No admitted inbound FETCH for request ${requestId}`, { errorSource: 'data' });
    }
    return streamId;
  }

  private async abortFetchWriter(writer: WritableStreamDefaultWriter<Uint8Array>, reason: Error, fillOf: bigint | undefined, forced = false): Promise<void> {
    if (fillOf === undefined && !forced) {
      try { await (this.transport?.resetSendStream ? this.transport.resetSendStream(writer, reason) : writer.abort(reason)); } catch { /* already down */ }
      return;
    }
    // A fill counts toward its subscription's terminal stream count. If its
    // reset cannot be proved, closing the session prevents a false clean end.
    const reset = Promise.resolve().then(() => this.transport?.resetSendStream
      ? this.transport.resetSendStream(writer, reason) : writer.abort(reason)).then(() => true, () => false);
    if (!await this.allFulfilledWithin([reset], MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS)) {
      this.closeSessionInternalError(`Fill for subscription ${fillOf} could not be reset`);
    }
  }

  /**
   * draft-22 §3.4: open the fill stream for an inbound SUBSCRIBE, or a
   * REQUEST_UPDATE on one, that carried FILL_PARAMETERS. It is a fetch stream
   * whose FETCH_HEADER carries that message's Request ID, written with {@link sendFetchObject} /
   * {@link sendFetchEndOfRange} in the fill's effective group order; {@link closeFetchStream}
   * FINs it (the fill is complete). There is no FETCH_OK. One per request.
   */
  async openFillStream(requestId: bigint): Promise<bigint> {
    const fill = this.inboundFillRequests.get(requestId);
    if (fill === undefined) {
      throw new MoqtConnectionError(`No pending fill for request ${requestId}`, { errorSource: 'data' });
    }
    const { subscriptionId, options } = fill;
    const sub = this.publisherSubscriptionForRequest(subscriptionId);
    if (!sub || sub.state !== SubscriptionState.ESTABLISHED || sub.forwardState === ForwardState.PAUSED) {
      throw new MoqtConnectionError(`Fill ${requestId} has no active subscription`, { errorSource: 'data' });
    }
    if (fill.window === undefined) throw new MoqtConnectionError(`Fill ${requestId} has no response snapshot`, { errorSource: 'data' });
    const assoc = this.beginPublishOp(sub.trackAlias!, 'openFillStream', subscriptionId);
    this.inboundFillRequests.delete(requestId);
    this.servedFills.set(requestId, subscriptionId);
    this.inboundFetchGroupOrder.set(requestId, options.groupOrder ?? sub.groupOrder);
    try {
      const stream = await this.openFetchWithPriority(requestId, options.subscriberPriority);
      const state = this.fetchOutgoingStreams.get(stream);
      if (!state) throw new MoqtConnectionError(`Fill ${requestId} was cancelled during stream open`, { errorSource: 'data' });
      state.fillWindow = fill.window;
      return stream;
    } catch (err) {
      // Only restore a fill that never acquired its stream. Header failures and
      // cancellation reclaim servedFills themselves; neither may be retried.
      if (this.servedFills.get(requestId) === subscriptionId
          && this.inboundFetchGroupOrder.has(requestId)
          && !this.fetchServeReserved.has(requestId)) {
        this.servedFills.delete(requestId);
        this.inboundFetchGroupOrder.delete(requestId);
        this.inboundFillRequests.set(requestId, fill);
      }
      throw err;
    } finally {
      this.endPublishOp(assoc.requestId);
    }
  }

  /** d14/16/18 §7.1, d22 §5.1.1: accepted changes include FIN-pending data. */
  private priorityChange(requestId: bigint | undefined): () => void {
    const owner = requestId === undefined ? undefined : this.publisherSubscriptionForRequest(requestId) ?? this.session.getIncomingFetch(requestId);
    const before = owner?.currentPriority;
    return () => {
      if (!owner || owner.currentPriority === before) return;
      const rank = 255 - Number(owner.currentPriority ?? 128n);
      for (const state of this.outgoingStreams.values()) {
        if (state.subscriptionRequestId === requestId) this.setSendOrder(state.orderWritable, rank, requestId);
      }
      for (const state of this.fetchOutgoingStreams.values()) {
        if (state.fillOf === undefined && state.requestId === requestId) this.setSendOrder(state.orderWritable, rank, requestId);
      }
    };
  }

  private rememberInboundFill(requestId: bigint, subscriptionId: bigint, parameters: Parameters): boolean {
    const bytes = parameters.get(FILL_PARAMETERS)?.[0];
    const sub = this.publisherSubscriptionForRequest(subscriptionId);
    if (!(bytes instanceof Uint8Array) || !sub || sub.forwardState !== ForwardState.ACTIVE) return true;
    if (this.inboundFillRequests.size + this.servedFills.size >= MoqtConnection.MAX_PENDING_FILLS) {
      this.closeSessionInternalError('Too many outstanding fill streams');
      return false;
    }
    const options = decodeFillParameters(bytes);
    const filter = options.filter ?? (sub.currentFilter === undefined ? undefined : decodeSubscriptionFilter(sub.currentFilter, 22));
    const groupOrder = options.groupOrder ?? sub.requestedGroupOrder;
    this.inboundFillRequests.set(requestId, {
      subscriptionId,
      options: {
        ...(options.subscriberPriority !== undefined ? { subscriberPriority: options.subscriberPriority }
          : requestId === subscriptionId ? {} : { subscriberPriority: Number(sub.currentPriority ?? 128n) }),
        ...(filter === undefined ? {} : { filter }),
        ...(groupOrder === undefined ? {} : { groupOrder }),
      },
    });
    return true;
  }

  private finalizeInboundFill(requestId: bigint, parameters?: Parameters): void {
    const fill = this.inboundFillRequests.get(requestId);
    if (!fill) return;
    fill.options = { ...fill.options, subscriberPriority: fill.options.subscriberPriority
      ?? Number(this.publisherSubscriptionForRequest(fill.subscriptionId)?.currentPriority ?? 128n) };
    const value = parameters?.get(0x09n)?.[0];
    const largest = value !== null && typeof value === 'object' && 'group' in value && 'object' in value
      ? value as { group: bigint; object: bigint } : undefined;
    const window = resolveFillWindow(fill.options.filter, largest);
    if (window === null) this.inboundFillRequests.delete(requestId);
    else fill.window = window;
  }

  /** Send a normal fetch object on a FETCH response stream (§11.4.4). */
  async sendFetchObject(streamId: bigint, fields: FetchObjectFields): Promise<void> {
    const state = this.fetchOutgoingStreams.get(streamId);
    if (!state) throw new MoqtConnectionError(`Unknown fetch stream ${streamId}`, { errorSource: 'data' });
    if (state.closing) throw new MoqtConnectionError(`Fetch stream ${streamId} is closing`, { errorSource: 'data' });
    if (state.fillWindow && !windowContains(state.fillWindow, fields.groupId, fields.objectId)) {
      throw new MoqtConnectionError(`Object ${fields.groupId}/${fields.objectId} is outside the fill range`, { errorSource: 'data' });
    }
    this.assertLocalObjectProperties(fields.extensions);
    const payloadBytes = fields.payload?.byteLength ?? 0;
    const { bytes, nextPrior } = encodeFetchObject18(fields, state.prior, state.isFirstObject, state.groupOrder,
      this.requestStreamDraft());
    await this.writeFetchStream(streamId, () => state.writer.write(bytes));
    this.session.recordFetchObjectSent(payloadBytes);
    state.prior = nextPrior;
    state.isFirstObject = false;
  }

  /**
   * Send an End-of-Range marker on a FETCH response stream (§11.4.4.2).
   * @param kind The range kind (`'timed-out'` needs draft 22+, `'gone'` draft 23),
   *   or `true` for non-existent and `false` for unknown.
   */
  async sendFetchEndOfRange(streamId: bigint, kind: FetchRangeKind | boolean, groupId: bigint, objectId: bigint): Promise<void> {
    const state = this.fetchOutgoingStreams.get(streamId);
    if (!state) throw new MoqtConnectionError(`Unknown fetch stream ${streamId}`, { errorSource: 'data' });
    if (state.closing) throw new MoqtConnectionError(`Fetch stream ${streamId} is closing`, { errorSource: 'data' });
    if (state.fillWindow && !windowContains(state.fillWindow, groupId, objectId)) {
      throw new MoqtConnectionError(`Range end ${groupId}/${objectId} is outside the fill range`, { errorSource: 'data' });
    }
    const { bytes, nextPrior } = encodeFetchEndOfRange18(kind, groupId, objectId,
      state.isFirstObject ? undefined : state.prior, this.requestStreamDraft(), state.groupOrder);
    await this.writeFetchStream(streamId, () => state.writer.write(bytes));
    state.prior = nextPrior;
    state.isFirstObject = false;
  }

  /**
   * Mark the last Object sent as the end of its Group or of the Track
   * (draft-23 §11.4.2.2). Draft 23 requires End of Track after an Object known
   * to end the Track, and End of Group after a response's last Object if it is
   * known to end its Group (§3.2.2). Earlier drafts have no such marker, so this
   * writes nothing there.
   */
  async sendFetchEndMarker(streamId: bigint, marker: 'end-of-group' | 'end-of-track'): Promise<void> {
    const state = this.fetchOutgoingStreams.get(streamId);
    if (!state) throw new MoqtConnectionError(`Unknown fetch stream ${streamId}`, { errorSource: 'data' });
    if (state.closing) throw new MoqtConnectionError(`Fetch stream ${streamId} is closing`, { errorSource: 'data' });
    if (!isDraft23(this.session.draftVersion)) return;
    if (state.isFirstObject) {
      throw new MoqtConnectionError(`Fetch stream ${streamId} has no Object to mark as ${marker}`, { errorSource: 'data' });
    }
    const { bytes, nextPrior } = encodeFetchEndMarker23(marker, state.prior);
    await this.writeFetchStream(streamId, () => state.writer.write(bytes));
    state.prior = nextPrior;
  }

  /**
   * Close (FIN) a FETCH response data stream. An ordinary FETCH's failed FIN
   * rejects with the same error on every call and keeps the FETCH owned.
   * On drafts 18/22, {@link abortIncomingFetch} aborts and reclaims that FETCH.
   */
  async closeFetchStream(streamId: bigint): Promise<void> {
    const state = this.fetchOutgoingStreams.get(streamId);
    if (!state) return;
    if (state.closing) return state.closing;
    if (state.fillOf !== undefined) {
      const fin = (async () => {
        try { await this.writeFetchStream(streamId, () => state.writer.close()); }
        finally {
          this.removeOutgoingFetchStream(streamId);
          this.inboundFetchGroupOrder.delete(state.requestId);
        }
      })();
      state.closing = fin;
      return fin;
    }
    state.closing = state.writer.close();
    // Keep a failed FIN and its request owned by the caller until cancellation.
    // Repeated closes observe the same stored rejection.
    await state.closing;
    this.fetchOutgoingStreams.delete(streamId);
    // §10.13: the publisher finished serving — RECLAIM the accepted incoming fetch in
    // the Session so serving-side state is bounded. Do NOT release the one-stream
    // reservation: §11.4.4 permits EXACTLY ONE response stream per fetch, and that
    // limit SURVIVES the FIN — a second openFetchStream() must still be refused. The
    // reservation, the group-order authorization, and the inbound request context are
    // all released when the inbound FETCH request stream itself is torn down (reject /
    // cancel / the FETCHER's request-stream FIN — see onInboundStreamClosed).
    //
    // Draft 18 keeps the request stream open until the fetcher has observed both
    // FETCH_OK and data FIN (closeCompletedFetchRequest). Draft 22 instead FINs
    // the response direction promptly (6.4.2.2); the fetcher retains its data
    // state across that FIN because the two streams have no delivery ordering.
    this.retireIncomingFetch(state.requestId);
    this.session.reclaimServedFetch(state.requestId);
    await this.finishServedFetchRequest22(state.requestId);
  }

  private async writeFetchStream(streamId: bigint, write: () => Promise<void>): Promise<void> {
    const state = this.fetchOutgoingStreams.get(streamId);
    if (!state) throw new MoqtConnectionError(`Unknown fetch stream ${streamId}`, { errorSource: 'data' });
    try { await write(); }
    catch (err) {
      if (state.fillOf !== undefined && this.fetchOutgoingStreams.get(streamId) === state) {
        // Transfer reset ownership before awaiting, so concurrent failed writes
        // or cancellation cannot reset this writer twice. Keep PUBLISH_DONE
        // blocked through the existing in-flight publisher-operation count.
        const owner = state.fillOf;
        this.pendingPublishOps.set(owner, (this.pendingPublishOps.get(owner) ?? 0) + 1);
        this.removeOutgoingFetchStream(streamId);
        try {
          await this.abortFetchWriter(state.writer, err instanceof Error ? err : new Error(String(err)), owner);
        } finally { this.endPublishOp(owner); }
      }
      throw err;
    }
  }

  // ─── Internal ─────────────────────────────────────────────────

  /**
   * Execute outbound actions produced by the session.
   */
  private async executeActions(
    actions: SessionOutboundAction[],
  ): Promise<void> {
    this.settleEndedUpdates();
    this.settlePublicationLifetimes();
    const fetchDataStops = new Map<bigint, { exclusive: boolean; opened: boolean; stopped: Promise<void> }>();
    for (const action of actions) {
      if (action.type === 'cancel_request' && action.fetchDataError) {
        const receiver = this.fetchReceivers?.get(action.requestId);
        fetchDataStops.set(action.requestId, { exclusive: receiver?.exclusive ?? false,
          ...this.fenceFetchCancellation(action.requestId, action.fetchDataFinished) });
        if (receiver) this.finishFetchReceiver(receiver, 'error');
      }
    }
    if (actions.some(action => action.type === 'cancel_request' && action.malformedTrack)) {
      const malformedOwners = new Set<bigint>();
      const aliases = new Set<bigint>();
      for (const action of actions) {
        if (action.type !== 'cancel_request' || !action.malformedTrack) continue;
        malformedOwners.add(action.requestId);
        const receiver = this.fetchReceivers?.get(action.requestId);
        const dataFinished = receiver?.closed;
        if (receiver) {
          const sid = this.fetchStreams.get(action.requestId);
          const reader = sid === undefined ? undefined : this.dataStreamReaders.get(sid);
          if (sid !== undefined && reader) this.swallow(() => this.discardLocalReader(sid, reader, new Error(action.reason)));
          this.finishFetchReceiver(receiver, 'error');
        }
        const sub = this.session.getSubscription(action.requestId) ?? this.session.getIncomingSubscription(action.requestId);
        if (sub?.trackAlias !== undefined) aliases.add(sub.trackAlias);
        if (!dataFinished && this.session.getFetch(action.requestId)) {
          this.recentlyCancelledFetches.set(action.requestId, receiver?.exclusive ?? false);
        }
        for (const id of this.session.expectedFillsOf(action.requestId)) this.recentlyCancelledFetches.set(id, false);
      }
      // Fence every already-owned reader before the first request reset can wait.
      // These are live owner snapshots, not a historical Object ledger.
      for (const [sid, alias] of this.incomingSubgroupAliases) {
        if (aliases.has(alias)) {
          const reader = this.dataStreamReaders.get(sid);
          if (reader) this.locallyDiscardedReaders.add(reader);
        }
      }
      for (const [id, sid] of this.fetchStreams) {
        if (malformedOwners.has(id)) {
          const reader = this.dataStreamReaders.get(sid);
          if (reader) this.locallyDiscardedReaders.add(reader);
        }
      }
      for (const [id, fill] of this.fillStreams) {
        if (malformedOwners.has(fill.subscriptionId)) {
          this.recentlyCancelledFetches.set(id, false);
          const reader = this.dataStreamReaders.get(fill.streamId);
          if (reader) this.locallyDiscardedReaders.add(reader);
        }
      }
      for (const alias of aliases) this.armSubscriberAliasTeardown(alias);
    }
    for (const action of actions) {
      switch (action.type) {
        case 'send_control': {
          const bytes = this.codec.encode(action.message);
          this.observedQlogEvent?.({
            type: 'control_message_created',
            stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
            length: bytes.byteLength,
            message: action.message,
          });
          if (action.message.type === 'REQUEST_UPDATE') {
            const check = this.updateDispatchChecks.get(action.message.requestId);
            this.updateDispatchChecks.delete(action.message.requestId);
            check?.();
            this.markUpdateDispatched(action.message.requestId);
          }
          try { await this.controlWriter!.write(bytes); }
          catch (error) {
            // d16 §3.3: losing the control stream ends the session.
            if (action.message.type === 'REQUEST_UPDATE') {
              for (const wait of this.updateWaits) if (wait.id === action.message.requestId) wait.fail(error);
            }
            this.closeSessionInternalError('Control-stream write failed');
            throw error;
          }
          break;
        }
        case 'close_connection': {
          freezeStats(this);
          // WebTransport.close() is specified to return undefined, but on an
          // already failed or closed session a non-conforming implementation
          // may throw (InvalidStateError) or return a rejected thenable
          // (NetworkError). An intentional close must neither reject nor
          // leak an unhandled rejection — observe both shapes.
          try {
            const result = this.transport?.close({
              closeCode: Number(action.error),
              reason: action.reason,
            }) as unknown;
            void Promise.resolve(result).catch(() => { /* already failed/closed */ });
          } catch { /* already failed/closed */ }
          break;
        }
        case 'open_namespace_stream': {
          // §6.1: Open a new bidi stream, send the SUBSCRIBE_NAMESPACE
          // message, then start reading responses.
          this.openNamespaceStream(action.requestId, action.message);
          break;
        }
        case 'stop_sending': {
          // §10.4.3: "A subscriber MAY send a QUIC STOP_SENDING frame
          // for a subgroup stream if the Group or Subgroup is no longer
          // of interest to it."
          // In WebTransport, reader.cancel() sends STOP_SENDING.
          const reader = this.dataStreamReaders.get(action.streamId);
          if (reader) {
            await this.discardLocalReader(
              action.streamId, reader, new Error(`STOP_SENDING: ${action.error}`),
            );
          }
          break;
        }
        case 'notify_namespace': {
          // Draft-14: namespace events arrive on the control stream, not
          // a bidi stream. Bridge to the same callback as bidi-stream events.
          this.onNamespaceMessage?.(action.requestId as bigint, action.message);
          break;
        }
        case 'cancel_request': {
          if (action.fetchDataError) {
            const stop = fetchDataStops.get(action.requestId)!;
            await this.cancelFetchTransport(action.requestId, stop);
            if (stop.exclusive) break;
            this.onError?.(new MoqtConnectionError(action.reason, { errorSource: 'data', isFatal: false }));
            break;
          }
          // Out-of-band cancellation: a superseded SUBSCRIBE or a malformed
          // exact-Track owner. Session state is already terminal. Settle callers
          // and perform the corresponding adapter/request-stream cleanup.
          const raw = this.rawSubscriptions.get(action.requestId);
          if (raw) {
            this.removeRawSubscription(raw);
            raw.reject?.(new MoqtConnectionError(action.reason, { errorSource: 'control', isFatal: false }));
            raw.resolve = null;
            raw.reject = null;
          }
          this.pendingGenericSubscriptions.delete(action.requestId);
          this.settlePendingAliasOwnership(action.requestId);
          if (action.malformedTrack) {
            const sub = this.session.getSubscription(action.requestId) ?? this.session.getIncomingSubscription(action.requestId);
            const alias = sub?.trackAlias;
            const cancelledFills = this.cancelFill(action.requestId);
            if (sub?.isPublishInitiated && alias !== undefined) {
              await this.rollbackFailedAcceptance(action.requestId, alias, true);
              // The batch already removed alias routing, so acceptance rollback
              // cannot rediscover ownership. Finish the captured owner's readers.
              await this.discardOpenStreamsForAlias(alias);
            } else {
              if (alias !== undefined) this.armSubscriberAliasTeardown(alias);
              if (this.session.getFetch(action.requestId)) {
                const sid = this.fetchStreams.get(action.requestId);
                const reader = sid === undefined ? undefined : this.dataStreamReaders.get(sid);
                if (sid !== undefined && reader) await this.discardLocalReader(sid, reader, new Error(action.reason));
                this.fetchStreams.delete(action.requestId);
                this.fetchGroupOrder.delete(action.requestId);
              }
              this.session.rollbackRequest(action.requestId);
              if (alias !== undefined) await this.discardOpenStreamsForAlias(alias);
            }
            await cancelledFills;
          }
          if (isRequestStreamDraft(this.session.draftVersion)) await this.uniPair?.cancelRequest(action.requestId);
          break;
        }
        case 'close_stream':
        case 'reset_stream':
        case 'open_data_stream':
        case 'send_object': {
          // These action types are not yet implemented in the connection.
          // Surface as error rather than silently dropping.
          this.onError?.(new MoqtConnectionError(
            `Unhandled session action type: "${action.type}"`,
            { errorSource: 'control', isFatal: false },
          ));
          break;
        }
      }
    }
  }

  /**
   * Background loop: read control stream bytes, decode messages,
   * route to session, execute resulting actions.
   */
  private async runControlReadLoop(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          // §3.2: "The control stream MUST NOT be closed at the underlying
          // transport layer during the session's lifetime. Doing so results
          // in the session being closed as a PROTOCOL_VIOLATION." One-shot
          // terminal coordinator (idempotent with a concurrent transport close).
          this.closeSessionFatal('Control stream closed unexpectedly');
          break;
        }

        this.framer.push(value);
        let messages: ReturnType<ControlStreamFramer['drain']>;
        try {
          messages = this.framer.drain();
        } catch (drainErr) {
          // §9: "An endpoint that receives an unknown message type MUST close
          // the session." and "If the length does not match the length of the
          // Message Payload, the receiver MUST close the session with a
          // PROTOCOL_VIOLATION."
          const drainMsg = drainErr instanceof Error ? drainErr.message : String(drainErr);
          this.closeSessionFatal(`Malformed control message: ${drainMsg}`);
          return;
        }
        for (const framed of messages) {
          // draft-14/16: the decoder always yields a fully-correlated
          // ControlMessage (Request IDs are on the wire). draft-18 response
          // correlation is stamped by the topology before this point. This
          // single-bidi-control path only carries draft-14/16, so the narrowing
          // is sound.
          const message = framed.message as ControlMessage;
          // SUBSCRIBE_OK: same ordered handling as draft-18 (session validation →
          // terminal-on-close → alias-reuse policy → bind/resolve). Do NOT let the
          // generic path bind/resolve before the session validates. Emit qlog HERE
          // (the raw channel) before the ordered handling, since `continue` skips
          // the generic qlog below and handleSubscribeOkOrdered no longer emits.
          if (message.type === 'SUBSCRIBE_OK') {
            this.observedQlogEvent?.({
              type: 'control_message_parsed',
              stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
              message,
            });
            await this.handleSubscribeOkOrdered(message, (message as { requestId: bigint }).requestId);
            continue;
          }
          // GOAWAY, like SUBSCRIBE_OK above, is validated and applied BEFORE the
          // application sees it, so a rejected GOAWAY cannot reach a migration
          // decision. The shared handler emits its own raw qlog record, so none
          // is emitted here — one record per parsed GOAWAY on every draft. No
          // other message type's ordering changes.
          if (message.type === 'GOAWAY') {
            await this.handleSessionGoawayOrdered(message);
            continue;
          }
          this.observedQlogEvent?.({
            type: 'control_message_parsed',
            stream_id: MoqtConnection.CONTROL_STREAM_QLOG_ID,
            message,
          });
          if (message.type === 'FETCH_OK') {
            await this.handleFetchOkOrdered(message as FetchOk);
            continue;
          }
          // §10.11 / §9.15: a subscriber-side PUBLISH_DONE terminates the
          // subscription — apply its Stream Count so the alias routing is torn
          // down and late streams are bounded/discarded (parity with draft-18).
          // Capture the alias BEFORE the session reclaims the subscription.
          const doneAlias = message.type === 'PUBLISH_DONE'
            ? (this.session.getSubscription((message as { requestId: bigint }).requestId) ?? this.session.getIncomingSubscription((message as { requestId: bigint }).requestId))?.trackAlias
            : undefined;
          // Intercept track subscription responses before onMessage.
          // Session still processes them (alias mapping, state machine).
          // §5.1: also suppress a response (e.g. REQUEST_ERROR) crossing a
          // cancellation — the session consumes it as a tombstone, so it is not an
          // application event (qlog above stays raw), consistent with SUBSCRIBE_OK.
          const receiverErrorActions = message.type === 'REQUEST_ERROR' && this.fetchReceivers?.has(message.requestId)
            ? this.session.handleControlMessage(message) : undefined;
          const crossedCancel = 'requestId' in message
            && this.session.isCancelledRequest((message as { requestId: bigint }).requestId);
          const suppressOnMessage = this.handleRawSubControlMessage(message) || crossedCancel;
          // Terminal drain: arm BEFORE the application callback observes DONE.
          const doneReqId = message.type === 'PUBLISH_DONE'
            ? (message as { requestId: bigint }).requestId : undefined;
          const doneDraining = doneReqId !== undefined
            && this.terminalDrainSelected(doneReqId, BigInt((message as { statusCode: bigint }).statusCode)) && doneAlias !== undefined;
          if (doneReqId !== undefined && !doneDraining) this.drainConfigs.delete(doneReqId);
          if (doneDraining) {
            this.applyTerminalDrain(doneAlias!,
              BigInt((message as { streamCount?: bigint }).streamCount ?? 0n), doneReqId!);
          }
          // Non-drained terminal application starts BEFORE the callback, like the
          // drain above: its arm runs before the first await, so a reentrant
          // close() inside the callback CLEARS the terminal state instead of having
          // its cleanup undone by an arm that follows it.
          const doneDiscard = !doneDraining && message.type === 'PUBLISH_DONE' && doneAlias !== undefined
            ? this.applyTerminalStreamCount(doneAlias,
                BigInt((message as { streamCount?: bigint }).streamCount ?? 0n),
                (message as { requestId: bigint }).requestId)
            : Promise.resolve();
          const terminalActions = message.type === 'PUBLISH_DONE' ? this.session.handleControlMessage(message) : undefined;
          if (terminalActions) this.settleEndedUpdates();
          if (!suppressOnMessage) {
            this.onMessage?.(message);
          }
          // §9.5: onSubscribe fires only for a request the session ADMITTED as a
          // NEW subscription. Capture the pre-existing entry (if any) BEFORE
          // processing: a rejected duplicate creates no state (post === undefined),
          // and a SUBSCRIBE reusing a live request ID is a fatal INVALID_REQUEST_ID
          // whose OLD entry persists (post === pre) — neither must fire the callback.
          const subBefore = message.type === 'SUBSCRIBE'
            ? this.session.getIncomingSubscription((message as Subscribe).requestId)
            : undefined;
          // Forward State before the subscriber's PUBLISH_OK / REQUEST_UPDATE is
          // applied, so a change can be reported.
          const fwdTarget = this.forwardTarget(message as {
            type: string;
            requestId?: bigint;
            existingRequestId?: bigint;
          });
          const refreshOrder = this.priorityChange(message.type === 'REQUEST_UPDATE' ? message.existingRequestId : (message as { requestId?: bigint }).requestId);
          const actions = terminalActions ?? receiverErrorActions ?? this.session.handleControlMessage(message);
          refreshOrder();
          if (this._terminated) return;
          this.settleUpdateResponse(message);
          const fwdAfter = this.changedForwardState(fwdTarget);
          // Start protocol output before invoking application code. A pause
          // observer may terminalize the request reentrantly; queuing the update
          // response first preserves control-message order while still exposing
          // Forward=0 before a blocked write settles.
          const actionExecution = this.executeActions(actions);
          if (fwdTarget !== undefined && fwdAfter === false) {
            this.notifyForwardChange(fwdTarget, false);
          }
          await actionExecution;
          if (message.type === 'REQUEST_UPDATE') {
            const refusal = actions.find((a): a is SendControlAction => a.type === 'send_control' && a.message.type === 'REQUEST_ERROR');
            const target = message.existingRequestId as bigint;
            if (refusal && this.session.getIncomingFetch(target)) await this.failFetchUpdate(target);
            if (refusal && (this.session.getIncomingSubscription(target) || this.session.getOutgoingPublish(target))) {
              await this.completeFailedSubscriptionUpdate(target, 'subscription update failed');
            }
          }
          await doneDiscard;
          if (fwdTarget !== undefined && fwdAfter === true) {
            this.notifyForwardChange(fwdTarget, true);
          }
          // Fire AFTER session processing so incomingSubscriptions is populated
          // when acceptSubscribe is called (§5.1: admission = a NEW SM identity,
          // and the session did not close on this message).
          if (message.type === 'SUBSCRIBE') {
            const sub = message as Subscribe;
            const subAfter = this.session.getIncomingSubscription(sub.requestId);
            if (subAfter !== undefined && subAfter !== subBefore
                && this.session.state !== SessionState.CLOSED) {
              await this.deliverRequest(this.onSubscribe, [sub.requestId, sub.trackNamespace, sub.trackName, sub.parameters as Map<bigint, unknown>], sub.requestId, this.rejectSubscribe);
            }
          }
          // draft-14/16: an inbound PUBLISH rides the CONTROL stream — surface
          // it to the application when the session admitted it, with the same
          // alias-routed IncomingPublish handle the draft-18 path builds.
          if (message.type === 'PUBLISH') {
            const pub = message as Publish;
            if (this.session.getIncomingSubscription(pub.requestId as bigint) !== undefined
                && this.session.state !== SessionState.CLOSED) {
              const incoming = Object.assign(this.publicationLifetime(pub.requestId as bigint, this.trackPropsOf(pub)), {
                requestId: pub.requestId as bigint,
                trackNamespace: pub.trackNamespace,
                trackName: pub.trackName,
                trackAlias: pub.trackAlias as bigint,
                onObject: null,
                onSubgroupClosed: null,
              });
              this.bindPublishAlias(incoming);
              await this.deliverRequest(this.onPublish, [incoming], incoming.requestId, this.rejectSubscribe);
            }
          }
          // draft-14/16: an inbound FETCH rides the CONTROL stream — surface
          // it to the application exactly like the draft-18 request-stream
          // path (admitted = the session created fetch state and stayed
          // open), including §9.16.2 pending-join parking: a join whose
          // subscription is still PENDING is buffered and settled by
          // acceptSubscribe / rejectSubscribe.
          if (message.type === 'FETCH') {
            const f = message as Fetch;
            const fReqId = f.requestId as bigint;
            const admitted = this.session.getIncomingFetch(fReqId) !== undefined
              && this.session.state !== SessionState.CLOSED;
            if (admitted) {
              const order = f.parameters.get(0x22n)?.[0];
              this.inboundFetchGroupOrder.set(fReqId, order === 2n ? 'descending' : 'ascending');
              let parkedJoin = false;
              if (f.fetch.fetchType !== 0x1) {
                const jid = (f.fetch as JoiningFetch).joiningRequestId as bigint;
                // Only a PENDING peer SUBSCRIBE parks (§9.16.2 / §10.12.2) —
                // a pending outbound PUBLISH was already rejected by the
                // session (INVALID_JOINING_REQUEST_ID: invalid until
                // PUBLISH_OK), so it never reaches here.
                const jsub = this.session.getIncomingSubscription(jid);
                if (jsub && jsub.state === SubscriptionState.PENDING) {
                  const entry = {
                    requestId: fReqId,
                    fetch: f,
                    timer: setTimeout(() => { void this.expireParkedJoin(jid, fReqId); }, this.joiningFetchTimeoutMs),
                  };
                  const parked = this.pendingJoinFetches.get(jid) ?? [];
                  parked.push(entry);
                  this.pendingJoinFetches.set(jid, parked);
                  parkedJoin = true;
                }
              }
              if (!parkedJoin) await this.deliverRequest(this.onFetch, [fReqId, f], fReqId, this.rejectFetch);
            }
          }
          // §5.1.1 (draft-14/16): an inbound UNSUBSCRIBE cancels the
          // subscription — RESET the publisher's open data streams for it.
          if (message.type === 'UNSUBSCRIBE') {
            await this.resetPublisherStreamsOrFail(
              (message as { requestId: bigint }).requestId, 'inbound subscription cancellation');
          }
          // §9.18 (draft-14/16): an inbound FETCH_CANCEL — the fetcher stopped
          // (from PENDING or TRANSFERRING). Abort any response stream we opened for
          // it so we no longer write data for a fetch the peer abandoned.
          if (message.type === 'FETCH_CANCEL') {
            await this.abortFetchStreamsForRequest((message as { requestId: bigint }).requestId, 'inbound FETCH_CANCEL');
          }
        }
      }
    } catch (err) {
      // A control-loop read failure is terminal for the session. The 0x2 code is
      // SYNTHETIC (the real reason lives in transport.closed) — mark the report
      // preliminary so an authoritative transport.closed, even one settling in a
      // later task, owns the reported code/reason (bounded fallback otherwise).
      const message = err instanceof Error ? err.message : String(err);
      if (!this._terminated) {
        this.onError?.(new MoqtConnectionError(
          message,
          { errorSource: 'control', isFatal: true, ...(err instanceof Error ? { cause: err } : {}) },
        ));
      }
      this.terminate(0x2, message, { preliminary: true });
    }
  }

  /**
   * Background loop: listen for incoming unidirectional streams,
   * decode headers and objects.
   * @see draft-ietf-moq-transport-16 §10.4
   */
  private async runIncomingStreamLoop(
    transport: WebTransportLike,
  ): Promise<void> {
    try {
      const reader = transport.incomingUnidirectionalStreams.getReader();
      while (true) {
        const { value: stream, done } = await reader.read();
        if (done) break;
        // Process each stream in the background
        const streamId = this.nextStreamId++;
        this.processDataStream(stream, streamId);
      }
    } catch (err) {
      // The ACCEPT loop dying is terminal for media delivery: no future data
      // stream will ever be accepted, so an established session would starve
      // silently. Surface it as FATAL — unless the session is already closed
      // (intentional teardown makes the reader throw; that is not an error).
      if (this.session.state === SessionState.CLOSED) return;
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'transport', isFatal: true, ...(err instanceof Error ? { cause: err } : {}) },
      ));
    }
  }

  /** Preserve the established-session behavior of the legacy accept loop. */
  private handleIncomingUniTransportError(error: Error): void {
    if (this.session.state === SessionState.CLOSED) return;
    this.onError?.(new MoqtConnectionError(
      error.message,
      { errorSource: 'transport', isFatal: true, cause: error },
    ));
  }

  /** Preserve an exact Session-selected SETUP close; classify other failures normally. */
  private handleIncomingUniViolation(reason: string, error: Error): void {
    if (error instanceof PeerSetupRejectedError) {
      this.swallow(() => this.executeActions([error.closeAction]));
      this.notifyClose(error.closeAction, 'peer SETUP rejected');
      return;
    }
    this.handleControlStreamViolation(reason, error instanceof ProtocolViolationError ? error.code : undefined);
  }

  /**
   * Background loop: listen for incoming datagrams, decode each one.
   * @see draft-ietf-moq-transport-16 §10.3
   */
  private async runDatagramLoop(
    transport: WebTransportLike,
  ): Promise<void> {
    try {
      const reader = transport.datagrams.readable.getReader();
      // Both sides of the await matter. The loop condition catches terminal
      // entry caused by delivering the PREVIOUS datagram, so no further read is
      // issued — a readable that never settles on close would otherwise park
      // this task forever. The post-read check catches termination that happens
      // while a read is already pending.
      while (!this._terminated) {
        const { value: bytes, done } = await reader.read();
        if (done || this._terminated) break;
        const reception = this.objectReception;
        const datagramRead = reception?.datagramRead();
        try {
          // Classify by the (vi64 in draft-18) datagram type first. Padding
          // datagrams (draft-18 §11.5.2, type 0x132B3E29) are discarded rather
          // than decoded as objects. classifyDatagram throws RangeError on a
          // truncated type, handled below as a (dropped) malformed datagram.
          if (this.dataCodec!.classifyDatagram(bytes, 0) === 'padding') {
            continue;
          }
          const { datagram } = this.dataCodec!.decodeObjectDatagram(bytes, 0);
          const owners = this.session.getSubscriberRequestsForAlias(datagram.trackAlias);
          const receivedAtMs = datagramRead?.at ?? performance.now();
          const receiveGeneration = this.session.receiveOwnerGeneration;
          this.session.recordObjectReceived(datagram.payload.byteLength, receivedAtMs);
          for (const owner of owners) {
            owner.updateLargestLocation(datagram.groupId, datagram.objectId);
          }
          // A whole datagram is one complete receive, whatever routing decides next.
          if (datagramRead !== undefined) reception!.datagram(datagramRead, datagram);
          // §10.11 early-discard: a datagram for an alias whose PUBLISH_DONE
          // already arrived is dropped (datagrams do not count toward the
          // Stream Count, so the tombstone is not decremented).
          if (this.terminatedAliases.has(datagram.trackAlias as bigint)) {
            continue;
          }
          this.observedQlogEvent?.({
            type: 'object_datagram_parsed',
            track_alias: datagram.trackAlias as bigint,
            group_id: datagram.groupId as bigint,
            object_id: datagram.objectId as bigint,
            // -06 §4.5: publisher_priority optional (inherits from subscription)
            ...(datagram.publisherPriority !== undefined ? { publisher_priority: datagram.publisherPriority } : {}),
            ...(datagram.extensions ? { extension_headers_length: datagram.extensions.byteLength } : {}),
            ...(datagram.status !== undefined ? { object_status: datagram.status as bigint } : {}),
            ...(datagram.payload.byteLength > 0
              ? { object_payload: { payload_length: datagram.payload.byteLength } }
              : {}),
            end_of_group: datagram.isEndOfGroup,
          });
          // The qlog callback is application code: it can close the connection
          // or unsubscribe (arming the tombstone synchronously) between the
          // checks above and this delivery.
          if (this._terminated) break;
          if (this.terminatedAliases.has(datagram.trackAlias as bigint)) continue;
          const receipts = this.objectReceiptObservers;
          receipts?.receive(datagram, 'datagram', null, this.receptionTokens?.get(datagram) ?? null);
          if (this._terminated) { receipts?.discard(datagram, 'late'); break; }
          if (this.terminatedAliases.has(datagram.trackAlias as bigint)) {
            receipts?.discard(datagram, 'late');
            continue;
          }
          if (!this.reboundAllowsObject(datagram.trackAlias, datagram.groupId, datagram.objectId)) {
            this.objectReceiptObservers?.discard(datagram, 'subscription policy');
            continue;
          }
          const propertyFault = this.objectPropertyFault(datagram.extensions);
          if (propertyFault) {
            await this.cancelMalformedObjectOwners(propertyFault, datagram.trackAlias);
            continue;
          }
          const deliveredOwners = receiveGeneration === this.session.receiveOwnerGeneration ? owners
            : this.session.getSubscriberRequestsForAlias(datagram.trackAlias);
          for (const owner of deliveredOwners) owner.recordObjectReceived(datagram.payload.byteLength, receivedAtMs);
          this.onDatagram?.(datagram);
        } catch (err) {
          // §10.3.1, §10: Protocol violations (invalid flags, zero-length
          // extensions, extensions on status datagrams) MUST close the session.
          if (err instanceof ProtocolViolationError) {
            this.closeSessionFatal(err.message, this.violationCode(err.code));
            return;
          }
          // RangeError = truncated/malformed datagram (e.g. stray H3 capsule
          // or WebTransport implementation artifact). Datagrams are unreliable
          // by nature (§10.3) — silently drop rather than emitting a session error.
          if (!(err instanceof RangeError)) {
            const msg = err instanceof Error ? err.message : String(err);
            this.onError?.(new MoqtConnectionError(
              msg,
              { errorSource: 'datagram', ...(err instanceof Error ? { cause: err } : {}) },
            ));
          }
        }
      }
    } catch (err) {
      // A real transport close makes this read throw AFTER terminal shutdown —
      // do not emit a spurious post-close error event.
      if (this._terminated || this.session.state === SessionState.CLOSED) return;
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'transport', ...(err instanceof Error ? { cause: err } : {}) },
      ));
    }
  }

  /** Draft-16 permits only SUBSCRIBE_NAMESPACE on additional bidi streams (§3.3). */
  private async runDraft16NamespaceLoop(transport: WebTransportLike): Promise<void> {
    const source = transport.incomingBidirectionalStreams;
    if (!source || this._terminated) return;
    let reader: ReadableStreamDefaultReader<WebTransportBidirectionalStream> | undefined;
    try {
      reader = source.getReader();
      this.draft16NamespaceReader = reader;
      while (!this._terminated) {
        const { value: stream, done } = await reader.read();
        if (done) break;
        if (this._terminated || this.draft16NamespaceContexts.size >= 128) {
          this.swallow(() => stream.readable.cancel());
          this.swallow(() => stream.writable.abort());
          if (!this._terminated) this.containObserver('closeSessionInternalError', () => this.closeSessionInternalError('Pending namespace stream capacity exhausted'));
          break;
        }
        this.setSendOrder(stream.writable, 512);
        const ctx = new InboundRequestStreamContext(stream, this.codec, {
          onMessage: (message, context) => this.rejectDraft16Namespace(message, context),
          onFailure: (error, context) => {
            this.draft16NamespaceContexts.delete(context);
            this.swallow(() => context.abort());
            if (error instanceof ProtocolViolationError) this.containObserver('closeSessionFatal', () => this.closeSessionFatal(error.message));
          },
          onClosed: context => {
            this.draft16NamespaceContexts.delete(context);
            this.swallow(() => context.terminate());
          },
        });
        this.draft16NamespaceContexts.add(ctx);
        ctx.start();
      }
    } catch (error) {
      if (!this._terminated) this.containObserver('closeSessionInternalError', () => this.closeSessionInternalError(error instanceof Error ? error.message : String(error)));
    } finally {
      if (reader && this.draft16NamespaceReader === reader) this.draft16NamespaceReader = null;
      try { reader?.releaseLock(); } catch { /* terminal shutdown released it */ }
    }
  }

  private async rejectDraft16Namespace(message: DecodedControlMessage, ctx: InboundRequestStreamContext): Promise<void> {
    if (this._terminated || ctx.cancelled) return;
    if (message.type !== 'SUBSCRIBE_NAMESPACE') {
      throw new ProtocolViolationError('Additional draft-16 bidi streams must begin with SUBSCRIBE_NAMESPACE (3.3)');
    }
    this.containObserver('onMessage', () => this.onMessage?.(structuredClone(message)));
    if (this._terminated || ctx.cancelled) return;
    try {
      const actions = this.session.handleNamespaceStreamRequest(message);
      const close = actions.find(action => action.type === 'close_connection');
      if (close) {
        await this.executeActions(actions);
        await ctx.abort();
        return;
      }
      const response = actions.find(action => action.type === 'send_control'
        && action.message.type === 'REQUEST_ERROR' && action.message.requestId === message.requestId);
      if (!response || response.type !== 'send_control') {
        this.closeSessionInternalError('Namespace request produced no response');
        return;
      }
      // Credit is already committed in the Session; a cancelled response stream
      // must not prevent advertising that grant on the independent control stream.
      try {
        await this.executeActions(actions.filter(action => action !== response));
      } catch (error) {
        this.closeSessionInternalError(`Namespace credit write failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (this._terminated || ctx.cancelled) return;
      await ctx.writeMessage(response.message);
      await ctx.terminate(); // REQUEST_ERROR and FIN belong to this bidi (§9.25).
    } finally {
      this.draft16NamespaceContexts.delete(ctx);
    }
  }

  /**
   * Background loop: accept peer-initiated bidi streams. In draft-18 the first
   * message identifies a request-stream opener (§3.3): PUBLISH, SUBSCRIBE, FETCH,
   * TRACK_STATUS, PUBLISH_NAMESPACE, SUBSCRIBE_NAMESPACE, or SUBSCRIBE_TRACKS. Any
   * other first message is rejected with a PROTOCOL_VIOLATION (see
   * dispatchInboundRequestMessage).
   */
  private async runIncomingBidiLoop(transport: WebTransportLike): Promise<void> {
    if (!transport.incomingBidirectionalStreams) return;
    try {
      const reader = transport.incomingBidirectionalStreams.getReader();
      while (true) {
        const { value: stream, done } = await reader.read();
        if (done) break;
        void this.handleIncomingBidiStream(stream);
      }
    } catch (err) {
      // Same as the uni accept loop: terminal accept failure on an ESTABLISHED
      // session is fatal (inbound requests can never arrive again); during
      // intentional teardown (session CLOSED) it is expected — swallow.
      if (this.session.state === SessionState.CLOSED) return;
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'transport', isFatal: true, ...(err instanceof Error ? { cause: err } : {}) },
      ));
    }
  }

  /** Wrap a peer-initiated bidi stream in an InboundRequestStreamContext and read it. */
  private handleIncomingBidiStream(stream: WebTransportBidirectionalStream): void {
    this.setSendOrder(stream.writable, 512);
    const ctx = new InboundRequestStreamContext(stream, this.codec, {
      onMessage: (msg, c) => this.dispatchInboundRequestMessage(msg, c),
      onFailure: (err, c) => void this.onInboundStreamClosed(c, err),
      onClosed: (c) => void this.onInboundStreamClosed(c, null),
    });
    ctx.start();
  }

  /**
   * An inbound request stream ended — a clean FIN (`err === null`) or a failure
   * (reset / protocol violation). A protocol violation closes the session. A
   * FIN/reset of an inbound PUBLISH_NAMESPACE stream is a withdrawal (§3.3.2): we
   * clean local/session state and notify, NOT surface an error. Other non-protocol
   * failures are surfaced via onError.
   */
  private async onInboundStreamClosed(ctx: InboundRequestStreamContext, err: Error | null): Promise<void> {
    if (err instanceof ProtocolViolationError) {
      await this.failInboundRequest(err);
      await ctx.abort();
      return;
    }
    if (isDraft22(this.session.draftVersion) && err === null && ctx.requestId !== null && ctx.openerKind !== 'publish') {
      // Section 6.4.2.2: requester FIN means no more updates, not cancellation.
      // Keep the response direction and any ongoing subscription alive. FETCH
      // can be reclaimed once its response and data have also completed.
      await this.finishServedFetchRequest22(ctx.requestId);
      return;
    }
    if (ctx.requestId !== null && ctx.openerKind === 'publish-namespace') {
      const requestId = ctx.requestId;
      await this.executeActions(this.session.handleInboundPublishNamespaceClosed(requestId));
      this.inboundRequestContexts.delete(requestId);
      await ctx.terminate(); // release our half — no half-open stream retained
      this.onPublishNamespaceClosed?.(requestId);
      return; // FIN/reset here is a normal withdrawal, not an error
    }
    if (ctx.requestId !== null && ctx.openerKind === 'subscribe-namespace') {
      const requestId = ctx.requestId;
      await this.executeActions(this.session.handleInboundSubscribeNamespaceClosed(requestId));
      this.inboundRequestContexts.delete(requestId);
      await ctx.terminate(); // release our half — no half-open stream retained
      this.onSubscribeNamespaceClosed?.(requestId);
      return; // FIN/reset here is the §10.18 cancellation, not an error
    }
    if (ctx.requestId !== null && ctx.openerKind === 'subscribe-tracks') {
      const requestId = ctx.requestId;
      await this.executeActions(this.session.handleInboundSubscribeTracksClosed(requestId));
      this.inboundRequestContexts.delete(requestId);
      await ctx.terminate(); // release our half — no half-open stream retained
      this.onSubscribeTracksClosed?.(requestId);
      return; // FIN/reset here is the §10.19 cancellation, not an error
    }
    if (ctx.requestId !== null && ctx.openerKind === 'track-status' && err === null) {
      // §10.14: a one-shot TRACK_STATUS — the subscriber FINs its send side right
      // after sending the request, but we still owe exactly one REQUEST_OK /
      // REQUEST_ERROR. Keep the context (our writable is still open) so
      // accept/rejectTrackStatus can respond; it is finalized + removed then.
      // (A reset — err !== null — falls through to the cancellation path below.)
      return;
    }
    if (ctx.requestId !== null) {
      // §3.3.2: a FIN/reset on any other bound inbound request stream (PUBLISH /
      // SUBSCRIBE / FETCH / TRACK_STATUS) is a normal lifecycle end / cancellation
      // — clean up the request, do NOT surface it as an error.
      const requestId = ctx.requestId;
      const wasSubscribe = ctx.openerKind === 'subscribe';
      // §11.1: an inbound PUBLISH ending must ALSO tear down its adapter routing
      // and arm a bounded late-object guard (not retain publishAliasMaps forever)
      // — but only for the route THIS request still owns (found by requestId), so
      // a reused alias's newer publication is untouched. Captured before the
      // session teardown below (which unregisters the session alias).
      const pubAlias = ctx.openerKind === 'publish' ? this.publishAliasForRequest(requestId) : undefined;
      const endsAlias = pubAlias !== undefined && !this.aliasHasOtherSubscriber(pubAlias, requestId)
        && ![...this.terminalSubscribers.values()].some(({ sub }) => sub.trackAlias === pubAlias);
      if (pubAlias !== undefined) {
        this.recordSubscriberTerminal(pubAlias, null);
        this.removePublishAliasMember(pubAlias, requestId);
      }
      const cancelledFills = pubAlias === undefined ? Promise.resolve() : this.cancelFill(requestId);
      // SYNCHRONOUS route removal + tombstone install + FETCH deauthorization
      // (before the FIRST await) so nothing can slip through the teardown window:
      //   - a late object can't route (armTerminatedAlias drops publishAliasMaps);
      //   - a concurrent openFetchStream() can't open a response stream for the
      //     cancelled FETCH — its group-order authorization is gone before we await,
      //     and its post-await re-check now fails (§10.13). Deauthorizing only AFTER
      //     the session-teardown await left a window in which a new stream opened.
      if (endsAlias) this.armTerminatedAlias(pubAlias!, null, /* strict */ false);
      this.inboundFetchGroupOrder.delete(requestId);
      this.fetchServeReserved.delete(requestId); // the one-stream reservation is released on teardown
      this.revokePublisherFills(requestId);
      this.inboundPublishTimeouts.delete(requestId); // never-accepted inbound PUBLISH
      // §10.13: DETACH every open FETCH response stream SYNCHRONOUSLY (before the
      // first await), so sendFetchObject()/closeFetchStream() for this cancelled
      // fetch fail immediately rather than continuing to write during the teardown
      // awaits below. The writers are aborted afterward.
      const fetchWriters = wasSubscribe ? [] : this.detachFetchStreamsForRequest(requestId);
      const actions = this.session.handleInboundRequestClosed(requestId);
      if (wasSubscribe) {
        try { this.onSubscribeClosed?.(requestId); }
        catch { /* application callbacks must not prevent the required resets */ }
      }
      await this.executeActions(actions);
      await cancelledFills;
      this.inboundRequestContexts.delete(requestId);
      if (endsAlias) await this.discardOpenStreamsForAlias(pubAlias!);
      // §5.1.1: the subscriber cancelled — RESET every publisher data stream
      // still open for this subscription and drop its accounting, so no more
      // objects can be written for a subscription the peer abandoned.
      if (wasSubscribe) await this.resetPublisherStreamsOrFail(requestId, 'subscription teardown');
      // The peer ended its direction; FIN ours too so the stream fully closes
      // instead of lingering half-open (idempotent if already terminated).
      await ctx.terminate();
      // Abort the detached FETCH response writers (already unreachable via the maps).
      for (const w of fetchWriters) { try { await w.abort('inbound FETCH request stream closed'); } catch { /* already torn down */ } }
      // A canceled FETCH request stream removes its parked join — otherwise a
      // later acceptSubscribe would surface a ghost onFetch for a request the
      // peer already abandoned.
      if (ctx.openerKind === 'fetch') {
        for (const [subReqId, parked] of this.pendingJoinFetches) {
          const idx = parked.findIndex((e) => e.requestId === requestId);
          if (idx < 0) continue;
          clearTimeout(parked[idx]!.timer);
          parked.splice(idx, 1);
          if (parked.length === 0) this.pendingJoinFetches.delete(subReqId);
          break;
        }
      }
      // A canceled SUBSCRIBE promptly rejects its parked joins (the
      // subscription left the Pending/Established states) instead of leaving
      // them to the timeout.
      if (wasSubscribe) {
        this.deferredUpdateResponses.delete(requestId);
        this.deferredForwardResumes.delete(requestId);
        await this.settleParkedJoins(requestId, false);
      }
      return;
    }
    // An UNBOUND inbound stream (no valid opener yet) that failed — surface it.
    if (err) {
      await this.failInboundRequest(err);
      await ctx.abort();
    }
  }

  /** Close the session on a PUBLISH-stream protocol violation; else surface it. */
  private async failInboundRequest(err: Error): Promise<void> {
    if (err instanceof ProtocolViolationError) {
      this.closeSessionFatal(err.message, this.violationCode(err.code)); // centralized: also rejects pending promises
      return;
    }
    this.onError?.(new MoqtConnectionError(
      err.message,
      { errorSource: 'control', isFatal: false, cause: err,
        ...('streamErrorCode' in err && typeof err.streamErrorCode === 'number' ? { protocolCode: err.streamErrorCode } : {}) },
    ));
  }

  /** Route a message from an inbound request stream — PUBLISH (§10.10),
   *  SUBSCRIBE (§10.7), or FETCH (§10.16). The context handles local REQUEST_UPDATE
   *  responses; this sees the opener, PUBLISH_DONE, and peer REQUEST_UPDATEs. */
  private async dispatchInboundRequestMessage(
    message: DecodedControlMessage,
    ctx: InboundRequestStreamContext,
  ): Promise<void> {
    if (ctx.requestId === null) {
      // §3.3: the first inbound message must be a valid request-stream opener:
      // PUBLISH (§10.10), SUBSCRIBE (§10.7), FETCH (§10.12), TRACK_STATUS (§10.14),
      // or PUBLISH_NAMESPACE (§10.15).
      if (message.type === 'PUBLISH') {
        await this.bindInboundPublish(message as Publish, ctx);
        return;
      }
      if (message.type === 'SUBSCRIBE') {
        await this.bindInboundSubscribe(message as Subscribe, ctx);
        return;
      }
      if (message.type === 'FETCH') {
        await this.bindInboundFetch(message as Fetch, ctx);
        return;
      }
      if (message.type === 'TRACK_STATUS') {
        await this.bindInboundTrackStatus(message as TrackStatus, ctx);
        return;
      }
      if (message.type === 'PUBLISH_NAMESPACE') {
        await this.bindInboundPublishNamespace(message as PublishNamespace, ctx);
        return;
      }
      if (message.type === 'SUBSCRIBE_NAMESPACE') {
        await this.bindInboundSubscribeNamespace(message as SubscribeNamespace, ctx);
        return;
      }
      if (message.type === 'SUBSCRIBE_TRACKS') {
        await this.bindInboundSubscribeTracks(message as SubscribeTracks, ctx);
        return;
      }
      throw new ProtocolViolationError(
        `first inbound bidi message must be PUBLISH, SUBSCRIBE, FETCH, TRACK_STATUS, PUBLISH_NAMESPACE, SUBSCRIBE_NAMESPACE, or SUBSCRIBE_TRACKS, got ${message.type}`,
      );
    }

    const originalId = ctx.requestId;
    if (message.type === 'PUBLISH_STATE_NOTIFY') {
      if (ctx.openerKind !== 'publish' || this.session.getIncomingSubscription(originalId)?.state !== SubscriptionState.ESTABLISHED) {
        throw new ProtocolViolationError('PUBLISH_STATE_NOTIFY requires an established inbound PUBLISH (9.10)');
      }
      const stamped = { ...message, requestId: originalId } as ControlMessage;
      await this.executeActions(this.session.handleControlMessage(stamped));
      if (!this._terminated) this.onMessage?.(stamped);
      return;
    }
    if (message.type === 'PUBLISH_DONE') {
      // §10.11: terminate the subscription. Only an inbound PUBLISH carries a
      // PUBLISH_DONE; on any other opener it is a protocol violation.
      if (ctx.openerKind !== 'publish') {
        throw new ProtocolViolationError(`PUBLISH_DONE is not valid on a ${ctx.openerKind} request stream`);
      }
      // §10.11: bounded early-discard — capture the published alias, terminate,
      // then apply the Stream Count so open/late streams are STOP_SENDINGed and
      // the alias tombstone is cleared once the count is met (or the TTL fires),
      // rather than retaining the publication's routing indefinitely.
      const alias = this.publishAliasForRequest(originalId);
      const aliasStillShared = alias !== undefined && this.aliasHasOtherSubscriber(alias, originalId);
      const doneAlias = aliasStillShared ? undefined : alias;
      if (aliasStillShared) this.removePublishAliasMember(alias!, originalId);
      const ownCount = (message as { streamCount?: bigint }).streamCount ?? 0n;
      const streamCount = alias === undefined ? ownCount : this.recordSubscriberTerminal(alias, ownCount);
      const stamped = { ...message, requestId: originalId } as ControlMessage;
      const pubDraining = this.terminalDrainSelected(originalId, BigInt(message.statusCode)) && doneAlias !== undefined;
      if (!pubDraining) this.drainConfigs.delete(originalId);
      const aliasDraining = pubDraining || (doneAlias !== undefined && [...this.terminalSubscribers.values()].some(({ sub }) => sub.trackAlias === doneAlias));
      if (aliasDraining && doneAlias !== undefined) this.applyTerminalDrain(doneAlias, BigInt(streamCount), originalId);
      const cancelledFills = pubDraining ? Promise.resolve() : this.cancelFill(originalId);
      // Non-drained terminal application starts BEFORE the callback, like the
      // drain above: its arm runs before the first await, so a reentrant
      // close() inside the callback CLEARS the terminal state instead of having
      // its cleanup undone by an arm that follows it.
      const discard = !aliasDraining && doneAlias !== undefined
        ? this.applyTerminalStreamCount(doneAlias, BigInt(streamCount), originalId)
        : Promise.resolve();
      await this.executeActions(this.session.handleInboundPublishDone(originalId, message.statusCode));
      this.onMessage?.(stamped);
      ctx.seal();
      this.inboundRequestContexts.delete(originalId);
      await cancelledFills;
      await discard;
      return;
    }

    if (message.type === 'REQUEST_UPDATE') {
      if (this.inboundRequestContexts.get(originalId) !== ctx) { // DONE crossed an in-flight update.
        this.session.recordDiscardedRequestUpdate(message.requestId, originalId);
        return;
      }
      // §10.14: TRACK_STATUS is one-shot — no REQUEST_UPDATE may follow it.
      if (ctx.openerKind === 'track-status') {
        throw new ProtocolViolationError('REQUEST_UPDATE is not valid on a TRACK_STATUS request stream');
      }
      // Peer-initiated REQUEST_UPDATE: the wire carries the update's own Request
      // ID; the Existing Request ID is the original request (stream context). The
      // session routes it by the opener — a PUBLISH subscription update, or a
      // §10.9.2 SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS prefix update.
      const updateId = (message as { requestId: bigint }).requestId;
      // draft-22 §9.1.7: updates are answered at once except on a still-pending
      // SUBSCRIBE, where the answers queue behind SUBSCRIBE_OK. A peer that sends
      // one more than our MAX_REQUEST_UPDATES while they queue closes the session.
      const ownMaxUpdates = this.session.ownMaxRequestUpdates;
      if (isDraft22(this.session.draftVersion) && ownMaxUpdates > 0n
          && BigInt(this.deferredUpdateResponses.get(originalId)?.length ?? 0) >= ownMaxUpdates) {
        const reason = `more than MAX_REQUEST_UPDATES (${ownMaxUpdates}) unanswered REQUEST_UPDATEs on request ${originalId}`;
        const closeActions = this.session.close(SessionError.TOO_MANY_REQUEST_UPDATES, reason);
        await this.executeActions(closeActions);
        this.notifyClose(closeActions[0] as CloseConnectionAction, reason);
        return;
      }
      const stamped = { ...message, existingRequestId: originalId } as ControlMessage;
      this.onMessage?.(stamped);
      const fwdTarget = this.forwardTarget(stamped as { type: string; existingRequestId?: bigint });
      const refreshOrder = this.priorityChange(originalId);
      const actions = this.session.handleControlMessage(stamped, {
        requestId: updateId,
        existingRequestId: originalId,
      });
      refreshOrder();
      if (this._terminated) return;
      const fwdAfter = this.changedForwardState(fwdTarget);
      // §10.9: respond with exactly one REQUEST_OK / REQUEST_ERROR on THIS stream.
      // If handling produced a session close (e.g. unknown/invalid update), do
      // NOT also write a success response — close and stop.
      const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
      if (closeAction) {
        await this.executeActions(actions);
        this.notifyClose(closeAction, 'REQUEST_UPDATE rejected');
        return;
      }
      const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
      // draft-22 §3.4: an accepted update carrying FILL_PARAMETERS asks for a fill
      // under the update's own Request ID (served with openFillStream).
      if (isDraft22(this.session.draftVersion) && ctx.openerKind === 'subscribe'
          && send?.message.type !== 'REQUEST_ERROR'
          && (message as { parameters?: Map<bigint, unknown> }).parameters?.has(FILL_PARAMETERS)) {
        if (!this.rememberInboundFill(updateId, originalId, (message as { parameters: Parameters }).parameters)) return;
        if (send?.message.type === 'REQUEST_OK') this.finalizeInboundFill(updateId, send.message.parameters);
      }
      // §10.8: SUBSCRIBE_OK is the FIRST response on a successful subscribe
      // stream. An update racing a still-PENDING subscription is APPLIED
      // immediately (§10.12.2), but its REQUEST_OK is deferred and flushed —
      // FIFO — right after SUBSCRIBE_OK / REQUEST_ERROR is written.
      if (send && ctx.openerKind === 'subscribe'
          && this.session.getIncomingSubscription(originalId)?.state === SubscriptionState.PENDING) {
        const queued = this.deferredUpdateResponses.get(originalId) ?? [];
        // BOUNDED: a peer flooding updates while the application leaves the
        // SUBSCRIBE pending must not grow this queue without opening streams.
        // Exceeding the bound rejects the SUBSCRIBE itself with EXCESSIVE_LOAD
        // (a REQUEST_ERROR is a valid first response) — queued acks flush
        // behind it and the stream is finished.
        if (queued.length >= MoqtConnection.MAX_DEFERRED_UPDATE_RESPONSES) {
          queued.push(send.message);
          this.deferredUpdateResponses.set(originalId, queued);
          await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
          await this.rejectSubscribe(originalId, RequestError18.EXCESSIVE_LOAD as bigint,
            'too many REQUEST_UPDATEs on a pending subscription');
          return;
        }
        queued.push(send.message);
        this.deferredUpdateResponses.set(originalId, queued);
        if (fwdTarget !== undefined && fwdAfter === false) this.notifyForwardChange(fwdTarget, false);
        else if (fwdAfter === true) this.deferredForwardResumes.add(originalId);
        await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
        return;
      }
      if (send?.message.type === 'REQUEST_ERROR' && ctx.openerKind === 'fetch') {
        const stopped = this.failFetchUpdate(originalId);
        const written = await this.allFulfilledWithin([ctx.writeMessage(send.message).then(() => true, () => false)], MoqtConnection.PUBLISHER_ABORT_DEADLINE_MS);
        if (!written) { this.closeSessionInternalError('Failed FETCH update response could not be written'); return; }
        await stopped;
        if (!this._terminated) { this.inboundRequestContexts.delete(originalId); await ctx.terminate(); }
        return;
      }
      // Queue the response before a pause observer runs, as on a PUBLISH stream.
      const responseWrite = send ? ctx.writeMessage(send.message) : Promise.resolve();
      if (fwdTarget !== undefined && fwdAfter === false) this.notifyForwardChange(fwdTarget, false);
      await responseWrite;
      await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
      if (fwdTarget !== undefined && fwdAfter === true) this.notifyForwardChange(fwdTarget, true);
      // d18 §10.11: a FAILED subscription update terminates the subscription —
      // PUBLISH_DONE(UPDATE_FAILED) with a truthful Stream Count on the
      // subscription's own request stream, then sealed.
      if (send?.message.type === 'REQUEST_ERROR' && ctx.openerKind === 'subscribe'
          && this.session.getIncomingSubscription(originalId) !== undefined) {
        await this.completeFailedSubscriptionUpdate(originalId,
          (send.message as { errorReason?: string }).errorReason ?? 'subscription update failed');
        return;
      }
      // §10.9.1: a REQUEST_ERROR to a prefix/namespace update terminates that
      // request — the responder MUST close BOTH halves of the bidi stream (FIN
      // our writable AND STOP_SENDING the readable), not just FIN. Applies to the
      // continuing/persistent request streams: SUBSCRIBE_NAMESPACE (§10.18),
      // SUBSCRIBE_TRACKS (§10.19), and PUBLISH_NAMESPACE (§10.15).
      const persistentOpener = ctx.openerKind === 'subscribe-namespace'
        || ctx.openerKind === 'subscribe-tracks'
        || ctx.openerKind === 'publish-namespace';
      if (send?.message.type === 'REQUEST_ERROR' && persistentOpener) {
        ctx.seal();
        await ctx.terminate();
        this.inboundRequestContexts.delete(originalId);
      }
      return;
    }

    throw new ProtocolViolationError(`unexpected ${message.type} on inbound request stream`);
  }

  /**
   * A session-generated close_connection (a peer protocol violation the session
   * decided). The action was already executed by the caller, so the session is
   * closing; route through the one-shot terminal coordinator (which also rejects
   * pending operations and clears timers — not just fires onClose).
   */
  private notifyClose(closeAction: CloseConnectionAction, fallbackReason: string): void {
    this.terminate(Number(closeAction.error), closeAction.reason ?? fallbackReason);
  }

  private deliverRequest<Args extends unknown[]>(
    handler: ((...args: Args) => void) | undefined,
    args: Args,
    requestId: bigint,
    reject: (requestId: bigint, errorCode: bigint, reason: string) => Promise<void>,
  ): void | Promise<void> {
    if (handler) {
      handler.apply(this, args);
      return;
    }
    // An observer may already have answered or cancelled before hook delivery.
    const pending = this.session.getIncomingSubscription(requestId)?.isPending
      || this.session.getIncomingFetch(requestId)?.isPending
      || this.session.getIncomingTrackStatus(requestId) !== undefined
      || this.session.getIncomingNamespaceSubscription(requestId)?.isPending
      || this.session.getIncomingTrackSubscription(requestId)?.state === 'pending';
    if (!pending) return;
    // d14/16/18 §4; d22/23 §1.6: unsupported requests get NOT_SUPPORTED (0x3).
    // Existing rejectors select the wire response and release state; request
    // streams also FIN (d18 §3.3.2; d22/23 §6.4.2.3), without app processing.
    return reject.call(this, requestId, 0x3n, 'Request is not supported');
  }

  /** Validate + bind an inbound PUBLISH (§10.10). */
  private async bindInboundPublish(pub: Publish, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = pub.requestId as bigint;
    const actions = this.session.handleControlMessage(pub);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'PUBLISH rejected');
      return;
    }
    if (isDraft23(this.session.draftVersion) && pub.parameters.has(FILL_PARAMETERS)) {
      this.publishFillDiscards.set(requestId, { seen: false });
      this.settlePublicationLifetimes();
    }
    // §5.1: the session may reject a duplicate PUBLISH with a per-request
    // REQUEST_ERROR. draft-18 has no control stream — write it on THIS request's
    // own bidi stream and seal, WITHOUT binding or surfacing via onPublish.
    const rejection = this.autoRejectInboundRequest(actions, ctx);
    if (rejection) { await rejection; return; }
    ctx.bind(requestId, 'publish');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions);
    if (ctx.cancelled) return;
    // §2.5.1 / §2.4.2: a PUBLISH whose Track Properties carry an unsupported
    // Mandatory Track Property (→ UNSUPPORTED_EXTENSION) or a data-Object-only
    // Property (→ MALFORMED_TRACK) MUST NOT be processed — respond with
    // REQUEST_ERROR on its own stream, do NOT surface via onPublish. Not a session
    // close (the request, not the connection, failed).
    const fault = this.trackPropertyFault(pub);
    if (fault) {
      // REQUEST_ERROR + FIN + seal in ONE finalized write: a publish fault has
      // no subscription lifecycle (no parked joins, no deferred update
      // responses), and extra awaits before finish() would race the peer-FIN
      // cleanup that cancels this context.
      const actions = this.session.rejectSubscribe(requestId, fault.code, fault.reason);
      await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true);
      return;
    }
    const initialProperties = copyInitialTrackProperties(this.trackPropsOf(pub));
    this.onMessage?.(pub);
    // A semantic observer may cancel this request. Let its stream notification
    // revoke the context before publishing mutable application callbacks.
    await Promise.resolve();
    if (ctx.cancelled) return;
    if (!this.onPublish && !this.session.getIncomingSubscription(requestId)) return;
    // §11.1: refuse an inbound PUBLISH that reuses a Track Alias still guarded by
    // a terminating prior generation — binding it would risk misdelivering an old
    // late stream to this new track. Reject with REQUEST_ERROR (not a session
    // close): the request, not the connection, is at fault.
    const pubAlias = pub.trackAlias as bigint;
    if (!this.aliasReuseSafe(pubAlias, requestId)) {
      this.poisonConflictingAlias(pubAlias, requestId);
      const actions = this.session.rejectSubscribe(
        requestId, RequestError18.DUPLICATE_SUBSCRIPTION as bigint,
        `track alias ${pubAlias} is still guarded by a terminating prior subscription (§11.1)`,
      );
      await this.writeInboundRequestResponse(requestId, actions, /* finalize */ true);
      return;
    }
    // The old generation's complete guard (if any) is safe to clear now.
    if (this.terminatedAliases.get(pubAlias)?.strict === false) {
      this.markRebound(pubAlias, this.session.getIncomingSubscription(requestId)!);
    }
    this.clearTerminatedAlias(pubAlias, true);
    const incoming = Object.assign(this.publicationLifetime(requestId, initialProperties), {
      requestId,
      trackNamespace: pub.trackNamespace,
      trackName: pub.trackName,
      trackAlias: pubAlias,
      onObject: null,
      onSubgroupClosed: null,
    });
    this.bindPublishAlias(incoming);
    // §8 applies to a PUBLISH-initiated subscription too. Capture the publisher's raw
    // OBJECT/SUBGROUP_DELIVERY_TIMEOUT Track Properties so acceptSubscribe can COMBINE
    // them with OUR PUBLISH_OK Message Parameters; set a provisional (publisher-only)
    // guard value now in case we never set subscriber params.
    const props = this.trackPropsOf(pub);
    const pubObj = this.trackPropMs(props, 0x02n) ?? 0;
    const pubSub = this.trackPropMs(props, 0x06n) ?? 0;
    if (this.session.getIncomingSubscription(requestId)?.isPending) this.inboundPublishTimeouts.set(requestId, { obj: pubObj, sub: pubSub });
    this.aliasPublisherTimeout.set(pubAlias, { obj: pubObj, sub: pubSub });
    const provisional = this.combineDeliveryTimeoutMs(pubObj, pubSub, 0, 0);
    if (provisional > 0) this.aliasDeliveryTimeoutMs.set(pubAlias, provisional);
    await this.deliverRequest(this.onPublish, [incoming], requestId, this.rejectSubscribe);
  }

  /**
   * Validate + bind an inbound SUBSCRIBE (§10.7). We are the publisher; the
   * stream stays open so acceptSubscribe / rejectSubscribe can write SUBSCRIBE_OK
   * / REQUEST_ERROR on it, and a later peer REQUEST_UPDATE can be answered there.
   */
  /**
   * draft-18 §3.2: the session may auto-reject an inbound request (a reserved
   * `.`/`.session` namespace) by returning a per-request REQUEST_ERROR from
   * handleControlMessage. Write it on the request's OWN bidi stream and FIN/seal,
   * WITHOUT binding the request or surfacing it to the application. Any other
   * returned actions (e.g. MAX_REQUEST_ID replenish) run on the control path.
   * @returns the rejection work, or undefined synchronously so the caller can
   * bind a valid request before any await lets cancellation run.
   */
  private autoRejectInboundRequest(
    actions: SessionOutboundAction[],
    ctx: InboundRequestStreamContext,
  ): Promise<void> | undefined {
    const reqErr = actions.find(
      (a) => a.type === 'send_control' && (a as SendControlAction).message.type === 'REQUEST_ERROR',
    ) as SendControlAction | undefined;
    if (!reqErr) return undefined;
    return (async () => {
      const malformed = actions.filter(a => a.type === 'cancel_request' && a.malformedTrack);
      if (malformed.length) await this.executeActions(malformed);
      await ctx.writeMessage(reqErr.message);
      if (ctx.cancelled) return;
      await this.executeActions(actions.filter((a) => a !== reqErr && !malformed.includes(a)));
      await ctx.finish();
      ctx.seal();
    })();
  }

  private async bindInboundSubscribe(sub: Subscribe, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = sub.requestId as bigint;
    this.onMessage?.(sub);
    const actions = this.session.handleControlMessage(sub);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'SUBSCRIBE rejected');
      return;
    }
    const rejection = this.autoRejectInboundRequest(actions, ctx);
    if (rejection) { await rejection; return; }
    ctx.bind(requestId, 'subscribe');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions);
    if (ctx.cancelled) return;
    if (isDraft22(this.session.draftVersion) && sub.parameters.has(FILL_PARAMETERS)) {
      if (!this.rememberInboundFill(requestId, requestId, sub.parameters)) return;
    }
    await this.deliverRequest(this.onSubscribe, [requestId, sub.trackNamespace, sub.trackName, sub.parameters as Map<bigint, unknown>], requestId, this.rejectSubscribe);
  }

  /**
   * Validate + bind an inbound FETCH (§10.12). We are the publisher; the stream
   * stays open so acceptFetch / rejectFetch can write FETCH_OK / REQUEST_ERROR
   * on it. The FETCH response data is sent on a separate uni stream via
   * openFetchStream / sendFetchObject / sendFetchEndOfRange.
   */
  private async bindInboundFetch(fetch: Fetch, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = fetch.requestId as bigint;
    this.onMessage?.(fetch);
    const actions = this.session.handleControlMessage(fetch);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'FETCH rejected');
      return;
    }
    const rejection = this.autoRejectInboundRequest(actions, ctx);
    if (rejection) { await rejection; return; }
    ctx.bind(requestId, 'fetch');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions);
    if (ctx.cancelled) return;
    // §10.2 GROUP_ORDER (0x22): 0x2 = Descending, else (incl. absent) Ascending.
    const order = fetch.parameters.get(0x22n)?.[0];
    this.inboundFetchGroupOrder.set(requestId, order === 2n ? 'descending' : 'ascending');

    // draft-18 §10.12.2: buffer a Joining Fetch whose subscription is still
    // PENDING; the app sees it via onFetch only once acceptSubscribe runs.
    if (fetch.fetch.fetchType !== 0x1) {
      const joiningReqId = (fetch.fetch as JoiningFetch).joiningRequestId as bigint;
      // Only a PENDING peer SUBSCRIBE parks — a pending outbound PUBLISH is
      // invalid until PUBLISH_OK and the session already rejected its join.
      const sub = this.session.getIncomingSubscription(joiningReqId);
      if (sub && sub.state === SubscriptionState.PENDING) {
        const entry = {
          requestId,
          fetch,
          timer: setTimeout(() => { void this.expireParkedJoin(joiningReqId, requestId); }, this.joiningFetchTimeoutMs),
        };
        const parked = this.pendingJoinFetches.get(joiningReqId) ?? [];
        parked.push(entry);
        this.pendingJoinFetches.set(joiningReqId, parked);
        return;
      }
    }
    await this.deliverRequest(this.onFetch, [requestId, fetch], requestId, this.rejectFetch);
  }

  /** Timeout for a parked Joining Fetch (§10.12.2 "or the request times out"). */
  private async expireParkedJoin(joiningReqId: bigint, requestId: bigint): Promise<void> {
    const parked = this.pendingJoinFetches.get(joiningReqId);
    if (!parked) return;
    const idx = parked.findIndex((e) => e.requestId === requestId);
    if (idx < 0) return;
    parked.splice(idx, 1);
    if (parked.length === 0) this.pendingJoinFetches.delete(joiningReqId);
    try {
      await this.rejectFetch(requestId, RequestError18.TIMEOUT as bigint,
        'joining fetch timed out waiting for the subscription to establish (§10.12.2)');
    } catch { /* stream already gone */ }
  }

  /**
   * Release (surface) or reject every Joining Fetch parked on `subRequestId`.
   * Called from acceptSubscribe / rejectSubscribe.
   */
  private async settleParkedJoins(subRequestId: bigint, accepted: boolean): Promise<void> {
    const parked = this.pendingJoinFetches.get(subRequestId);
    if (!parked) return;
    this.pendingJoinFetches.delete(subRequestId);
    for (const entry of parked) {
      clearTimeout(entry.timer);
      if (!accepted) {
        try {
          // draft-14 has no common error table: FETCH_ERROR uses its own
          // INVALID_JOINING_REQUEST_ID (0x7, §9.18); 16/18 use 0x32.
          const code = this.session.draftVersion === 14 ? 0x7n : RequestError18.INVALID_JOINING_REQUEST_ID as bigint;
          await this.rejectFetch(entry.requestId, code,
            'the joined subscription was rejected (§10.12.2)');
        } catch { /* stream already gone */ }
        continue;
      }
      // draft-18 §10.12.2 ONLY: the Forward-State gate is evaluated NOW — at
      // establish time, after any REQUEST_UPDATEs that raced establishment
      // have been applied — never when the join arrived. Drafts 14/16 have NO
      // forward-state rule for joins: §9.16.2 permits association with a
      // Pending subscription and requires only the Largest Object filter, so
      // a legal pending d16 join must not be rejected here.
      if (isRequestStreamDraft(this.session.draftVersion)) {
        const sub = this.session.getIncomingSubscription(subRequestId);
        if (!sub || sub.forwardState !== ForwardState.ACTIVE) {
          try {
            await this.rejectFetch(entry.requestId, RequestError18.INVALID_RANGE as bigint,
              'Joining Fetch on a subscription with Forward State 0 at establish (§10.12.2)');
          } catch { /* stream already gone */ }
          continue;
        }
      }
      const handler = this.onFetch;
      try {
        await this.deliverRequest(handler, [entry.requestId, entry.fetch], entry.requestId, this.rejectFetch);
      } catch (error) {
        if (handler) throw error;
        // The default refusal must not strand other joins if this stream is gone.
      }
    }
  }

  /**
   * Validate + bind an inbound TRACK_STATUS (§10.14). One-shot: we are the
   * publisher; the application answers via acceptTrackStatus / rejectTrackStatus,
   * which writes REQUEST_OK / REQUEST_ERROR on this stream and then FINs it. No
   * REQUEST_UPDATE or PUBLISH_DONE may follow (enforced in dispatch).
   */
  private async bindInboundTrackStatus(ts: TrackStatus, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = ts.requestId as bigint;
    this.onMessage?.(ts);
    const actions = this.session.handleControlMessage(ts);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'TRACK_STATUS rejected');
      return;
    }
    const rejection = this.autoRejectInboundRequest(actions, ctx);
    if (rejection) { await rejection; return; }
    ctx.bind(requestId, 'track-status');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions);
    if (ctx.cancelled) return;
    await this.deliverRequest(this.onTrackStatus, [requestId, ts], requestId, this.rejectTrackStatus);
  }

  /**
   * Validate + bind an inbound PUBLISH_NAMESPACE (§10.15). The session
   * auto-acknowledges with REQUEST_OK; we write that on THIS bidi stream (not the
   * control stream) and keep the stream open. A later peer REQUEST_UPDATE is
   * answered on the same stream; a FIN/reset withdraws the namespace (§3.3.2).
   */
  private async bindInboundPublishNamespace(pn: PublishNamespace, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = pn.requestId as bigint;
    this.onMessage?.(pn);
    const actions = this.session.handleControlMessage(pn);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'PUBLISH_NAMESPACE rejected');
      return;
    }
    const rejection = this.autoRejectInboundRequest(actions, ctx);
    if (rejection) { await rejection; return; }
    ctx.bind(requestId, 'publish-namespace');
    this.inboundRequestContexts.set(requestId, ctx);
    // Write the REQUEST_OK on the bidi stream — NOT the control stream — then run
    // any remaining actions (replenish, notify_namespace).
    const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
    if (send) await ctx.writeMessage(send.message);
    if (ctx.cancelled) return;
    await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
    if (ctx.cancelled) return;
    this.onPublishNamespace?.(requestId, pn);
  }

  /**
   * Validate + bind an inbound SUBSCRIBE_NAMESPACE (§10.18). We are the publisher.
   * The session validates the prefix and Request ID; an overlapping prefix yields
   * an immediate REQUEST_ERROR (PREFIX_OVERLAP) written on the bidi stream, which
   * we then FIN/seal WITHOUT binding or firing the callback. Otherwise the request
   * is held PENDING and the application answers via acceptSubscribeNamespace /
   * rejectSubscribeNamespace; the stream stays open for NAMESPACE updates.
   */
  private async bindInboundSubscribeNamespace(sn: SubscribeNamespace, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = sn.requestId as bigint;
    this.onMessage?.(sn);
    const actions = this.session.handleControlMessage(sn);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'SUBSCRIBE_NAMESPACE rejected');
      return;
    }
    // An immediate REQUEST_ERROR (e.g. PREFIX_OVERLAP) means the request was NOT
    // accepted: write it on the bidi stream, FIN, and do not bind or notify.
    const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
    if (send) {
      await ctx.writeMessage(send.message);
      await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
      // §10.9.1: an immediate REQUEST_ERROR is terminal — close BOTH directions
      // (FIN writable + STOP_SENDING readable), not just FIN, so the rejected
      // continuing stream leaves no half-open reader.
      ctx.seal();
      await ctx.terminate();
      return;
    }
    // Held PENDING — bind and surface to the application for accept/reject.
    ctx.bind(requestId, 'subscribe-namespace');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions); // replenish only
    if (ctx.cancelled) return;
    await this.deliverRequest(this.onSubscribeNamespace, [requestId, sn], requestId, this.rejectSubscribeNamespace);
  }

  /**
   * Validate + bind an inbound SUBSCRIBE_TRACKS (§10.19). We are the publisher.
   * The session validates the prefix and Request ID; an overlapping prefix (only
   * vs other incoming SUBSCRIBE_TRACKS) yields an immediate REQUEST_ERROR
   * (PREFIX_OVERLAP) written on the bidi stream, which we then FIN/seal WITHOUT
   * binding or firing the callback. Otherwise the request is held PENDING and the
   * application answers via acceptSubscribeTracks / rejectSubscribeTracks; the
   * stream stays open for PUBLISH (new streams) and PUBLISH_BLOCKED.
   */
  private async bindInboundSubscribeTracks(st: SubscribeTracks, ctx: InboundRequestStreamContext): Promise<void> {
    const requestId = st.requestId as bigint;
    this.onMessage?.(st);
    const actions = this.session.handleControlMessage(st);
    const closeAction = actions.find((a) => a.type === 'close_connection') as CloseConnectionAction | undefined;
    if (closeAction) {
      await this.executeActions(actions);
      await ctx.abort();
      this.notifyClose(closeAction, 'SUBSCRIBE_TRACKS rejected');
      return;
    }
    // An immediate REQUEST_ERROR (e.g. PREFIX_OVERLAP) means it was NOT accepted:
    // write it on the bidi stream, FIN, and do not bind or notify.
    const send = actions.find((a) => a.type === 'send_control') as SendControlAction | undefined;
    if (send) {
      await ctx.writeMessage(send.message);
      await this.executeActions(actions.filter((a) => a.type !== 'send_control'));
      // §10.9.1: an immediate REQUEST_ERROR is terminal — close BOTH directions
      // (FIN writable + STOP_SENDING readable), not just FIN, so the rejected
      // continuing stream leaves no half-open reader.
      ctx.seal();
      await ctx.terminate();
      return;
    }
    ctx.bind(requestId, 'subscribe-tracks');
    this.inboundRequestContexts.set(requestId, ctx);
    await this.executeActions(actions); // replenish only
    if (ctx.cancelled) return;
    await this.deliverRequest(this.onSubscribeTracks, [requestId, st], requestId, this.rejectSubscribeTracks);
  }

  /**
   * Process a single incoming data stream: decode header, then objects.
   *
   * Stream types (determined by the leading type; a vi64 in draft-18):
   * - SUBGROUP_HEADER: 0x10–0x3D (draft-14/16), widened to the 0b0XX1XXXX form
   *   incl. 0x50–0x5F / 0x70–0x7F in draft-18 (FIRST_OBJECT bit)
   * - FETCH_HEADER: 0x05
   * - draft-18 also defines PADDING streams (discarded) and a vi64 SETUP type.
   *
   * @see draft-ietf-moq-transport-16 §10.4, draft-ietf-moq-transport-18 §11.4
   */
  private async processDataStream(
    stream: ReadableStream<Uint8Array>,
    streamId: bigint,
  ): Promise<void> {
    await this.processDataStreamReader(stream.getReader(), streamId, new Uint8Array(0));
  }

  /** Continue decoding a stream whose draft-18 type prefix was already read. */
  private async processRoutedDataStream(
    stream: RoutedIncomingUniStream,
    streamId: bigint,
  ): Promise<void> {
    await this.processDataStreamReader(stream.reader, streamId, stream.prefix);
  }

  /** Both subgroup and fill streams count toward the alias's terminal budget. */
  private admitSubscriberStream(alias: bigint): string | undefined {
    const drain = this.drainingAliases.get(alias);
    if (drain) {
      if (drain.drained) return 'stream during terminal-drain completion';
      if (drain.acceptRemaining !== null) {
        if (drain.acceptRemaining <= 0n) return 'stream beyond the announced Stream Count';
        drain.acceptRemaining -= 1n;
      }
    }
    const tombstone = this.terminatedAliases.get(alias);
    if (tombstone) {
      if (tombstone.remaining !== null) {
        tombstone.remaining -= 1n;
        if (tombstone.remaining <= 0n) this.clearTerminatedAlias(alias);
      }
      return 'late stream on a terminated alias';
    }
    this.aliasStreamsSeen.set(alias, (this.aliasStreamsSeen.get(alias) ?? 0n) + 1n);
    return undefined;
  }

  private async processDataStreamReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    streamId: bigint,
    initial: Uint8Array,
  ): Promise<void> {
    // Track the reader so STOP_SENDING can be sent later (§10.4.3)
    this.dataStreamReaders.set(streamId, reader);
    let buf: Uint8Array = initial;
    let fetchReceiver: FetchReceiverState | undefined;
    let readTerminal: DataStreamReadTerminal = 'peer-fin';
    let subgroupStream = false;

    try {
      // Phase 1: Accumulate bytes and decode the stream header
      const headerResult = await this.readStreamHeader(reader, buf);
      if (headerResult.type === 'terminal') {
        // Stream ended before a header could be decoded — non-fatal either
        // way, but only a peer FIN may be reported as one.
        this.onStreamClosed?.(streamId, undefined, terminalKind(headerResult.terminal));
        return;
      }
      if (headerResult.type === 'discard') {
        // draft-18 padding stream — drain and drop the remaining bytes.
        let paddingDiscarded = false;
        while (true) {
          if (this.locallyDiscardedReaders.has(reader)) { paddingDiscarded = true; break; }
          const { done } = await reader.read();
          if (done) break;
        }
        this.onStreamClosed?.(
          streamId,
          undefined,
          paddingDiscarded || this.locallyDiscardedReaders.has(reader) ? 'local-discard' : 'fin',
        );
        return;
      }
      buf = headerResult.remaining;
      // Covers the await seam above: a teardown between `readStreamHeader`
      // resolving and this frame resuming must emit no header callback and
      // must not reinstall the ownership the primitive detached.
      if (this.locallyDiscardedReaders.has(reader)) {
        this.onStreamClosed?.(streamId, undefined, 'local-discard');
        return;
      }

      if (headerResult.type === 'subgroup') {
        subgroupStream = true;
        const header = headerResult.header as SubgroupHeader;
        const subgroupAlias = header.trackAlias as bigint;
        const discardReason = this.admitSubscriberStream(subgroupAlias);
        if (discardReason) {
          await this.discardLocalReader(streamId, reader, this.terminatedAliases.get(subgroupAlias)?.reason ?? new Error(discardReason));
          this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        this.incomingSubgroupAliases.set(streamId, subgroupAlias);
        // Header decoded — route objects below
        this.observedQlogEvent?.({
          type: 'stream_type_set',
          owner: 'remote',
          stream_id: streamId,
          stream_type: 'subgroup_header',
        });
        // Gate: the callback above may have torn this stream down.
        if (this.locallyDiscardedReaders.has(reader)) {
          this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        this.observedQlogEvent?.({
          type: 'subgroup_header_parsed',
          stream_id: streamId,
          track_alias: header.trackAlias as bigint,
          group_id: header.groupId as bigint,
          subgroup_id_mode: getSubgroupIdMode(header.typeByte),
          ...(header.subgroupId !== undefined ? { subgroup_id: header.subgroupId as bigint } : {}),
          ...(header.publisherPriority !== undefined ? { publisher_priority: header.publisherPriority } : {}),
          contains_end_of_group: header.isEndOfGroup,
          extensions_present: header.hasExtensions,
        });
        // Gate: the callback above may have torn this stream down.
        if (this.locallyDiscardedReaders.has(reader)) {
          this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        this.onDataStream?.(streamId, { type: 'subgroup', header });
        // Phase 2: Decode subgroup objects
        readTerminal = await this.readSubgroupObjects(reader, buf, streamId, header);
      } else {
        const header = headerResult.header as FetchHeader;
        const fetchReqId = header.requestId as bigint;
        const fillDiscard = this.publishFillDiscards.get(fetchReqId);
        if (fillDiscard) {
          if (fillDiscard.seen) throw new ProtocolViolationError('Duplicate PUBLISH fill FETCH_HEADER');
          fillDiscard.seen = true;
          // Draft 23 §3.4.1: a subscriber can cancel a fill fetch stream with
          // STOP_SENDING without affecting the subscription. §12.5 defines CANCELLED (0x1).
          const cause = new Error('PUBLISH fills are not supported');
          const reason = this.transport?.createStreamError?.(1, cause) ?? cause;
          await this.discardLocalReader(streamId, reader, reason);
          this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        if (this.session.isFillResponsePending(fetchReqId)) {
          if (!await this.waitForFillResponse(fetchReqId, streamId)) {
            this.session.cancelFillRequest(fetchReqId);
            this.recentlyCancelledFetches.delete(fetchReqId);
            await this.discardLocalReader(streamId, reader, new Error('fill response unavailable'));
            this.onStreamClosed?.(streamId, undefined, 'local-discard');
            return;
          }
        }
        // draft-22 §3.4: a fill fetch stream carries the Request ID of the SUBSCRIBE
        // or REQUEST_UPDATE that asked for it. One stream per fill; the session
        // stops expecting it once this one is accepted.
        const fillOrder = this.session.fillGroupOrderFor(fetchReqId);
        const fillSub = isDraft22(this.session.draftVersion) && !this.recentlyCancelledFetches.has(fetchReqId)
          ? this.session.takeFill(fetchReqId)
          : undefined;
        if (fillSub !== undefined) {
          if (fillSub.trackAlias !== undefined) {
            const discardReason = this.admitSubscriberStream(fillSub.trackAlias);
            if (discardReason) {
              await this.discardLocalReader(streamId, reader, new Error(discardReason));
              this.onStreamClosed?.(streamId, undefined, 'local-discard');
              return;
            }
            this.incomingSubgroupAliases.set(streamId, fillSub.trackAlias);
          }
          this.fillStreams.set(fetchReqId, { streamId, subscriptionId: fillSub.requestId as bigint, groupOrder: fillOrder! });
          this.observedQlogEvent?.({ type: 'stream_type_set', owner: 'remote', stream_id: streamId, stream_type: 'fetch_header' });
          this.observedQlogEvent?.({ type: 'fetch_header_parsed', stream_id: streamId, request_id: fetchReqId });
          if (this.locallyDiscardedReaders.has(reader)) {
            this.onStreamClosed?.(streamId, undefined, 'local-discard');
            return;
          }
          this.onDataStream?.(streamId, { type: 'fetch', header, fill: true });
          readTerminal = await this.readFetchObjects18(reader, buf, streamId, header);
          this.endStreamReception(reader, readTerminal);
          this.onStreamClosed?.(streamId, undefined, terminalKind(readTerminal));
          return;
        }
        // §10.13: a data stream for a fetch WE cancelled may still be in flight. It is
        // NOT a new fetch nor a §11.4.4 duplicate — DISCARD it (STOP_SENDING via the
        // finally's reader cleanup) and CONSUME the one-shot marker (a cancellation
        // has at most one such stream; consuming keeps the marker set from lingering).
        if (this.recentlyCancelledFetches.has(fetchReqId)) {
          const exclusive = this.recentlyCancelledFetches.get(fetchReqId);
          this.recentlyCancelledFetches.delete(fetchReqId);
          await this.discardLocalReader(
            streamId, reader, new Error('FETCH cancelled — late data stream discarded'),
          );
          if (!exclusive) this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        // §11.4.4: a FETCH response uses EXACTLY ONE unidirectional stream. A second
        // stream for a request that ALREADY has one currently open is a
        // PROTOCOL_VIOLATION (it would otherwise silently OVERWRITE the mapping). We
        // scope this to a still-OPEN stream (`fetchStreams`, cleared on FIN/cancel):
        // a late stream for a gone (cancelled/completed) fetch is not our concern and
        // must never close the session — so no separate "seen after FIN" set that
        // could be count-evicted into a false close.
        if (this.fetchStreams.has(fetchReqId)) {
          throw new ProtocolViolationError(
            `second FETCH response stream for request ${fetchReqId} while one is open (§11.4.4: exactly one)`,
          );
        }
        // §10.4.4: Track fetch requestId → streamId for STOP_SENDING on cancel
        this.fetchStreams.set(fetchReqId, streamId);
        fetchReceiver = this.fetchReceivers?.get(fetchReqId);
        fetchReceiver?.bind(streamId, reader);
        this.observedQlogEvent?.({
          type: 'stream_type_set',
          owner: 'remote',
          stream_id: streamId,
          stream_type: 'fetch_header',
        });
        // Gate: the callback above may have torn this stream down.
        if (this.locallyDiscardedReaders.has(reader)) {
          if (!fetchReceiver?.exclusive) this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        this.observedQlogEvent?.({
          type: 'fetch_header_parsed',
          stream_id: streamId,
          request_id: header.requestId as bigint,
        });
        // Gate: the callback above may have torn this stream down.
        if (this.locallyDiscardedReaders.has(reader)) {
          if (!fetchReceiver?.exclusive) this.onStreamClosed?.(streamId, undefined, 'local-discard');
          return;
        }
        if (!fetchReceiver?.exclusive) this.onDataStream?.(streamId, { type: 'fetch', header });
        // Phase 2: Decode fetch objects. draft-18 has its own object format
        // (group-order-aware deltas, End-of-Range prior rules) and correlates by
        // FETCH_HEADER.requestId — not by a (fabricated) track alias.
        readTerminal = isRequestStreamDraft(this.dataCodec!.version)
          ? await this.readFetchObjects18(reader, buf, streamId, header, fetchReceiver)
          : await this.readFetchObjects(reader, buf, streamId, header, fetchReceiver);
      }

      this.endStreamReception(reader, readTerminal);
      if (fetchReceiver) this.finishFetchReceiverData(fetchReceiver, streamId, terminalKind(readTerminal));
      if (!fetchReceiver?.exclusive) this.onStreamClosed?.(streamId, undefined, terminalKind(readTerminal));
    } catch (err) {
      // §10.4, §10.4.2, §10.4.4, §10.2.1.2: Protocol violations on data
      // streams MUST close the session with PROTOCOL_VIOLATION.
      if (err instanceof ProtocolViolationError) {
        this.objectReception?.interrupt(reader, 'protocol-violation');
        this.closeSessionFatal(err.message, this.violationCode(err.code));
        return;
      }

      // §10.4.3: RESET_STREAM is a normal stream lifecycle event —
      // it occurs on UNSUBSCRIBE (§5.1.1), delivery timeout (§9.2.2.2),
      // subscription updates, and publisher decisions.
      // Only surface as onError for non-RESET_STREAM failures.
      const streamErrorCode = typeof (err as any)?.streamErrorCode === 'number'
        ? (err as any).streamErrorCode as number
        : undefined;
      // A real transport close makes in-flight data reads throw AFTER terminal
      // shutdown — do not emit a spurious post-close error event.
      const terminated = this._terminated || this.session.state === SessionState.CLOSED;
      // Provenance decides BOTH the terminal and whether this is a fault at
      // all. Cancelling can settle the parked read by rejection, with or
      // without a code attached; either way we ended the stream, so it is not
      // a connection error and the peer's code is not ours to report.
      const locallyDiscarded = this.locallyDiscardedReaders.has(reader);
      const terminal: DataStreamTerminal = locallyDiscarded
        ? 'local-discard'
        : streamErrorCode !== undefined ? 'reset' : 'error';
      const alias = this.incomingSubgroupAliases.get(streamId);
      if (subgroupStream && terminal === 'reset' && !terminated && alias !== undefined) {
        this.session.recordSubgroupReset(this.session.getSubscriberRequestsForAlias(alias), streamErrorCode!);
      }
      // An attempt cut off here ends before the error and stream-close notifications.
      this.objectReception?.interrupt(reader,
        locallyDiscarded ? 'local-discard' : terminated ? 'connection-closed' : terminal === 'reset' ? 'reset' : 'error',
        terminal === 'reset' ? streamErrorCode! : null);
      if (terminal === 'error' && !terminated && !fetchReceiver?.exclusive) {
        // Not a RESET_STREAM and not our own teardown — a genuine failure.
        this.onError?.(new MoqtConnectionError(
          err instanceof Error ? err.message : String(err),
          {
            errorSource: 'data',
            streamId: BigInt(streamId),
            ...(err instanceof Error ? { cause: err } : {}),
          },
        ));
      }
      if (fetchReceiver) this.finishFetchReceiverData(fetchReceiver, streamId, terminal);
      // ONLY a peer reset carries a code. Holding that invariant keeps a legacy
      // two-argument listener from reading our own cancellation as a reset.
      if (!fetchReceiver?.exclusive) this.onStreamClosed?.(
        streamId,
        terminal === 'reset' ? streamErrorCode : undefined,
        terminal,
      );
    } finally {
      // Releases this reader's observation state; every classified exit above already ended its attempt.
      this.objectReception?.interrupt(reader, 'error');
      this.dataStreamReaders.delete(streamId);
      const completedAlias = this.incomingSubgroupAliases.get(streamId);
      this.incomingSubgroupAliases.delete(streamId);
      // Clean up fetch stream association (and any draft-18 group-order state), and
      // RECLAIM the completed outgoing fetch in the Session (§5.2: the fetch ends on
      // its data-stream FIN/reset). Group-order removal makes a later FETCH_HEADER for
      // this now-completed request a §10.12.3/§11.4.4 PROTOCOL_VIOLATION (exactly one
      // response stream per fetch) — a cancelled fetch is instead recognized by its
      // lossless cancellation marker and its late stream discarded; a completed one
      // has no marker, so a second stream is correctly rejected.
      for (const [reqId, fill] of this.fillStreams) {
        if (fill.streamId === streamId) {
          this.fillStreams.delete(reqId);
          break;
        }
      }
      for (const [reqId, sid] of this.fetchStreams) {
        if (sid === streamId) {
          this.fetchStreams.delete(reqId);
          this.fetchGroupOrder.delete(reqId);
          this.session.handleFetchStreamFinished(reqId);
          // §10.13: if the FETCH_OK also arrived, the fetch is complete — close the
          // request bidi so the fetcher's topology context does not leak.
          void this.closeCompletedFetchRequest(reqId);
          break;
        }
      }
      if (completedAlias !== undefined) this.maybeCompleteStreamDrain(completedAlias);
    }
  }

  /** A read loop returned: a local discard cut off any attempt in flight; a peer FIN cannot. */
  private endStreamReception(reader: ReadableStreamDefaultReader<Uint8Array>, terminal: DataStreamReadTerminal): void {
    if (terminal === 'local-discard') this.objectReception?.interrupt(reader, 'local-discard');
  }

  /**
   * Cancel an incoming data-stream reader that WE are giving up on.
   *
   * Marks provenance, unregisters ownership, and detaches the alias BEFORE the
   * first await, so a read loop resuming inside `cancel()` cannot mistake its
   * `{ done: true }` for a peer FIN. Every local cancellation of an incoming
   * data reader must go through here.
   */
  private async discardLocalReader(
    streamId: bigint,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    reason: Error,
    prove = false,
  ): Promise<void> {
    this.locallyDiscardedReaders.add(reader);
    if (this.dataStreamReaders.get(streamId) === reader) this.dataStreamReaders.delete(streamId);
    this.incomingSubgroupAliases.delete(streamId);
    try {
      await reader.cancel(reason);
    } catch (error) {
      if (prove) throw error;
      // Already closed or failed. A backend may throw SYNCHRONOUSLY here as
      // well as reject; neither may escape into terminal processing or out of
      // a public teardown method.
    }
  }

  /**
   * Read and decode the stream header (subgroup or fetch).
   * Accumulates bytes until the header can be decoded.
   */
  private async readStreamHeader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buf: Uint8Array,
  ): Promise<
    | { type: 'subgroup' | 'fetch'; header: SubgroupHeader | FetchHeader; remaining: Uint8Array }
    | { type: 'discard' }
    | { type: 'terminal'; terminal: DataStreamReadTerminal }
  > {
    while (true) {
      // Gate: see `locallyDiscardedReaders`.
      if (this.locallyDiscardedReaders.has(reader)) return { type: 'terminal', terminal: 'local-discard' };
      // Try to decode if we have any bytes
      if (buf.length > 0) {
        const firstByte = buf[0]!;

        // Determine stream type from its leading type. In draft-18 the type is a
        // vi64 that can itself be fragmented across reads, so classifyStream may
        // throw RangeError — treat that as "need more bytes" and read on.
        let streamClass: StreamClass | undefined;
        try {
          streamClass = this.dataCodec!.classifyStream(buf, 0);
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
          streamClass = undefined; // incomplete vi64 stream type — read more
        }
        if (streamClass === 'subgroup') {
          try {
            const { header, bytesRead } = this.dataCodec!.decodeSubgroupHeader(buf, 0);
            return { type: 'subgroup', header, remaining: buf.subarray(bytesRead) };
          } catch (e) {
            if (!(e instanceof RangeError)) throw e;
            // Not enough bytes yet — fall through to read more
          }
        } else if (streamClass === 'fetch') {
          try {
            const { header, bytesRead } = this.dataCodec!.decodeFetchHeader(buf, 0);
            return { type: 'fetch', header, remaining: buf.subarray(bytesRead) };
          } catch (e) {
            if (!(e instanceof RangeError)) throw e;
          }
        } else if (streamClass === 'padding') {
          // draft-18 §11.5.1: PADDING streams carry arbitrary discardable bytes.
          // Signal the caller to drain and drop the rest of the stream.
          return { type: 'discard' };
        } else if (streamClass !== undefined) {
          // Complete but unrecognized stream type (e.g. SETUP on a data stream).
          throw new ProtocolViolationError(
            `Unknown data stream type (leading byte 0x${firstByte.toString(16)}) — expected SUBGROUP_HEADER or FETCH_HEADER (0x05)`,
            Number(SessionError.INVALID_STREAM_HEADER),
          );
        }
        // streamClass === undefined → incomplete type, fall through to read more
      }

      // Read more bytes from the stream
      const { value, done } = await reader.read();
      if (done) {
        // A local discard settles a pending read as `done` too — that is our
        // own teardown, never a peer FIN and never a violation.
        if (this.locallyDiscardedReaders.has(reader)) {
          return { type: 'terminal', terminal: 'local-discard' };
        }
        // §10.4: FIN with partial header bytes is mid-object. Throw so the
        // centralized catch closes the session AND no normal terminal is
        // published on the way out.
        if (buf.length > 0) {
          throw new ProtocolViolationError('Stream FIN received mid-header', Number(SessionError.TRUNCATED_OBJECT));
        }
        return { type: 'terminal', terminal: 'peer-fin' };
      }
      this.objectReception?.streamRead(reader, value.length);
      buf = this.appendBuffer(buf, value);
    }
  }

  /**
   * Read and decode subgroup objects until the stream closes.
   * @see draft-ietf-moq-transport-16 §10.4.2
   */
  private async readSubgroupObjects(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buf: Uint8Array,
    streamId: bigint,
    header: SubgroupHeader,
  ): Promise<DataStreamReadTerminal> {
    let previousObjectId: bigint = 0n;
    let isFirstObject = true;
    // d16/d18 §5.1.2: receipt starts at the first Object byte. A carrier
    // that predates its binding never acquires head authority retroactively.
    const streamBinding = this.session.getTrackByAlias(header.trackAlias);
    let objectOwners: readonly SubscriptionStateMachine[] | undefined;
    let headObserved = false;
    let receiveGeneration = -1, receiveToken: number | undefined;
    let receiveOwners: readonly SubscriptionStateMachine[] = [];
    let headBindingCurrent = false;
    const refreshOwners = () => {
      if (receiveGeneration === this.session.receiveOwnerGeneration) return;
      receiveGeneration = this.session.receiveOwnerGeneration;
      const token = this.session.receiveOwnerToken(header.trackAlias);
      if (token !== receiveToken) {
        receiveToken = token;
        receiveOwners = this.session.getSubscriberRequestsForAlias(header.trackAlias);
      }
      headBindingCurrent = !!streamBinding && this.session.getTrackByAlias(header.trackAlias) === streamBinding;
    };
    this.objectReception?.objectsBegin(reader, buf.length, () => this.subgroupReceptionCarrier(streamId, header, true));

    while (true) {
      // Gate: see `locallyDiscardedReaders`.
      if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
      // Try to decode an object from the buffer
      if (buf.length > 0) {
        refreshOwners();
        objectOwners ??= headBindingCurrent ? receiveOwners : [];
        if (!headObserved) {
          try {
            const head = this.dataCodec!.decodeSubgroupObjectHeader(buf, 0, header.hasExtensions, previousObjectId, isFirstObject);
            for (const owner of objectOwners) owner.updateLargestLocation(header.groupId, head.objectId);
            headObserved = true;
          } catch { /* The full decoder below owns incomplete and invalid headers. */ }
        }
        try {
          const { object, bytesRead, header: objectHeader } = this.dataCodec!.decodeSubgroupObject(
            buf,
            0,
            header.hasExtensions,
            previousObjectId,
            isFirstObject,
          );
          const receivedAtMs = performance.now();
          this.session.recordObjectReceived(object.payload.byteLength, receivedAtMs);
          const objectStart = buf;
          buf = buf.subarray(bytesRead);
          objectOwners = undefined;
          headObserved = false;

          // §10.4.2: "0b01: The Subgroup ID field is absent and the Subgroup ID
          // is the Object ID of the first Object transmitted in this Subgroup."
          if (
            isFirstObject &&
            getSubgroupIdMode(header.typeByte) === SubgroupIdMode.FIRST_OBJECT
          ) {
            header = { ...header, subgroupId: object.objectId };
          }

          // Emit the object. Only a NON-Normal status is a gap; a zero-length
          // Normal object (status 0x0, explicitly encoded) is real data with an
          // empty payload (§11.2.1.1). Normal is 0x0 in every draft.
          const isGap =
            object.payload.length === 0 &&
            object.status !== undefined &&
            object.status !== 0n;
          const firstObjectEvidence = header.isFirstObjectInSubgroup === undefined
            ? {}
            : { isFirstObjectInSubgroup: isFirstObject && header.isFirstObjectInSubgroup };
          const delivered: MoqtObject = isGap
            ? {
                ...firstObjectEvidence,
                subgroupContainsEndOfGroup: header.isEndOfGroup,
                kind: 'gap',
                trackAlias: header.trackAlias,
                groupId: header.groupId,
                subgroupId: header.subgroupId,
                objectId: object.objectId,
                status: object.status!,
              } satisfies MoqtObjectGap
            : {
                ...firstObjectEvidence,
                subgroupContainsEndOfGroup: header.isEndOfGroup,
                kind: 'data',
                trackAlias: header.trackAlias,
                groupId: header.groupId,
                subgroupId: header.subgroupId,
                objectId: object.objectId,
                publisherPriority: header.publisherPriority,
                extensions: object.extensions,
                properties: object.extensions,
                payload: object.payload,
              } satisfies MoqtObjectData;

          // The receive terminal precedes the parsed-object qlog event; the
          // gates after that event cover a reception listener's teardown too.
          this.objectReception?.complete(reader, delivered, buf.length, objectHeader, objectStart,
            () => this.subgroupReceptionCarrier(streamId, header, false));

          // -06 §4.9: emit object_id_delta (raw delta, not resolved absolute ID)
          const objectIdDelta = isFirstObject
            ? (object.objectId as bigint)
            : ((object.objectId as bigint) - (previousObjectId as bigint) - 1n);
          this.observedQlogEvent?.({
            type: 'subgroup_object_parsed',
            stream_id: streamId,
            object_id_delta: objectIdDelta,
            object_payload_length: object.payload.byteLength,
            ...(object.extensions && object.extensions.byteLength > 0
              ? { extension_headers: [] } : {}), // TODO: parse extension headers for qlog
            ...(object.status !== undefined ? { object_status: object.status as bigint } : {}),
          });
          // Gate: the qlog callback above may have torn this stream down.
          if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
          const propertyFault = this.objectPropertyFault(object.extensions);
          if (propertyFault) {
            await this.cancelMalformedObjectOwners(propertyFault, header.trackAlias);
            return 'local-discard';
          }
          const receipts = this.objectReceiptObservers;
          receipts?.receive(delivered, 'subgroup', null, this.receptionTokens?.get(delivered) ?? null);
          if (this._terminated || this.locallyDiscardedReaders.has(reader)) {
            receipts?.discard(delivered, 'late');
            return 'local-discard';
          }
          refreshOwners();
          if (!this.routeToTrackSubscription(streamId, delivered, receivedAtMs, receiveOwners)) {
            this.onObject?.(streamId, delivered);
          }
          previousObjectId = object.objectId;
          isFirstObject = false;
          continue; // Try to decode another object from remaining buffer
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
          // Not enough bytes — read more
        }
        const reception = this.objectReception;
        if (reception) {
          const hasExtensions = header.hasExtensions, previous = previousObjectId, first = isFirstObject;
          reception.pending(reader, buf,
            pending => this.dataCodec!.decodeSubgroupObjectHeader(pending, 0, hasExtensions, previous, first),
            () => this.subgroupReceptionCarrier(streamId, header, first));
          if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        }
      }

      // Read more bytes from the stream
      const { value, done } = await reader.read();
      if (done) {
        // Our own cancellation also settles a pending read as `done`. It is
        // not a peer FIN: no synthesized END_OF_GROUP, no subscription close,
        // no FIN callback.
        if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        // §10.4: "If a stream ends gracefully in the middle of a serialized
        // Object, the session SHOULD be closed with a PROTOCOL_VIOLATION."
        if (buf.length > 0) {
          throw new ProtocolViolationError('Stream FIN received mid-object', Number(SessionError.TRUNCATED_OBJECT));
        }

        // §10.4.2: Subgroup header's END_OF_GROUP flag means this subgroup
        // contains the largest object in the group. On graceful FIN,
        // synthesize a gap object so the pipeline knows the group is complete.
        if (header.isEndOfGroup) {
          const eogGap: MoqtObjectGap = {
            kind: 'gap',
            subgroupContainsEndOfGroup: true,
            trackAlias: header.trackAlias,
            groupId: header.groupId,
            subgroupId: header.subgroupId,
            objectId: previousObjectId + 1n, // raw bigint — object IDs are semantic now
            status: ObjectStatus.END_OF_GROUP,
          };
          const receipts = this.objectReceiptObservers;
          receipts?.receive(eogGap, 'group-end', isFirstObject ? null : previousObjectId);
          if (this._terminated || this.locallyDiscardedReaders.has(reader)) {
            receipts?.discard(eogGap, 'late');
            return 'local-discard';
          }
          if (!this.routeToTrackSubscription(streamId, eogGap)) {
            this.onObject?.(streamId, eogGap);
          }
        }
        this.routeSubgroupClosed(header);
        // Graceful FIN with no partial object — the only place this is known.
        this.onSubgroupFin?.(streamId, header);
        return 'peer-fin';
      }
      const reception = this.objectReception;
      if (reception) {
        const first = isFirstObject;
        reception.objectRead(reader, buf.length, value.length, () => this.subgroupReceptionCarrier(streamId, header, first));
      }
      buf = this.appendBuffer(buf, value);
    }
  }

  /**
   * Read and decode fetch objects until the stream closes.
   * @see draft-ietf-moq-transport-16 §10.4.4
   */
  private async readFetchObjects(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buf: Uint8Array,
    streamId: bigint,
    header: FetchHeader,
    receiver?: FetchReceiverState,
  ): Promise<DataStreamReadTerminal> {
    let prior: FetchPriorContext | undefined;
    let isFirstObject = true;
    this.objectReception?.objectsBegin(reader, buf.length, () => this.fetchReceptionCarrier(streamId, header));

    while (true) {
      // Gate: see `locallyDiscardedReaders`.
      if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
      if (buf.length > 0) {
        try {
          const { item, bytesRead, header: itemHeader } = this.dataCodec!.decodeFetchObject(buf, 0, prior, isFirstObject);
          const itemStart = buf;
          buf = buf.subarray(bytesRead);

          // Distinguish between FetchObject and FetchEndOfRange
          if ('payload' in item) {
            this.session.recordFetchedObjectReceived(item.payload.byteLength, performance.now());
            // FetchObject
            const delivered: MoqtObjectData = {
              kind: 'data',
              trackAlias: varint(0), // Fetch objects don't carry track alias
              groupId: item.groupId,
              subgroupId: item.subgroupId,
              objectId: item.objectId,
              publisherPriority: item.publisherPriority,
              extensions: item.extensions,
              properties: item.extensions,
              payload: item.payload,
            };
            // The receive terminal precedes the parsed-object qlog event.
            this.objectReception?.complete(reader, delivered, buf.length, itemHeader, itemStart,
              () => this.fetchReceptionCarrier(streamId, header));
            // -06 §4.13: fetch object with flag bools and optional fields
            this.observedQlogEvent?.({
              type: 'fetch_object_parsed',
              stream_id: streamId,
              datagram: item.isDatagram ?? false,
              end_of_nonexistent_range: false,
              end_of_unknown_range: false,
              ...(item.groupId !== undefined ? { group_id: item.groupId as bigint } : {}),
              ...(item.subgroupId !== undefined ? { subgroup_id: item.subgroupId as bigint } : {}),
              ...(item.objectId !== undefined ? { object_id: item.objectId as bigint } : {}),
              ...(item.publisherPriority !== undefined ? { publisher_priority: item.publisherPriority } : {}),
              ...(item.extensions ? { extension_headers_length: item.extensions.byteLength } : {}),
              object_payload_length: item.payload.byteLength,
            });
            // FETCH objects have no Track Alias. Alias 0 here is synthetic and
            // must never be confused with a subgroup racing SUBSCRIBE_OK.
            if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
            // Legacy header acceptance is separate; this guard checks only known request bounds.
            if (this.session.getFetch(header.requestId)) {
              const admission = this.session.admitFetchData(header.requestId, item.groupId, item.objectId);
              if (!admission.accepted) {
                await this.executeActions(admission.actions);
                return 'local-discard';
              }
            }
            if (!this.observeFetchObject(header.requestId, streamId, delivered, reader, receiver)) return 'local-discard';
            if (receiver) {
              if (!await this.receiveFetchObject(receiver, delivered)) return 'local-discard';
            } else this.onObject?.(streamId, delivered);

            // Update prior context for next object's inheritance
            prior = {
              groupId: item.groupId as bigint,
              subgroupId: item.subgroupId as bigint,
              objectId: item.objectId as bigint,
              ...(item.publisherPriority !== undefined ? { priority: item.publisherPriority } : {}),
            };
            // Draft-16 §§10.4.4.1–2: only an Object ends the "first Object"
            // rules; a leading End of Range supplies no prior Object fields.
            isFirstObject = false;
          } else if (!('marker' in item)) {
            // FetchEndOfRange — emit as gap (End of Group / End of Track markers
            // exist only on the draft-23 decoder)
            // Use rawStatus when available (draft-14 preserves exact status code),
            // otherwise derive from nonExistent boolean (draft-16).
            const gapStatus = item.rawStatus
              ?? fetchRangeGapStatus(item.nonExistent);
            const delivered: MoqtObjectGap = {
              kind: 'gap',
              trackAlias: varint(0),
              groupId: item.groupId,
              subgroupId: varint(0),
              objectId: item.objectId,
              status: gapStatus,
            };
            // A draft-14 status Object is an Object; a draft-16 End-of-Range is not.
            if (item.rawStatus !== undefined) {
              this.objectReception?.complete(reader, delivered, buf.length, itemHeader, itemStart,
                () => this.fetchReceptionCarrier(streamId, header));
            } else this.objectReception?.skip(reader, buf.length);
            if (!this.observeFetchObject(header.requestId, streamId, delivered, reader, receiver)) return 'local-discard';
            if (receiver) {
              if (!await this.receiveFetchObject(receiver, delivered)) return 'local-discard';
            } else this.onObject?.(streamId, delivered);
          }

          continue;
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
        }
        const reception = this.objectReception;
        if (reception) {
          const priorNow = prior, first = isFirstObject;
          reception.pending(reader, buf,
            pending => this.dataCodec!.decodeFetchObjectHeader(pending, 0, priorNow, first),
            () => this.fetchReceptionCarrier(streamId, header));
          if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        }
      }

      const { value, done } = await reader.read();
      if (done) {
        // A local discard settles the pending read as `done` first — never a
        // clean fetch completion.
        if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        // §10.4: mid-object FIN → SHOULD close with PROTOCOL_VIOLATION
        if (buf.length > 0) {
          throw new ProtocolViolationError('Fetch stream FIN received mid-object', Number(SessionError.TRUNCATED_OBJECT));
        }
        return 'peer-fin';
      }
      this.objectReception?.objectRead(reader, buf.length, value.length, () => this.fetchReceptionCarrier(streamId, header));
      buf = this.appendBuffer(buf, value);
    }
  }

  /**
   * Read and decode draft-18 fetch objects until the stream closes.
   *
   * Uses the §11.4.4 fetch-object format (group-order-aware deltas, End-of-Range
   * markers, threaded prior context). The Group Order is the one this client
   * requested for `header.requestId` (Ascending by default per §11.4.4.1).
   *
   * Fetch objects carry NO track alias, so they are delivered directly to
   * `onObject` and do NOT go through alias-based subscription routing — a
   * fabricated `trackAlias: 0` must never land in a real alias-0 subscription.
   *
   * @see draft-ietf-moq-transport-18 §11.4.4
   */
  private async readFetchObjects18(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buf: Uint8Array,
    streamId: bigint,
    header: FetchHeader,
    receiver?: FetchReceiverState,
  ): Promise<DataStreamReadTerminal> {
    // A FETCH_HEADER must name a Request ID we actually issued a FETCH for. The
    // group-order map is recorded for every fetch() (Ascending by default), so a
    // missing entry means an unknown/unrequested fetch — a PROTOCOL_VIOLATION,
    // never a silently-defaulted decode.
    // A draft-22 fill is delivered in ascending order (§3.4); a FETCH records its own.
    const groupOrder = this.fetchGroupOrder.get(header.requestId)
      ?? (this.fillStreams.get(header.requestId as bigint)?.streamId === streamId
        ? this.fillStreams.get(header.requestId as bigint)!.groupOrder : undefined);
    if (groupOrder === undefined) {
      // No group-order entry AND no cancellation marker (the marker is checked — and
      // consumed — at the FETCH_HEADER handler and the loop-top guard BEFORE we reach
      // here, and it is lossless). So this stream is NOT a cancelled fetch: it is a
      // FETCH_HEADER for a request that is not a live FETCH — a request we never
      // issued, a request of a different kind (e.g. a live SUBSCRIBE's id, which
      // shares the request-id space), or a SECOND response stream for an already
      // completed fetch. §10.12.3 / §11.4.4 (exactly one response stream) and §9.1
      // (unknown request) make all of these a PROTOCOL_VIOLATION — never a silent
      // discard. Cancelled fetches never reach here (their lossless marker discards
      // the late stream at the header / loop-top guard).
      throw new ProtocolViolationError(
        `FETCH_HEADER for request ${header.requestId} that is not a live FETCH ` +
        `(unknown, wrong request kind, or a second response stream for a completed fetch)`,
      );
    }
    let prior: FetchObjectPrior18 | undefined;
    let isFirstObject = true;
    this.objectReception?.objectsBegin(reader, buf.length, () => this.fetchReceptionCarrier(streamId, header));

    while (true) {
      // Gate: see `locallyDiscardedReaders`.
      if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
      // §10.13: if the fetch is cancelled WHILE this stream is open, stop delivering
      // immediately — objects buffered mid-flight must not reach onObject after the
      // cancellation began (the marker is installed synchronously at fetchCancel).
      if (this.recentlyCancelledFetches.has(header.requestId)) {
        this.recentlyCancelledFetches.delete(header.requestId); // one-shot: this stream is handled
        await this.discardLocalReader(
          streamId, reader, new Error('FETCH cancelled — open stream stopped'),
        );
        return 'local-discard';
      }
      if (buf.length > 0) {
        try {
          const { item, bytesRead, nextPrior, header: itemHeader } =
            this.dataCodec!.decodeFetchObject18(buf, 0, prior, isFirstObject, groupOrder);
          const itemStart = buf;
          buf = buf.subarray(bytesRead);
          prior = nextPrior;
          isFirstObject = false;

          if ('payload' in item) {
            this.session.recordFetchedObjectReceived(item.payload.byteLength, performance.now());
            const delivered: MoqtObjectData = {
              kind: 'data',
              trackAlias: 0n, // fetch objects carry no track alias
              groupId: item.groupId,
              subgroupId: item.subgroupId,
              objectId: item.objectId,
              publisherPriority: item.publisherPriority,
              extensions: item.extensions,
              properties: item.extensions,
              payload: item.payload,
            };
            // The receive terminal precedes the parsed-object qlog event.
            this.objectReception?.complete(reader, delivered, buf.length, itemHeader, itemStart,
              () => this.fetchReceptionCarrier(streamId, header));
            this.observedQlogEvent?.({
              type: 'fetch_object_parsed',
              stream_id: streamId,
              datagram: item.isDatagram ?? false,
              end_of_nonexistent_range: false,
              end_of_unknown_range: false,
              group_id: item.groupId as bigint,
              subgroup_id: item.subgroupId as bigint,
              object_id: item.objectId as bigint,
              ...(item.publisherPriority !== undefined ? { publisher_priority: item.publisherPriority } : {}),
              ...(item.extensions ? { extension_headers_length: item.extensions.byteLength } : {}),
              object_payload_length: item.payload.byteLength,
            });
            if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
            const propertyFault = this.objectPropertyFault(item.extensions);
            if (propertyFault) {
              const fillOwner = this.fillStreams.get(header.requestId)?.subscriptionId;
              await this.cancelMalformedObjectOwners(propertyFault, undefined, fillOwner ?? header.requestId);
              return 'local-discard';
            }
            if (!this.fillStreams.has(header.requestId)) {
              const admission = this.session.admitFetchData(header.requestId, item.groupId, item.objectId);
              if (!admission.accepted) {
                await this.executeActions(admission.actions);
                return 'local-discard';
              }
            }
            if (!this.observeFetchObject(header.requestId, streamId, delivered, reader, receiver)) return 'local-discard';
            if (receiver) {
              if (!await this.receiveFetchObject(receiver, delivered)) return 'local-discard';
            } else this.onObject?.(streamId, delivered); // no alias routing for fetch
          } else {
            // End-of-Range and draft-23 end markers describe no Object, so never a receive attempt.
            this.objectReception?.skip(reader, buf.length);
            // draft-23 End of Group / End of Track follow the last Object of its
            // Group or the Track. Report them as END_OF_GROUP / END_OF_TRACK
            // status just after it, like the synthetic END_OF_GROUP of a
            // subgroup FIN. An End of Range keeps the draft-18 mapping: a Gone
            // range, like an Unknown one, is never non-existence (§2.1.2).
            const objectId = 'marker' in item && item.objectId < 0xffffffffffffffffn ? item.objectId + 1n : item.objectId;
            const delivered: MoqtObjectGap = {
              kind: 'gap',
              trackAlias: 0n,
              groupId: item.groupId,
              subgroupId: 0n,
              objectId,
              status: 'marker' in item
                ? (item.marker === 'end-of-track' ? ObjectStatus.END_OF_TRACK : ObjectStatus.END_OF_GROUP)
                : fetchRangeGapStatus(item.nonExistent),
            };
            if (!this.observeFetchObject(header.requestId, streamId, delivered, reader, receiver)) return 'local-discard';
            if (receiver) {
              if (!await this.receiveFetchObject(receiver, delivered)) return 'local-discard';
            } else this.onObject?.(streamId, delivered);
          }
          continue;
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
        }
        const reception = this.objectReception;
        if (reception) {
          const priorNow = prior, first = isFirstObject;
          reception.pending(reader, buf,
            pending => this.dataCodec!.decodeFetchObjectHeader18(pending, 0, priorNow, first, groupOrder),
            () => this.fetchReceptionCarrier(streamId, header));
          if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        }
      }

      const { value, done } = await reader.read();
      if (done) {
        if (this.locallyDiscardedReaders.has(reader)) return 'local-discard';
        if (buf.length > 0) {
          throw new ProtocolViolationError('Fetch stream FIN received mid-object', Number(SessionError.TRUNCATED_OBJECT));
        }
        return 'peer-fin';
      }
      this.objectReception?.objectRead(reader, buf.length, value.length, () => this.fetchReceptionCarrier(streamId, header));
      buf = this.appendBuffer(buf, value);
    }
  }

  /**
   * Open a bidirectional stream for namespace discovery, send the
   * SUBSCRIBE_NAMESPACE message, and start reading responses.
   *
   * §6.1: "The subscriber sends SUBSCRIBE_NAMESPACE on a new bidirectional
   * stream and the publisher MUST send a single REQUEST_OK or REQUEST_ERROR
   * as the first message."
   *
   * @see draft-ietf-moq-transport-16 §6.1
   */
  private async openNamespaceStream(
    requestId: bigint,
    message: ControlMessage,
  ): Promise<void> {
    try {
      const bidiStream = await this.transport!.createBidirectionalStream();
      this.setSendOrder(bidiStream.writable, 512, requestId);
      const writer = bidiStream.writable.getWriter();

      // Track the stream for future cancellation
      this.namespaceStreams.set(requestId as bigint, writer);

      // Send SUBSCRIBE_NAMESPACE on the writable side
      const bytes = this.codec.encode(message);
      await writer.write(bytes);

      // Start reading responses on the readable side
      const reader = bidiStream.readable.getReader();
      this.namespaceReaders.set(writer, reader);
      this.runNamespaceStreamReadLoop(reader, requestId);
    } catch (err) {
      this.onError?.(new MoqtConnectionError(
        err instanceof Error ? err.message : String(err),
        { errorSource: 'control', isFatal: false, ...(err instanceof Error ? { cause: err } : {}),
          ...(err instanceof Error && 'streamErrorCode' in err && typeof err.streamErrorCode === 'number' ? { protocolCode: err.streamErrorCode } : {}) },
      ));
    }
  }

  /**
   * Background read loop for a namespace discovery bidi stream.
   *
   * Reads framed control messages from the stream and routes them
   * to session.handleNamespaceStreamMessage().
   *
   * §6.1: Expects REQUEST_OK or REQUEST_ERROR first, then NAMESPACE
   * and NAMESPACE_DONE messages.
   *
   * @see draft-ietf-moq-transport-16 §6.1
   */
  private async runNamespaceStreamReadLoop(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    requestId: bigint,
  ): Promise<void> {
    const framer = new ControlStreamFramer(this.codec);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        framer.push(value);
        const messages = framer.drain();
        for (const framed of messages) {
          if (!this.namespaceStreams.has(requestId)) return;
          // draft-16 namespace bidi stream carries fully-correlated messages;
          // Draft-18 correlation is handled by its request-stream topology.
          const message = framed.message as ControlMessage;
          this.onNamespaceMessage?.(requestId as bigint, message);
          const actions = this.session.handleNamespaceStreamMessage(
            requestId,
            message,
          );
          await this.executeActions(actions);
        }
      }
    } catch (err) {
      // A real transport close makes this read throw AFTER terminal shutdown —
      // suppress the spurious post-close error event.
      if (!(this._terminated || this.session.state === SessionState.CLOSED)) {
        this.onError?.(new MoqtConnectionError(
          err instanceof Error ? err.message : String(err),
          { errorSource: 'control', isFatal: false, ...(err instanceof Error ? { cause: err } : {}),
          ...(err instanceof Error && 'streamErrorCode' in err && typeof err.streamErrorCode === 'number' ? { protocolCode: err.streamErrorCode } : {}) },
        ));
      }
    } finally {
      this.namespaceStreams.delete(requestId as bigint);
      await this.executeActions(this.session.handleNamespaceStreamClosed(requestId));
    }
  }

  /** Append a chunk to an existing buffer. */
  private appendBuffer(existing: Uint8Array, chunk: Uint8Array): Uint8Array {
    if (existing.length === 0) return chunk;
    const newBuf = new Uint8Array(existing.length + chunk.length);
    newBuf.set(existing, 0);
    newBuf.set(chunk, existing.length);
    return newBuf;
  }
}
