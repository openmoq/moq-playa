/**
 * Subscription state machine.
 *
 * Manages the lifecycle of a subscription from SUBSCRIBE to termination.
 * Supports both subscriber (outgoing) and publisher (incoming) perspectives.
 *
 * State transitions:
 * - PENDING: Request sent/received, awaiting response
 * - ESTABLISHED: SUBSCRIBE_OK/PUBLISH_OK exchanged, active
 * - TERMINATED: Ended via UNSUBSCRIBE, PUBLISH_DONE, or REQUEST_ERROR
 *
 * Forward state is separate and controls object delivery:
 * - ACTIVE (1): Objects are forwarded (default)
 * - PAUSED (0): Objects are not forwarded
 *
 * @see draft-ietf-moq-transport-16 §5.1
 * @module
 */

import { varint, type Varint } from '../primitives/varint.js';
import type { Parameters } from '../control/messages.js';
import type { GroupOrder } from '../data/types.js';
import type { SubscriptionWindow } from '../control/subscription-filter.js';
import {
  SubscriptionState,
  ForwardState,
  type SubscriptionStateValue,
  type ForwardStateValue,
} from './types.js';

/**
 * Location within a track (group + object ID).
 */
export interface Location {
  readonly groupId: bigint;
  readonly objectId: bigint;
}

/** Experimental receive counts; snapshots contain no owner references. */
export interface ReceiveStats {
  /** Objects delivered to this subscription; duplicates count once. Session totals count every
   * decoded Object (including duplicates, FETCH and fill), excluding end markers. Initially zero. */
  readonly objectsReceived: number;
  /** Object payload bytes only, excluding headers and properties; initially zero. */
  readonly payloadBytesReceived: number;
  /** Last complete receipt in performance.now() milliseconds; absent before receipt. */
  readonly lastObjectReceivedMs?: number;
  /** Peer-reset subgroup streams by numeric reset code; absent codes count as zero. */
  readonly subgroupStreamResetsByCode: Readonly<Record<number, number>>;
  /** Resets with codes beyond the first 16 distinct codes; initially zero. */
  readonly subgroupStreamResetsOverflow: number;
}

/** @experimental Stable local causes, independent of the draft's control-stream topology. */
export type SubscriptionEndedBy = 'unsubscribed' | 'publish-done' | 'request-error' | 'request-closed' | 'rollback' | 'session-closed';

/** @experimental On-demand receive snapshot; totals include subgroup, datagram, FETCH and fill objects. */
export interface SessionReceiveStats {
  /** @experimental Absent when request accounting is unavailable. */
  readonly requests?: import('./request-stats.js').SessionRequestStats;
  readonly close: { readonly code: number; readonly reason: string } | null;
  readonly totals: ReceiveStats;
  readonly subscriptions: readonly SubscriptionReceiveStats[];
  readonly endedSubscriptions: readonly SubscriptionReceiveStats[];
}

/** @experimental Detached send counts. Sent means handed to the transport, not delivered.
 * Counters start at zero and include subgroup and datagram Objects, excluding FETCH/fill. */
export interface SendStats {
  /** Objects whose write fulfilled; failed writes do not count. */
  readonly objectsSent: number;
  /** Payload bytes of those Objects, excluding headers and properties. */
  readonly payloadBytesSent: number;
  /** Subgroup streams whose header write fulfilled. */
  readonly subgroupStreamsOpened: number;
  /** Subgroup streams whose FIN fulfilled; resets do not count. */
  readonly subgroupStreamsClosed: number;
  /** Proven subgroup resets sent, by wire code (0 for uncoded reasons); absent codes count as zero. */
  readonly subgroupStreamResetsSentByCode: Readonly<Record<number, number>>;
  /** Resets beyond the first 16 distinct sent codes; initially zero. */
  readonly subgroupStreamResetsSentOverflow: number;
  /** Object send refusals: ended (terminated/terminating), paused (Forward State 0),
   * outside-filter (Location Filter). Absent keys count as zero; stream opens and caller errors are excluded. */
  readonly objectsRefusedByReason: Readonly<Partial<Record<'ended' | 'paused' | 'outside-filter', number>>>;
  /** Refusals beyond the first 16 distinct reasons; initially zero, reserved for keys added later. */
  readonly objectsRefusedOverflow: number;
  /** Datagram writes that fulfilled; absent on drafts 14 and 16. */
  readonly datagramsSent?: number;
  /** Last fulfilled Object write in performance.now() milliseconds; absent before sending. */
  readonly lastObjectSentMs?: number;
}

/** @experimental Detached identity, counts and end cause for a served subscription. */
export interface PublicationSendStats extends SendStats {
  /** Current subscription state; absent for ended publications. */
  readonly state?: SubscriptionStateValue;
  /** Current header-written streams until FIN fulfills or a reset attempt settles; absent when unmeasured or ended.
   * Rejected resets also count out; outside open cleanup, an unproven reset closes the session unless FIN fulfilled.
   * STOP_SENDING is not watched: counted until the next failed write or stream end is observed.
   * Streams settling after publication removal appear only in session sendGauges. */
  readonly openSubgroupStreams?: number;
  /** Current unsettled subgroup/datagram Object writes; absent when unmeasured or ended. */
  readonly objectsInFlight?: number;
  /** Current forwarding state (1 forwarding, 0 paused); absent for ended publications. */
  readonly forwardState?: ForwardStateValue;
  /** Current subscriber priority (lower is more urgent); absent when unknown or ended. */
  readonly subscriberPriority?: Varint;
  readonly requestId: bigint;
  readonly trackAlias: bigint | undefined;
  readonly trackNamespace: readonly (readonly number[])[] | undefined;
  readonly trackName: readonly number[] | undefined;
  readonly initiatedBy: 'subscribe' | 'publish';
  /** Null while live; otherwise the protocol cause or local removal cause. */
  readonly endedBy: SubscriptionEndedBy | null;
  /** PUBLISH_DONE status; present with undefined unless ended by PUBLISH_DONE. */
  readonly terminationCode: bigint | undefined;
  /** Refusal code; present with undefined unless ended by REQUEST_ERROR. */
  readonly errorCode: bigint | undefined;
  /** Terminal message reason; present with undefined without a terminal message. */
  readonly errorReason: string | undefined;
}

/** @experimental On-demand snapshot; reads change nothing and retain no owner references. */
export interface SessionStats extends SessionReceiveStats {
  /** Current values across all publications, including writes settling after removal; not cumulative totals.
   * Absent without adapter measurements; excludes FETCH/fill. Members have the publication gauge semantics. */
  readonly sendGauges?: Pick<PublicationSendStats, 'openSubgroupStreams' | 'objectsInFlight'>;
  /** Counts across all publications, including ended publications, accumulated at each send. */
  readonly sendTotals: SendStats & {
    /** FETCH/fill Objects whose write resolved: handed to the transport, not delivered. Absent before draft 18. */
    readonly fetchObjectsSent?: number;
    /** Payload bytes of those Objects, excluding headers/properties and failed writes. Absent before draft 18. */
    readonly fetchPayloadBytesSent?: number;
  };
  /** Accepted inbound SUBSCRIBEs and our outbound PUBLISHes; ended publications are absent. */
  readonly publications: readonly PublicationSendStats[];
  /** Most recent 32 ended publications, oldest first; retained at removal, independently of receive history.
   * Includes writes and resets proven after removal; reads never change retention.
   * Current gauges are omitted because an ended publication no longer has live state. */
  readonly endedPublications: readonly PublicationSendStats[];
}

/** @internal Mutable storage owned by a publication or its session. */
export class SendCounters {
  objectsSent = 0;
  payloadBytesSent = 0;
  subgroupStreamsOpened = 0;
  subgroupStreamsClosed = 0;
  subgroupStreamResetsSentByCode: Record<number, number> = {};
  subgroupStreamResetsSentOverflow = 0;
  objectsRefusedByReason: Partial<Record<keyof SendStats['objectsRefusedByReason'], number>> = Object.create(null);
  objectsRefusedOverflow = 0;
  datagramsSent = 0;
  lastObjectSentMs: number | undefined;

  object(bytes: number, atMs: number): void {
    this.objectsSent++;
    this.payloadBytesSent += bytes;
    this.lastObjectSentMs = Math.max(this.lastObjectSentMs ?? atMs, atMs);
  }

  reset(code: number): void {
    const prior = this.subgroupStreamResetsSentByCode[code];
    if (prior === undefined && Object.keys(this.subgroupStreamResetsSentByCode).length >= 16) {
      this.subgroupStreamResetsSentOverflow++;
    } else this.subgroupStreamResetsSentByCode[code] = (prior ?? 0) + 1;
  }

  refuse(reason: keyof SendStats['objectsRefusedByReason']): void {
    const prior = this.objectsRefusedByReason[reason];
    if (prior === undefined && Object.keys(this.objectsRefusedByReason).length >= 16) {
      this.objectsRefusedOverflow++;
    } else this.objectsRefusedByReason[reason] = (prior ?? 0) + 1;
  }

  snapshot(datagrams: boolean): SendStats {
    const { datagramsSent, lastObjectSentMs, ...counts } = this;
    return { ...counts, objectsRefusedByReason: { ...this.objectsRefusedByReason }, subgroupStreamResetsSentByCode: { ...this.subgroupStreamResetsSentByCode }, ...(datagrams ? { datagramsSent } : {}),
      ...(lastObjectSentMs !== undefined ? { lastObjectSentMs } : {}) };
  }
}

/** Experimental detached subscription identity, receive counts, and known end cause. */
export interface SubscriptionReceiveStats extends ReceiveStats {
  readonly requestId: bigint;
  readonly trackAlias: bigint | undefined;
  readonly trackNamespace: readonly (readonly number[])[] | undefined;
  readonly trackName: readonly number[] | undefined;
  /** Null while live; otherwise the protocol cause or the local removal cause. */
  readonly endedBy: SubscriptionEndedBy | null;
  readonly errorCode: bigint | undefined;
  readonly terminationCode: bigint | undefined;
  readonly errorReason: string | undefined;
}

/** @internal Mutable storage shared by subscription and session owners. */
export class ReceiveCounters {
  objectsReceived = 0;
  payloadBytesReceived = 0;
  lastObjectReceivedMs: number | undefined;
  subgroupStreamResetsByCode: Record<number, number> = {};
  subgroupStreamResetsOverflow = 0;

  object(bytes: number, atMs: number): void {
    this.objectsReceived++;
    this.payloadBytesReceived += bytes;
    this.lastObjectReceivedMs = Math.max(this.lastObjectReceivedMs ?? atMs, atMs);
  }

  reset(code: number): void {
    const prior = this.subgroupStreamResetsByCode[code];
    // Cover ordinary protocol codes while bounding peer-controlled storage.
    if (prior === undefined && Object.keys(this.subgroupStreamResetsByCode).length >= 16) {
      this.subgroupStreamResetsOverflow++;
    } else this.subgroupStreamResetsByCode[code] = (prior ?? 0) + 1;
  }

  snapshot(): ReceiveStats {
    const { lastObjectReceivedMs, ...counts } = this;
    return { ...counts, ...(lastObjectReceivedMs !== undefined ? { lastObjectReceivedMs } : {}),
      subgroupStreamResetsByCode: { ...this.subgroupStreamResetsByCode } };
  }
}

/**
 * Manages the state machine for a single subscription.
 * Priority and filter retain initial values or the last accepted update; draft 14
 * updates apply inline. These values do not prove remote scheduling or a data cutoff.
 */
export class SubscriptionStateMachine {
  /** @internal Send accounting by the binding; independent of protocol streamCount. */
  readonly sent = new SendCounters();
  private readonly received = new ReceiveCounters();
  private receiveEnded = false;
  /** @experimental Counts delivered subgroup objects and datagrams only; FETCH and fill objects belong to session totals. */
  get receiveStats(): ReceiveStats { return this.received.snapshot(); }
  /** @internal Receipt accounting by the session's binding; no protocol transition. */
  recordObjectReceived(bytes: number, atMs: number): void { if (!this.receiveEnded && !this.isTerminated) this.received.object(bytes, atMs); }
  /** @internal Peer reset accounting by the session's binding. */
  recordSubgroupReset(code: number): void { this.received.reset(code); }

  /** @internal Freeze counters when the receiver leaves the session, even without a protocol transition. */
  endReceiveStats(): void { this.receiveEnded = true; }

  requestedGroupOrder: GroupOrder | undefined;
  publisherGroupOrder: GroupOrder = 'ascending';
  locationWindow: SubscriptionWindow | undefined;

  get groupOrder(): GroupOrder {
    return this.requestedGroupOrder ?? this.publisherGroupOrder;
  }

  private _state: SubscriptionStateValue = SubscriptionState.PENDING;
  private _forwardState: ForwardStateValue = ForwardState.ACTIVE;
  private _remoteFilterType: string | undefined;
  private _trackAlias: bigint | undefined;
  private _errorCode: bigint | undefined;
  private _errorReason: string | undefined;
  // PUBLISH_DONE Status Code — vi64 (full uint64) on draft-18, so `bigint`.
  private _terminationCode: bigint | undefined;
  /**
   * Why this subscription reached TERMINATED. Distinguishes a LOCAL UNSUBSCRIBE
   * (after which §5.1.1 lets a crossed PUBLISH_DONE arrive and be ignored) from
   * termination by PUBLISH_DONE or REQUEST_ERROR (after which any further
   * terminal message is a protocol violation). `undefined` while not terminated.
   * @see draft-ietf-moq-transport-16 §5.1.1
   */
  private _terminationCause: 'unsubscribed' | 'publish-done' | 'request-error' | 'publisher-unsubscribed' | undefined;
  private _largestLocation: Location | undefined;
  private _trackKey: string | undefined;
  /**
   * Number of data streams opened by the publisher for this subscription.
   * Used in PUBLISH_DONE streamCount field.
   * @see draft-ietf-moq-transport-16 §9.15
   */
  private _streamCount: bigint = 0n;
  /**
   * Initial SUBSCRIPTION_FILTER bytes or the last accepted update (inline on draft 14).
   * Used by draft-14 codec to replay filter in SUBSCRIBE_UPDATE when
   * no new filter is specified (draft-14 inline fields are mandatory).
   * @see draft-ietf-moq-transport-14 §9.10
   */
  private _currentFilter: Uint8Array | undefined;
  /**
   * draft-22 §3.4: the SUBSCRIBE asked for a fill (FILL_PARAMETERS), so a fill
   * fetch stream whose FETCH_HEADER carries this Request ID belongs to it.
   */
  fillRequested = false;
  /**
   * Initial SUBSCRIBER_PRIORITY or the last accepted update (inline on draft 14).
   * Used by draft-14 to replay unchanged values in SUBSCRIBE_UPDATE.
   * @see draft-ietf-moq-transport-14 §9.10
   */
  private _currentPriority: Varint | undefined;
  /**
   * DELIVERY_TIMEOUT (§9.2.2.2) this subscriber requested, in milliseconds — the
   * window during which the publisher may still be delivering Objects. The I/O
   * layer floors its terminal-alias guard by this so the guard cannot expire while
   * the publisher is legitimately still sending old-alias streams (§8 / §10.11).
   */
  private _requestedDeliveryTimeoutMs: number | undefined;
  /** SUBGROUP_DELIVERY_TIMEOUT (§8, draft-18) this subscriber requested, in ms. */
  private _requestedSubgroupDeliveryTimeoutMs: number | undefined;
  /**
   * Whether this subscription was initiated by a PUBLISH message.
   * Used in draft-14 to determine response type (PUBLISH_OK vs SUBSCRIBE_OK).
   * @see draft-ietf-moq-transport-14 §9.13
   */
  private _publishInitiated = false;

  /**
   * Parameters from the inbound PUBLISH message.
   * Retained so the session layer can derive the initial PUBLISH_OK response
   * without losing version-specific inline state such as draft-14 GROUP_ORDER.
   * @see draft-ietf-moq-transport-14 §9.13, §9.14
   */
  private _publishParameters: Parameters = new Map();

  private constructor(
    private readonly _requestId: bigint,
    private readonly _isPublisher: boolean,
    private readonly _trackNamespace?: Uint8Array[],
    private readonly _trackName?: Uint8Array,
  ) {
    // Compute track key for duplicate detection
    if (_trackNamespace && _trackName) {
      this._trackKey = this.computeTrackKey(_trackNamespace, _trackName);
    }
  }

  /**
   * Create a subscription state machine as subscriber (sending SUBSCRIBE).
   */
  static createAsSubscriber(
    requestId: bigint,
    trackNamespace?: Uint8Array[],
    trackName?: Uint8Array,
  ): SubscriptionStateMachine {
    return new SubscriptionStateMachine(requestId, false, trackNamespace, trackName);
  }

  /**
   * Create a subscription state machine as publisher (receiving SUBSCRIBE).
   */
  static createAsPublisher(
    requestId: bigint,
    trackNamespace?: Uint8Array[],
    trackName?: Uint8Array,
  ): SubscriptionStateMachine {
    return new SubscriptionStateMachine(requestId, true, trackNamespace, trackName);
  }

  // ─── Remote Subscribe Properties (publisher side) ─────────────────────

  /**
   * The subscriber's decoded SUBSCRIPTION_FILTER (§9.2.2.5), stored by the
   * session when the SUBSCRIBE arrives. `undefined` = the parameter was
   * omitted, i.e. the subscription is unfiltered — which is NOT the Largest
   * Object filter, so a draft-14/16 Joining Fetch against it is a protocol
   * violation (§9.16.2).
   */
  get remoteFilterType(): string | undefined {
    return this._remoteFilterType;
  }

  /** Record the subscriber's filter type (session-internal, at SUBSCRIBE time). */
  setRemoteFilterType(filterType: string): void {
    this._remoteFilterType = filterType;
  }

  /**
   * Set the initial forward state from the SUBSCRIBE's FORWARD parameter
   * (§9.2.2.8). Unlike {@link updateForwardState} (REQUEST_UPDATE, requires
   * ESTABLISHED) this runs at creation time while the subscription is PENDING.
   */
  setInitialForwardState(forward: ForwardStateValue): void {
    this._forwardState = forward;
  }

  /**
   * Create a subscription state machine for an incoming PUBLISH.
   * Draft-14 §9.13: Publisher sends PUBLISH to announce publication.
   * Subscriber responds with PUBLISH_OK or PUBLISH_ERROR.
   * @see draft-ietf-moq-transport-14 §9.13
   */
  static createFromPublish(
    requestId: bigint,
    trackNamespace?: Uint8Array[],
    trackName?: Uint8Array,
    parameters?: Parameters,
    trackAlias?: bigint,
  ): SubscriptionStateMachine {
    const sm = new SubscriptionStateMachine(requestId, true, trackNamespace, trackName);
    sm._publishInitiated = true;
    if (parameters) {
      sm._publishParameters = parameters;
    }
    // Record the publisher-chosen Track Alias (from the PUBLISH) so the session
    // can UNREGISTER it when this inbound publication terminates — otherwise the
    // alias stays registered and a later PUBLISH reusing it wrongly trips
    // DUPLICATE_TRACK_ALIAS instead of the intended per-request refusal.
    if (trackAlias !== undefined) sm._trackAlias = trackAlias;
    return sm;
  }

  // ─── Getters ──────────────────────────────────────────────────────────

  /** Current subscription state. */
  get state(): SubscriptionStateValue {
    return this._state;
  }

  /** Current forward state (ACTIVE or PAUSED). */
  get forwardState(): ForwardStateValue {
    return this._forwardState;
  }

  /** Request ID for this subscription. */
  get requestId(): bigint {
    return this._requestId;
  }

  /** Track alias assigned on SUBSCRIBE_OK. */
  get trackAlias(): bigint | undefined {
    return this._trackAlias;
  }

  /** Error code if terminated with REQUEST_ERROR. */
  get errorCode(): bigint | undefined {
    return this._errorCode;
  }

  /** Error reason if terminated with REQUEST_ERROR. */
  get errorReason(): string | undefined {
    return this._errorReason;
  }

  /** Termination code if terminated with PUBLISH_DONE (vi64, full uint64 on draft-18). */
  get terminationCode(): bigint | undefined {
    return this._terminationCode;
  }

  /** Largest location seen on this subscription. */
  get largestLocation(): Location | undefined {
    return this._largestLocation;
  }

  /**
   * Number of data streams opened by the publisher for this subscription.
   * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
   */
  get streamCount(): Varint {
    return varint(this._streamCount);
  }

  /**
   * Increment the stream count when a data stream is opened for this subscription.
   * Called by the adapter layer when it opens a unidirectional data stream.
   * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
   */
  incrementStreamCount(): void {
    this._streamCount++;
  }

  /** Track namespace segments. */
  get trackNamespace(): Uint8Array[] | undefined {
    return this._trackNamespace;
  }

  /** Track name. */
  get trackName(): Uint8Array | undefined {
    return this._trackName;
  }

  /** Unique key for duplicate detection. */
  get trackKey(): string | undefined {
    return this._trackKey;
  }

  /** Whether this subscription was initiated via PUBLISH (draft-14). */
  get isPublishInitiated(): boolean {
    return this._publishInitiated;
  }

  /** Parameters from the inbound PUBLISH, for PUBLISH_OK response. */
  get publishParameters(): Parameters {
    return this._publishParameters;
  }

  /** Initial or last accepted filter, not last sent; pending/refused updates leave it unchanged.
   * Draft 14 applies updates inline. */
  get currentFilter(): Uint8Array | undefined {
    return this._currentFilter;
  }

  /** Store initial or accepted filter bytes; draft 14 updates apply inline. */
  set currentFilter(filter: Uint8Array | undefined) {
    this._currentFilter = filter;
  }

  /** Initial or last accepted priority, not last sent; pending/refused updates leave it unchanged.
   * Draft 14 applies updates inline. */
  get currentPriority(): Varint | undefined {
    return this._currentPriority;
  }

  /** Store initial or accepted priority; draft 14 updates apply inline. */
  set currentPriority(priority: Varint | undefined) {
    this._currentPriority = priority;
  }

  /** Requested DELIVERY_TIMEOUT in milliseconds, or undefined if none was set. */
  get requestedDeliveryTimeoutMs(): number | undefined {
    return this._requestedDeliveryTimeoutMs;
  }

  /** Record the requested DELIVERY_TIMEOUT (§9.2.2.2), in milliseconds. */
  set requestedDeliveryTimeoutMs(ms: number | undefined) {
    this._requestedDeliveryTimeoutMs = ms;
  }

  /** Requested SUBGROUP_DELIVERY_TIMEOUT in ms, or undefined if none was set. */
  get requestedSubgroupDeliveryTimeoutMs(): number | undefined {
    return this._requestedSubgroupDeliveryTimeoutMs;
  }

  /** Record the requested SUBGROUP_DELIVERY_TIMEOUT (§8, draft-18), in milliseconds. */
  set requestedSubgroupDeliveryTimeoutMs(ms: number | undefined) {
    this._requestedSubgroupDeliveryTimeoutMs = ms;
  }

  /** Whether this is the publisher side. */
  get isPublisher(): boolean {
    return this._isPublisher;
  }

  // ─── State Queries ────────────────────────────────────────────────────

  /** Whether subscription is pending (awaiting response). */
  get isPending(): boolean {
    return this._state === SubscriptionState.PENDING;
  }

  /** Whether subscription is established and forwarding objects. */
  get isActive(): boolean {
    return (
      this._state === SubscriptionState.ESTABLISHED &&
      this._forwardState === ForwardState.ACTIVE
    );
  }

  /** Whether subscription is terminated. */
  get isTerminated(): boolean {
    return this._state === SubscriptionState.TERMINATED;
  }

  /**
   * Why this subscription terminated (`undefined` while not terminated).
   * `'unsubscribed'` marks a LOCAL UNSUBSCRIBE — the only cause after which a
   * crossed PUBLISH_DONE is tolerated (§5.1.1); every other cause keeps a
   * subsequent terminal message a protocol violation.
   */
  get terminationCause():
    'unsubscribed' | 'publish-done' | 'request-error' | 'publisher-unsubscribed' | undefined {
    return this._terminationCause;
  }

  // ─── Subscriber Side Transitions ──────────────────────────────────────

  /**
   * Handle SUBSCRIBE_OK received (subscriber side).
   * Transitions from PENDING to ESTABLISHED.
   */
  handleSubscribeOk(trackAlias: bigint): void {
    this.assertState(SubscriptionState.PENDING, 'handleSubscribeOk');
    this.assertNotPublisher('handleSubscribeOk');

    this._trackAlias = trackAlias;
    this._state = SubscriptionState.ESTABLISHED;
  }

  /**
   * Handle REQUEST_ERROR received (subscriber side).
   * Transitions to TERMINATED.
   */
  handleRequestError(errorCode: bigint, errorReason: string): void {
    this.assertNotTerminated('handleRequestError');
    this.assertNotPublisher('handleRequestError');

    this._errorCode = errorCode;
    this._errorReason = errorReason;
    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'request-error';
  }

  /**
   * Handle PUBLISH_DONE received (subscriber side).
   * Transitions from ESTABLISHED to TERMINATED.
   */
  handlePublishDone(statusCode: bigint, errorReason: string): void {
    this.assertState(SubscriptionState.ESTABLISHED, 'handlePublishDone');
    this.assertNotPublisher('handlePublishDone');

    this._terminationCode = statusCode;
    this._errorReason = errorReason;
    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'publish-done';
  }

  // ─── Publisher Side Transitions ───────────────────────────────────────

  /**
   * Send SUBSCRIBE_OK (publisher side).
   * Transitions from PENDING to ESTABLISHED.
   */
  sendSubscribeOk(trackAlias: bigint): void {
    this.assertState(SubscriptionState.PENDING, 'sendSubscribeOk');
    this.assertPublisher('sendSubscribeOk');

    this._trackAlias = trackAlias;
    this._state = SubscriptionState.ESTABLISHED;
  }

  /**
   * Record the Track Alias we advertise in an OUTBOUND PUBLISH (publisher side,
   * draft-18 §10.10). The alias is chosen by the publisher and carried on the
   * PUBLISH; the subscription stays PENDING until the peer's REQUEST_OK.
   */
  setOutboundPublishAlias(trackAlias: bigint): void {
    this.assertState(SubscriptionState.PENDING, 'setOutboundPublishAlias');
    this.assertPublisher('setOutboundPublishAlias');

    this._trackAlias = trackAlias;
    this._publishInitiated = true;
  }

  /**
   * Peer accepted our OUTBOUND PUBLISH with REQUEST_OK (PUBLISH_OK shorthand,
   * draft-18 §10.10). Transitions PENDING → ESTABLISHED; the alias was already set
   * via {@link setOutboundPublishAlias}.
   */
  acceptOutboundPublish(): void {
    this.assertState(SubscriptionState.PENDING, 'acceptOutboundPublish');
    this.assertPublisher('acceptOutboundPublish');

    this._state = SubscriptionState.ESTABLISHED;
  }

  /**
   * Send REQUEST_ERROR (publisher side).
   * Transitions to TERMINATED.
   */
  sendRequestError(errorCode: bigint, errorReason: string): void {
    this.assertNotTerminated('sendRequestError');
    this.assertPublisher('sendRequestError');

    this._errorCode = errorCode;
    this._errorReason = errorReason;
    this._state = SubscriptionState.TERMINATED;
  }

  /**
   * Send UNSUBSCRIBE (subscriber side).
   * Transitions from ESTABLISHED to TERMINATED.
   * @see draft-ietf-moq-transport-16 §2.4.2 (Malformed Track → MUST UNSUBSCRIBE)
   */
  sendUnsubscribe(): void {
    this.assertState(SubscriptionState.ESTABLISHED, 'sendUnsubscribe');
    this.assertNotPublisher('sendUnsubscribe');

    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'unsubscribed';
  }

  /**
   * §5.1: this subscriber-side subscription is SUPERSEDED by a peer PUBLISH for
   * the same track. Terminate from PENDING or ESTABLISHED with the 'unsubscribed'
   * cause, so a terminal message crossing our cancellation (SUBSCRIBE_OK /
   * REQUEST_ERROR / PUBLISH_DONE) is reclaimed as an ordinary crossed terminal
   * rather than an unknown-request fault. Unlike {@link sendUnsubscribe} this does
   * not require ESTABLISHED (a pending SUBSCRIBE can be superseded before its OK).
   */
  supersede(): void {
    this.assertNotTerminated('supersede');
    this.assertNotPublisher('supersede');
    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'unsubscribed';
  }

  /**
   * Handle UNSUBSCRIBE received (publisher side). §5.1: a subscriber may
   * UNSUBSCRIBE from the Pending (Subscriber) OR Established state — e.g. cancelling
   * a still-pending SUBSCRIBE superseded by our PUBLISH for the same track — so this
   * accepts either (only a request already Terminated is a violation).
   * @see draft-ietf-moq-transport-16 §5.1
   */
  handleUnsubscribe(): void {
    this.assertNotTerminated('handleUnsubscribe');
    this.assertPublisher('handleUnsubscribe');

    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'publisher-unsubscribed';
  }

  /**
   * Send PUBLISH_DONE (publisher side).
   * Transitions from ESTABLISHED to TERMINATED.
   */
  sendPublishDone(statusCode: Varint, errorReason: string): void {
    this.assertState(SubscriptionState.ESTABLISHED, 'sendPublishDone');
    this.assertPublisher('sendPublishDone');

    this._terminationCode = statusCode;
    this._errorReason = errorReason;
    this._state = SubscriptionState.TERMINATED;
    this._terminationCause = 'publish-done';
  }

  // ─── Forward State ────────────────────────────────────────────────────

  /**
   * Update forward state via REQUEST_UPDATE.
   * Only valid in ESTABLISHED state.
   */
  updateForwardState(forward: ForwardStateValue): void {
    this.assertState(SubscriptionState.ESTABLISHED, 'updateForwardState');
    this._forwardState = forward;
  }

  // ─── Location Tracking ────────────────────────────────────────────────

  /**
   * Update largest location seen on this subscription.
   * Only updates if the new location is larger.
   */
  updateLargestLocation(groupId: bigint, objectId: bigint): void {
    if (this.isTerminated) return;
    if (!this._largestLocation) {
      this._largestLocation = { groupId, objectId };
      return;
    }

    // Only update if larger (group takes precedence)
    if (
      groupId > this._largestLocation.groupId ||
      (groupId === this._largestLocation.groupId && objectId > this._largestLocation.objectId)
    ) {
      this._largestLocation = { groupId, objectId };
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────

  private assertState(expected: SubscriptionStateValue, operation: string): void {
    if (this._state !== expected) {
      throw new Error(
        `Cannot ${operation} in state ${this._state}; expected ${expected}`,
      );
    }
  }

  private assertNotTerminated(operation: string): void {
    if (this._state === SubscriptionState.TERMINATED) {
      throw new Error(`Cannot ${operation} in TERMINATED state`);
    }
  }

  private assertPublisher(operation: string): void {
    if (!this._isPublisher) {
      throw new Error(`${operation} is only valid for publisher side`);
    }
  }

  private assertNotPublisher(operation: string): void {
    if (this._isPublisher) {
      throw new Error(`${operation} is only valid for subscriber side`);
    }
  }

  private computeTrackKey(namespace: Uint8Array[], name: Uint8Array): string {
    // Create a unique key by joining namespace segments and name
    const parts: string[] = [];
    for (const segment of namespace) {
      parts.push(this.bytesToHex(segment));
    }
    parts.push(this.bytesToHex(name));
    return parts.join('/');
  }

  private bytesToHex(bytes: Uint8Array): string {
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
}
