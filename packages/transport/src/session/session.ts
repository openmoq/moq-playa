/**
 * MOQT session state machine.
 *
 * Coordinates all session-level state: setup handshake, request ID allocation,
 * subscriptions, fetches, namespace discovery, and track aliases.
 *
 * This is a sans-I/O implementation: it consumes control messages and produces
 * actions to be executed by the I/O layer. No network operations are performed
 * directly.
 *
 * @see draft-ietf-moq-transport-16 §9
 * @module
 */

import { varint, type Varint } from '../primitives/varint.js';
import { readLocation, writeLocation, locationEncodingLength } from '../primitives/location.js';

/** vi64 ceiling (2^64 − 1) — the widest Location component any draft can
 *  encode; resume-provider results above it are unencodable, so they fail
 *  closed (kept local: the sans-I/O session imports no wire modules). */
const MAX_VI64 = 18446744073709551615n;
import {
  encodeFillParameters, encodeSubscriptionFilter, validateSubscriptionFilter, decodeSubscriptionFilter, subscriptionWindow, type SubscriptionFilter,
  isRelativeLocationFilter,
} from '../control/subscription-filter.js';
import { resolveJoiningFetchRange } from './joining.js';
import { decodeFillParameters, resolveFillWindow, type FillOptions } from '../control/fill-parameters.js';
import { validateTrackNamespace, validateTrackNamespacePrefix, validateFullTrackName, isReservedSessionNamespace, isReservedDotNamespace } from '../primitives/bytes.js';
import { SessionError as SessionErrorCode, RequestError as RequestErrorCode } from '../errors.js';
import type {
  ControlMessage,
  ClientSetup,
  ServerSetup,
  Setup,
  Subscribe,
  SubscribeOk,
  SubscribeNamespace,
  SubscribeTracks,
  PublishBlocked,
  RequestUpdate,
  RequestOk,
  RequestErrorMsg,
  Fetch,
  StandaloneFetch,
  JoiningFetch,
  FetchOk,
  FetchCancel,
  PublishDone,
  PublishStateNotify,
  Unsubscribe,
  Goaway,
  MaxRequestId,
  RequestsBlocked,
  Namespace,
  NamespaceDone,
  TrackStatus,
  PublishNamespace,
  PublishNamespaceDone,
  PublishNamespaceCancel,
  PublishNamespaceOk,
  PublishNamespaceError,
  UnsubscribeNamespace,
  Publish,
  PublishOk,
  PublishError,
} from '../control/messages.js';
import type { DraftVersion, DecodedControlMessage } from '../control/codec.js';
import {
  SessionState,
  EndpointRole,
  ForwardState,
  SubscriptionState,
  type SessionStateValue,
  type EndpointRoleValue,
  type ForwardStateValue,
  type SessionOutboundAction,
  type SendControlAction,
  type CloseConnectionAction,
  type OpenNamespaceStreamAction,
  type NotifyNamespaceAction,
} from './types.js';
import { SetupGate, SetupError } from './setup.js';
import { RequestIdAllocator, RequestIdError, RequestIdTrackingLimitError } from './request-id.js';
import { getProtocolProfile, type ProtocolProfile } from '../profile.js';
import type { RequestEndpoint } from './request-endpoint.js';
import { RequestCounters } from './request-stats.js';
import { SendCounters, type SessionStats, type PublicationSendStats, ReceiveCounters, SubscriptionStateMachine, type SubscriptionReceiveStats, type SessionReceiveStats, type SubscriptionEndedBy } from './subscription.js';
import { FetchStateMachine } from './fetch.js';
import { supportedPropertyFault } from '../control/property-semantics.js';
import type { GroupOrder } from '../data/types.js';
import { NamespaceStateMachine } from './namespace.js';
import { TrackAliasManager } from './track-alias.js';
import { MessageParam } from '../control/parameters.js';
import type { Parameters, ParameterValue, TrackProperties } from '../control/messages.js';
import { AuthTokenCache, AuthCacheError } from './auth-cache.js';
import { AliasType, parseAuthorizationToken, parseAuthorizationToken18, type AuthorizationToken, type ResolvedToken } from '../control/auth-token.js';
import { DEFAULT_DRAFT_VERSION, isDraft22, isDraft23, isRequestStreamDraft } from '../versions.js';

/**
 * Set of known message parameter type codes.
 * @see draft-ietf-moq-transport-16 §9.2.2
 */
const KNOWN_MESSAGE_PARAMS = new Set<bigint>([
  MessageParam.DELIVERY_TIMEOUT as bigint,
  MessageParam.AUTHORIZATION_TOKEN as bigint,
  MessageParam.EXPIRES as bigint,
  MessageParam.LARGEST_OBJECT as bigint,
  MessageParam.FORWARD as bigint,
  MessageParam.SUBSCRIBER_PRIORITY as bigint,
  MessageParam.SUBSCRIPTION_FILTER as bigint,
  MessageParam.GROUP_ORDER as bigint,
  MessageParam.NEW_GROUP_REQUEST as bigint,
  MessageParam.TRACK_NAMESPACE_PREFIX as bigint, // draft-18 §10.2.14
]);

/**
 * Mapping of message parameter types to the message types where they are valid.
 * Per §9.2.2: "If it appears in some other type of message, it MUST be ignored."
 * @see draft-ietf-moq-transport-16 §9.2.2
 */
const VALID_PARAMS_FOR_MESSAGE_TYPE: Map<bigint, Set<string>> = new Map([
  // §9.2.2.2: DELIVERY_TIMEOUT MAY appear in PUBLISH_OK, SUBSCRIBE, REQUEST_UPDATE
  [MessageParam.DELIVERY_TIMEOUT as bigint, new Set(['PUBLISH_OK', 'SUBSCRIBE', 'REQUEST_UPDATE'])],
  // §9.2.2.1: AUTHORIZATION_TOKEN MAY appear in PUBLISH, SUBSCRIBE, REQUEST_UPDATE,
  // SUBSCRIBE_NAMESPACE, PUBLISH_NAMESPACE, TRACK_STATUS, FETCH
  [MessageParam.AUTHORIZATION_TOKEN as bigint, new Set([
    'PUBLISH', 'SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_NAMESPACE',
    'PUBLISH_NAMESPACE', 'TRACK_STATUS', 'FETCH',
  ])],
  // §9.2.2.6: EXPIRES MAY appear in SUBSCRIBE_OK, PUBLISH, PUBLISH_OK
  [MessageParam.EXPIRES as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'PUBLISH_OK'])],
  // §9.2.2.7: LARGEST_OBJECT MAY appear in SUBSCRIBE_OK, PUBLISH, REQUEST_OK
  [MessageParam.LARGEST_OBJECT as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'REQUEST_OK'])],
  // §9.2.2.8: FORWARD MAY appear in SUBSCRIBE, REQUEST_UPDATE, PUBLISH, PUBLISH_OK, SUBSCRIBE_NAMESPACE
  [MessageParam.FORWARD as bigint, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'PUBLISH', 'PUBLISH_OK', 'SUBSCRIBE_NAMESPACE'])],
  // §9.2.2.3: SUBSCRIBER_PRIORITY MAY appear in SUBSCRIBE, FETCH, REQUEST_UPDATE, PUBLISH_OK
  [MessageParam.SUBSCRIBER_PRIORITY as bigint, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'PUBLISH_OK'])],
  // §9.2.2.5: SUBSCRIPTION_FILTER MAY appear in SUBSCRIBE, PUBLISH_OK, REQUEST_UPDATE
  [MessageParam.SUBSCRIPTION_FILTER as bigint, new Set(['SUBSCRIBE', 'PUBLISH_OK', 'REQUEST_UPDATE'])],
  // §9.2.2.4: GROUP_ORDER MAY appear in SUBSCRIBE, PUBLISH_OK, FETCH
  // Draft-14 also carries it inline on PUBLISH; handle that as a versioned exception.
  [MessageParam.GROUP_ORDER as bigint, new Set(['SUBSCRIBE', 'PUBLISH_OK', 'FETCH'])],
  // §9.2.2.9: NEW_GROUP_REQUEST MAY appear in PUBLISH_OK, SUBSCRIBE, REQUEST_UPDATE
  [MessageParam.NEW_GROUP_REQUEST as bigint, new Set(['PUBLISH_OK', 'SUBSCRIBE', 'REQUEST_UPDATE'])],
  // draft-18 §10.2.14: TRACK_NAMESPACE_PREFIX MAY appear in REQUEST_UPDATE (to
  // change the prefix of a SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS).
  [MessageParam.TRACK_NAMESPACE_PREFIX as bigint, new Set(['REQUEST_UPDATE'])],
]);

/**
 * draft-18 known message-parameter type codes (§15.7). Distinct from the
 * draft-14/16 set: draft-18 adds RENDEZVOUS_TIMEOUT, SUBGROUP_DELIVERY_TIMEOUT
 * and FILL_TIMEOUT, and treats every unknown type as a PROTOCOL_VIOLATION.
 * @see draft-ietf-moq-transport-18 §10.2, §15.7
 */
const KNOWN_MESSAGE_PARAMS_18 = new Set<bigint>([
  MessageParam.OBJECT_DELIVERY_TIMEOUT as bigint, // 0x02
  MessageParam.AUTHORIZATION_TOKEN as bigint,      // 0x03
  MessageParam.RENDEZVOUS_TIMEOUT as bigint,       // 0x04
  MessageParam.SUBGROUP_DELIVERY_TIMEOUT as bigint, // 0x06
  MessageParam.EXPIRES as bigint,                  // 0x08
  MessageParam.LARGEST_OBJECT as bigint,           // 0x09
  MessageParam.FILL_TIMEOUT as bigint,             // 0x0a
  MessageParam.FORWARD as bigint,                  // 0x10
  MessageParam.SUBSCRIBER_PRIORITY as bigint,      // 0x20
  MessageParam.SUBSCRIPTION_FILTER as bigint,      // 0x21
  MessageParam.GROUP_ORDER as bigint,              // 0x22
  MessageParam.NEW_GROUP_REQUEST as bigint,        // 0x32
  MessageParam.TRACK_NAMESPACE_PREFIX as bigint,   // 0x34
]);

/**
 * draft-18 message-parameter scope table (§10.2.2–§10.2.14). Keys include the
 * request message types AND the response *contexts* a REQUEST_OK can answer
 * (PUBLISH_OK, REQUEST_UPDATE_OK, TRACK_STATUS_OK) plus the distinct response
 * messages SUBSCRIBE_OK — see {@link Session.d18RequestOkContext}. Per §10.2.1,
 * a known parameter appearing OUT of scope is a PROTOCOL_VIOLATION (draft-14/16
 * instead silently ignore it).
 * @see draft-ietf-moq-transport-18 §10.2.1
 */
const VALID_PARAMS_FOR_MESSAGE_TYPE_18: Map<bigint, Set<string>> = new Map([
  // §10.2.4
  [MessageParam.OBJECT_DELIVERY_TIMEOUT as bigint, new Set(['PUBLISH_OK', 'SUBSCRIBE', 'REQUEST_UPDATE'])],
  // §10.2.2
  [MessageParam.AUTHORIZATION_TOKEN as bigint, new Set([
    'PUBLISH', 'SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS',
    'PUBLISH_NAMESPACE', 'TRACK_STATUS', 'FETCH',
  ])],
  // §10.2.6
  [MessageParam.RENDEZVOUS_TIMEOUT as bigint, new Set(['SUBSCRIBE'])],
  // §10.2.3
  [MessageParam.SUBGROUP_DELIVERY_TIMEOUT as bigint, new Set(['PUBLISH_OK', 'SUBSCRIBE', 'REQUEST_UPDATE'])],
  // §10.2.10
  [MessageParam.EXPIRES as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'PUBLISH_OK', 'REQUEST_UPDATE_OK'])],
  // §10.2.11
  [MessageParam.LARGEST_OBJECT as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'REQUEST_UPDATE_OK', 'TRACK_STATUS_OK'])],
  // §10.2.5
  [MessageParam.FILL_TIMEOUT as bigint, new Set(['FETCH'])],
  // §10.2.12
  [MessageParam.FORWARD as bigint, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'PUBLISH', 'PUBLISH_OK', 'SUBSCRIBE_TRACKS'])],
  // §10.2.7
  [MessageParam.SUBSCRIBER_PRIORITY as bigint, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'PUBLISH_OK'])],
  // §10.2.9
  [MessageParam.SUBSCRIPTION_FILTER as bigint, new Set(['SUBSCRIBE', 'PUBLISH_OK', 'REQUEST_UPDATE'])],
  // §10.2.8
  [MessageParam.GROUP_ORDER as bigint, new Set(['SUBSCRIBE', 'PUBLISH_OK', 'FETCH'])],
  // §10.2.13
  [MessageParam.NEW_GROUP_REQUEST as bigint, new Set(['PUBLISH_OK', 'SUBSCRIBE', 'REQUEST_UPDATE'])],
  // §10.2.14 — generic REQUEST_UPDATE scope; the namespace/tracks-target restriction
  // is enforced contextually in handleIncomingRequestUpdate.
  [MessageParam.TRACK_NAMESPACE_PREFIX as bigint, new Set(['REQUEST_UPDATE'])],
]);

// ─── draft-22 message parameters (draft-22 §9.20, §16.7) ─────────────

/** draft-22 FILL_PARAMETERS (§9.20.15). */
const FILL_PARAMETERS = 0x23n;

/** draft-22 Range Filters (§3.3.2): SUBGROUP, OBJECTID, PRIORITY, OBJECT_PROPERTY, TRACK_PROPERTY. */
const RANGE_FILTER_PARAMS_22 = new Set<bigint>([0x25n, 0x26n, 0x27n, 0x28n, 0x29n]);

/** Every draft-22 message parameter (draft-22 §16.7). */
const KNOWN_MESSAGE_PARAMS_22 = new Set<bigint>([
  ...KNOWN_MESSAGE_PARAMS_18,
  FILL_PARAMETERS,
  ...RANGE_FILTER_PARAMS_22,
  0x35n, // INCLUDE_PROPERTIES
]);

/**
 * draft-22 message-parameter scope table (§9.20). The same keys as the draft-18
 * table plus PUBLISH_STATE_NOTIFY; PUBLISH_OK carries only EXPIRES (the
 * subscription parameters moved to PUBLISH and REQUEST_UPDATE), 0x21 is the
 * LOCATION_FILTER, which FETCH and PUBLISH_STATE_NOTIFY also carry, and FETCH
 * gains GROUP_ORDER and SUBSCRIBER_PRIORITY. SUBSCRIBE_TRACKS inherits the
 * SUBSCRIBE parameter scope under 9.18.1.
 */
const VALID_PARAMS_FOR_MESSAGE_TYPE_22: Map<bigint, Set<string>> = new Map([
  [MessageParam.OBJECT_DELIVERY_TIMEOUT as bigint, new Set(['SUBSCRIBE', 'PUBLISH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.AUTHORIZATION_TOKEN as bigint, new Set([
    'PUBLISH', 'SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS',
    'PUBLISH_NAMESPACE', 'TRACK_STATUS', 'FETCH',
  ])],
  [MessageParam.RENDEZVOUS_TIMEOUT as bigint, new Set(['SUBSCRIBE', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.SUBGROUP_DELIVERY_TIMEOUT as bigint, new Set(['SUBSCRIBE', 'PUBLISH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.EXPIRES as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'PUBLISH_OK', 'REQUEST_UPDATE_OK',
    'SUBSCRIBE_NAMESPACE_OK', 'SUBSCRIBE_TRACKS_OK', 'PUBLISH_NAMESPACE_OK'])],
  [MessageParam.LARGEST_OBJECT as bigint, new Set([
    'SUBSCRIBE_OK', 'PUBLISH', 'REQUEST_UPDATE_OK', 'TRACK_STATUS_OK', 'PUBLISH_STATE_NOTIFY',
  ])],
  [MessageParam.FILL_TIMEOUT as bigint, new Set(['FETCH'])],
  [MessageParam.FORWARD as bigint, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'PUBLISH', 'SUBSCRIBE_TRACKS', 'PUBLISH_STATE_NOTIFY'])],
  [MessageParam.SUBSCRIBER_PRIORITY as bigint, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'PUBLISH', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.SUBSCRIPTION_FILTER as bigint, new Set([
    'SUBSCRIBE', 'REQUEST_UPDATE', 'PUBLISH', 'FETCH', 'SUBSCRIBE_TRACKS', 'PUBLISH_STATE_NOTIFY',
  ])],
  [MessageParam.GROUP_ORDER as bigint, new Set(['SUBSCRIBE', 'FETCH', 'PUBLISH', 'SUBSCRIBE_TRACKS'])],
  [FILL_PARAMETERS, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [0x25n, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [0x26n, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [0x27n, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [0x28n, new Set(['SUBSCRIBE', 'FETCH', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [0x29n, new Set(['REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.NEW_GROUP_REQUEST as bigint, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS'])],
  [MessageParam.TRACK_NAMESPACE_PREFIX as bigint, new Set(['REQUEST_UPDATE'])],
  [0x35n, new Set(['SUBSCRIBE', 'FETCH', 'TRACK_STATUS', 'SUBSCRIBE_TRACKS'])],
]);

// ─── draft-23 message parameters (draft-23 §9.19, Table 7) ───────────

/** draft-23 SUBSCRIBE_TRACKS_ID (§9.19.21): a PUBLISH's originating SUBSCRIBE_TRACKS. */
const SUBSCRIBE_TRACKS_ID = 0x36n;

/**
 * Every draft-23 message parameter. FORWARD (0x10) stands for PAUSED (0x11):
 * the codec rewrites it, so the session keeps the draft-22 semantic parameter.
 */
const KNOWN_MESSAGE_PARAMS_23 = new Set<bigint>([...KNOWN_MESSAGE_PARAMS_22, SUBSCRIBE_TRACKS_ID]);

/**
 * draft-23 message-parameter scope table (§9.19). Draft 22's, except that
 * EXPIRES may appear in any REQUEST_OK and in FETCH_OK, LARGEST_OBJECT in
 * FETCH_OK, FILL_PARAMETERS in PUBLISH, SUBSCRIBE_TRACKS_ID in PUBLISH, and
 * RENDEZVOUS_TIMEOUT and NEW_GROUP_REQUEST no longer in SUBSCRIBE_TRACKS
 * (§3.6.2). NAMESPACE has no parameters.
 */
const VALID_PARAMS_FOR_MESSAGE_TYPE_23: Map<bigint, Set<string>> = new Map([
  ...VALID_PARAMS_FOR_MESSAGE_TYPE_22,
  [MessageParam.RENDEZVOUS_TIMEOUT as bigint, new Set(['SUBSCRIBE'])],
  [MessageParam.EXPIRES as bigint, new Set(['SUBSCRIBE_OK', 'PUBLISH', 'PUBLISH_OK', 'REQUEST_UPDATE_OK', 'TRACK_STATUS_OK',
    'SUBSCRIBE_NAMESPACE_OK', 'SUBSCRIBE_TRACKS_OK', 'PUBLISH_NAMESPACE_OK', 'FETCH_OK'])],
  [MessageParam.LARGEST_OBJECT as bigint, new Set([
    'SUBSCRIBE_OK', 'PUBLISH', 'REQUEST_UPDATE_OK', 'TRACK_STATUS_OK', 'PUBLISH_STATE_NOTIFY', 'FETCH_OK',
  ])],
  [FILL_PARAMETERS, new Set(['SUBSCRIBE', 'REQUEST_UPDATE', 'SUBSCRIBE_TRACKS', 'PUBLISH'])],
  [MessageParam.NEW_GROUP_REQUEST as bigint, new Set(['SUBSCRIBE', 'REQUEST_UPDATE'])],
  [SUBSCRIBE_TRACKS_ID, new Set(['PUBLISH'])],
]);

function isLocationValue(v: unknown): v is { group: bigint; object: bigint } {
  return typeof v === 'object' && v !== null && !(v instanceof Uint8Array) && !Array.isArray(v)
    && 'group' in v && 'object' in v;
}

/**
 * The last Location a FETCH requested, inclusive. A FETCH's End Object is
 * carried as End Object + 1, and 0 selects the whole End Group. `undefined`
 * when the request has no range (a Joining FETCH).
 */
function locationBefore(a: { group: bigint; object: bigint }, b: { group: bigint; object: bigint }): boolean {
  return a.group < b.group || (a.group === b.group && a.object < b.object);
}

/**
 * draft-23 §3.2 / §9.3: the parameters of the REQUEST_OK that answers a FETCH.
 * When Largest Object falls inside the requested range the response ends there
 * and LARGEST_OBJECT MUST be present, so `options.largestObject` is sent when it
 * lies within the range. `endLocation` is not used: callers disagree on whether
 * it is inclusive. Parameters the caller sets explicitly are kept.
 */
function fetchOkParameters23(fetch: FetchStateMachine, options: FetchAcceptOptions): Parameters {
  const parameters: Parameters = new Map(options.parameters ?? []);
  const explicit = parameters.get(MessageParam.LARGEST_OBJECT as bigint);
  const largest = explicit === undefined ? options.largestObject : explicit[0];
  if (largest === undefined && explicit === undefined) return parameters;
  if (!isLocationValue(largest)) throw new SessionError('LARGEST_OBJECT must be a Location', 'INVALID_STATE');
  const start = fetch.startGroup === undefined ? undefined : { group: fetch.startGroup, object: fetch.startObject ?? 0n };
  if (start !== undefined && locationBefore(largest, start)) {
    // §3.2: a Start Location past Largest Object is INVALID_RANGE, not an OK.
    throw new SessionError(`Largest Object ${largest.group}/${largest.object} is before the FETCH start`, 'INVALID_STATE');
  }
  // Explicit parameters take precedence, but cannot bypass the range validation.
  if (explicit !== undefined) return parameters;
  const requestedEnd = requestedFetchEnd(fetch);
  if (requestedEnd === undefined || !locationBefore(requestedEnd, largest)) {
    parameters.set(MessageParam.LARGEST_OBJECT as bigint, [{ group: largest.group, object: largest.object }]);
  }
  return parameters;
}

/**
 * Whether two Track Namespace Prefixes overlap: one is a (field-wise) prefix of
 * the other, so a single PUBLISH_NAMESPACE could match both. Used to reject an
 * overlapping incoming SUBSCRIBE_NAMESPACE with PREFIX_OVERLAP (§10.18).
 */
function prefixesOverlap(a: Uint8Array[], b: Uint8Array[]): boolean {
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  for (let i = 0; i < shorter.length; i++) {
    const x = shorter[i]!, y = longer[i]!;
    if (x.length !== y.length) return false;
    for (let j = 0; j < x.length; j++) {
      if (x[j] !== y[j]) return false;
    }
  }
  return true; // every field of the shorter prefix matches the longer's
}

/**
 * Error thrown for session-level protocol violations.
 */
export class SessionError extends Error {
  constructor(
    message: string,
    public readonly code: 'PROTOCOL_VIOLATION' | 'INVALID_STATE' | 'RESOURCE_EXHAUSTED' | 'INVALID_RANGE',
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

/**
 * Error thrown when an application API method is called after the
 * session has received a GOAWAY (state is DRAINING). Carries the
 * `newUri` from the GOAWAY so the application can reconnect.
 *
 * Applications should catch this specifically to drive reconnection
 * logic — distinct from generic `SessionError('INVALID_STATE')` which
 * covers other state-machine misuse (e.g. calling APIs before setup
 * completes).
 *
 * @see draft-ietf-moq-transport-16 §9.4 (GOAWAY)
 */
export class SessionDrainingError extends Error {
  constructor(
    message: string,
    /** The new-session URI from the GOAWAY, or empty string if none was provided. */
    public readonly newUri: string,
  ) {
    super(message);
    this.name = 'SessionDrainingError';
  }
}

/**
 * Options for initiating or completing setup.
 */
export interface SetupOptions {
  maxRequestId?: Varint;
  path?: string;
  authority?: string;
  implementation?: string;
  /**
   * Our MAX_AUTH_TOKEN_CACHE_SIZE to advertise to the peer. Declares how many bytes
   * of token aliases we are willing to cache. Default 0 = aliases prohibited. Raw
   * `bigint`: draft-18 §10.3.1.3 carries it as a vi64 (full uint64); draft-14/16
   * encode it as a QUIC varint, where an above-range value throws on encode.
   * @see draft-ietf-moq-transport-18 §10.3.1.3
   */
  maxAuthTokenCacheSize?: bigint;
  /**
   * Raw AUTHORIZATION_TOKEN parameter values to include in setup.
   * Each Uint8Array is a serialized Token structure (Figure 4).
   * @see draft-ietf-moq-transport-16 §9.3.1.5
   */
  authTokens?: Uint8Array[];
  /**
   * draft-22 §9.1.7: the MAX_REQUEST_UPDATES to advertise, the number of
   * unanswered REQUEST_UPDATEs per request stream we accept. Omitted (or 0)
   * means no limit; ignored before draft 22.
   */
  maxRequestUpdates?: bigint;
}

/** Explicit request credentials for sans-I/O callers. */
export interface AuthorizationOptions {
  /** Serialized MoQ Token structures, not bare CAT bytes. May repeat. */
  authTokens?: readonly Uint8Array[];
}

function authorizationParameters(options: AuthorizationOptions, base?: Parameters): Parameters {
  const parameters: Parameters = new Map(base);
  if (options.authTokens !== undefined) {
    if (parameters.has(MessageParam.AUTHORIZATION_TOKEN)) {
      throw new SessionError('Specify authTokens or AUTHORIZATION_TOKEN parameters, not both', 'INVALID_STATE');
    }
    if (options.authTokens.length > 0) {
      parameters.set(MessageParam.AUTHORIZATION_TOKEN, options.authTokens.map(token => Uint8Array.from(token)));
    }
  }
  return parameters;
}

/** Options for creating a subscription (draft-16 section 9.2.2). */
export interface SubscribeOptions extends AuthorizationOptions {
  /**
   * DELIVERY_TIMEOUT in milliseconds. Use a positive value or omit it to send
   * no parameter. On draft 16, zero causes a protocol violation (§9.2.2.2).
   * From draft 18, OBJECT_DELIVERY_TIMEOUT (0x02) accepts zero for no
   * subscriber timeout (§8, §10.2.4). Publisher limits still apply.
   */
  deliveryTimeout?: Varint;
  /**
   * SUBGROUP_DELIVERY_TIMEOUT (0x06) in milliseconds on draft 18 and later
   * (§8, §10.2.3). To send no parameter, omit it. A value of zero sets no
   * subscriber timeout. Publisher limits still apply. On earlier drafts,
   * subscribe() throws RangeError before request ID allocation
   * if this option is supplied.
   */
  subgroupDeliveryTimeout?: Varint;
  /** §9.2.2.3: Priority relative to other subscriptions. Range 0-255. Lower = higher priority. */
  subscriberPriority?: Varint;
  /** §9.2.2.4: Ascending (0x1) or Descending (0x2). */
  groupOrder?: Varint;
  /**
   * §9.2.2.8: FORWARD parameter on the SUBSCRIBE itself (0 = paused).
   * If omitted, the subscription starts with Forward State 1 (active).
   */
  forward?: ForwardStateValue;
  /**
   * §9.2.2.5: Subscription filter.
   * If omitted, the subscription is unfiltered (all objects pass).
   */
  subscriptionFilter?: SubscriptionFilter;
  /**
   * draft-22 §3.4 only: FILL_PARAMETERS. The publisher delivers the fill range on
   * a fill fetch stream whose FETCH_HEADER carries this SUBSCRIBE's Request ID;
   * the stream ends with a FIN when complete, or is reset when the fill fails.
   * `filter` is the fill's Location filter (e.g. `RelativeStart` 1 for the
   * current group); without it the fill inherits the subscription filter. This replaces
   * the Joining FETCH, which draft 22 removed.
   */
  fill?: FillOptions;
}

/**
 * Options for sending a REQUEST_UPDATE.
 * @see draft-ietf-moq-transport-16 §9.11
 */
export interface RequestUpdateOptions extends AuthorizationOptions {
  forward?: ForwardStateValue;
  /** §9.2.2.3: SUBSCRIBER_PRIORITY MAY appear in REQUEST_UPDATE. */
  subscriberPriority?: Varint;
  /** §9.2.2.5: SUBSCRIPTION_FILTER MAY appear in REQUEST_UPDATE to change subscription range. */
  subscriptionFilter?: SubscriptionFilter;
  /**
   * §8 / §10.2.4: OBJECT_DELIVERY_TIMEOUT (0x02), in ms — MAY appear in REQUEST_UPDATE.
   * Changing it re-derives the effective delivery timeout the terminal-alias guard
   * must outlive; omitted leaves the current value unchanged.
   */
  objectDeliveryTimeout?: Varint;
  /** §8 / §10.2.3: SUBGROUP_DELIVERY_TIMEOUT (0x06), in ms — MAY appear in REQUEST_UPDATE (draft 18 and later). */
  subgroupDeliveryTimeout?: Varint;
  /**
   * draft-18 §10.9.2 / §10.2.14: a new Track Namespace Prefix. Valid ONLY when
   * `existingRequestId` is an outbound SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS;
   * sets the TRACK_NAMESPACE_PREFIX (0x34) parameter and, on REQUEST_OK, replaces
   * the stored prefix. Supplying it for a normal subscription update throws (it is
   * a draft-18-only concept; there is no such update in draft-14/16).
   */
  trackNamespacePrefix?: Uint8Array[];
  /**
   * draft-22 §3.4: FILL_PARAMETERS. The publisher opens another fill fetch stream
   * whose FETCH_HEADER carries this REQUEST_UPDATE's Request ID. Draft 22 only.
   */
  fill?: FillOptions;
}

/**
 * Options for creating a fetch.
 */
export interface FetchOptions extends AuthorizationOptions {
  // Fetch Locations are vi64 (full uint64) on draft-18, so `bigint`. The
  // draft-14/16 FETCH encoder still range-checks them against the QUIC-varint
  // range on encode (a value above 2^62-1 throws there).
  startGroup: bigint;
  startObject: bigint;
  endGroup?: bigint;
  endObject?: bigint;
  /**
   * Requested Group Order (§9.2.2.4 / §10.2). Sets the GROUP_ORDER (0x22)
   * parameter (Ascending = 0x1, Descending = 0x2). When omitted, the parameter
   * is not sent and the response is decoded as Ascending per spec.
   */
  groupOrder?: GroupOrder;
}

/**
 * Options for creating a Joining Fetch (§9.16.2 / draft-18 §10.12.2).
 *
 * A Joining Fetch carries no namespace, name, or range — the publisher derives
 * all three from the referenced subscription, computing a range contiguous
 * with (and never overlapping) the subscription's delivery.
 */
export interface JoiningFetchOptions extends AuthorizationOptions {
  /** d14 §9.16 / d16 §9.2.2.3 / d18 §10.2.7: 0-255, lower is higher priority. Omitted defaults to 128. */
  subscriberPriority?: Varint;
  /** 'relative' = Fetch Type 0x2, 'absolute' = 0x3. */
  joiningFetchType: 'relative' | 'absolute';
  /** Request ID of OUR outbound SUBSCRIBE to join (NOT a track alias). */
  joiningRequestId: bigint;
  /**
   * Relative: how many groups before the largest group to start from
   * (0 = head of the current group). Absolute: the start group itself.
   * vi64 (full uint64) on draft-18; QUIC-varint-capped on 14/16 (the encoder
   * throws above that range).
   */
  joiningStart: bigint;
  /** Requested Group Order — GROUP_ORDER (0x22) parameter, as for {@link FetchOptions}. */
  groupOrder?: GroupOrder;
}

/**
 * Options for accepting an incoming FETCH (FETCH_OK metadata, §10.13). Locations
 * are vi64 (full uint64) on draft-18, so `bigint`.
 */
export interface FetchAcceptOptions {
  /**
   * 1 if the End Location is the final Object in the Track, else 0. Draft 23
   * has no such field: send an End of Track marker on the data stream instead
   * (`sendFetchEndMarker`, §11.4.2.2).
   */
  endOfTrack?: number;
  /** End of the range covered by the FETCH response. Draft 23 has no such field. */
  endLocation?: { group: bigint; object: bigint };
  /**
   * draft-23 §3.2: the track's Largest Object, inclusive. Sent as LARGEST_OBJECT
   * when it falls inside the requested range, where the response then ends;
   * draft 23 requires it there. Must not precede the FETCH start. Ignored before
   * draft 23.
   */
  largestObject?: { group: bigint; object: bigint };
  /** Response parameters. */
  parameters?: Parameters;
  /** draft-18 Track Properties (§2.5) on the FETCH_OK; non-empty on draft-14/16 throws. */
  trackProperties?: TrackProperties;
}

/**
 * Options for accepting an incoming TRACK_STATUS (TRACK_STATUS_OK, §10.14).
 * `parameters` are the REQUEST_OK message parameters (as for SUBSCRIBE_OK).
 * `trackProperties` are the draft-18 Track Properties (§2.5) — draft-14/16 have
 * no such field, so supplying non-empty Track Properties there throws.
 */
export interface TrackStatusAcceptOptions {
  parameters?: Parameters;
  trackProperties?: TrackProperties;
}

/** Local state for an outgoing SUBSCRIBE_TRACKS request (draft-18 §10.19). */
export interface TrackSubscriptionState {
  /** Mutable: a §10.9.2 prefix update replaces it on REQUEST_OK. */
  trackNamespacePrefix: Uint8Array[];
  state: 'pending' | 'active' | 'terminated';
  /** draft-22 Forward State for future matching subscriptions. */
  forward: ForwardStateValue;
  /** Tracks the publisher reported it cannot serve, via PUBLISH_BLOCKED. */
  readonly blockedTracks: Array<{ trackNamespaceSuffix: Uint8Array[]; trackName: Uint8Array }>;
}

/**
 * Phase machine for a locally-cancelled request's crossed peer messages. `kind`
 * fixes which messages are legal; `phase` tracks §5.1/§5.2's "exactly one OK-or-
 * error response" plus the terminal:
 *
 *   PENDING (no OK yet): SUBSCRIBE_OK/FETCH_OK → ESTABLISHED (kept); REQUEST_ERROR
 *     → terminal (reclaim); PUBLISH_DONE → terminal (reclaim, subscribe only).
 *   ESTABLISHED (OK already seen — whether before OR at cancellation, or via a
 *     crossed OK): PUBLISH_DONE → terminal (reclaim, subscribe only). A SECOND
 *     OK, or a REQUEST_ERROR after the OK, violates §5.1/§5.2 → §9.1 close.
 *
 * A subscription cancelled while already ESTABLISHED starts in `established`, so a
 * crossed (duplicate) SUBSCRIBE_OK for it is correctly rejected. See {@link
 * Session}'s `recentlyCancelled`.
 */
interface CrossedShadow {
  readonly kind: 'subscribe' | 'fetch';
  phase: 'pending' | 'established';
}

/**
 * Result of subscribe/fetch operations.
 */
export interface RequestResult {
  requestId: bigint;
  actions: SessionOutboundAction[];
}

/**
 * The last Location a FETCH requested, inclusive. A FETCH's End Object is
 * carried as End Object + 1, and 0 selects the whole End Group. `undefined`
 * when the request has no range (a Joining FETCH).
 */
function requestedFetchEnd(fetch: FetchStateMachine): { group: bigint; object: bigint } | undefined {
  if (fetch.endGroup === undefined) return undefined;
  const end = fetch.endObject ?? 0n;
  return { group: fetch.endGroup, object: end === 0n ? MAX_VI64 : end - 1n };
}


/**
 * MOQT Session state machine.
 *
 * Manages the full lifecycle of a MOQT session from setup to close.
 */
export class Session {
  private readonly setupGate: SetupGate;
  /**
   * Per-draft behavior bundle. Today only its {@link ProtocolProfile.requestPolicy}
   * is consumed; the {@link ProtocolProfile.capabilities} flags are installed for
   * the upcoming branch-cleanup slice (they let the session key off named
   * capabilities instead of raw `_draftVersion` comparisons).
   */
  private readonly _profile: ProtocolProfile;
  private readonly requestIdAllocator: RequestIdAllocator;
  private readonly trackAliases = new TrackAliasManager();

  private readonly requests = new RequestCounters();
  private readonly sent = new SendCounters();
  private fetchObjectsSent = 0;
  private fetchPayloadBytesSent = 0;
  private readonly received = new ReceiveCounters();
  private readonly endedSubscriptions: SubscriptionReceiveStats[] = [];
  private readonly endedPublications: { sub: SubscriptionStateMachine; endedBy: SubscriptionEndedBy; refusal: Pick<PublicationSendStats, 'errorCode' | 'errorReason'> | undefined }[] = [];
  private readonly retainedSubscriptions = new WeakSet<SubscriptionStateMachine>();

  /** @internal Detached on-demand values for the binding's experimental snapshot. */
  getReceiveStats(): Omit<SessionReceiveStats, 'close'> {
    return {
      requests: this.requests.snapshot(),
      totals: this.received.snapshot(),
      subscriptions: this._state === SessionState.CLOSED ? [] :
        [...this.subscriptions.values(), ...this.incomingSubscriptions.values(), ...this.outgoingPublishes.values()]
          .filter(sub => this.isReceiveSubscription(sub)).map(sub => this.subscriptionReceiveStats(sub, null)),
      endedSubscriptions: structuredClone(this.endedSubscriptions),
    };
  }

  /** @internal Detached send values; no folding, and no eviction on read. */
  getSendStats(): Pick<SessionStats, 'sendTotals' | 'publications' | 'endedPublications'> {
    const datagrams = isRequestStreamDraft(this._draftVersion);
    return { sendTotals: { ...this.sent.snapshot(datagrams), ...(datagrams ? { fetchObjectsSent: this.fetchObjectsSent, fetchPayloadBytesSent: this.fetchPayloadBytesSent } : {}) },
      publications: this._state === SessionState.CLOSED ? [] :
        [...this.incomingSubscriptions.values(), ...this.outgoingPublishes.values()]
          .filter(sub => !sub.isTerminated && (this.outgoingPublishes.get(sub.requestId) === sub
            || (!sub.isPublishInitiated && !sub.isPending)))
          .map(sub => this.publicationSendStats(sub, null)),
      endedPublications: this.endedPublications.map(({ sub, endedBy, refusal }) => ({ ...this.publicationSendStats(sub, endedBy), ...refusal })),
    };
  }

  /** @internal Resolve a served subscription without reviving an ended publication. */
  publicationSendOwner(requestId: bigint): SubscriptionStateMachine | undefined {
    const incoming = this.getIncomingSubscription(requestId);
    return (incoming?.isPublishInitiated ? undefined : incoming) ?? this.getOutgoingPublish(requestId)
      ?? this.endedPublications.find(entry => entry.sub.requestId === requestId)?.sub;
  }

  /** @internal Object refusal, including a retained publication after termination. */
  recordObjectRefused(owner: SubscriptionStateMachine | bigint | undefined, reason: keyof SendCounters['objectsRefusedByReason']): void {
    const sub = typeof owner === 'bigint' ? this.publicationSendOwner(owner) : owner;
    sub?.sent.refuse(reason);
    this.sent.refuse(reason);
  }

  /** @internal Fulfilled FETCH/fill Object writes belong only to the session. */
  recordFetchObjectSent(bytes: number): void {
    this.fetchObjectsSent++;
    this.fetchPayloadBytesSent += bytes;
  }

  /** @internal Count fulfilled writes against the captured owner, even if it has since ended. */
  recordObjectSent(owner: SubscriptionStateMachine, bytes: number, atMs: number, datagram = false): void {
    owner.sent.object(bytes, atMs);
    this.sent.object(bytes, atMs);
    if (datagram) { owner.sent.datagramsSent++; this.sent.datagramsSent++; }
  }

  /** @internal Successful subgroup header or FIN, independent of PUBLISH_DONE streamCount. */
  recordSubgroupSent(owner: SubscriptionStateMachine, closed: boolean): void {
    const key = closed ? 'subgroupStreamsClosed' : 'subgroupStreamsOpened';
    owner.sent[key]++;
    this.sent[key]++;
  }

  /** @internal Proven subgroup reset against its captured publication owner. */
  recordSubgroupResetSent(owner: SubscriptionStateMachine, code: number): void {
    owner.sent.reset(code);
    this.sent.reset(code);
  }

  /** @internal A peer update crossed our terminal response and is discarded by the binding. */
  recordDiscardedRequestUpdate(requestId: bigint, existingRequestId: bigint): void {
    this.requests.message({ type: 'REQUEST_UPDATE', requestId, existingRequestId, parameters: new Map() }, 'received', this._draftVersion);
    this.requests.end('received', requestId);
  }

  private subscriptionReceiveStats(sub: SubscriptionStateMachine, endedBy: SubscriptionEndedBy | null): SubscriptionReceiveStats {
    return { ...sub.receiveStats, requestId: sub.requestId, trackAlias: sub.trackAlias,
      trackNamespace: sub.trackNamespace?.map(segment => Array.from(segment)), trackName: sub.trackName && Array.from(sub.trackName),
      endedBy, errorCode: sub.errorCode, terminationCode: sub.terminationCode, errorReason: sub.errorReason };
  }

  private publicationSendStats(sub: SubscriptionStateMachine, endedBy: SubscriptionEndedBy | null): PublicationSendStats {
    return { ...sub.sent.snapshot(isRequestStreamDraft(this._draftVersion)), requestId: sub.requestId, trackAlias: sub.trackAlias,
      trackNamespace: sub.trackNamespace?.map(segment => Array.from(segment)), trackName: sub.trackName && Array.from(sub.trackName),
      ...(endedBy === null ? { state: sub.state, forwardState: sub.forwardState,
        ...(sub.currentPriority !== undefined && !(sub.isPublishInitiated && sub.isPending && !isDraft22(this._draftVersion))
          ? { subscriberPriority: sub.currentPriority } : {}) } : {}),
      initiatedBy: sub.isPublishInitiated ? 'publish' : 'subscribe', endedBy,
      errorCode: sub.errorCode, terminationCode: sub.terminationCode, errorReason: sub.errorReason };
  }

  private retainSubscription(sub: SubscriptionStateMachine, endedBy: SubscriptionEndedBy, refusal?: Pick<PublicationSendStats, 'errorCode' | 'errorReason'>): void {
    if (this.retainedSubscriptions.has(sub)) return;
    endedBy = sub.terminationCause === 'publisher-unsubscribed' ? 'unsubscribed' : sub.terminationCause ?? endedBy;
    this.retainedSubscriptions.add(sub);
    if (!this.isReceiveSubscription(sub)) {
      this.endedPublications.push({ sub, endedBy, refusal });
      if (this.endedPublications.length > 32) this.endedPublications.shift();
      return;
    }
    sub.endReceiveStats();
    this.endedSubscriptions.push(this.subscriptionReceiveStats(sub, endedBy));
    // Recent churn remains inspectable without retaining an unbounded session history.
    if (this.endedSubscriptions.length > 32) this.endedSubscriptions.shift();
  }

  private removeSubscription(map: Map<bigint, SubscriptionStateMachine>, id: bigint, endedBy: SubscriptionEndedBy, refusal?: Pick<PublicationSendStats, 'errorCode' | 'errorReason'>): void {
    const sub = map.get(id);
    if (sub) this.retainSubscription(sub, endedBy, refusal);
    map.delete(id);
  }

  private isReceiveSubscription(sub: SubscriptionStateMachine): boolean {
    return this.subscriptions.get(sub.requestId) === sub
      || (sub.isPublishInitiated && this.incomingSubscriptions.get(sub.requestId) === sub);
  }

  private retainClosedSubscriptions(): void {
    for (const map of [this.subscriptions, this.incomingSubscriptions, this.outgoingPublishes]) {
      for (const sub of map.values()) this.retainSubscription(sub, 'session-closed');
    }
  }

  /** @internal Binding cache invalidation; tokens change only for the affected alias. */
  get receiveOwnerGeneration(): number { return this.trackAliases.generation; }
  /** @internal Opaque token; no mutable ownership state is exposed. */
  receiveOwnerToken(alias: bigint): number | undefined { return this.trackAliases.ownerToken(alias); }
  /** @internal Count every decoded object once, including standalone/joining FETCH and fill objects. */
  recordObjectReceived(bytes: number, atMs: number): void {
    if (this._state !== SessionState.CLOSED) this.received.object(bytes, atMs);
  }
  /** @internal FETCH and fill objects contribute only to session totals. */
  recordFetchedObjectReceived(bytes: number, atMs: number): void {
    if (this._state !== SessionState.CLOSED) this.received.object(bytes, atMs);
  }
  /** @internal One peer-reset subgroup stream per session and each current owner. */
  recordSubgroupReset(owners: readonly SubscriptionStateMachine[], code: number): void {
    if (this._state === SessionState.CLOSED) return;
    this.received.reset(code);
    for (const owner of owners) {
      if (this.ownsReceiveCounters(owner)) owner.recordSubgroupReset(code);
    }
  }
  private ownsReceiveCounters(owner: SubscriptionStateMachine): boolean {
    return !owner.isTerminated && (this.subscriptions.get(owner.requestId) === owner
      || this.incomingSubscriptions.get(owner.requestId) === owner);
  }

  /** Outgoing subscriptions (as subscriber). */
  private readonly subscriptions = new Map<bigint, SubscriptionStateMachine>();
  /** Track info for subscriptions (for alias registration). */
  private readonly subscriptionTracks = new Map<bigint, { namespace: Uint8Array[]; name: Uint8Array }>();

  /**
   * PUBLISH-initiated (incoming) request ID → LOCAL outbound SUBSCRIBE request ID
   * whose cancellation is STAGED (§5.1). A pending local SUBSCRIBE colliding with
   * an inbound PUBLISH for the same track is NOT cancelled at receipt: the draft
   * requires termination only before PUBLISH_OK, and only if the PUBLISH is
   * actually accepted. Cancellation runs in {@link acceptSubscribe}; a rejected /
   * malformed / torn-down PUBLISH clears the entry and leaves the SUBSCRIBE alive.
   */
  private readonly pendingCollisions = new Map<bigint, bigint>();

  /**
   * SHADOWS of locally-cancelled requests (UNSUBSCRIBE / §5.1 supersession /
   * FETCH_CANCEL), keyed by request ID → a small PHASE machine for the crossed
   * peer messages that may still be in flight. §9.1 would close on any control
   * message for an unknown request; a peer response the cancellation crossed is the
   * one legitimate exception, so each shadow tracks how far through the valid crossed
   * SEQUENCE it is:
   *
   *   subscribe: [ SUBSCRIBE_OK? ] → [ PUBLISH_DONE | REQUEST_ERROR ]  (terminal)
   *   fetch:     one-shot — the FIRST crossed FETCH_OK OR REQUEST_ERROR reclaims it
   *              (§5.2: after FETCH_OK the terminal is the data-stream FIN, not a
   *              control message, so no later control response is legal)
   *
   * A subscribe's non-terminal SUBSCRIBE_OK is tolerated and KEEPS the shadow (a
   * PUBLISH_DONE may still follow); the phase guards §5.1/§5.2 (see
   * {@link CrossedShadow}). A wrong kind, a duplicate OK, an error-after-OK, a second
   * terminal, or a request WE never cancelled → §9.1 close.
   *
   * RECLAMATION is deterministic and TIMER-FREE. A shadow is dropped when (a) its
   * terminal arrives, or (b) draft-18 tears the request stream down
   * (`handleOutboundRequestClosed`) — draft-18 responses ride the request's OWN bidi
   * stream, so draft-18 never accumulates.
   *
   * The record is LOSSLESS and NEVER count-evicted: draft-14/16 responses share ONE
   * control stream with NO cross-request ordering guarantee (the peer MAY process
   * requests asynchronously, and reverse-direction ordering is independent of request
   * processing), so a crossing can be arbitrarily delayed — silently forgetting a
   * shadow would turn a legal crossing into a spurious §9.1 close, and there is no
   * safe signal (ordering / wall-clock timer) to reclaim on. There is also NO lossy
   * fallback (a scalar frontier cannot prove a retired id was CANCELLED vs normally
   * COMPLETED, so it wrongly tolerated duplicate responses). Absence of a shadow
   * therefore ⇒ §9.1 close. The only cost is memory for draft-14/16 cancellations
   * whose crossing never arrives (a small `{kind, phase}` record each); draft-18 —
   * the current draft — reclaims every shadow on its request-stream close.
   */
  private readonly recentlyCancelled = new Map<bigint, CrossedShadow>();

  /** Outgoing fetches (as fetcher). */
  private readonly fetches = new Map<bigint, FetchStateMachine>();

  /**
   * Outgoing PUBLISH requests (as publisher, draft-18 §10.10). We initiate a
   * PUBLISH on its own bidi request stream, advertise a Track Alias, and the peer
   * replies REQUEST_OK (PUBLISH_OK shorthand) / REQUEST_ERROR. Distinct from
   * {@link incomingSubscriptions} (peer-initiated SUBSCRIBE we serve) so response
   * correlation never crosses the two roles.
   */
  private readonly outgoingPublishes = new Map<bigint, SubscriptionStateMachine>();

  /** Incoming subscriptions (as publisher). */
  private readonly incomingSubscriptions = new Map<bigint, SubscriptionStateMachine>();

  /** Incoming fetches (as publisher). */
  private readonly incomingFetches = new Map<bigint, FetchStateMachine>();

  /** Outgoing namespace subscriptions (as namespace subscriber). */
  private readonly namespaceSubscriptions = new Map<bigint, NamespaceStateMachine>();

  /**
   * Outgoing SUBSCRIBE_TRACKS requests (draft-18 §10.19), keyed by Request ID.
   * `pending` → `active` on REQUEST_OK, `terminated` on REQUEST_ERROR / stream
   * close. `blockedTracks` accumulates PUBLISH_BLOCKED received on the response
   * stream. (PUBLISH for matched tracks arrives on its own inbound bidi stream,
   * handled by the inbound-request path.)
   */
  private readonly trackSubscriptions = new Map<bigint, TrackSubscriptionState>();

  /**
   * Pending REQUEST_UPDATEs: maps update requestId → pending update info.
   * `forward` applies to a subscription update; `namespacePrefix` + `prefixTarget`
   * apply a draft-18 §10.9.2 prefix change to an outbound SUBSCRIBE_NAMESPACE
   * (`'namespace'`) or SUBSCRIBE_TRACKS (`'tracks'`) on REQUEST_OK.
   */
  private readonly pendingUpdates = new Map<bigint, {
    existingRequestId: bigint;
    forward?: ForwardStateValue;
    namespacePrefix?: Uint8Array[];
    prefixTarget?: 'namespace' | 'tracks';
    // §8: STAGED delivery timeouts (ms). Applied to the subscription on REQUEST_OK,
    // NOT at send time — a REQUEST_ERROR / rollback must not commit them. `undefined`
    // means the update did not carry that parameter (leave the current value).
    objectDeliveryTimeoutMs?: number;
    subgroupDeliveryTimeoutMs?: number;
    subscriptionFilter?: Uint8Array;
    subscriberPriority?: Varint;
  }>();

  /**
   * Pending outgoing TRACK_STATUS requests (as subscriber).
   * Maps requestId → track info. No subscription state created.
   * @see draft-ietf-moq-transport-16 §9.19
   */
  private readonly pendingTrackStatuses = new Map<bigint, { namespace: Uint8Array[]; name: Uint8Array }>();

  /**
   * PUBLISH_NAMESPACE lifecycle tracking.
   * 'pending': awaiting REQUEST_OK/PUBLISH_NAMESPACE_OK
   * 'active': accepted, can send PUBLISH_NAMESPACE_DONE
   * @see draft-ietf-moq-transport-16 §9.20, §9.22
   */
  private readonly publishedNamespaces = new Map<bigint, {
    namespace: Uint8Array[];
    state: 'pending' | 'active';
  }>();

  /**
   * Incoming TRACK_STATUS requests (as publisher).
   * Maps requestId → track info. No subscription state created.
   * @see draft-ietf-moq-transport-16 §9.19
   */
  private readonly incomingTrackStatuses = new Map<bigint, { namespace: Uint8Array[]; name: Uint8Array }>();

  /**
   * Incoming PUBLISH_NAMESPACE requests we accepted (draft-18, as the receiver).
   * Maps requestId → announced namespace. Each rides its own bidi request stream;
   * a FIN/reset of that stream withdraws the namespace (§3.3.2), handled via
   * {@link handleInboundPublishNamespaceClosed}. Populated only for draft-18,
   * where PUBLISH_NAMESPACE is a request stream rather than a control message.
   */
  private readonly incomingPublishNamespaces = new Map<bigint, { namespace: Uint8Array[] }>();

  /**
   * Incoming SUBSCRIBE_NAMESPACE requests we are serving as the publisher
   * (draft-18, §10.18). Each rides its own continuing bidi request stream; we
   * answer NAMESPACE / NAMESPACE_DONE on it until the subscriber cancels
   * (FIN/reset), handled via {@link handleInboundSubscribeNamespaceClosed}.
   * Kept separate from {@link namespaceSubscriptions} (our OUTBOUND, subscriber
   * side) so prefix-match scans never confuse the two roles.
   */
  private readonly incomingNamespaceSubscriptions = new Map<bigint, NamespaceStateMachine>();

  /**
   * Incoming SUBSCRIBE_TRACKS requests we are serving as the publisher
   * (draft-18 §10.19). Each rides its own continuing bidi request stream on which
   * we may send PUBLISH (new streams) and PUBLISH_BLOCKED until the subscriber
   * cancels (FIN/reset). Kept separate from {@link trackSubscriptions} (our
   * OUTBOUND, subscriber side) AND from {@link incomingNamespaceSubscriptions}
   * (SUBSCRIBE_NAMESPACE) so prefix-overlap checks never cross request types.
   */
  private readonly incomingTrackSubscriptions = new Map<bigint, {
    trackNamespacePrefix: Uint8Array[];
    state: 'pending' | 'active';
    forward: ForwardStateValue;
    parameters: Parameters;
  }>();

  /**
   * Auth token alias cache for tokens the peer registers with us.
   * Created after setup when we know our MAX_AUTH_TOKEN_CACHE_SIZE.
   * @see draft-ietf-moq-transport-16 §9.3.1.4
   */
  private authCache: AuthTokenCache | null = null;

  /**
   * Our own MAX_AUTH_TOKEN_CACHE_SIZE (set during setup).
   * Used to create the authCache.
   */
  private _ownMaxAuthTokenCacheSize: number = 0;

  /**
   * The peer's MAX_AUTH_TOKEN_CACHE_SIZE (from their setup message).
   * Limits how many token aliases we can register with them.
   * @see draft-ietf-moq-transport-16 §9.3.1.4
   */
  // draft-18 §10.3.1.3: vi64 (full uint64), so a raw `bigint`.
  private _peerMaxAuthTokenCacheSize: bigint = 0n;

  private _state: SessionStateValue = SessionState.IDLE;
  private _newSessionUri: string | undefined;
  private _peerMaxRequestId: Varint = varint(0n);
  private _ownMaxRequestUpdates = 0n;
  private _peerMaxRequestUpdates = 0n;
  /** draft-22 fills still expected: fill Request ID → subscription Request ID. */
  private readonly fillRequests = new Map<bigint, {
    subscriptionId: bigint;
    subscription: SubscriptionStateMachine;
    filter: SubscriptionFilter | undefined;
    groupOrder?: GroupOrder;
    ready: boolean;
  }>();
  private _goawayReceived: boolean = false;

  constructor(
    private readonly _role: EndpointRoleValue,
    private readonly _draftVersion: DraftVersion = DEFAULT_DRAFT_VERSION,
    /**
     * Session-level policy. `webtransport: true` enables the §10.3.1.1/§10.3.1.2
     * rule that PATH/AUTHORITY MUST NOT appear in SETUP over WebTransport (the WT
     * adapter sets this); default `false` = native QUIC.
     */
    options: { webtransport?: boolean } = {},
  ) {
    this.setupGate = new SetupGate(_role, _draftVersion, options.webtransport ?? false);
    this._profile = getProtocolProfile(_draftVersion);
    this.requestIdAllocator = new RequestIdAllocator(_role, undefined, this._profile.requestPolicy);
  }

  // ─── Getters ──────────────────────────────────────────────────────────

  /** Current session state. */
  get state(): SessionStateValue {
    return this._state;
  }

  /** Endpoint role (CLIENT or SERVER). */
  get role(): EndpointRoleValue {
    return this._role;
  }

  /** New session URI from GOAWAY (for migration). */
  get newSessionUri(): string | undefined {
    return this._newSessionUri;
  }

  /** Draft version for this session. */
  get draftVersion(): DraftVersion {
    return this._draftVersion;
  }

  /** Peer's MAX_REQUEST_ID from setup. */
  get peerMaxRequestId(): Varint {
    return this._peerMaxRequestId;
  }

  /**
   * Peer's MAX_AUTH_TOKEN_CACHE_SIZE from setup.
   * Limits how many token alias bytes we can register with them.
   * @see draft-ietf-moq-transport-16 §9.3.1.4
   */
  get peerMaxAuthTokenCacheSize(): bigint {
    return this._peerMaxAuthTokenCacheSize;
  }

  /** draft-22 §9.1.7: the MAX_REQUEST_UPDATES we advertised (0 = no limit). */
  get ownMaxRequestUpdates(): bigint {
    return this._ownMaxRequestUpdates;
  }

  /** draft-22 §9.1.7: the peer's MAX_REQUEST_UPDATES (0 = no limit). */
  get peerMaxRequestUpdates(): bigint {
    return this._peerMaxRequestUpdates;
  }

  private registerFillRequest(requestId: bigint, sub: SubscriptionStateMachine, options: FillOptions, filter?: SubscriptionFilter): void {
    const groupOrder = options.groupOrder ?? sub.requestedGroupOrder;
    this.fillRequests.set(requestId, {
      subscriptionId: sub.requestId, subscription: sub, ready: false,
      filter: options.filter ?? filter,
      ...(groupOrder === undefined ? {} : { groupOrder }),
    });
    sub.fillRequested = true;
  }

  private settleFillRequest(requestId: bigint, parameters: Parameters): void {
    const fill = this.fillRequests.get(requestId);
    if (!fill) return;
    const filter = fill.filter ?? (fill.subscription.currentFilter === undefined
      ? undefined : decodeSubscriptionFilter(fill.subscription.currentFilter, 22));
    if (fill.subscription.forwardState !== ForwardState.ACTIVE
        || resolveFillWindow(filter, this.extractLargestObjectParam(parameters) ?? undefined) === null) {
      this.cancelFillRequest(requestId);
      return;
    }
    fill.ready = true;
  }

  /** The subscription a fill with this Request ID (a SUBSCRIBE's or a REQUEST_UPDATE's) belongs to, while one is expected. */
  fillSubscriptionFor(requestId: bigint): SubscriptionStateMachine | undefined {
    // A clean terminal response can overtake its fill data. The I/O owner
    // releases this context after consuming or explicitly cancelling the fill.
    return this.fillRequests.get(requestId)?.subscription;
  }

  /** Effective order for one fill, including its per-message override. */
  fillGroupOrderFor(requestId: bigint): GroupOrder | undefined {
    const fill = this.fillRequests.get(requestId);
    return fill === undefined ? undefined : fill.groupOrder ?? this.fillSubscriptionFor(requestId)?.groupOrder;
  }

  isFillResponsePending(requestId: bigint): boolean {
    return this.fillRequests.get(requestId)?.ready === false;
  }

  /** Accept the fill stream for `requestId`: it stops being expected. */
  takeFill(requestId: bigint): SubscriptionStateMachine | undefined {
    const sub = this.fillSubscriptionFor(requestId);
    this.cancelFillRequest(requestId);
    return sub;
  }

  /** Stop expecting the fill for `requestId`; true when one was expected. */
  cancelFillRequest(requestId: bigint): boolean {
    const fill = this.fillRequests.get(requestId);
    if (fill === undefined) return false;
    this.fillRequests.delete(requestId);
    fill.subscription.fillRequested = this.expectedFillsOf(fill.subscriptionId).length > 0;
    return true;
  }

  /** Request IDs of the fills still expected for subscription `subscriptionId`. */
  expectedFillsOf(subscriptionId: bigint): bigint[] {
    return [...this.fillRequests].filter(([, fill]) => fill.subscriptionId === subscriptionId).map(([id]) => id);
  }

  // ─── Setup Handshake ──────────────────────────────────────────────────

  /**
   * Initiate setup handshake (client only).
   * Creates and returns CLIENT_SETUP message.
   */
  initiateSetup(options: SetupOptions = {}): SessionOutboundAction[] {
    this.assertState(SessionState.IDLE, 'initiateSetup');

    if (isRequestStreamDraft(this._draftVersion)) {
      // draft-18: send the unified SETUP (no MAX_REQUEST_ID — QUIC stream limits).
      const setup = this.setupGate.createSetup18(options);
      if (isDraft22(this._draftVersion)) this._ownMaxRequestUpdates = options.maxRequestUpdates ?? 0n;
      if (options.maxAuthTokenCacheSize !== undefined) {
        this._ownMaxAuthTokenCacheSize = Number(options.maxAuthTokenCacheSize);
      }
      this._state = SessionState.SETUP_PENDING;
      return [this.sendControl(setup)];
    }

    const clientSetup = this.setupGate.createClientSetup(options);

    // Set our MAX_REQUEST_ID so validateIncoming() knows what we advertised
    if (options.maxRequestId && options.maxRequestId > 0n) {
      this.requestIdAllocator.setOurMaxRequestId(options.maxRequestId);
    }

    // Track our own MAX_AUTH_TOKEN_CACHE_SIZE for cache initialization
    if (options.maxAuthTokenCacheSize !== undefined) {
      this._ownMaxAuthTokenCacheSize = Number(options.maxAuthTokenCacheSize);
    }

    this._state = SessionState.SETUP_PENDING;

    return [this.sendControl(clientSetup)];
  }

  /**
   * Complete setup handshake (server only).
   * Creates and returns SERVER_SETUP message.
   */
  completeSetup(options: SetupOptions = {}): SessionOutboundAction[] {
    this.assertState(SessionState.SETUP_PENDING, 'completeSetup');

    if (this._role !== EndpointRole.SERVER) {
      throw new SessionError('Only server can call completeSetup', 'INVALID_STATE');
    }

    if (isRequestStreamDraft(this._draftVersion)) {
      const setup = this.setupGate.createSetup18(options);
      if (isDraft22(this._draftVersion)) this._ownMaxRequestUpdates = options.maxRequestUpdates ?? 0n;
      if (options.maxAuthTokenCacheSize !== undefined) {
        this._ownMaxAuthTokenCacheSize = Number(options.maxAuthTokenCacheSize);
      }
      this._state = SessionState.ESTABLISHED;
      return [this.sendControl(setup)];
    }

    const serverSetup = this.setupGate.createServerSetup(options);

    // Set our MAX_REQUEST_ID so validateIncoming() knows what we advertised
    if (options.maxRequestId && options.maxRequestId > 0n) {
      this.requestIdAllocator.setOurMaxRequestId(options.maxRequestId);
    }

    // Track our own MAX_AUTH_TOKEN_CACHE_SIZE for cache initialization
    if (options.maxAuthTokenCacheSize !== undefined) {
      this._ownMaxAuthTokenCacheSize = Number(options.maxAuthTokenCacheSize);
    }

    this._state = SessionState.ESTABLISHED;

    return [this.sendControl(serverSetup)];
  }

  // ─── Control Message Handling ─────────────────────────────────────────

  /**
   * Handle an incoming control message.
   * Returns actions to execute in response.
   */
  handleControlMessage(decoded: DecodedControlMessage, endpoint?: RequestEndpoint): SessionOutboundAction[] {
    // Draft-18 correlation seam: when this message arrived on a request stream,
    // the I/O/topology layer supplies the stream-derived Request ID (responses)
    // or update target (REQUEST_UPDATE). For draft-14/16 the Request ID is on
    // the wire and `endpoint` is omitted, so this is a passthrough that simply
    // re-types the decoded message as a fully-correlated ControlMessage.
    const msg = this.applyRequestEndpoint(decoded, endpoint);

    // Setup phase validation
    if (this._state === SessionState.IDLE || this._state === SessionState.SETUP_PENDING) {
      return this.handleSetupMessage(msg);
    }

    if (this._state === SessionState.CLOSED) {
      throw new SessionError('Session is closed', 'INVALID_STATE');
    }

    // §9.2: Validate message parameters for all messages that have them
    // (Setup parameters are handled separately in handleSetupMessage)
    const paramError = this.validateControlMessageParams(msg);
    if (paramError) {
      if (msg.type === 'SUBSCRIBE' || msg.type === 'FETCH' || msg.type === 'PUBLISH' || msg.type === 'TRACK_STATUS'
        || msg.type === 'PUBLISH_NAMESPACE' || msg.type === 'SUBSCRIBE_NAMESPACE' || msg.type === 'SUBSCRIBE_TRACKS'
        || msg.type === 'REQUEST_UPDATE') this.requests.message(msg, 'received', this._draftVersion);
      return this.closeWithError(paramError.error, paramError.reason);
    }

    const cancelledKind = msg.type === 'REQUEST_ERROR' ? this.recentlyCancelled.get(msg.requestId)?.kind : undefined;
    this.requests.message(msg, 'received', this._draftVersion,
      cancelledKind === 'subscribe' ? 'SUBSCRIBE' : cancelledKind === 'fetch' ? 'FETCH' : undefined);

    // Dispatch based on message type.
    // §9: Invalid peer behavior (e.g., duplicate SUBSCRIBE_OK, PUBLISH_DONE
    // in wrong state) causes state machine methods to throw. Convert these
    // into close_connection actions with PROTOCOL_VIOLATION rather than
    // letting them propagate as uncaught exceptions.
    try {
      switch (msg.type) {
        case 'GOAWAY':
          return this.handleGoaway(msg);
        case 'MAX_REQUEST_ID':
          return this.handleMaxRequestId(msg);
        case 'REQUESTS_BLOCKED':
          return this.handleRequestsBlocked(msg);
        case 'SUBSCRIBE_OK':
          return this.handleSubscribeOk(msg);
        case 'REQUEST_ERROR':
          return this.handleRequestError(msg);
        case 'FETCH_OK':
          return this.handleFetchOk(msg);
        case 'REQUEST_OK':
          return this.handleRequestOk(msg);
        case 'PUBLISH_OK':
          return this.handleInboundPublishOk(msg as PublishOk);
        case 'PUBLISH_DONE':
          return this.handlePublishDone(msg);
        case 'PUBLISH_STATE_NOTIFY':
          return this.handlePublishStateNotify(msg);
        case 'UNSUBSCRIBE':
          return this.handleUnsubscribe(msg);
        case 'SUBSCRIBE':
          return this.handleIncomingSubscribe(msg);
        case 'PUBLISH':
          return this.handleIncomingPublish(msg as Publish);
        case 'FETCH':
          return this.handleIncomingFetch(msg);
        case 'FETCH_CANCEL':
          return this.handleFetchCancel(msg);
        case 'REQUEST_UPDATE':
          return this.handleIncomingRequestUpdate(msg);
        case 'TRACK_STATUS':
          return this.handleIncomingTrackStatus(msg as TrackStatus);
        case 'PUBLISH_NAMESPACE':
          return this.handleIncomingPublishNamespace(msg as PublishNamespace);
        case 'SUBSCRIBE_NAMESPACE':
          // draft-18 only: inbound SUBSCRIBE_NAMESPACE is a publisher-side
          // continuing request stream (§10.18). For draft-14/16 it is not handled
          // as an inbound message — fall through to the unsupported-type path.
          if (isRequestStreamDraft(this._draftVersion)) {
            return this.handleIncomingSubscribeNamespace(msg as SubscribeNamespace);
          }
          if (this._draftVersion === 16) {
            return this.closeWithError(SessionErrorCode.PROTOCOL_VIOLATION,
              'SUBSCRIBE_NAMESPACE must begin its own bidirectional stream (3.3 / 6.1)');
          }
          return this.handleUnsupportedControlMessage(msg);
        case 'SUBSCRIBE_TRACKS':
          // draft-18 only: inbound SUBSCRIBE_TRACKS is a publisher-side continuing
          // request stream (§10.19). It has no draft-14/16 inbound form.
          if (isRequestStreamDraft(this._draftVersion)) {
            return this.handleIncomingSubscribeTracks(msg as SubscribeTracks);
          }
          return this.handleUnsupportedControlMessage(msg);
        case 'PUBLISH_NAMESPACE_DONE':
          return this.handlePublishNamespaceDone(msg as PublishNamespaceDone);
        case 'PUBLISH_NAMESPACE_CANCEL':
          return this.handlePublishNamespaceCancel(msg as PublishNamespaceCancel);
        case 'PUBLISH_NAMESPACE_OK':
          return this.handlePublishNamespaceOk(msg as PublishNamespaceOk);
        case 'PUBLISH_NAMESPACE_ERROR':
          return this.handlePublishNamespaceError(msg as PublishNamespaceError);
        case 'UNSUBSCRIBE_NAMESPACE':
          return this.handleIncomingUnsubscribeNamespace(msg as UnsubscribeNamespace);
        default:
          return this.handleUnsupportedControlMessage(msg);
      }
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  /**
   * Default handling for a control message type this session does not process.
   * Draft-14: PROTOCOL_VIOLATION (no generic REQUEST_ERROR on the wire). Draft-16+:
   * respond NOT_SUPPORTED (§3.1) when the message carries a Request ID, else ignore.
   */
  private handleUnsupportedControlMessage(msg: ControlMessage): SessionOutboundAction[] {
    if (this._draftVersion === 14) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `Unsupported message type ${msg.type}`,
      );
    }
    // §3.1: "Limited endpoints SHOULD respond to any unsupported messages with the
    // appropriate NOT_SUPPORTED error code, rather than ignoring them."
    if ('requestId' in msg && typeof (msg as { requestId: unknown }).requestId === 'bigint') {
      const reqId = (msg as { requestId: bigint }).requestId;
      return [this.sendControl({
        type: 'REQUEST_ERROR',
        requestId: reqId,
        errorCode: RequestErrorCode.NOT_SUPPORTED,
        retryInterval: varint(0n),
        errorReason: `Message type ${msg.type} is not supported`,
      })];
    }
    return [];
  }

  /**
   * Overlay stream-derived correlation onto a decoded control message.
   *
   * Draft-14/16 carry every Request ID on the wire, so the relevant field is
   * already present and this returns the message unchanged. Draft-18 omits the
   * Request ID from responses (correlated by request stream) and omits the
   * "Existing Request ID" from REQUEST_UPDATE (the stream identifies the
   * target); in those cases the topology layer recovers the value from stream
   * context and supplies it here — never a placeholder.
   */
  private applyRequestEndpoint(msg: DecodedControlMessage, endpoint?: RequestEndpoint): ControlMessage {
    // No stream-derived context (draft-14/16): the wire already carried every
    // Request ID, so the decoded message is already a full ControlMessage.
    if (endpoint === undefined) {
      return msg as ControlMessage;
    }
    // REQUEST_UPDATE: the wire Request ID is the update's own (new) ID; the
    // removed "Existing Request ID" target comes from stream context.
    if (msg.type === 'REQUEST_UPDATE') {
      const m = msg as RequestUpdate;
      if (endpoint.existingRequestId !== undefined && m.existingRequestId === undefined) {
        // Assign the raw bigint — endpoint IDs are stream-derived and may span
        // the full draft-18 uint64 range; re-branding through varint() would
        // throw for values above the QUIC range, defeating the widening.
        return { ...m, existingRequestId: endpoint.existingRequestId } as ControlMessage;
      }
      return msg as ControlMessage;
    }
    // Responses whose Request ID is absent on the wire (draft-18) correlate via
    // the endpoint. When the wire already carried a Request ID (draft-14/16),
    // it is left untouched.
    const withId = msg as { requestId?: bigint };
    if (withId.requestId === undefined) {
      // Raw bigint — see note above; the endpoint seam carries full uint64.
      return { ...msg, requestId: endpoint.requestId } as ControlMessage;
    }
    return msg as ControlMessage;
  }

  private handleSetupMessage(msg: ControlMessage): SessionOutboundAction[] {
    try {
      this.setupGate.validateMessage(msg);

      if (msg.type === 'CLIENT_SETUP') {
        const result = this.setupGate.handleClientSetup(msg as ClientSetup);
        this._peerMaxRequestId = result.peerMaxRequestId;
        // Only update allocator if MAX_REQUEST_ID was actually provided (> 0)
        if (result.peerMaxRequestId > 0n) {
          this.requestIdAllocator.updatePeerMaxRequestId(result.peerMaxRequestId);
        }
        // §9.3.1.4: Store peer's cache size for our outbound alias registration
        if (result.peerMaxAuthTokenCacheSize !== undefined) {
          this._peerMaxAuthTokenCacheSize = result.peerMaxAuthTokenCacheSize;
        }
        // Initialize auth cache with OUR limit (server processes client tokens)
        this.initAuthCache();
        // Process client's auth tokens through our cache
        if (result.authTokens) {
          this.processSetupAuthTokens(result.authTokens, true);
        }
        this._state = SessionState.SETUP_PENDING;
      } else if (msg.type === 'SERVER_SETUP') {
        const result = this.setupGate.handleServerSetup(msg as ServerSetup);
        this._peerMaxRequestId = result.peerMaxRequestId;
        // Only update allocator if MAX_REQUEST_ID was actually provided (> 0)
        if (result.peerMaxRequestId > 0n) {
          this.requestIdAllocator.updatePeerMaxRequestId(result.peerMaxRequestId);
        }
        // §9.3.1.4: Store peer's cache size for our outbound alias registration
        if (result.peerMaxAuthTokenCacheSize !== undefined) {
          this._peerMaxAuthTokenCacheSize = result.peerMaxAuthTokenCacheSize;
        }
        // Initialize auth cache with OUR limit (client processes server tokens)
        this.initAuthCache();
        // Process server's auth tokens through our cache
        if (result.authTokens) {
          this.processSetupAuthTokens(result.authTokens, false);
        }
        this._state = SessionState.ESTABLISHED;
      } else if (msg.type === 'SETUP') {
        // draft-18 unified SETUP (role-neutral wire; this side interprets it).
        const result = this.setupGate.handleSetup18(msg as Setup);
        this._peerMaxRequestId = result.peerMaxRequestId; // 0 — draft-18 has no credit
        this._peerMaxRequestUpdates = result.peerMaxRequestUpdates ?? 0n;
        // No MAX_REQUEST_ID in draft-18: do NOT update the request-id allocator credit.
        if (result.peerMaxAuthTokenCacheSize !== undefined) {
          this._peerMaxAuthTokenCacheSize = result.peerMaxAuthTokenCacheSize;
        }
        this.initAuthCache();
        if (result.authTokens) {
          // §10.3.1.4: ANY endpoint receiving a SETUP REGISTER that exceeds its
          // MAX_AUTH_TOKEN_CACHE_SIZE MUST treat it as USE_VALUE (downgrade) rather
          // than failing with AUTH_TOKEN_CACHE_OVERFLOW — both client and server,
          // not only the server processing a CLIENT_SETUP.
          this.processSetupAuthTokens(result.authTokens, true);
        }
        this._state = this.setupGate.sessionState;
      }

      return [];
    } catch (e) {
      // Convert setup/request-id errors to close_connection actions
      if (e instanceof SetupError) {
        // Map SetupError codes to session error codes
        const errorCode = this.mapSetupErrorCode(e.code);
        return this.closeWithError(errorCode, e.message);
      }
      if (e instanceof RequestIdError) {
        // Map RequestIdError codes to session error codes
        const errorCode = e.code === 'PROTOCOL_VIOLATION'
          ? SessionErrorCode.PROTOCOL_VIOLATION
          : SessionErrorCode.INVALID_REQUEST_ID;
        return this.closeWithError(errorCode, e.message);
      }
      if (e instanceof AuthCacheError) {
        return this.closeWithError(e.sessionErrorCode, e.message);
      }
      // Re-throw unexpected errors
      throw e;
    }
  }

  /**
   * Map SetupError codes to session error codes.
   */
  private mapSetupErrorCode(code: SetupError['code']): Varint {
    switch (code) {
      case 'INVALID_PATH':
        return SessionErrorCode.INVALID_PATH;
      case 'MALFORMED_PATH':
        return SessionErrorCode.MALFORMED_PATH;
      case 'INVALID_AUTHORITY':
        return SessionErrorCode.INVALID_AUTHORITY;
      case 'MALFORMED_AUTHORITY':
        return SessionErrorCode.MALFORMED_AUTHORITY;
      case 'KEY_VALUE_FORMATTING_ERROR':
        return SessionErrorCode.KEY_VALUE_FORMATTING_ERROR;
      case 'VERSION_NEGOTIATION_FAILED':
        return SessionErrorCode.VERSION_NEGOTIATION_FAILED;
      case 'PROTOCOL_VIOLATION':
      default:
        return SessionErrorCode.PROTOCOL_VIOLATION;
    }
  }

  // ─── Auth Token Processing ─────────────────────────────────────────────

  /**
   * Initialize the auth token cache with our own MAX_AUTH_TOKEN_CACHE_SIZE.
   * @see draft-ietf-moq-transport-16 §9.3.1.4
   */
  private initAuthCache(): void {
    this.authCache = new AuthTokenCache(this._ownMaxAuthTokenCacheSize);
  }

  /**
   * Process AUTHORIZATION_TOKEN parameters from a setup message through the cache.
   *
   * @param tokens Parsed tokens from the setup message
   * @param isClientSetup Whether these tokens came from CLIENT_SETUP
   * @throws {AuthCacheError} for cache overflow (non-setup), duplicate aliases, unknown aliases
   * @see draft-ietf-moq-transport-16 §9.2.2.1, §9.3.1.5
   */
  private processSetupAuthTokens(tokens: AuthorizationToken[], isClientSetup: boolean): void {
    if (!this.authCache) return;

    for (const token of tokens) {
      this.processOneToken(token, isClientSetup);
    }
  }

  /**
   * Process a single auth token through the cache.
   * Returns the resolved (tokenType, tokenValue) if applicable.
   *
   * @param token Parsed token structure
   * @param isClientSetup Whether this is during CLIENT_SETUP processing
   * @returns Resolved token, or undefined for DELETE
   * @throws {AuthCacheError} for cache errors
   * @see draft-ietf-moq-transport-16 §9.2.2.1
   */
  private processOneToken(token: AuthorizationToken, isClientSetup: boolean): ResolvedToken | undefined {
    if (!this.authCache) return undefined;

    switch (token.aliasType) {
      case AliasType.DELETE as bigint: {
        const t = token as import('../control/auth-token.js').DeleteToken;
        this.authCache.delete(t.tokenAlias);
        return undefined;
      }
      case AliasType.REGISTER as bigint: {
        const t = token as import('../control/auth-token.js').RegisterToken;
        const result = this.authCache.register(t.tokenAlias, t.tokenType, t.tokenValue, isClientSetup);
        if (result === null) {
          // §9.3.1.5: CLIENT_SETUP REGISTER that exceeds cache → treat as USE_VALUE
          return { tokenType: t.tokenType, tokenValue: t.tokenValue };
        }
        return result;
      }
      case AliasType.USE_ALIAS as bigint: {
        const t = token as import('../control/auth-token.js').UseAliasToken;
        return this.authCache.resolve(t.tokenAlias);
      }
      case AliasType.USE_VALUE as bigint: {
        const t = token as import('../control/auth-token.js').UseValueToken;
        return { tokenType: t.tokenType, tokenValue: t.tokenValue };
      }
      default:
        return undefined;
    }
  }

  /**
   * Process AUTHORIZATION_TOKEN message parameters for a non-setup control message.
   *
   * Parses raw token bytes, resolves through cache, validates per-message uniqueness.
   *
   * §9.2.2.1: "The AUTHORIZATION TOKEN parameter MAY be repeated within a message
   * as long as the combination of Token Type and Token Value are unique after
   * resolving any aliases."
   *
   * @returns Error info if validation fails, undefined if OK
   * @see draft-ietf-moq-transport-16 §9.2.2.1
   */
  private processMessageAuthTokens(
    values: ParameterValue[],
  ): { error: Varint; reason: string } | undefined {
    if (!this.authCache) return undefined;

    const resolved: ResolvedToken[] = [];

    // draft-18 Token internals (Alias Type / Token Alias / Token Type) are vi64
    // (full uint64); draft-14/16 use QUIC varint. Pick the wire parser by version.
    const parseToken = isRequestStreamDraft(this._draftVersion) ? parseAuthorizationToken18 : parseAuthorizationToken;

    for (const rawValue of values) {
      if (!(rawValue instanceof Uint8Array)) continue;

      // Parse token structure
      let token: AuthorizationToken;
      try {
        token = parseToken(rawValue);
      } catch {
        // §9.2.2.1: malformed → KEY_VALUE_FORMATTING_ERROR
        return {
          error: SessionErrorCode.KEY_VALUE_FORMATTING_ERROR,
          reason: 'Malformed AUTHORIZATION_TOKEN structure',
        };
      }

      // Process through cache
      try {
        const result = this.processOneToken(token, false);
        if (result) {
          resolved.push(result);
        }
      } catch (e) {
        if (e instanceof AuthCacheError) {
          return { error: e.sessionErrorCode, reason: e.message };
        }
        throw e;
      }
    }

    // §9.2.2.1: validate uniqueness of (tokenType, tokenValue) after resolution
    for (let i = 0; i < resolved.length; i++) {
      for (let j = i + 1; j < resolved.length; j++) {
        const a = resolved[i]!;
        const b = resolved[j]!;
        if (a.tokenType === b.tokenType && this.bytesEqual(a.tokenValue, b.tokenValue)) {
          return {
            error: SessionErrorCode.MALFORMED_AUTH_TOKEN,
            reason: 'Duplicate Token Type + Token Value in AUTHORIZATION_TOKEN parameters',
          };
        }
      }
    }

    return undefined;
  }

  private bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * Handle a GOAWAY received on the CONTROL stream (§9.4 / §10.4). This does NOT
   * close, migrate, or start timers — it transitions to DRAINING so local new
   * requests are refused, and stores the New Session URI for the application.
   * A GOAWAY arriving on a request stream is handled separately by the topology.
   */
  private handleGoaway(msg: Goaway): SessionOutboundAction[] {
    // Draft 23 §9.2 assigns UNEXPECTED_MESSAGE to duplicate GOAWAY.
    if (this._goawayReceived) {
      return this.closeWithError(
        isDraft23(this._draftVersion) ? SessionErrorCode.UNEXPECTED_MESSAGE : SessionErrorCode.PROTOCOL_VIOLATION,
        'Received multiple GOAWAY messages on the control stream',
      );
    }

    // Draft 23 §9.2 assigns ROLE_VIOLATION to a server receiving a non-empty URI
    // (clients cannot instruct servers to initiate connections).
    if (this._role === EndpointRole.SERVER && msg.newSessionUri.length > 0) {
      return this.closeWithError(
        isDraft23(this._draftVersion) ? SessionErrorCode.ROLE_VIOLATION : SessionErrorCode.PROTOCOL_VIOLATION,
        'Server received GOAWAY with non-empty New Session URI',
      );
    }

    // draft-18 §10.4: a control-stream GOAWAY MUST carry the Request ID, and its
    // parity MUST match the receiver's own request-id parity (the GOAWAY refers
    // to the smallest of OUR requests the peer may not have processed). Draft 22
    // (§9.2) dropped the Request ID.
    if (isRequestStreamDraft(this._draftVersion) && !isDraft22(this._draftVersion)) {
      if (msg.requestId === undefined) {
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          'draft-18 control-stream GOAWAY is missing the Request ID',
        );
      }
      if ((msg.requestId & 1n) !== this.requestIdAllocator.parityBit) {
        return this.closeWithError(
          SessionErrorCode.INVALID_REQUEST_ID,
          `GOAWAY Request ID ${msg.requestId} has the wrong parity for this endpoint`,
        );
      }
    }

    this._goawayReceived = true;
    this._newSessionUri = msg.newSessionUri;
    this._state = SessionState.DRAINING;
    return [];
  }

  private handleMaxRequestId(msg: MaxRequestId): SessionOutboundAction[] {
    // §9.5: MAX_REQUEST_ID updates the peer's limit
    try {
      this.requestIdAllocator.updatePeerMaxRequestId(msg.maxRequestId);
      this._peerMaxRequestId = msg.maxRequestId;
      return [];
    } catch (e) {
      if (e instanceof RequestIdError) {
        // Non-increasing MAX_REQUEST_ID is a protocol violation
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          e.message,
        );
      }
      throw e;
    }
  }

  private handleRequestsBlocked(_msg: RequestsBlocked): SessionOutboundAction[] {
    // §9.6: Peer is blocked waiting to allocate request IDs.
    // Immediately replenish if we can — don't wait for the periodic check.
    // §9.5: "An endpoint MAY send a MAX_REQUEST_ID upon receipt of REQUESTS_BLOCKED"
    return this.maybeReplenishMaxRequestId(true);
  }

  /**
   * Check if the peer is approaching our MAX_REQUEST_ID limit and send
   * a new MAX_REQUEST_ID to extend their window.
   *
   * Called after every incoming request validation and on REQUESTS_BLOCKED.
   * Uses a sliding window: when the peer consumes past 50% of the current
   * window, we extend by windowSize.
   *
   * @param force If true, always replenish (used for REQUESTS_BLOCKED response)
   * @see draft-ietf-moq-transport-16 §9.5 (similar to MAX_STREAMS in RFC 9000 §4.6)
   */
  /**
   * Validate an incoming request ID and check if MAX_REQUEST_ID
   * replenishment is needed.
   *
   * Returns `{ error: actions }` on validation failure (caller should return these).
   * Returns `{ replenish: actions }` when a MAX_REQUEST_ID should be sent
   * (caller should append these to its own output).
   * Returns `{}` when validation passes with no replenishment needed.
   */
  private validateAndReplenish(requestId: bigint): {
    error?: SessionOutboundAction[];
    replenish?: SessionOutboundAction[];
  } {
    try {
      this.requestIdAllocator.validateIncoming(requestId);
    } catch (e) {
      if (e instanceof RequestIdTrackingLimitError) {
        return { error: this.closeWithError(SessionErrorCode.INTERNAL_ERROR, e.message) };
      }
      if (e instanceof RequestIdError) {
        const errorCode = e.code === 'TOO_MANY_REQUESTS'
          ? SessionErrorCode.TOO_MANY_REQUESTS
          : SessionErrorCode.INVALID_REQUEST_ID;
        return { error: this.closeWithError(errorCode, e.message) };
      }
      throw e;
    }
    // Validation passed — check if we need to extend the peer's window
    const replenish = this.maybeReplenishMaxRequestId();
    return replenish.length > 0 ? { replenish } : {};
  }

  private maybeReplenishMaxRequestId(force = false): SessionOutboundAction[] {
    if (!force && !this.requestIdAllocator.shouldReplenish()) return [];
    if (this.requestIdAllocator.getOurMaxRequestId() === 0n) return [];

    const newMax = this.requestIdAllocator.nextReplenishValue();
    if (newMax <= this.requestIdAllocator.getOurMaxRequestId()) return [];
    this.requestIdAllocator.commitReplenish();

    return [{
      type: 'send_control',
      message: {
        type: 'MAX_REQUEST_ID',
        maxRequestId: newMax,
      },
    }];
  }

  private handleSubscribeOk(msg: SubscribeOk): SessionOutboundAction[] {
    const sub = this.subscriptions.get(msg.requestId as bigint);
    // Semantic cancellation revokes every owner before asynchronous I/O cleanup.
    // Its retained pending shadow still admits the one legal crossed response.
    if (isRequestStreamDraft(this._draftVersion) && sub?.isTerminated
        && this.toleratesCrossedOk(msg.requestId as bigint, 'subscribe')) return [];
    if (!sub) {
      // §5.1: a SUBSCRIBE_OK crossing OUR cancellation of a PENDING SUBSCRIBE (we
      // unsubscribed / it was superseded) is a legal crossed message — tolerate it
      // and KEEP the shadow, because a PUBLISH_DONE terminal may still follow it on
      // the wire. A duplicate OK (shadow already ESTABLISHED — e.g. we cancelled an
      // already-established sub), a fetch-kind shadow, or a request we never
      // cancelled is a §9.1 unknown-request violation → close. (A LIVE subscription's
      // genuine duplicate SUBSCRIBE_OK is caught by the SM assert.)
      if (this.toleratesCrossedOk(msg.requestId as bigint, 'subscribe')) return [];
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown request ID ${msg.requestId} for SUBSCRIBE_OK`,
      );
    }

    const propertyFault = this.receivedTrackPropertyFault(msg.trackProperties ?? msg.trackExtensions);
    if (propertyFault) return this.rejectMalformedTrackResponse(msg.requestId as bigint, propertyFault);

    sub.handleSubscribeOk(msg.trackAlias);
    const head = this.extractLargestObjectParam(msg.parameters);
    if (head) sub.updateLargestLocation(head.group, head.object);
    this.settleFillRequest(msg.requestId as bigint, msg.parameters);
    if (isDraft22(this._draftVersion)) {
      const properties = msg.trackProperties ?? msg.trackExtensions;
      if (properties instanceof Map) sub.publisherGroupOrder = properties.get(0x22n)?.[0] === 2n ? 'descending' : 'ascending';
    }
    sub.locationWindow = subscriptionWindow(
      sub.currentFilter === undefined ? undefined : decodeSubscriptionFilter(sub.currentFilter, this._draftVersion),
      this.extractLargestObjectParam(msg.parameters) ?? undefined, this._draftVersion,
    );

    // Register track alias - §9.10/§10.1: duplicate alias must close connection
    const trackInfo = this.subscriptionTracks.get(msg.requestId as bigint);
    if (trackInfo) {
      try {
        this.trackAliases.register(msg.trackAlias, trackInfo.namespace, trackInfo.name, msg.requestId as bigint);
      } catch {
        return this.closeWithError(
          SessionErrorCode.DUPLICATE_TRACK_ALIAS,
          `Duplicate track alias ${msg.trackAlias}`,
        );
      }
    }

    return [];
  }

  private handleRequestError(msg: RequestErrorMsg): SessionOutboundAction[] {
    // draft-18 §10.6.2: a Redirect is only valid for certain request CONTEXTS,
    // which only the session knows (the codec parsed it blind). Validate before
    // the normal per-request dispatch terminates the request as usual.
    if (msg.redirect) {
      const invalid = this.validateRedirectContext(msg);
      if (invalid) return invalid;
    }

    // Could be for pending REQUEST_UPDATE
    const pending = this.pendingUpdates.get(msg.requestId as bigint);
    if (pending) {
      this.pendingUpdates.delete(msg.requestId as bigint);
      // Don't apply the update — it was rejected, and it opens no fill.
      this.fillRequests.delete(msg.requestId as bigint);
      const fetch = this.fetches.get(pending.existingRequestId);
      if (fetch && !fetch.isCompleted) {
        fetch.sendFetchCancel();
        this.requests.end('sent', pending.existingRequestId);
        this.fetches.delete(pending.existingRequestId);
        return [{ type: 'cancel_request', requestId: pending.existingRequestId, reason: 'FETCH update refused', fetchDataError: true }];
      }
      return [];
    }

    // §9.19: Could be for TRACK_STATUS — no subscription state to update
    const trackStatus = this.pendingTrackStatuses.get(msg.requestId as bigint);
    if (trackStatus) {
      this.pendingTrackStatuses.delete(msg.requestId as bigint);
      return [];
    }

    // Could be for subscription or fetch
    const sub = this.subscriptions.get(msg.requestId as bigint);
    if (sub) {
      sub.handleRequestError(msg.errorCode, msg.errorReason);
      for (const fillId of this.expectedFillsOf(sub.requestId)) this.cancelFillRequest(fillId);
      // §5.1: REQUEST_ERROR is terminal for the (pending) subscribe — RECLAIM the
      // full state (bounded). A second REQUEST_ERROR then takes the unknown-request
      // path below.
      if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
      this.removeSubscription(this.subscriptions, msg.requestId as bigint, 'request-error');
      this.subscriptionTracks.delete(msg.requestId as bigint);
      return [];
    }

    const fetch = this.fetches.get(msg.requestId as bigint);
    if (fetch) {
      // §5.2: REQUEST_ERROR is terminal for the fetch — RECLAIM the state (bounded).
      // A second REQUEST_ERROR then takes the unknown-request / crossed-shadow path.
      fetch.handleRequestError(msg.errorCode, msg.errorReason);
      this.fetches.delete(msg.requestId as bigint);
      return [];
    }

    // Draft-14: SUBSCRIBE_NAMESPACE_ERROR arrives as normalized REQUEST_ERROR
    const nsSubErr = this.namespaceSubscriptions.get(msg.requestId as bigint);
    if (nsSubErr) {
      nsSubErr.handleRequestError(msg.errorCode, msg.errorReason);
      return [];
    }

    // draft-18 §10.19: SUBSCRIBE_TRACKS rejected (REQUEST_ERROR on its stream).
    const trackSubErr = this.trackSubscriptions.get(msg.requestId as bigint);
    if (trackSubErr) {
      trackSubErr.state = 'terminated';
      this.trackSubscriptions.delete(msg.requestId as bigint);
      return [];
    }

    // PUBLISH_NAMESPACE rejection (§9.20)
    const pubNsErr = this.publishedNamespaces.get(msg.requestId as bigint);
    if (pubNsErr && pubNsErr.state === 'pending') {
      this.publishedNamespaces.delete(msg.requestId as bigint);
      return [];
    }

    // draft-18 §10.10: our outbound PUBLISH rejected — terminate only that publish.
    const outPubErr = this.outgoingPublishes.get(msg.requestId as bigint);
    if (outPubErr) {
      this.removeSubscription(this.outgoingPublishes, msg.requestId as bigint, 'request-error', { errorCode: msg.errorCode, errorReason: msg.errorReason });
    this.incomingJoiningLocations.delete(msg.requestId as bigint);
      return [];
    }

    // §5.1/§5.2: a REQUEST_ERROR crossing OUR cancellation of a still-PENDING request
    // (SUBSCRIBE or FETCH) is a legal crossed terminal — tolerate it and reclaim the
    // shadow. A REQUEST_ERROR after the request's OK already crossed (shadow
    // ESTABLISHED) violates "exactly one OK-or-error" → close.
    if (this.consumeCrossedTerminal(msg.requestId as bigint, 'request_error', 'subscribe', 'fetch')) return [];

    // §9.1: Unknown request ID must close with INVALID_REQUEST_ID.
    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for REQUEST_ERROR`,
    );
  }

  /**
   * Validate a Redirect against the request CONTEXT it answers (§10.6.2). Returns
   * a session-close action if invalid, or `null` if the Redirect is acceptable
   * (the normal handleRequestError dispatch then terminates the request).
   *
   *   - REDIRECT is valid only for SUBSCRIBE / FETCH / TRACK_STATUS /
   *     PUBLISH_NAMESPACE / SUBSCRIBE_NAMESPACE responses; on any other request
   *     type (REQUEST_UPDATE / SUBSCRIBE_TRACKS / PUBLISH / …) it is a violation.
   *   - A server endpoint MUST NOT receive a non-empty Connect URI.
   *   - A namespace-scoped request (PUBLISH_NAMESPACE / SUBSCRIBE_NAMESPACE) MUST
   *     NOT carry a replacement Track Name.
   */
  private validateRedirectContext(msg: RequestErrorMsg): SessionOutboundAction[] | null {
    const rid = msg.requestId as bigint;
    const redirect = msg.redirect!;

    // §10.6.2: a server never receives a relocation to another session.
    if (this._role === EndpointRole.SERVER && redirect.connectUri.length > 0) {
      return this.closeWithError(
        isDraft23(this._draftVersion) ? SessionErrorCode.ROLE_VIOLATION : SessionErrorCode.PROTOCOL_VIOLATION,
        'REQUEST_ERROR Redirect with a non-empty Connect URI received by a server endpoint (§10.6.2)',
      );
    }

    // Draft 23 §9.4.2.1 includes SUBSCRIBE_TRACKS among namespace-scoped redirects.
    const isTracks = isDraft23(this._draftVersion) && this.trackSubscriptions.has(rid);
    // Request types for which REDIRECT is explicitly NOT allowed.
    if (this.pendingUpdates.has(rid) || (this.trackSubscriptions.has(rid) && !isTracks) || this.outgoingPublishes.has(rid)) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `REQUEST_ERROR Redirect is not valid for this request type (request ${rid})`,
      );
    }

    const isPubNs = this.publishedNamespaces.has(rid);
    const isSubNs = this.namespaceSubscriptions.has(rid);
    const allowed = this.subscriptions.has(rid) || this.fetches.has(rid)
      || this.pendingTrackStatuses.has(rid) || isPubNs || isSubNs || isTracks;
    if (!allowed) {
      // Unknown request ID — let the normal dispatch close with INVALID_REQUEST_ID.
      return null;
    }

    // §10.6.2: a namespace-scoped request must not carry a replacement Track Name.
    if ((isPubNs || isSubNs || isTracks) && redirect.trackName.length > 0) {
      return this.closeWithError(
        isDraft23(this._draftVersion) ? SessionErrorCode.INVALID_FIELD : SessionErrorCode.PROTOCOL_VIOLATION,
        'REQUEST_ERROR Redirect for a namespace-scoped request must have an empty Track Name (§10.6.2)',
      );
    }

    return null; // valid — terminate the request as usual
  }

  private handleFetchOk(msg: FetchOk): SessionOutboundAction[] {
    const fetch = this.fetches.get(msg.requestId as bigint);
    if (isRequestStreamDraft(this._draftVersion) && fetch?.isCompleted
        && this.toleratesCrossedOk(msg.requestId as bigint, 'fetch')) return [];
    if (!fetch) {
      // A FETCH_OK crossing OUR FETCH_CANCEL of a PENDING fetch is a legal crossed
      // message — tolerate it and KEEP the shadow. A duplicate FETCH_OK (shadow
      // already ESTABLISHED), a subscribe-kind shadow, or a request we never
      // cancelled is a §9.1 unknown-request violation → close.
      if (this.toleratesCrossedOk(msg.requestId as bigint, 'fetch')) return [];
      // §9.1: Unknown request ID must close with INVALID_REQUEST_ID
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown request ID ${msg.requestId} for FETCH_OK`,
      );
    }

    const propertyFault = this.receivedTrackPropertyFault(msg.trackProperties ?? msg.trackExtensions);
    if (propertyFault) return this.rejectMalformedTrackResponse(msg.requestId as bigint, propertyFault);

    // §9.17: "If End Location is smaller than the Start Location in the
    // corresponding FETCH the receiver MUST close the session with a
    // PROTOCOL_VIOLATION."
    if (msg.endLocation && fetch.startGroup !== undefined) {
      const endGroup = msg.endLocation.group;
      const endObject = msg.endLocation.object;
      const startGroup = fetch.startGroup;
      const startObject = fetch.startObject ?? 0n;

      if (
        endGroup < startGroup ||
        (endGroup === startGroup && endObject < startObject
          && !(this._draftVersion <= 18 && endObject === 0n))
      ) {
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          `FETCH_OK endLocation (${endGroup},${endObject}) < startLocation (${startGroup},${startObject})`,
        );
      }
    }

    // §5.2: a duplicate FETCH_OK for a live fetch is a violation → close.
    if (fetch.responseReceived) {
      return this.closeWithError(
        // draft-23 §12.2: a duplicate OK is UNEXPECTED_MESSAGE.
        isDraft23(this._draftVersion) ? SessionErrorCode.UNEXPECTED_MESSAGE : SessionErrorCode.PROTOCOL_VIOLATION,
        `Duplicate FETCH_OK for request ${msg.requestId}`,
      );
    }
    const refusedData = this.prepareFetchDataResponse(msg);
    if (refusedData) return refusedData;
    fetch.handleFetchOk();
    // §10.13: FETCH_OK may arrive AFTER the data stream already ended. Reclaim only
    // once BOTH are done; if the data has NOT finished, keep the fetch (a later
    // data-stream FIN reclaims it) — see handleFetchStreamFinished.
    if (fetch.isFetcherComplete) this.fetches.delete(msg.requestId as bigint);
    return [];
  }

  /** DATA admission is request state, separate from the context-free wire codec. */
  admitFetchData(requestId: bigint, group: bigint, object: bigint): { accepted: boolean; actions: SessionOutboundAction[] } {
    const fetch = this.fetches.get(requestId);
    if (!fetch || fetch.isCompleted) return { accepted: false, actions: [] };
    const reason = fetch.admitData(group, object);
    return reason ? { accepted: false, actions: this.refuseFetchData(requestId, reason) } : { accepted: true, actions: [] };
  }

  /** Preflight before semantic OK delivery; unknown/duplicate/invalid OKs keep their existing handlers. */
  prepareFetchDataResponse(msg: FetchOk): SessionOutboundAction[] | undefined {
    const fetch = this.fetches.get(msg.requestId);
    const end = msg.endLocation;
    if (!fetch || fetch.isCompleted || fetch.responseReceived || !end) return undefined;
    if (this.validateControlMessageParams(msg)) return undefined;
    if (fetch.startGroup !== undefined && (end.group < fetch.startGroup
        || (end.group === fetch.startGroup && end.object < (fetch.startObject ?? 0n)
          && !(this._draftVersion <= 18 && end.object === 0n)))) return undefined;
    const inclusive = this._draftVersion >= 22 ? end
      : { group: end.group, object: end.object === 0n ? MAX_VI64 : end.object - 1n };
    const reason = fetch.acceptResponseEnd(inclusive);
    if (!reason) return undefined;
    const actions = this.refuseFetchData(msg.requestId, reason);
    // This is the current response, not a future crossed OK awaiting consumption.
    this.recentlyCancelled.delete(msg.requestId);
    return actions;
  }

  private refuseFetchData(requestId: bigint, reason: string): SessionOutboundAction[] {
    const finished = this.fetches.get(requestId)!.dataFinished;
    const actions = this.fetchCancel(requestId);
    actions.push({ type: 'cancel_request', requestId, reason, fetchDataError: true, fetchDataFinished: finished });
    return actions;
  }

  /**
   * Terminate the live subscriber-side SUBSCRIBE/PUBLISH and outgoing FETCH
   * owners of one exact resolved Track on this session (18 §2.4.2; 22 §12.1).
   * State is revoked synchronously; cancellation actions drive adapter cleanup.
   * A local malformed Object can terminate a transferring FETCH after FETCH_OK.
   * `corresponding = false` restricts the operation to its initiating request.
   * Explicit identity also covers a malformed incoming PUBLISH or Track Status
   * response before that request acquires subscription state. Unknown unresolved
   * identities do not match unrelated owners. Draft14/16 retain their existing
   * request-local behavior. This never declares group or playback completion.
   */
  handleMalformedTrack(requestId: bigint, corresponding = true, track?: { namespace: Uint8Array[]; name: Uint8Array }): SessionOutboundAction[] {
    if (!isRequestStreamDraft(this._draftVersion)) {
      const sub = this.subscriptions.get(requestId as bigint);
      if (sub) {
        if (!sub.isTerminated) sub.handleRequestError(RequestErrorCode.MALFORMED_TRACK, 'malformed track');
        return [];
      }
      const fetch = this.fetches.get(requestId as bigint);
      if (fetch && !fetch.isCompleted) {
        fetch.handleRequestError(RequestErrorCode.MALFORMED_TRACK, 'malformed track');
      }
      return [];
    }
    const owners = this.getTrackRequestOwners(requestId, track).filter(owner => corresponding || owner.requestId === requestId);
    const actions = owners.map<SessionOutboundAction>(owner => {
      const sub = this.subscriptions.get(owner.requestId) ?? this.incomingSubscriptions.get(owner.requestId);
      if (sub && !sub.isTerminated) {
        if (!sub.isPublishInitiated) this.recordCancellation(owner.requestId, 'subscribe', !sub.isPending);
        // Incoming PUBLISH reuses the publisher-side state-machine role for
        // acceptance. Its local receiver cancellation uses that role's terminal.
        if (sub.isPublishInitiated) sub.handleUnsubscribe();
        else sub.handleRequestError(RequestErrorCode.MALFORMED_TRACK, 'malformed track');
      }
      const fetch = this.fetches.get(owner.requestId);
      if (fetch && !fetch.isCompleted) {
        if (!fetch.responseReceived) this.recordCancellation(owner.requestId, 'fetch', false);
        fetch.handleMalformedTrack(RequestErrorCode.MALFORMED_TRACK, 'malformed track');
      }
      return { type: 'cancel_request', requestId: owner.requestId, reason: 'malformed track', malformedTrack: true };
    });
    // Resolve corresponding owners before removing the status request's identity.
    if (this.pendingTrackStatuses.delete(requestId)) {
      actions.push({ type: 'cancel_request', requestId, reason: 'malformed track', malformedTrack: true });
    }
    return actions;
  }

  /** Snapshot the live subscriber/fetch owners of one exact Track on this session. */
  getTrackRequestOwners(requestId: bigint, track?: { namespace: Uint8Array[]; name: Uint8Array }): Array<{ requestId: bigint; kind: 'subscribe' | 'publish' | 'fetch'; trackAlias?: bigint }> {
    const trigger = this.subscriptions.get(requestId) ?? this.incomingSubscriptions.get(requestId);
    const identity = track ?? this.pendingTrackStatuses.get(requestId);
    const key = trigger?.trackKey ?? this.fetches.get(requestId)?.trackKey
      ?? (identity === undefined ? undefined : [...identity.namespace, identity.name].map(bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')).join('/'));
    const owners: Array<{ requestId: bigint; kind: 'subscribe' | 'publish' | 'fetch'; trackAlias?: bigint }> = [];
    for (const sub of [...this.subscriptions.values(), ...this.incomingSubscriptions.values()]) {
      if ((sub.isPublisher && !sub.isPublishInitiated) || sub.isTerminated
          || (key === undefined ? sub.requestId !== requestId : sub.trackKey !== key)) continue;
      owners.push({ requestId: sub.requestId, kind: sub.isPublishInitiated ? 'publish' : 'subscribe',
        ...(sub.trackAlias === undefined ? {} : { trackAlias: sub.trackAlias }) });
    }
    for (const fetch of this.fetches.values()) {
      if (fetch.isCompleted || (key === undefined ? fetch.requestId !== requestId : fetch.trackKey !== key)) continue;
      owners.push({ requestId: fetch.requestId, kind: 'fetch' });
    }
    return owners;
  }

  private receivedTrackPropertyFault(props: TrackProperties | undefined): string | null {
    return isRequestStreamDraft(this._draftVersion) && props !== undefined
      ? supportedPropertyFault(props, 'track', this._draftVersion) : null;
  }

  private rejectMalformedTrackResponse(requestId: bigint, reason: string): SessionOutboundAction[] {
    return this.handleMalformedTrack(requestId).map(action => action.type === 'cancel_request' ? { ...action, reason } : action);
  }

  /**
   * draft-23 §9.3: a FETCH is answered with REQUEST_OK. If `msg` answers one of
   * our pending FETCHes, return it as the FETCH_OK the rest of the stack handles:
   * the End Location is LARGEST_OBJECT when the publisher sent it (Largest Object
   * fell inside the range, §3.2), else the requested End Location. End Of Track
   * is not known until an End of Track marker arrives on the data stream.
   * A REQUEST_OK for a FETCH we cancelled is still its FETCH_OK, so the crossed
   * response is tolerated as on earlier drafts. Returns `undefined` for any
   * other REQUEST_OK, and before draft 23. {@link handleControlMessage} applies
   * this itself; the I/O layer calls it to surface the FETCH_OK.
   */
  fetchOkFromRequestOk(requestId: bigint, msg: RequestOk): FetchOk | undefined {
    if (!isDraft23(this._draftVersion)) return undefined;
    const fetch = this.fetches.get(requestId);
    if (!fetch && this.recentlyCancelled.get(requestId)?.kind !== 'fetch') return undefined;
    const largest = msg.parameters.get(MessageParam.LARGEST_OBJECT as bigint)?.[0];
    const endLocation = isLocationValue(largest)
      ? { group: largest.group, object: largest.object }
      : (fetch && requestedFetchEnd(fetch)) ?? { group: 0n, object: 0n };
    const trackProperties = msg.trackProperties ?? msg.trackExtensions;
    return {
      type: 'FETCH_OK',
      requestId,
      endOfTrack: 0,
      endLocation,
      parameters: msg.parameters,
      ...(trackProperties ? { trackProperties } : {}),
    };
  }

  /**
   * draft-18: resolve which response a REQUEST_OK stands in for, by the outbound
   * request state it correlates to. Returns the effective response message type
   * used for parameter-scope validation (§10.2), or `undefined` if the Request ID
   * matches no pending request (the caller then closes with INVALID_REQUEST_ID).
   * Each Request ID lives in exactly one of these maps.
   */
  private d18RequestOkContext(requestId: bigint): string | undefined {
    if (this.pendingUpdates.has(requestId)) return 'REQUEST_UPDATE_OK';
    if (this.pendingTrackStatuses.has(requestId)) return 'TRACK_STATUS_OK';
    if (this.namespaceSubscriptions.has(requestId)) return 'SUBSCRIBE_NAMESPACE_OK';
    if (this.trackSubscriptions.has(requestId)) return 'SUBSCRIBE_TRACKS_OK';
    if (this.publishedNamespaces.has(requestId)) return 'PUBLISH_NAMESPACE_OK';
    if (this.outgoingPublishes.has(requestId)) return 'PUBLISH_OK';
    return undefined;
  }

  private handleRequestOk(msg: RequestOk): SessionOutboundAction[] {
    // draft-23 §9.3: a REQUEST_OK answering a FETCH is its FETCH_OK.
    const fetchOk = this.fetchOkFromRequestOk(msg.requestId as bigint, msg);
    if (fetchOk) return this.handleFetchOk(fetchOk);
    // draft-18 Track Properties are CONTEXT-dependent on a REQUEST_OK: valid only
    // when it answers a TRACK_STATUS (TRACK_STATUS_OK). For every other REQUEST_OK
    // context (REQUEST_UPDATE / PUBLISH_NAMESPACE / SUBSCRIBE_NAMESPACE /
    // SUBSCRIBE_TRACKS / PUBLISH responses) they MUST be empty — the codec decoded
    // them blind, so we enforce the request-stream context here.
    if (((msg.trackProperties ?? msg.trackExtensions)?.size ?? 0) > 0 && !this.pendingTrackStatuses.has(msg.requestId as bigint)) {
      return this.closeWithError(
        isDraft23(this._draftVersion) ? SessionErrorCode.INVALID_FIELD : SessionErrorCode.PROTOCOL_VIOLATION,
        `Track Properties are not valid on this REQUEST_OK (request ${msg.requestId})`,
      );
    }

    // draft-18 §10.2.1: validate the REQUEST_OK's Message Parameters against the
    // scope of the RESPONSE it stands in for, resolved from the request stream
    // (PUBLISH_OK / REQUEST_UPDATE_OK / TRACK_STATUS_OK / namespace responses).
    if (isRequestStreamDraft(this._draftVersion) && (msg.parameters?.size ?? 0) > 0) {
      const context = this.d18RequestOkContext(msg.requestId as bigint);
      if (context) {
        const paramError = this.validateMessageParams(msg.parameters, context);
        if (paramError) return this.closeWithError(paramError.error, paramError.reason);
      }
      // context === undefined → unknown request id; the dispatch below closes with
      // INVALID_REQUEST_ID, so no parameter validation is needed here.
    }

    const pending = this.pendingUpdates.get(msg.requestId as bigint);
    if (pending) {
      this.pendingUpdates.delete(msg.requestId as bigint);
      const owner = this.subscriptions.get(pending.existingRequestId) ?? this.incomingSubscriptions.get(pending.existingRequestId);
      const head = this.extractLargestObjectParam(msg.parameters);
      if (head && owner && !owner.isTerminated) owner.updateLargestLocation(head.group, head.object);
      if (pending.subscriberPriority !== undefined) {
        const fetch = this.fetches.get(pending.existingRequestId);
        if (fetch && !fetch.isCompleted) fetch.currentPriority = pending.subscriberPriority;
        const sub = this.subscriptions.get(pending.existingRequestId) ?? this.incomingSubscriptions.get(pending.existingRequestId);
        if (sub && !sub.isTerminated) sub.currentPriority = pending.subscriberPriority;
      }

      // Apply the update to the subscription (outgoing or, for a draft-18
      // PUBLISH-initiated subscription, the incoming one).
      if (pending.subscriptionFilter !== undefined) {
        const sub = this.subscriptions.get(pending.existingRequestId) ?? this.incomingSubscriptions.get(pending.existingRequestId);
        if (sub && sub.state !== SubscriptionState.TERMINATED) {
          sub.currentFilter = pending.subscriptionFilter;
          sub.locationWindow = subscriptionWindow(
            decodeSubscriptionFilter(pending.subscriptionFilter, this._draftVersion),
            this.extractLargestObjectParam(msg.parameters) ?? undefined, this._draftVersion,
          );
        }
      }
      if (pending.forward !== undefined) {
        if (pending.prefixTarget === 'tracks') {
          const tracks = this.trackSubscriptions.get(pending.existingRequestId);
          if (tracks?.state === 'active') tracks.forward = pending.forward;
        }
        const sub = this.subscriptions.get(pending.existingRequestId)
          ?? this.incomingSubscriptions.get(pending.existingRequestId);
        if (sub) {
          // d18: the update may have been sent while the subscription was
          // still PENDING (§10.12.2 races); use the pre-establish setter then.
          // A deferred ack can also arrive AFTER the subscription was
          // terminated by its initial REQUEST_ERROR (§10.8 rejection path):
          // the ack settles the update, but there is no live subscription to
          // mutate — applying would throw and close the session.
          if (sub.state === 'pending') sub.setInitialForwardState(pending.forward);
          else if (sub.state === 'established') sub.updateForwardState(pending.forward);
          // terminated: settle without applying.
        }
      }
      // Earlier FIFO responses can change the inherited filter and Forward
      // state. Decide whether this fill exists only after committing this ack.
      this.settleFillRequest(msg.requestId as bigint, msg.parameters);

      // §8: COMMIT the staged delivery timeouts now that the update is confirmed
      // (never at send — see requestUpdate). Omitted parameters leave the current
      // value unchanged. Applies to the outbound or the PUBLISH-initiated incoming sub.
      if (pending.objectDeliveryTimeoutMs !== undefined || pending.subgroupDeliveryTimeoutMs !== undefined) {
        const tsub = this.subscriptions.get(pending.existingRequestId)
          ?? this.incomingSubscriptions.get(pending.existingRequestId);
        if (tsub) {
          if (pending.objectDeliveryTimeoutMs !== undefined) tsub.requestedDeliveryTimeoutMs = pending.objectDeliveryTimeoutMs;
          if (pending.subgroupDeliveryTimeoutMs !== undefined) tsub.requestedSubgroupDeliveryTimeoutMs = pending.subgroupDeliveryTimeoutMs;
        }
      }

      // draft-18 §10.9.2: a prefix update is confirmed — replace the stored
      // Track Namespace Prefix on the outbound namespace/tracks subscription.
      if (pending.namespacePrefix && pending.prefixTarget) {
        if (pending.prefixTarget === 'namespace') {
          this.namespaceSubscriptions.get(pending.existingRequestId)?.updatePrefix(pending.namespacePrefix, this._draftVersion);
        } else {
          const ts = this.trackSubscriptions.get(pending.existingRequestId);
          if (ts) ts.trackNamespacePrefix = pending.namespacePrefix;
        }
      }

      return [];
    }

    // §9.19: TRACK_STATUS response — REQUEST_OK with track status params
    const trackStatus = this.pendingTrackStatuses.get(msg.requestId as bigint);
    if (trackStatus) {
      const fault = this.receivedTrackPropertyFault(msg.trackProperties ?? msg.trackExtensions);
      const actions = fault ? this.rejectMalformedTrackResponse(msg.requestId as bigint, fault) : [];
      this.pendingTrackStatuses.delete(msg.requestId as bigint);
      return actions;
    }

    // Draft-14: SUBSCRIBE_NAMESPACE_OK arrives as normalized REQUEST_OK
    const nsSubOk = this.namespaceSubscriptions.get(msg.requestId as bigint);
    if (nsSubOk) {
      nsSubOk.handleRequestOk();
      return [];
    }

    // draft-18 §10.19: SUBSCRIBE_TRACKS accepted (REQUEST_OK on its stream).
    const trackSubOk = this.trackSubscriptions.get(msg.requestId as bigint);
    if (trackSubOk) {
      trackSubOk.state = 'active';
      return [];
    }

    // PUBLISH_NAMESPACE response (§9.20)
    const pubNs = this.publishedNamespaces.get(msg.requestId as bigint);
    if (pubNs && pubNs.state === 'pending') {
      pubNs.state = 'active';
      return [];
    }

    // draft-18 §10.10: our outbound PUBLISH accepted (REQUEST_OK = PUBLISH_OK
    // shorthand). Establish the publisher-side subscription and APPLY the
    // subscriber's response parameters — the subscriber sets the Forward
    // State and filter in its acceptance (§5.1 / §9.2.2), and the joining
    // gates consult exactly this state.
    const outPub = this.outgoingPublishes.get(msg.requestId as bigint);
    if (outPub && outPub.state === SubscriptionState.PENDING) {
      outPub.acceptOutboundPublish();
      this.applyPublishAcceptanceParams(outPub, msg.parameters);
      return [];
    }

    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for REQUEST_OK`,
    );
  }

  /**
   * Apply a publish acceptance's parameters to our outbound publish. FORWARD
   * defaults to 1 when omitted from PUBLISH_OK / d18 REQUEST_OK; filter and
   * delivery-timeout parameters apply only when present.
   */
  private applyPublishAcceptanceParams(sub: SubscriptionStateMachine, parameters: Parameters | undefined): void {
    // Draft 22 PUBLISH_OK carries only EXPIRES; subscription parameters remain
    // those sent in PUBLISH until an accepted REQUEST_UPDATE changes them.
    if (isDraft22(this._draftVersion)) return;
    sub.currentPriority = parameters?.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] as Varint ?? varint(128n);
    const fwd = parameters?.get(MessageParam.FORWARD)?.[0];
    // FORWARD omitted from an acceptance defaults to 1. Only omission from a
    // REQUEST_UPDATE preserves the existing state (§9.2.2.8 / d18 §10.2.12).
    sub.updateForwardState(
      typeof fwd === 'bigint' && fwd === 0n
        ? ForwardState.PAUSED
        : ForwardState.ACTIVE,
    );
    const filter = parameters?.get(MessageParam.SUBSCRIPTION_FILTER)?.[0];
    if (filter instanceof Uint8Array) {
      try { sub.setRemoteFilterType(decodeSubscriptionFilter(filter, this._draftVersion).type); }
      catch { /* malformed bytes rejected by parameter validation */ }
    }
    const objTimeout = parameters?.get(MessageParam.OBJECT_DELIVERY_TIMEOUT)?.[0];
    if (typeof objTimeout === 'bigint') sub.requestedDeliveryTimeoutMs = Number(objTimeout);
    const subgroupTimeout = parameters?.get(MessageParam.SUBGROUP_DELIVERY_TIMEOUT)?.[0];
    if (typeof subgroupTimeout === 'bigint') sub.requestedSubgroupDeliveryTimeoutMs = Number(subgroupTimeout);
  }

  /** draft-14/16 §9.14: an inbound PUBLISH_OK accepting OUR outbound PUBLISH. */
  private handleInboundPublishOk(msg: PublishOk): SessionOutboundAction[] {
    const outPub = this.outgoingPublishes.get(msg.requestId as bigint);
    if (outPub && outPub.state === SubscriptionState.PENDING) {
      outPub.acceptOutboundPublish();
      this.applyPublishAcceptanceParams(outPub, msg.parameters);
      return [];
    }
    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for PUBLISH_OK`,
    );
  }

  /**
   * draft-22 §9.10: the publisher reports, on a subscription's request stream,
   * the Largest Object it has sent, its Forward State and the Location Filter in
   * effect. The Largest Object advances the subscription's; the rest is the
   * publisher's view and is surfaced to the application as the message itself.
   * The topology accepts the message only on a SUBSCRIBE (or inbound PUBLISH)
   * stream; one that crosses our own cancellation of the request is ignored.
   */
  private handlePublishStateNotify(msg: PublishStateNotify): SessionOutboundAction[] {
    if (!isDraft22(this._draftVersion)) return this.handleUnsupportedControlMessage(msg);
    const requestId = msg.requestId;
    const incoming = requestId !== undefined ? this.incomingSubscriptions.get(requestId) : undefined;
    const sub = requestId !== undefined
      ? this.subscriptions.get(requestId) ?? (incoming?.isPublishInitiated ? incoming : undefined) : undefined;
    if (sub === undefined) return [];
    const largest = msg.parameters.get(MessageParam.LARGEST_OBJECT)?.[0];
    if (largest !== undefined && typeof largest === 'object' && 'group' in largest) {
      sub.updateLargestLocation(largest.group, largest.object);
    }
    return [];
  }

  private handlePublishDone(msg: PublishDone): SessionOutboundAction[] {
    // Draft 14 §§5.1, 9.12 and draft 16 §5.1 let publishers end PUBLISH-initiated subscriptions.
    if (!isRequestStreamDraft(this._draftVersion) && this.incomingSubscriptions.get(msg.requestId)?.isPublishInitiated) {
      return this.handleInboundPublishDone(msg.requestId);
    }
    // §9.19: "The publisher does not send PUBLISH_DONE for this request"
    if (this.pendingTrackStatuses.has(msg.requestId as bigint)) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `Received PUBLISH_DONE for TRACK_STATUS request ${msg.requestId}`,
      );
    }

    const sub = this.subscriptions.get(msg.requestId as bigint);
    if (!sub) {
      // §5.1.1: a PUBLISH_DONE crossing OUR cancellation of that SUBSCRIBE (from
      // EITHER phase — with or without a preceding crossed SUBSCRIBE_OK) is the legal
      // TERMINAL of the crossed sequence — tolerate it and reclaim the shadow. A
      // PUBLISH_DONE for a request we never cancelled (e.g. a second terminal after a
      // peer REQUEST_ERROR) or of a non-subscribe kind is a §9.1 violation → close.
      if (this.consumeCrossedTerminal(msg.requestId as bigint, 'publish_done', 'subscribe')) return [];
      // §9.1: Unknown request ID must close with INVALID_REQUEST_ID
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown request ID ${msg.requestId} for PUBLISH_DONE`,
      );
    }

    // §5.1.1 / §11.1: PUBLISH_DONE is the terminal for an ESTABLISHED subscriber
    // subscription. Apply it, release the Track Alias, and RECLAIM the full state
    // (bounded — nothing retained). A SECOND PUBLISH_DONE then takes the
    // unknown-request path above (a crossed PUBLISH_DONE after OUR own unsubscribe
    // is handled by the ESTABLISHED-phase superseded record, not a retained SM).
    sub.handlePublishDone(msg.statusCode, msg.errorReason);
    if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
    this.removeSubscription(this.subscriptions, msg.requestId as bigint, 'publish-done');
    this.subscriptionTracks.delete(msg.requestId as bigint);
    return [];
  }

  private handleUnsubscribe(msg: Unsubscribe): SessionOutboundAction[] {
    // Publisher-side: terminate the subscription and RECLAIM its full state
    // (bounded — nothing retained). UNSUBSCRIBE is terminal; a second one for the
    // same request then takes the unknown-request path below.
    const sub = this.incomingSubscriptions.get(msg.requestId as bigint);
    if (sub) {
      sub.handleUnsubscribe();
      if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
      this.removeSubscription(this.incomingSubscriptions, msg.requestId as bigint, 'unsubscribed');
    this.incomingJoiningLocations.delete(msg.requestId as bigint);
      return [];
    }

    // §9.1: Unknown request ID
    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for UNSUBSCRIBE`,
    );
  }

  /**
   * Draft-18 §2.4.1 defensive name validation for inbound full-track-name requests.
   * The codec validates on decode, but a message can be constructed directly and
   * passed to {@link handleControlMessage} (tests / programmatic APIs), so we re-check
   * BEFORE any state/alias/request map is mutated. Returns a PROTOCOL_VIOLATION close
   * action on violation, or `null` when valid (or not draft-18, which keeps legacy
   * behavior unchanged). An empty namespace is permitted (allowEmptyNamespace).
   */
  private validateFullName18(namespace: Uint8Array[], trackName: Uint8Array): SessionOutboundAction[] | null {
    if (!isRequestStreamDraft(this._draftVersion)) return null;
    try {
      validateFullTrackName(namespace, trackName, { allowEmptyNamespace: true });
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : 'invalid Full Track Name (§2.4.1)',
      );
    }
    return null;
  }

  /** Draft-18 §2.4.1 defensive validation for a full Track Namespace (no track name,
   *  e.g. PUBLISH_NAMESPACE). Same contract as {@link validateFullName18}. */
  private validateNamespace18(namespace: Uint8Array[]): SessionOutboundAction[] | null {
    if (!isRequestStreamDraft(this._draftVersion)) return null;
    try {
      validateTrackNamespace(namespace, { allowEmpty: true });
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : 'invalid Track Namespace (§2.4.1)',
      );
    }
    return null;
  }

  private handleIncomingSubscribe(msg: Subscribe): SessionOutboundAction[] {
    // §2.4.1: validate the Full Track Name BEFORE creating any state.
    const nameError = this.validateFullName18(msg.trackNamespace, msg.trackName);
    if (nameError) return nameError;

    // Validate incoming request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    const filterError = this.rejectUnsupportedRangeFilters(msg.requestId, msg.parameters);
    if (filterError) return filterError;

    // §3.2: reserved `.`/`.session` namespace → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(msg.trackNamespace, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    // Create publisher-side subscription state machine
    const sub = SubscriptionStateMachine.createAsPublisher(
      msg.requestId,
      msg.trackNamespace,
      msg.trackName,
    );

    // §5.1: at most ONE subscription per Track per ROLE (drafts 16/18 only —
    // draft-14 defines neither this rule nor DUPLICATE_SUBSCRIPTION 0x19, and
    // draft 22 §3.1 allows concurrent subscriptions to one Track). A peer
    // SUBSCRIBE makes US the publisher; if we already hold a publisher-role
    // subscription for the same Full Track Name — an inbound SUBSCRIBE (incl. one
    // Pending) OR a LOCAL outbound PUBLISH — the REQUEST MUST fail with
    // DUPLICATE_SUBSCRIPTION. Request-level, not a session close.
    if (this._draftVersion !== 14 && !isDraft22(this._draftVersion) && sub.trackKey !== undefined
        && (this.findLiveIncomingByTrack(sub.trackKey, /* publishInitiated */ false)
            || this.findLiveOutboundPublishByTrack(sub.trackKey))) {
      const errorMsg: RequestErrorMsg = {
        type: 'REQUEST_ERROR',
        requestId: msg.requestId,
        errorCode: RequestErrorCode.DUPLICATE_SUBSCRIPTION,
        retryInterval: varint(0n),
        errorReason: 'Duplicate subscription: a publisher-role subscription for this track already exists (§5.1)',
      };
      return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
    }

    sub.currentPriority = msg.parameters.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] as Varint ?? varint(128n);
    // §9.2.2.5: store the subscriber's filter type — the Joining Fetch gate
    // (§9.16.2) needs it. An omitted parameter = unfiltered (NOT Largest
    // Object). Malformed filter bytes were already rejected by the message
    // parameter validation before this handler runs; a decode failure here is
    // treated the same as an omitted filter rather than crashing the session.
    const filterValues = msg.parameters.get(MessageParam.SUBSCRIPTION_FILTER);
    const filterBytes = filterValues?.[0];
    if (filterBytes instanceof Uint8Array) {
      sub.currentFilter = filterBytes;
      try {
        sub.setRemoteFilterType(decodeSubscriptionFilter(filterBytes, this._draftVersion).type);
      } catch { /* malformed — leave unfiltered */ }
    }

    // §9.2.2.8: FORWARD on the SUBSCRIBE sets the initial forward state
    // (0 = paused). draft-18 §10.12.2 gates Joining Fetches on this.
    const forwardValues = msg.parameters.get(MessageParam.FORWARD);
    const forwardVal = forwardValues?.[0];
    if (typeof forwardVal === 'bigint') {
      sub.setInitialForwardState(forwardVal === 0n ? ForwardState.PAUSED : ForwardState.ACTIVE);
    }
    const order = msg.parameters.get(MessageParam.GROUP_ORDER)?.[0];
    if (order !== undefined) sub.requestedGroupOrder = order === 2n ? 'descending' : 'ascending';

    // d18 §10.2.3, d22 §9.20.3, d23 §9.19.3: the subscriber's subgroup limit.
    const subgroupTimeout = msg.parameters.get(MessageParam.SUBGROUP_DELIVERY_TIMEOUT)?.[0];
    if (isRequestStreamDraft(this._draftVersion) && typeof subgroupTimeout === 'bigint') {
      sub.requestedSubgroupDeliveryTimeoutMs = Number(subgroupTimeout);
    }
    this.incomingSubscriptions.set(msg.requestId as bigint, sub);
    if (sub.isPublishInitiated) {
      const head = this.extractLargestObjectParam(msg.parameters);
      if (head) sub.updateLargestLocation(head.group, head.object);
    }

    return validated.replenish ?? [];
  }

  /**
   * Handle incoming PUBLISH from a publisher (publisher-initiated subscription).
   * Draft-14 §9.13: The publisher sends PUBLISH to indicate it wants to
   * publish on a track. The subscriber creates state to track this and
   * the application responds via acceptSubscribe() or rejectSubscribe().
   * @see draft-ietf-moq-transport-14 §9.13
   */
  private handleIncomingPublish(msg: Publish): SessionOutboundAction[] {
    // §2.4.1: validate the Full Track Name BEFORE registering an alias or state.
    const nameError = this.validateFullName18(msg.trackNamespace, msg.trackName);
    if (nameError) return nameError;

    // Validate incoming request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    const propertyFault = this.receivedTrackPropertyFault(msg.trackProperties ?? msg.trackExtensions);
    if (propertyFault) return [this.buildPublishReject(msg.requestId, RequestErrorCode.MALFORMED_TRACK, propertyFault),
      ...this.handleMalformedTrack(msg.requestId, true, { namespace: msg.trackNamespace, name: msg.trackName }), ...(validated.replenish ?? [])];

    // Create the subscription state machine flagged as PUBLISH-initiated (this
    // also computes its track key). NOT stored / alias NOT registered until the
    // duplicate checks below pass.
    const sub = SubscriptionStateMachine.createFromPublish(
      msg.requestId,
      msg.trackNamespace,
      msg.trackName,
      msg.parameters,
      msg.trackAlias as bigint,
    );
    // §10.10 / §5.1: the initiator sets the initial Forward State in PUBLISH —
    // apply it BEFORE the subscription is stored, so both endpoints agree
    // (the subscriber's acceptance may still override it).
    const publishForward = msg.parameters.get(MessageParam.FORWARD)?.[0];
    if (typeof publishForward === 'bigint') {
      sub.setInitialForwardState(publishForward === 0n ? ForwardState.PAUSED : ForwardState.ACTIVE);
    }
    if (isDraft22(this._draftVersion)) {
      this.initializePublishPolicy22(sub, msg.parameters, msg.trackProperties);
    }

    // §5.1: an endpoint may hold at most ONE subscription per Track per ROLE
    // (drafts 16/18 only — draft-14 defines neither this rule nor
    // DUPLICATE_SUBSCRIPTION 0x19, and draft 22 §3.1 allows concurrent
    // subscriptions). A PUBLISH makes US the subscriber. Checked BEFORE
    // touching the alias registry.
    if (this._draftVersion !== 14 && !isDraft22(this._draftVersion) && sub.trackKey !== undefined) {
      const outboundSub = this.findLiveOutboundSubscribeByTrack(sub.trackKey);
      // (a) A committed subscriber-role subscription — an earlier PUBLISH we
      //     accepted, or a local ESTABLISHED SUBSCRIBE — is a duplicate: reject.
      if (this.findLiveIncomingByTrack(sub.trackKey, /* publishInitiated */ true)
          || (outboundSub && outboundSub.state === 'established')) {
        return [this.buildPublishReject(
          msg.requestId, RequestErrorCode.DUPLICATE_SUBSCRIPTION,
          'Duplicate subscription: a subscriber-role subscription for this track already exists (§5.1)',
        ), ...(validated.replenish ?? [])];
      }
      // (b) A local PENDING SUBSCRIBE for the same track: §5.1 requires the
      //     subscription WE initiated to reach Terminated BEFORE we send
      //     PUBLISH_OK — but ONLY if we accept the PUBLISH. STAGE the cancellation
      //     (keyed by this PUBLISH's request ID) and accept the PUBLISH into
      //     Pending state; acceptSubscribe performs it, and a rejected / malformed
      //     / torn-down PUBLISH clears it, leaving the local SUBSCRIBE alive.
      if (outboundSub && outboundSub.state === 'pending') {
        this.pendingCollisions.set(msg.requestId as bigint, outboundSub.requestId as bigint);
      }
    }

    // Draft-14 §9.13: "The same Track Alias MUST NOT be used to refer to two
    // different Tracks simultaneously. If a subscriber receives a PUBLISH that
    // uses the same Track Alias as a different track with an active subscription,
    // it MUST close the session with error DUPLICATE_TRACK_ALIAS."
    try {
      this.trackAliases.register(msg.trackAlias, msg.trackNamespace, msg.trackName, msg.requestId as bigint);
    } catch {
      return this.closeWithError(
        SessionErrorCode.DUPLICATE_TRACK_ALIAS,
        `Duplicate track alias ${msg.trackAlias} in PUBLISH`,
      );
    }

    this.incomingSubscriptions.set(msg.requestId as bigint, sub);
    if (sub.isPublishInitiated) {
      const head = this.extractLargestObjectParam(msg.parameters);
      if (head) sub.updateLargestLocation(head.group, head.object);
    }

    return validated.replenish ?? [];
  }

  /**
   * Find a live (non-terminated) incoming subscription for a Full Track Name in
   * the given ROLE (publisher = peer SUBSCRIBE we serve; subscriber = peer
   * PUBLISH we receive). Used to enforce §5.1's one-subscription-per-role rule.
   */
  private findLiveIncomingByTrack(trackKey: string, publishInitiated: boolean): SubscriptionStateMachine | undefined {
    for (const sub of this.incomingSubscriptions.values()) {
      if (sub.trackKey === trackKey && sub.isPublishInitiated === publishInitiated && !sub.isTerminated) {
        return sub;
      }
    }
    return undefined;
  }

  /**
   * Find a live (non-terminated) LOCAL outbound SUBSCRIBE (we are the subscriber)
   * for a Full Track Name. Part of the §5.1 one-per-role check: a local SUBSCRIBE
   * and an inbound PUBLISH for the same track both put us in the subscriber role.
   */
  private findLiveOutboundSubscribeByTrack(trackKey: string): SubscriptionStateMachine | undefined {
    for (const sub of this.subscriptions.values()) {
      if (sub.trackKey === trackKey && !sub.isTerminated) return sub;
    }
    return undefined;
  }

  /**
   * Find a live (non-terminated) LOCAL outbound PUBLISH (we are the publisher)
   * for a Full Track Name. Part of the §5.1 one-per-role check: a local PUBLISH
   * and an inbound SUBSCRIBE for the same track both put us in the publisher role.
   */
  private findLiveOutboundPublishByTrack(trackKey: string): SubscriptionStateMachine | undefined {
    for (const sub of this.outgoingPublishes.values()) {
      if (sub.trackKey === trackKey && !sub.isTerminated) return sub;
    }
    return undefined;
  }

  private assertPublisherAliasAvailable(alias: bigint, namespace: Uint8Array[], name: Uint8Array): void {
    if (!isDraft22(this._draftVersion)) return;
    for (const requests of [this.incomingSubscriptions, this.outgoingPublishes]) {
      for (const sub of requests.values()) {
        if (!sub.isPublisher || sub.isTerminated || sub.trackAlias !== alias) continue;
        const sameTrack = sub.trackNamespace?.length === namespace.length
          && prefixesOverlap(sub.trackNamespace, namespace)
          && sub.trackName?.length === name.length
          && sub.trackName.every((byte, index) => byte === name[index]);
        if (!sameTrack) throw new SessionError(`Track alias ${alias} already belongs to a different track`, 'INVALID_STATE');
      }
    }
  }

  private initializePublishPolicy22(sub: SubscriptionStateMachine, parameters: Parameters, properties: TrackProperties | undefined): void {
    // d22/d23 §9.8: PUBLISH parameters supply the initial subscriber-side value,
    // including settings inherited from SUBSCRIBE_TRACKS (d23 §3.6.2).
    const subgroupTimeout = parameters.get(MessageParam.SUBGROUP_DELIVERY_TIMEOUT)?.[0];
    if (typeof subgroupTimeout === 'bigint') sub.requestedSubgroupDeliveryTimeoutMs = Number(subgroupTimeout);
    sub.currentPriority = parameters.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] as Varint ?? varint(128n);
    const filter = parameters.get(MessageParam.SUBSCRIPTION_FILTER)?.[0];
    if (filter instanceof Uint8Array) sub.currentFilter = filter;
    const order = parameters.get(MessageParam.GROUP_ORDER)?.[0];
    if (order !== undefined) sub.requestedGroupOrder = order === 2n ? 'descending' : 'ascending';
    sub.publisherGroupOrder = properties?.get(0x22n)?.[0] === 2n ? 'descending' : 'ascending';
    sub.locationWindow = subscriptionWindow(
      sub.currentFilter === undefined ? undefined : decodeSubscriptionFilter(sub.currentFilter, 22),
      this.extractLargestObjectParam(parameters) ?? undefined,
    );
  }

  /**
   * §5.1: perform a STAGED cancellation of a local SUBSCRIBE superseded by an
   * inbound PUBLISH, at the moment we accept that PUBLISH (before PUBLISH_OK). No
   * staged entry (rejected/torn-down PUBLISH, or no collision) → no actions, so the
   * local SUBSCRIBE survives. Otherwise terminate it and DELETE its state; a benign
   * terminal crossing the cancellation is tolerated in O(1) via the allocation
   * frontier. Returns the cancellation actions to PREPEND before the PUBLISH_OK.
   */
  private cancelStagedCollision(publishRequestId: bigint): SessionOutboundAction[] {
    const localReqId = this.pendingCollisions.get(publishRequestId as bigint);
    if (localReqId === undefined) return [];
    this.pendingCollisions.delete(publishRequestId as bigint);
    const sub = this.subscriptions.get(localReqId);
    if (!sub || sub.isTerminated) return []; // already gone (app unsubscribed, etc.)

    // Reclaim its full state (delete the SM + track metadata + release its alias).
    this.terminateLocalSubscriberRequest(sub);

    // Adapter/wire cancellation: a `cancel_request` (reject the pending
    // subscribeTrack(); draft-18 reset the request stream), preceded on draft-14/16
    // by an UNSUBSCRIBE on the wire.
    const cancel: SessionOutboundAction = {
      type: 'cancel_request',
      requestId: localReqId,
      reason: 'local SUBSCRIBE superseded by a peer PUBLISH for the same track (§5.1)',
    };
    if (isRequestStreamDraft(this._draftVersion)) return [cancel];
    return [this.sendControl({ type: 'UNSUBSCRIBE', requestId: localReqId } as Unsubscribe), cancel];
  }

  /**
   * Locally terminate a subscriber-side subscription (public UNSUBSCRIBE or §5.1
   * supersession) and RECLAIM its full state: terminate the SM, release its alias,
   * and delete the SM + track metadata. Records compact cancellation PROVENANCE
   * (id → 'subscribe') so exactly one legitimate crossed terminal is tolerated —
   * bounded, one-shot, never closing the session on churn.
   */
  private terminateLocalSubscriberRequest(sub: SubscriptionStateMachine): void {
    const requestId = sub.requestId;
    this.requests.end('sent', requestId);
    for (const fillId of this.expectedFillsOf(requestId)) this.cancelFillRequest(fillId);
    // Capture the phase BEFORE superseding: if it was already ESTABLISHED, no crossed
    // SUBSCRIBE_OK is legal (§5.1), so the shadow must start ESTABLISHED. (At cancel
    // time the SM is PENDING or ESTABLISHED — never yet TERMINATED.)
    const established = !sub.isPending;
    if (!sub.isTerminated) sub.supersede(); // PENDING or ESTABLISHED → TERMINATED
    if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, requestId);
    this.removeSubscription(this.subscriptions, requestId as bigint, 'unsubscribed');
    this.subscriptionTracks.delete(requestId as bigint);
    this.recordCancellation(requestId, 'subscribe', established);
  }

  /**
   * Record that WE cancelled `requestId` — a shadow that tolerates the crossed peer
   * SEQUENCE for it (see {@link recentlyCancelled}). `established` sets the starting
   * phase: an already-established request expects no further OK.
   */
  private recordCancellation(requestId: bigint, kind: 'subscribe' | 'fetch', established: boolean): void {
    // LOSSLESS: no cap, no eviction. A crossing may be arbitrarily delayed on the
    // shared draft-14/16 control stream, so forgetting a shadow would false-close a
    // valid session; the record is kept until its crossing consumes it (or, draft-18,
    // the request-stream close reclaims it). See {@link recentlyCancelled}.
    this.recentlyCancelled.delete(requestId as bigint); // refresh insertion recency
    this.recentlyCancelled.set(requestId as bigint, { kind, phase: established ? 'established' : 'pending' });
  }

  /**
   * A crossed NON-terminal OK. For a SUBSCRIBE (SUBSCRIBE_OK) it is legal only from
   * PENDING and transitions the shadow to ESTABLISHED, KEEPING it (a PUBLISH_DONE
   * terminal may still follow). For a FETCH (FETCH_OK) there is NO legal further
   * control response (§5.2: the terminal is the data-stream FIN, not a message), so
   * it is ONE-SHOT — reclaim immediately. Returns false (→ §9.1 close) for the wrong
   * kind, a request we never cancelled, or a duplicate OK (already ESTABLISHED).
   */
  private toleratesCrossedOk(requestId: bigint, kind: 'subscribe' | 'fetch'): boolean {
    const shadow = this.recentlyCancelled.get(requestId as bigint);
    if (!shadow || shadow.kind !== kind || shadow.phase !== 'pending') return false;
    if (kind === 'fetch') this.recentlyCancelled.delete(requestId as bigint); // one-shot
    else shadow.phase = 'established';
    return true;
  }

  /**
   * A crossed TERMINAL. PUBLISH_DONE (subscribe) is legal from EITHER phase and
   * reclaims the shadow. REQUEST_ERROR (either kind) is legal ONLY from the PENDING
   * phase (§5.1/§5.2: no error after an OK) — after an OK it is a violation. Returns
   * true (reclaimed) if legal; false (→ §9.1 close) otherwise.
   */
  private consumeCrossedTerminal(
    requestId: bigint,
    terminal: 'publish_done' | 'request_error',
    ...kinds: ('subscribe' | 'fetch')[]
  ): boolean {
    const shadow = this.recentlyCancelled.get(requestId as bigint);
    if (!shadow || !kinds.includes(shadow.kind)) return false;
    // A REQUEST_ERROR after the OK-or-error response was already given is illegal.
    if (terminal === 'request_error' && shadow.phase === 'established') return false;
    this.recentlyCancelled.delete(requestId as bigint);
    return true;
  }

  /**
   * Whether a control response for `requestId` is a benign crossed message for a
   * request WE cancelled — it has a live exact shadow. The I/O layer uses this to
   * keep the application `onMessage` contract consistent — such a response is not
   * surfaced as an event (qlog still observes it raw). Read-only peek; matches the
   * tolerate/close decision in the handlers so suppression and tolerance never diverge.
   */
  isCancelledRequest(requestId: bigint): boolean {
    return this.recentlyCancelled.has(requestId as bigint);
  }

  /** Build the request-level rejection for an incoming PUBLISH. draft-14 uses
   *  PUBLISH_ERROR; drafts 16/18 use the generic REQUEST_ERROR (PUBLISH_ERROR is a
   *  draft-14-only type — unencodable on draft-16). On draft-16 the REQUEST_ERROR
   *  rides the control stream; on draft-18 the adapter writes it on the PUBLISH
   *  request stream. The draft-14 field is a QUIC Varint — range-guard errorCode. */
  private buildPublishReject(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction {
    if (this._draftVersion === 14) {
      return this.sendControl({
        type: 'PUBLISH_ERROR', requestId, errorCode: varint(errorCode), errorReason,
      } as PublishError);
    }
    return this.sendControl({
      type: 'REQUEST_ERROR', requestId, errorCode, retryInterval: varint(0n), errorReason,
    } as RequestErrorMsg);
  }

  private handleIncomingFetch(msg: Fetch): SessionOutboundAction[] {
    // §2.4.1: a standalone FETCH carries a Full Track Name — validate it BEFORE any
    // state. (A joining FETCH references an existing request and carries no name.)
    if (msg.fetch.fetchType === 0x1) {
      const sf = msg.fetch as StandaloneFetch;
      const nameError = this.validateFullName18(sf.trackNamespace, sf.trackName);
      if (nameError) return nameError;
    }

    // Validate incoming request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    const filterError = this.rejectUnsupportedRangeFilters(msg.requestId, msg.parameters);
    if (filterError) return filterError;

    const relativeError = this.rejectRelativeFetchFilter(msg, validated.replenish);
    if (relativeError) return relativeError;

    // Joining Fetch (0x2/0x3): enforce the MUSTs decidable from protocol state
    // BEFORE creating any fetch state (§9.16.2 / draft-18 §10.12.2).
    if (msg.fetch.fetchType !== 0x1) {
      const jf = msg.fetch as JoiningFetch;
      const joiningReqId = jf.joiningRequestId as bigint;
      // A subscription this publisher serves may have been created by the
      // peer's SUBSCRIBE (incomingSubscriptions) OR by our own outbound
      // PUBLISH (outgoingPublishes) — d18 §5.1 saves the PUBLISH-communicated
      // largest precisely so joins against it can resolve.
      const sub = this.incomingSubscriptions.get(joiningReqId);
      const pubSub = sub === undefined ? this.outgoingPublishes.get(joiningReqId) : undefined;
      const joined = sub ?? pubSub;

      // Eligibility matrix (§9.16.2 / d18 §10.12.2):
      //  - draft-14: an EXISTING (established) subscription only;
      //  - drafts 16/18: Established, or Pending SUBSCRIBER-initiated (a
      //    peer SUBSCRIBE we serve) — a PENDING publisher-initiated PUBLISH
      //    is invalid until PUBLISH_OK;
      //  - an inbound PUBLISH we consume is never joinable BY the peer.
      const eligible = (() => {
        if (joined === undefined) return false;
        if (sub !== undefined && sub.isPublishInitiated) return false; // we are the subscriber there
        if (joined.state === SubscriptionState.ESTABLISHED) return true;
        if (this._draftVersion === 14) return false;                  // d14: established only
        // Pending: subscriber-initiated only (peer SUBSCRIBE, never our PUBLISH).
        return joined.state === SubscriptionState.PENDING && sub !== undefined;
      })();
      if (!eligible) {
        const errorMsg: RequestErrorMsg = {
          type: 'REQUEST_ERROR',
          requestId: msg.requestId,
          // draft-14 has no generic REQUEST_ERROR: this encodes as
          // FETCH_ERROR (0x19) with the d14 code INVALID_JOINING_REQUEST_ID
          // (0x7, §9.18); drafts 16/18 use the common-table 0x32.
          errorCode: this._draftVersion === 14 ? varint(0x7n) : RequestErrorCode.INVALID_JOINING_REQUEST_ID,
          retryInterval: varint(0n),
          errorReason: `Joining Fetch references request ${joiningReqId}, which is not a subscription in PENDING/ESTABLISHED state (§9.16.2)`,
          requestKind: 'FETCH', // draft-14 → FETCH_ERROR; ignored by 16/18
        };
        return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
      }

      if (isRequestStreamDraft(this._draftVersion)) {
        // draft-18 §10.12.2: "A Joining Fetch is only permitted when the
        // associated subscription has Forward State 1; otherwise the publisher
        // MUST respond with a REQUEST_ERROR with error code INVALID_RANGE."
        // The gate is evaluated ONLY for an ESTABLISHED subscription: a
        // PENDING one defers to the buffering layer, which re-evaluates at
        // establish time — after any pending REQUEST_UPDATEs have applied.
        if (joined!.state === SubscriptionState.ESTABLISHED
            && joined!.forwardState !== ForwardState.ACTIVE) {
          const errorMsg: RequestErrorMsg = {
            type: 'REQUEST_ERROR',
            requestId: msg.requestId,
            errorCode: RequestErrorCode.INVALID_RANGE,
            retryInterval: varint(0n),
            errorReason: `Joining Fetch on subscription ${joiningReqId} with Forward State 0 (§10.12.2)`,
            requestKind: 'FETCH', // draft-18-only branch; kind stamped for uniformity
          };
          return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
        }
      } else {
        // §9.16.2: "A Joining Fetch is only permitted when the associated
        // Subscribe has the Filter Type Largest Object; any other value
        // results in closing the session with a PROTOCOL_VIOLATION." An
        // omitted SUBSCRIPTION_FILTER = unfiltered (§9.2.2.5) — not Largest
        // Object, so it fails this gate too.
        // §9.16.2's Largest Object FILTER rule binds regardless of who
        // initiated the subscription: a SUBSCRIBE communicates the filter in
        // its request; a PUBLISH-initiated subscription gets it from the
        // subscriber's PUBLISH_OK (§9.2.2.5). Unfiltered fails the gate.
        if (joined!.remoteFilterType !== 'LargestObject') {
          return this.closeWithError(
            SessionErrorCode.PROTOCOL_VIOLATION,
            `Joining Fetch on subscription ${joiningReqId} whose filter is ${joined!.remoteFilterType ?? 'unfiltered'}, not Largest Object (§9.16.2)`,
          );
        }
      }

      const fetchSm = FetchStateMachine.createAsJoiningPublisher(msg.requestId, {
        fetchType: msg.fetch.fetchType,
        joiningRequestId: joiningReqId,
        joiningStart: jf.joiningStart,
      });
      fetchSm.currentPriority = msg.parameters.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] as bigint ?? 128n;
    this.incomingFetches.set(msg.requestId as bigint, fetchSm);

      return validated.replenish ?? [];
    }

    // Standalone fetch (0x1): the range comes from the message.
    const sf = msg.fetch as StandaloneFetch;
    // §3.2: reserved `.`/`.session` namespace → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(sf.trackNamespace, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    const fetchSm = FetchStateMachine.createAsPublisher(
      msg.requestId,
      sf.startLocation.group,
      sf.startLocation.object,
      sf.endLocation.group,
      sf.endLocation.object,
    );
    fetchSm.currentPriority = msg.parameters.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] as bigint ?? 128n;
    this.incomingFetches.set(msg.requestId as bigint, fetchSm);

    return validated.replenish ?? [];
  }

  /**
   * The saved Joining Location per incoming subscription (§5.1): the Largest
   * Location this publisher communicated in SUBSCRIBE_OK (or, on draft-18, in
   * a REQUEST_UPDATE_OK that changed the Forward State 0→1). Authoritative
   * for Joining-FETCH range arithmetic; reclaimed with the subscription.
   */
  private readonly incomingJoiningLocations = new Map<bigint, { group: bigint; object: bigint }>();

  /**
   * Application hook supplying the publisher's CURRENT Largest Location for a
   * track (the session never sees published objects). draft-18 §5.1 requires
   * a REQUEST_UPDATE_OK that flips Forward 0→1 to communicate — and this
   * publisher to save — the current head as the new Joining Location; without
   * this hook a paused track that advanced would resume with a stale one.
   */
  private fetchLargestLocationProvider: typeof this.largestLocationProvider = null;

  setFetchLargestLocationProvider(provider: NonNullable<typeof this.largestLocationProvider>): void {
    this.fetchLargestLocationProvider = provider;
  }

  private readonly updateRevisions = new WeakMap<SubscriptionStateMachine, number>();

  private largestLocationProvider: ((subscriptionRequestId: bigint) => { group: bigint; object: bigint } | null) | null = null;

  setLargestLocationProvider(provider: (subscriptionRequestId: bigint) => { group: bigint; object: bigint } | null): void {
    this.largestLocationProvider = provider;
  }

  /** Parse a LARGEST_OBJECT parameter value: d14/16 Location byte blob, or a
   *  d18 typed {group, object}. Null when absent/malformed. */
  private extractLargestObjectParam(parameters: Parameters | undefined): { group: bigint; object: bigint } | null {
    const raw = parameters?.get(MessageParam.LARGEST_OBJECT as bigint)?.[0];
    if (raw instanceof Uint8Array) {
      try {
        const { value } = readLocation(raw, 0);
        return { group: BigInt(value.group), object: BigInt(value.object) };
      } catch { return null; }
    }
    if (raw !== null && raw !== undefined && typeof raw === 'object'
        && 'group' in (raw as object) && 'object' in (raw as object)) {
      const loc = raw as { group: bigint | number; object: bigint | number };
      return { group: BigInt(loc.group), object: BigInt(loc.object) };
    }
    return null;
  }

  private handleFetchCancel(msg: FetchCancel): SessionOutboundAction[] {
    const fetch = this.incomingFetches.get(msg.requestId as bigint);
    if (fetch) {
      // draft-16 §9.18: the fetcher may cancel from PENDING or TRANSFERRING. Mark it
      // cancelled and RECLAIM the incoming-fetch state (bounded — a peer cannot grow
      // incomingFetches with valid unique cancelled requests). The I/O layer aborts
      // any response stream it had opened for this fetch.
      fetch.handleFetchCancel();
      this.incomingFetches.delete(msg.requestId as bigint);
      return [];
    }

    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for FETCH_CANCEL`,
    );
  }

  /**
   * Handle incoming REQUEST_UPDATE from subscriber (publisher-side).
   * §9.11: "The receiver MUST close the session with PROTOCOL_VIOLATION
   * if the sender specifies an invalid Existing Request ID."
   * §9.11: "The receiver of a REQUEST_UPDATE MUST respond with exactly one
   * REQUEST_OK or REQUEST_ERROR."
   */
  private handleIncomingRequestUpdate(msg: RequestUpdate): SessionOutboundAction[] {
    // Validate the new request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    // draft-18 §10.9.2: a peer prefix update on an inbound SUBSCRIBE_NAMESPACE /
    // SUBSCRIBE_TRACKS we serve (separate maps — handle before the generic lookup,
    // which would otherwise treat the Existing Request ID as unknown and close).
    if (this.incomingNamespaceSubscriptions.has(msg.existingRequestId as bigint)
      || this.incomingTrackSubscriptions.has(msg.existingRequestId as bigint)) {
      return this.handleIncomingPrefixUpdate(msg, validated.replenish);
    }

    // draft-18 §10.2.14: TRACK_NAMESPACE_PREFIX is in scope for REQUEST_UPDATE
    // ONLY when it targets a SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS (handled
    // above). On a REQUEST_UPDATE for a normal subscription/fetch/publish it is
    // out of scope → PROTOCOL_VIOLATION.
    if (isRequestStreamDraft(this._draftVersion) && msg.parameters.has(MessageParam.TRACK_NAMESPACE_PREFIX as bigint)) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `TRACK_NAMESPACE_PREFIX is out of scope for a REQUEST_UPDATE that does not target a SUBSCRIBE_NAMESPACE/SUBSCRIBE_TRACKS (§10.2.14)`,
      );
    }

    // §9.11: Look up Existing Request ID — must match an active subscription we
    // serve, an OUTBOUND PUBLISH we initiated (draft-18 §10.9, a peer update on
    // our PUBLISH stream), a fetch, or an inbound PUBLISH_NAMESPACE we accepted.
    // An outbound PUBLISH is a publisher-side subscription, so it follows the
    // same established-state / FORWARD / REQUEST_OK path as an inbound one.
    const sub = this.incomingSubscriptions.get(msg.existingRequestId as bigint)
      ?? this.outgoingPublishes.get(msg.existingRequestId as bigint);
    const fetch = this.incomingFetches.get(msg.existingRequestId as bigint);
    const pubNs = this.incomingPublishNamespaces.get(msg.existingRequestId as bigint);

    if (!sub && !fetch && !pubNs) {
      // §9.11: "MUST close the session with PROTOCOL_VIOLATION if the sender
      // specifies an invalid Existing Request ID"
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `REQUEST_UPDATE references unknown Existing Request ID ${msg.existingRequestId}`,
      );
    }

    // draft-18 §10.9: a PUBLISH_NAMESPACE may be updated on its request stream.
    // We have no per-namespace mutable state to apply yet — acknowledge with
    // REQUEST_OK (or, for v14, no response). Params are accepted as-is.
    const contextError = this.validateUpdateContext22(msg.parameters, sub ? 'SUBSCRIBE' : fetch ? 'FETCH' : 'PUBLISH_NAMESPACE');
    if (contextError) return contextError;
    const filterError = this.rejectUnsupportedRangeFilters(msg.requestId, msg.parameters);
    if (filterError) return filterError;
    if (pubNs && !sub && !fetch) {
      if (this._draftVersion === 14) return validated.replenish ?? [];
      const requestOk: RequestOk = { type: 'REQUEST_OK', requestId: msg.requestId, parameters: new Map() };
      return [this.sendControl(requestOk), ...(validated.replenish ?? [])];
    }

    // Must be ESTABLISHED to accept updates — except draft-18 SUBSCRIBE, where
    // updates may race establishment (§10.12.2 "process any pending
    // REQUEST_UPDATE messages ... before evaluating"). The exception does NOT
    // cover publish-initiated subscriptions: an update acknowledgement before
    // PUBLISH_OK has ambiguous correlation on the publish stream.
    if (sub && sub.state !== 'established'
        && !(isRequestStreamDraft(this._draftVersion) && sub.state === 'pending' && !sub.isPublishInitiated)) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `REQUEST_UPDATE for subscription ${msg.existingRequestId} in state ${sub.state}; expected established`,
      );
    }
    if (fetch && fetch.state !== 'transferring') {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `REQUEST_UPDATE for fetch ${msg.existingRequestId} in state ${fetch.state}; expected transferring`,
      );
    }

    // §9.11: "The receiver MUST close the session with PROTOCOL_VIOLATION
    // if the parameters included in the REQUEST_UPDATE are invalid for the
    // type of request being modified."
    // Parameters valid only for subscription REQUEST_UPDATEs (not fetches):
    // - FORWARD (§9.2.2.8), SUBSCRIPTION_FILTER (§9.2.2.5), NEW_GROUP_REQUEST (§9.2.2.9)
    if (fetch) {
      const subscriptionOnlyParams = [
        MessageParam.FORWARD,
        MessageParam.SUBSCRIPTION_FILTER,
        MessageParam.NEW_GROUP_REQUEST,
      ];
      for (const param of subscriptionOnlyParams) {
        if (msg.parameters.has(param)) {
          return this.closeWithError(
            SessionErrorCode.PROTOCOL_VIOLATION,
            `Parameter 0x${(param as bigint).toString(16)} is not valid for REQUEST_UPDATE on a fetch (§9.11)`,
          );
        }
      }
    }

    // §9.11: "If a parameter previously set on the request is not present
    // in REQUEST_UPDATE, its value remains unchanged."
    const prevForwardState = sub?.forwardState;
    const forwardValues = msg.parameters.get(MessageParam.FORWARD);
    // draft-18 §5.1: a REQUEST_UPDATE_OK that flips Forward 0→1 MUST
    // communicate (and this publisher save) the CURRENT Largest Location.
    // The lookup completes BEFORE any Forward mutation, and every
    // can't-comply shape fails CLOSED (REQUEST_ERROR, Forward unchanged):
    //   - no provider installed  → the publisher cannot meet the MUST;
    //   - provider throws        → likewise;
    //   - invalid result shape   → likewise;
    //   - provider returns null  → compliant: the track has no objects, the
    //     OK carries no LARGEST_OBJECT and any STALE saved Joining Location
    //     is cleared (a later join is INVALID_RANGE, never anchored stale).
    let resumeLocation: { group: bigint; object: bigint } | null = null;
    let resumeClearsStale = false;
    const isSubscriptionScope = sub !== undefined && !fetch
      && (this.incomingSubscriptions.has(msg.existingRequestId as bigint)
        || this.outgoingPublishes.has(msg.existingRequestId as bigint));
    // Scope: an ESTABLISHED subscription resuming. §5.1's clause is
    // unqualified, but for a PENDING subscription no Joining Location has
    // been communicated yet and the acknowledgement that will (SUBSCRIBE_OK)
    // is still outstanding — d18 §10.12.2 explicitly orders pending
    // REQUEST_UPDATEs BEFORE establishment evaluation, so the SUBSCRIBE_OK
    // emitted after them carries the current largest and satisfies the save
    // requirement for the resumed state. Failing such an update closed here
    // would reject the very races §10.12.2 requires publishers to tolerate.
    const wantsResume = isRequestStreamDraft(this._draftVersion) && isSubscriptionScope
      && sub!.state === 'established'
      && prevForwardState === ForwardState.PAUSED
      && forwardValues !== undefined && forwardValues.length > 0
      && typeof forwardValues[0] === 'bigint' && forwardValues[0] !== 0n;
    if (this._draftVersion !== 14 && (isSubscriptionScope || fetch)) {
      const revision = sub ? this.updateRevisions.get(sub) ?? 0 : 0;
      const provider = fetch ? this.fetchLargestLocationProvider : this.largestLocationProvider;
      // d18 §10.11: "PUBLISH_DONE ... UPDATE_FAILED": an unsuccessful
      // subscription update terminates the subscription. The SESSION emits
      // only the REQUEST_ERROR here — the I/O layer owns the termination
      // transaction (it must close in-flight publisher operations, report a
      // truthful Stream Count, retire the alias, and seal the request
      // stream, none of which bare Session actions can do). The adapter
      // detects the REQUEST_ERROR update response and runs its publishDone.
      const failClosed = (why: string): SessionOutboundAction[] => {
        if (sub?.isTerminated || (fetch && this.incomingFetches.get(msg.existingRequestId) !== fetch)) return validated.replenish ?? [];
        const reason = `cannot update subscription ${msg.existingRequestId}: ${why} (REQUEST_UPDATE_OK requires the current Largest Location)`;
        return [this.sendControl({
          type: 'REQUEST_ERROR',
          requestId: msg.requestId,
          errorCode: varint(0x0n), // INTERNAL_ERROR
          retryInterval: varint(0n),
          errorReason: reason,
        } as RequestErrorMsg), ...(validated.replenish ?? [])];
      };
      if (!provider) {
        return failClosed('no Largest Location provider is installed');
      }
      let provided: { group: bigint; object: bigint } | null;
      try {
        provided = provider(msg.existingRequestId as bigint);
      } catch {
        return failClosed('the Largest Location provider failed');
      }
      if (sub?.isTerminated || (fetch && this.incomingFetches.get(msg.existingRequestId) !== fetch)) return validated.replenish ?? [];
      if (sub && (this.updateRevisions.get(sub) ?? 0) !== revision) return failClosed('subscription changed during head lookup');
      if (sub) this.updateRevisions.set(sub, revision + 1);
      if (provided === null) {
        resumeClearsStale = true;
      } else if (typeof provided === 'object' && provided !== null
          && typeof provided.group === 'bigint' && typeof provided.object === 'bigint'
          && provided.group >= 0n && provided.object >= 0n
          && provided.group <= (this._draftVersion === 16 ? (1n << 62n) - 1n : MAX_VI64)
          && provided.object <= (this._draftVersion === 16 ? (1n << 62n) - 1n : MAX_VI64)) {
        resumeLocation = { group: provided.group, object: provided.object };
      } else {
        return failClosed('the Largest Location provider returned an invalid value');
      }
    }
    const priority = msg.parameters.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0];
    if (fetch && typeof priority === 'bigint') fetch.currentPriority = priority;
    if (sub && typeof priority === 'bigint') sub.currentPriority = varint(priority);
    // Apply FORWARD parameter if present
    if (forwardValues && forwardValues.length > 0 && sub) {
      const forwardVal = forwardValues[0];
      if (typeof forwardVal === 'bigint') {
        const next = forwardVal === 0n ? ForwardState.PAUSED : ForwardState.ACTIVE;
        // PENDING (d18 update racing establishment): the setter that works
        // pre-establish; ESTABLISHED: the normal transition.
        if (sub.state === 'pending') sub.setInitialForwardState(next);
        else sub.updateForwardState(next);
      }
    }

    // §9.2.2.5: SUBSCRIPTION_FILTER MAY appear in REQUEST_UPDATE — the stored
    // remote filter must track it, or the Joining Fetch gate (§9.16.2) tests
    // a stale value: LargestObject→AbsoluteStart would keep permitting joins,
    // and NextGroupStart→LargestObject would wrongly close the session.
    // Omitted ⇒ unchanged (per the same section).
    const updatedFilter = msg.parameters.get(MessageParam.SUBSCRIPTION_FILTER)?.[0];
    if (updatedFilter instanceof Uint8Array && sub) {
      sub.currentFilter = updatedFilter;
      try {
        sub.setRemoteFilterType(decodeSubscriptionFilter(updatedFilter, this._draftVersion).type);
      } catch { /* malformed bytes were already rejected by parameter validation */ }
    }
    if (isSubscriptionScope && sub && updatedFilter instanceof Uint8Array) {
      sub.locationWindow = subscriptionWindow(
        sub.currentFilter === undefined ? undefined : decodeSubscriptionFilter(sub.currentFilter, this._draftVersion),
        resumeLocation ?? undefined, this._draftVersion,
      );
    }

    // §8: OBJECT/SUBGROUP_DELIVERY_TIMEOUT MAY appear in REQUEST_UPDATE — the receiver
    // records the peer's new value on the subscription (omitted ⇒ unchanged, §9.11).
    if (sub) {
      const objTimeout = msg.parameters.get(MessageParam.OBJECT_DELIVERY_TIMEOUT)?.[0];
      if (typeof objTimeout === 'bigint') sub.requestedDeliveryTimeoutMs = Number(objTimeout);
      const subgroupTimeout = msg.parameters.get(MessageParam.SUBGROUP_DELIVERY_TIMEOUT)?.[0];
      if (typeof subgroupTimeout === 'bigint') sub.requestedSubgroupDeliveryTimeoutMs = Number(subgroupTimeout);
    }

    // Draft-14 §9.10: "There is no control message in response to a
    // SUBSCRIBE_UPDATE, because it is expected that it will always succeed."
    if (this._draftVersion === 14) {
      return validated.replenish ?? [];
    }

    // Communicate + SAVE the pre-validated resume location (see above).
    const requestOkParams: Parameters = new Map();
    if (resumeLocation) {
      const loc = resumeLocation;
      const value = this._draftVersion === 16 ? new Uint8Array(locationEncodingLength(loc)) : loc;
      if (value instanceof Uint8Array) writeLocation(loc, value, 0);
      requestOkParams.set(MessageParam.LARGEST_OBJECT as bigint, [value]);
      if (wantsResume && this._draftVersion === 18) this.incomingJoiningLocations.set(msg.existingRequestId as bigint, resumeLocation);
    } else if (resumeClearsStale && wantsResume && this._draftVersion === 18) {
      this.incomingJoiningLocations.delete(msg.existingRequestId as bigint);
    }

    // Draft-16 §9.11: Respond with REQUEST_OK
    const requestOk: RequestOk = {
      type: 'REQUEST_OK',
      requestId: msg.requestId,
      parameters: requestOkParams,
    };

    return [this.sendControl(requestOk), ...(validated.replenish ?? [])];
  }

  /**
   * draft-18 §10.9.2: a peer REQUEST_UPDATE changing the Track Namespace Prefix of
   * an inbound SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS we serve. Validates the
   * prefix, enforces the overlap rule independently per type, and either applies
   * the new prefix (REQUEST_OK) or rejects with PREFIX_OVERLAP. A malformed prefix
   * (>32 fields / >4096 bytes) closes the session with PROTOCOL_VIOLATION.
   */
  private handleIncomingPrefixUpdate(
    msg: RequestUpdate,
    replenish: SessionOutboundAction[] | undefined,
  ): SessionOutboundAction[] {
    const existingRid = msg.existingRequestId as bigint;
    const incNs = this.incomingNamespaceSubscriptions.get(existingRid);
    const incTracks = this.incomingTrackSubscriptions.get(existingRid);

    // §6.1 / §10.9.2: the original SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS must get
    // its single REQUEST_OK / REQUEST_ERROR as the FIRST response, and a prefix
    // update is only permitted for an ESTABLISHED request. A REQUEST_UPDATE before
    // we have accepted the request is a PROTOCOL_VIOLATION.
    const accepted = incNs ? incNs.isActive : incTracks?.state === 'active';
    if (!accepted) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `REQUEST_UPDATE for ${incNs ? 'SUBSCRIBE_NAMESPACE' : 'SUBSCRIBE_TRACKS'} ${existingRid} before it was accepted`,
      );
    }

    const contextError = this.validateUpdateContext22(msg.parameters, incNs ? 'SUBSCRIBE_NAMESPACE' : 'SUBSCRIBE_TRACKS');
    if (contextError) return contextError;
    const filterError = this.rejectUnsupportedRangeFilters(msg.requestId, msg.parameters);
    if (filterError) return filterError;

    // §10.9: a parameter absent from REQUEST_UPDATE leaves its value unchanged.
    // Forward on SUBSCRIBE_TRACKS changes future subscriptions only (§9.20.18).
    const forward = isDraft22(this._draftVersion) && incTracks
      ? msg.parameters.get(MessageParam.FORWARD)?.[0] : undefined;
    const prefixVals = msg.parameters.get(MessageParam.TRACK_NAMESPACE_PREFIX as bigint);
    const newPrefix = prefixVals && prefixVals.length > 0 ? prefixVals[prefixVals.length - 1] : undefined;
    if (newPrefix === undefined) {
      if (incTracks && typeof forward === 'bigint') incTracks.forward = Number(forward) as ForwardStateValue;
      const ok: RequestOk = { type: 'REQUEST_OK', requestId: msg.requestId, parameters: new Map() };
      return [this.sendControl(ok), ...(replenish ?? [])];
    }
    if (!Array.isArray(newPrefix)) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        'TRACK_NAMESPACE_PREFIX value is not a Track Namespace tuple',
      );
    }
    try {
      validateTrackNamespacePrefix(newPrefix);
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : 'Malformed Track Namespace Prefix in REQUEST_UPDATE',
      );
    }

    // Overlap is checked against OTHER subscriptions of the SAME type only
    // (§10.18/§10.19 independent overlap spaces), excluding this request itself.
    // Draft 23 allows overlapping prefixes (§3.6, §4.2).
    const overlapForbidden = !isDraft23(this._draftVersion);
    if (incNs) {
      for (const [rid, existing] of overlapForbidden ? this.incomingNamespaceSubscriptions : []) {
        if (rid === existingRid || existing.isTerminated) continue;
        if (prefixesOverlap(existing.namespacePrefix, newPrefix)) {
          return this.prefixOverlapError(msg.requestId, 'SUBSCRIBE_NAMESPACE', existingRid, replenish);
        }
      }
      incNs.updatePrefix(newPrefix, this._draftVersion);
    } else if (incTracks) {
      for (const [rid, existing] of overlapForbidden ? this.incomingTrackSubscriptions : []) {
        if (rid === existingRid) continue;
        if (prefixesOverlap(existing.trackNamespacePrefix, newPrefix)) {
          return this.prefixOverlapError(msg.requestId, 'SUBSCRIBE_TRACKS', existingRid, replenish);
        }
      }
      incTracks.trackNamespacePrefix = newPrefix;
      if (typeof forward === 'bigint') incTracks.forward = Number(forward) as ForwardStateValue;
    }

    const ok: RequestOk = { type: 'REQUEST_OK', requestId: msg.requestId, parameters: new Map() };
    return [this.sendControl(ok), ...(replenish ?? [])];
  }

  /**
   * Reject a prefix update with REQUEST_ERROR / PREFIX_OVERLAP (§10.6.2). For a
   * SUBSCRIBE_NAMESPACE, §10.9.1 requires the responder to close the bidi stream,
   * so the publisher-side state is terminated here (the I/O layer closes the
   * stream after writing the error). A SUBSCRIBE_TRACKS keeps its existing prefix.
   */
  private prefixOverlapError(
    requestId: bigint,
    kind: 'SUBSCRIBE_NAMESPACE' | 'SUBSCRIBE_TRACKS',
    existingRid: bigint,
    replenish: SessionOutboundAction[] | undefined,
  ): SessionOutboundAction[] {
    if (kind === 'SUBSCRIBE_NAMESPACE') {
      this.incomingNamespaceSubscriptions.delete(existingRid);
    }
    const err: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode: RequestErrorCode.PREFIX_OVERLAP,
      retryInterval: varint(0n),
      errorReason: `Track Namespace Prefix overlaps an existing ${kind}`,
      // draft-14 → SUBSCRIBE_NAMESPACE_ERROR. SUBSCRIBE_TRACKS is draft-18-only
      // (no draft-14 wire error), so it carries no requestKind. Ignored by 16/18.
      ...(kind === 'SUBSCRIBE_NAMESPACE' ? { requestKind: 'SUBSCRIBE_NAMESPACE' as const } : {}),
    };
    return [this.sendControl(err), ...(replenish ?? [])];
  }

  /**
   * Handle incoming TRACK_STATUS from a potential subscriber.
   *
   * §9.19: "The receiver of a TRACK_STATUS message treats it identically as if it
   * had received a SUBSCRIBE message, except it does not create downstream
   * subscription state or send any Objects."
   *
   * No SubscriptionStateMachine is created. The application responds via
   * acceptTrackStatus() or rejectTrackStatus().
   *
   * @see draft-ietf-moq-transport-16 §9.19
   */
  private handleIncomingTrackStatus(msg: TrackStatus): SessionOutboundAction[] {
    // §2.4.1: validate the Full Track Name BEFORE recording any state.
    const nameError = this.validateFullName18(msg.trackNamespace, msg.trackName);
    if (nameError) return nameError;

    // Validate incoming request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    // §3.2: reserved `.`/`.session` namespace → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(msg.trackNamespace, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    // §9.19: Do NOT create subscription state
    this.incomingTrackStatuses.set(msg.requestId as bigint, {
      namespace: msg.trackNamespace,
      name: msg.trackName,
    });

    return validated.replenish ?? [];
  }

  // ─── Subscription Operations ──────────────────────────────────────────

  /**
   * Create a new subscription.
   */
  subscribe(
    namespace: Uint8Array[],
    name: Uint8Array,
    options: SubscribeOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('subscribe');

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot create new subscriptions after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    const requestedForward = this.normalizeLocalForwardState(options.forward, 'SUBSCRIBE');
    if (options.fill !== undefined && !isDraft22(this._draftVersion)) {
      throw new RangeError(`FILL_PARAMETERS needs draft 22; this session speaks draft ${this._draftVersion}`);
    }
    // Encode before allocating: bad local options must not leave a pending request.
    const filterBytes = options.subscriptionFilter === undefined
      ? undefined : encodeSubscriptionFilter(options.subscriptionFilter, this._draftVersion);
    const fillBytes = options.fill === undefined
      ? undefined : encodeFillParameters(options.fill.filter, options.fill.groupOrder, options.fill.subscriberPriority);
    if (options.subgroupDeliveryTimeout !== undefined && !isRequestStreamDraft(this._draftVersion)) {
      throw new RangeError(`SUBGROUP_DELIVERY_TIMEOUT needs draft 18 or later; this session speaks draft ${this._draftVersion}`);
    }
    const parameters = authorizationParameters(options);

    const requestId = this.requestIdAllocator.allocate();

    const sub = SubscriptionStateMachine.createAsSubscriber(requestId, namespace, name);
    this.subscriptions.set(requestId as bigint, sub);
    this.subscriptionTracks.set(requestId as bigint, { namespace, name });

    // §9.2.2: Build subscription parameters from options
    if (options.deliveryTimeout !== undefined) {
      parameters.set(MessageParam.DELIVERY_TIMEOUT, [options.deliveryTimeout]);
      // Retain the requested value (ms) so the I/O layer can floor its terminal-
      // alias guard by it (§10.11) — the publisher may keep delivering for this
      // long after teardown, so the guard must outlive it.
      sub.requestedDeliveryTimeoutMs = Number(options.deliveryTimeout);
    }
    if (options.subgroupDeliveryTimeout !== undefined) {
      parameters.set(MessageParam.SUBGROUP_DELIVERY_TIMEOUT, [options.subgroupDeliveryTimeout]);
      // Retained for the same terminal-alias guard (§10.11).
      sub.requestedSubgroupDeliveryTimeoutMs = Number(options.subgroupDeliveryTimeout);
    }
    if (options.subscriberPriority !== undefined) {
      parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [options.subscriberPriority]);
      // Store for draft-14 SUBSCRIBE_UPDATE replay
      sub.currentPriority = options.subscriberPriority;
    }
    if (options.groupOrder !== undefined) {
      parameters.set(MessageParam.GROUP_ORDER, [options.groupOrder]);
      sub.requestedGroupOrder = options.groupOrder === 2n ? 'descending' : 'ascending';
    }
    if (requestedForward !== undefined) {
      // §9.2.2.8: FORWARD MAY appear in SUBSCRIBE — initial forward state.
      // Both peers must agree: mirror it into OUR state machine too.
      parameters.set(MessageParam.FORWARD, [varint(BigInt(requestedForward))]);
      sub.setInitialForwardState(requestedForward);
    }
    if (filterBytes !== undefined) {
      parameters.set(MessageParam.SUBSCRIPTION_FILTER, [filterBytes]);
      // Store for draft-14 SUBSCRIBE_UPDATE replay
      sub.currentFilter = filterBytes;
    }
    if (fillBytes !== undefined) {
      parameters.set(FILL_PARAMETERS, [fillBytes]);
      if (sub.forwardState === ForwardState.ACTIVE) {
        this.registerFillRequest(requestId, sub, options.fill!, options.subscriptionFilter);
      }
    }

    const subscribeMsg: Subscribe = {
      type: 'SUBSCRIBE',
      requestId,
      trackNamespace: namespace,
      trackName: name,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(subscribeMsg)],
    };
  }

  /**
   * Initiate an outbound PUBLISH. We are the publisher: this
   * allocates a Request ID, records publisher-side subscription state with the
   * advertised Track Alias (PENDING until the peer's REQUEST_OK), and produces a
   * PUBLISH control message. Draft 14/16 use the control stream; draft 18 opens
   * a dedicated bidi request stream.
   *
   * `trackAlias` is a full uint64-capable bigint; the draft-18 encoder accepts the
   * whole range, while draft-14/16 encoders still range-check it.
   *
   * @param namespace Track namespace tuple
   * @param name Track name bytes
   * @param trackAlias The Track Alias the publisher advertises for this track
   * @param options Optional PUBLISH `parameters` and draft-18 `trackProperties`
   *   (§2.5; non-empty Track Properties on draft-14/16 throw).
   * @see draft-ietf-moq-transport-14 §9.13
   * @see draft-ietf-moq-transport-16 §9.13
   * @see draft-ietf-moq-transport-18 §10.10
   */
  publish(
    namespace: Uint8Array[],
    name: Uint8Array,
    trackAlias: bigint,
    options: AuthorizationOptions & {
      parameters?: Parameters;
      trackProperties?: TrackProperties;
      /** draft-22: the accepted SUBSCRIBE_TRACKS that caused this PUBLISH. */
      subscribeTracksRequestId?: bigint;
    } = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('publish');
    this.assertNotReservedNamespace(namespace, 'publish');

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot PUBLISH after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    // Sender-side API validation must precede request-ID allocation and every
    // state mutation. The wire value is binary in every supported draft;
    // treating an arbitrary non-zero value as ACTIVE would emit a malformed
    // PUBLISH and leave a locally-authorized subscription behind if encoding
    // later rejected it.
    this.assertLocalForwardParameter(options.parameters, 'PUBLISH');
    if (options.subscribeTracksRequestId !== undefined) {
      const tracks = this.incomingTrackSubscriptions.get(options.subscribeTracksRequestId);
      if (!isDraft22(this._draftVersion) || tracks?.state !== 'active'
          || tracks.trackNamespacePrefix.length > namespace.length
          || !prefixesOverlap(tracks.trackNamespacePrefix, namespace)) {
        throw new SessionError('PUBLISH requires an active matching draft-22 SUBSCRIBE_TRACKS', 'INVALID_STATE');
      }
      // Inherit only when the caller identifies this as a resulting PUBLISH.
      // Independent publications retain publisher authority (§9.8 / §9.18.1).
      const parameters = new Map(options.parameters);
      // Delivery settings become the resulting subscription's initial policy
      // (22 sections 3.6.2 and 9.8). Authorization belongs to the sender and
      // MUST NOT be copied (9.20.2); filters not valid on PUBLISH stay local.
      for (const key of [MessageParam.GROUP_ORDER, MessageParam.SUBSCRIBER_PRIORITY,
        MessageParam.SUBSCRIPTION_FILTER, MessageParam.OBJECT_DELIVERY_TIMEOUT, MessageParam.SUBGROUP_DELIVERY_TIMEOUT]) {
        const values = tracks.parameters.get(key);
        if (values !== undefined) parameters.set(key, values);
      }
      parameters.set(MessageParam.FORWARD, [varint(BigInt(tracks.forward))]);
      // draft-23 §9.19.21: name the SUBSCRIBE_TRACKS this PUBLISH answers, since
      // overlapping SUBSCRIBE_TRACKS each get their own PUBLISH (§3.6).
      if (isDraft23(this._draftVersion)) parameters.set(SUBSCRIBE_TRACKS_ID, [varint(options.subscribeTracksRequestId)]);
      options = { ...options, parameters };
    }
    this.assertPublisherAliasAvailable(trackAlias, namespace, name);
    if (isDraft22(this._draftVersion)) {
      const error = this.validateMessageParams(options.parameters ?? new Map(), 'PUBLISH');
      if (error) throw new SessionError(error.reason, 'INVALID_STATE');
    }

    const trackProperties = this.resolveTrackProperties(options.trackProperties, 'PUBLISH');
    const parameters = authorizationParameters(options, options.parameters);

    const requestId = this.requestIdAllocator.allocate();

    const sub = SubscriptionStateMachine.createAsPublisher(requestId, namespace, name);
    sub.setOutboundPublishAlias(trackAlias);
    sub.currentPriority = varint(128n);
    // §5.1 (d18:1948): "A publisher MUST save the Largest Location
    // communicated in ... PUBLISH" — it is this subscription's Joining
    // Location, exactly as with SUBSCRIBE_OK.
    const communicated = this.extractLargestObjectParam(options.parameters);
    if (communicated) this.incomingJoiningLocations.set(requestId as bigint, communicated);
    if (isDraft22(this._draftVersion)) this.initializePublishPolicy22(sub, options.parameters ?? new Map(), trackProperties);
    // The PUBLISH's FORWARD parameter sets the subscription's initial Forward
    // State (§10.10) — the d18 joining-fetch gate consults it at establish.
    const initialForward = options.parameters?.get(MessageParam.FORWARD)?.[0];
    if (typeof initialForward === 'bigint') {
      sub.setInitialForwardState(initialForward === 0n ? ForwardState.PAUSED : ForwardState.ACTIVE);
    }
    this.outgoingPublishes.set(requestId as bigint, sub);

    const publishMsg: Publish = {
      type: 'PUBLISH',
      requestId,
      trackNamespace: namespace,
      trackName: name,
      trackAlias,
      parameters,
      trackProperties,
    };

    return {
      requestId,
      actions: [this.sendControl(publishMsg)],
    };
  }

  /** Get an outgoing PUBLISH (publisher-side) subscription by request ID. */
  getOutgoingPublish(requestId: bigint): SubscriptionStateMachine | undefined {
    return this.outgoingPublishes.get(requestId as bigint);
  }

  /**
   * Get a subscription by request ID.
   */
  getSubscription(requestId: bigint): SubscriptionStateMachine | undefined {
    return this.subscriptions.get(requestId as bigint);
  }

  /**
   * Cancel an established subscriber-side subscription.
   *
   * §2.4.2: "When a subscriber detects a Malformed Track, it MUST
   * UNSUBSCRIBE any subscription [...] for that Track from that publisher."
   *
   * @param requestId The request ID of the subscription to unsubscribe
   * @returns draft-14/16: a `send_control` action with the UNSUBSCRIBE message;
   *   draft-18: no actions (UNSUBSCRIBE was removed — the I/O layer tears down the
   *   request stream instead).
   * @see draft-ietf-moq-transport-16 §2.4.2 (Malformed Track)
   * @see draft-ietf-moq-transport-16 §5.1 (Subscription lifecycle)
   */
  unsubscribe(requestId: bigint): SessionOutboundAction[] {
    const sub = this.subscriptions.get(requestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown subscription ${requestId} for unsubscribe`,
        'INVALID_STATE',
      );
    }

    // §5.1: a subscriber may UNSUBSCRIBE from the Pending (Subscriber) OR
    // Established state. Reclaim the full state; the crossed peer SEQUENCE
    // (SUBSCRIBE_OK then PUBLISH_DONE / REQUEST_ERROR) is tolerated via the recorded
    // shadow and reclaimed deterministically (see recentlyCancelled).
    this.terminateLocalSubscriberRequest(sub);

    // draft-18 removed the UNSUBSCRIBE message; the subscriber cancels by tearing
    // down the request stream (RESET_STREAM + STOP_SENDING, §3.3.2) — the I/O layer
    // does that; emit NO control message. draft-14/16 send UNSUBSCRIBE.
    if (isRequestStreamDraft(this._draftVersion)) return [];
    return [this.sendControl({ type: 'UNSUBSCRIBE', requestId } as Unsubscribe)];
  }

  // ─── Request Update Operations ─────────────────────────────────────────

  /**
   * Roll back a REQUEST_UPDATE whose admission or write failed. Only admission
   * failure proves it unsent; a failed write may have reached the peer. The
   * update allocated a Request ID and a {@link pendingUpdates} record (drafts
   * 16/18 defer the state change to REQUEST_OK), which must be dropped so a later
   * response cannot be mis-applied to an update that never went out — and so the
   * pending map does not leak on a transport write failure. No-op once resolved.
   * (draft-14 applies the change inline with no pending record; a draft-14 update
   * send failure is a control-stream error handled session-fatally.)
   */
  rollbackRequestUpdate(requestId: bigint, unsent = false): boolean {
    this.requests.end('sent', requestId, unsent ? 'unsent' : 'ended');
    const reclaimed = this.requestIdAllocator.releaseUnsent(requestId);
    this.pendingUpdates.delete(requestId as bigint);
    this.fillRequests.delete(requestId as bigint);
    return reclaimed;
  }

  private validateUpdateContext22(params: Parameters, requestType: string): SessionOutboundAction[] | undefined {
    if (!isDraft22(this._draftVersion)) return undefined;
    for (const key of params.keys()) {
      const scopes = (isDraft23(this._draftVersion) ? VALID_PARAMS_FOR_MESSAGE_TYPE_23 : VALID_PARAMS_FOR_MESSAGE_TYPE_22).get(key);
      if (!scopes) continue;
      const prefixUpdate = key === MessageParam.TRACK_NAMESPACE_PREFIX
        && (requestType === 'SUBSCRIBE_NAMESPACE' || requestType === 'SUBSCRIBE_TRACKS');
      const subscriptionOnly = key === FILL_PARAMETERS || key === MessageParam.SUBSCRIPTION_FILTER
        || (key >= 0x25n && key <= 0x28n);
      if (!prefixUpdate && (!scopes.has(requestType) || (requestType === 'FETCH' && subscriptionOnly))) {
        return this.closeWithError(
          isDraft23(this._draftVersion) ? SessionErrorCode.INVALID_PARAMETER : SessionErrorCode.PROTOCOL_VIOLATION,
          `Parameter 0x${key.toString(16)} is out of scope for REQUEST_UPDATE on ${requestType} (9.20)`);
      }
    }
    return undefined;
  }

  /**
   * Send a REQUEST_UPDATE to modify an existing subscription.
   * The forward state is not updated locally until REQUEST_OK is received.
   * @see draft-ietf-moq-transport-16 §9.11
   */
  requestUpdate(
    existingRequestId: bigint,
    options: RequestUpdateOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('requestUpdate');
    if (options.subscriberPriority !== undefined && (options.subscriberPriority < 0n || options.subscriberPriority > 255n)) throw new RangeError('Update priority must be between 0 and 255');
    const requestedForward = this.normalizeLocalForwardState(options.forward, 'REQUEST_UPDATE');
    // draft-22 §9.1.7: never more than the peer's MAX_REQUEST_UPDATES unanswered
    // updates on one request stream; each REQUEST_OK / REQUEST_ERROR restores one.
    if (isDraft22(this._draftVersion) && this._peerMaxRequestUpdates > 0n) {
      let outstanding = 0n;
      for (const pending of this.pendingUpdates.values()) {
        if (pending.existingRequestId === (existingRequestId as bigint)) outstanding += 1n;
      }
      if (outstanding >= this._peerMaxRequestUpdates) {
        throw new SessionError(
          `${outstanding} REQUEST_UPDATEs on request ${existingRequestId} are unanswered; the peer's MAX_REQUEST_UPDATES is ${this._peerMaxRequestUpdates}`,
          'INVALID_STATE',
        );
      }
    }
    if (options.fill !== undefined && !isDraft22(this._draftVersion)) {
      throw new RangeError(`FILL_PARAMETERS needs draft 22; this session speaks draft ${this._draftVersion}`);
    }
    const parameters = authorizationParameters(options);

    // draft-18 §10.9.2: a prefix update targets an outbound SUBSCRIBE_NAMESPACE /
    // SUBSCRIBE_TRACKS request (tracked in separate maps, not `subscriptions`).
    if (this.namespaceSubscriptions.has(existingRequestId as bigint)
      || this.trackSubscriptions.has(existingRequestId as bigint)) {
      return this.requestUpdatePrefix(existingRequestId, options);
    }

    const fetch = this.fetches.get(existingRequestId);
    if (fetch) {
      if (this._draftVersion === 14 || fetch.isCompleted) throw new SessionError('FETCH is not updatable', 'INVALID_STATE');
      const allowed = new Set(['subscriberPriority', 'authTokens']);
      if (Object.keys(options).some(key => !allowed.has(key) && options[key as keyof RequestUpdateOptions] !== undefined)) {
        throw new SessionError('Only priority and authorization can update FETCH', 'INVALID_STATE');
      }
      if (options.subscriberPriority !== undefined) parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [options.subscriberPriority]);
      const requestId = this.requestIdAllocator.allocate();
      this.pendingUpdates.set(requestId, { existingRequestId, ...(options.subscriberPriority !== undefined ? { subscriberPriority: options.subscriberPriority } : {}) });
      return { requestId, actions: [this.sendControl({ type: 'REQUEST_UPDATE', requestId, existingRequestId, parameters })] };
    }
    if (this._draftVersion === 16 && this.incomingSubscriptions.get(existingRequestId)?.isPublishInitiated) {
      return this.updateIncomingSubscription(existingRequestId, options);
    }
    const sub = this.subscriptions.get(existingRequestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown subscription ${existingRequestId} for REQUEST_UPDATE`,
        'INVALID_STATE',
      );
    }

    // §10.9.2: a Track Namespace Prefix update is only valid for a
    // SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS, never a normal subscription — reject
    // it loudly rather than silently dropping the option.
    if (options.trackNamespacePrefix !== undefined) {
      throw new SessionError(
        `trackNamespacePrefix is only valid for a SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS update, not subscription ${existingRequestId}`,
        'INVALID_STATE',
      );
    }

    // draft-18 §10.12.2 contemplates REQUEST_UPDATE racing establishment
    // ("process any pending REQUEST_UPDATE messages ... before evaluating"),
    // so a d18 subscriber may update a still-PENDING subscription.
    const updatableWhilePending = isRequestStreamDraft(this._draftVersion) && sub.state === 'pending';
    if (sub.state !== 'established' && !updatableWhilePending) {
      throw new SessionError(
        `Cannot update subscription in state ${sub.state}; expected established`,
        'INVALID_STATE',
      );
    }

    const filterBytes = options.subscriptionFilter === undefined ? undefined
      : encodeSubscriptionFilter(options.subscriptionFilter, this._draftVersion);
    const fillBytes = options.fill === undefined ? undefined
      : encodeFillParameters(options.fill.filter, options.fill.groupOrder, options.fill.subscriberPriority);
    if (options.subgroupDeliveryTimeout !== undefined && !isRequestStreamDraft(this._draftVersion)) {
      throw new SessionError('subgroupDeliveryTimeout (SUBGROUP_DELIVERY_TIMEOUT, 0x06) needs draft 18 or later', 'INVALID_STATE');
    }
    const requestId = this.requestIdAllocator.allocate();

    // Build parameters
    // FORWARD parameter
    if (requestedForward !== undefined) {
      parameters.set(MessageParam.FORWARD, [varint(BigInt(requestedForward))]);
    } else if (this._draftVersion === 14) {
      // Draft-14 §9.10: Forward is a mandatory inline field.
      // Replay current value to avoid unintentional state change.
      const currentForward = varint(BigInt(sub.forwardState));
      parameters.set(MessageParam.FORWARD, [currentForward]);
    }

    // SUBSCRIBER_PRIORITY parameter
    if (options.subscriberPriority !== undefined) {
      parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [options.subscriberPriority]);
      if (this._draftVersion === 14) sub.currentPriority = options.subscriberPriority;
    } else if (this._draftVersion === 14 && sub.currentPriority !== undefined) {
      // Draft-14 §9.10: Subscriber Priority is a mandatory inline field.
      // Replay current value to avoid resetting to codec default (128).
      parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [sub.currentPriority]);
    }

    // §9.2.2.5: SUBSCRIPTION_FILTER MAY appear in REQUEST_UPDATE
    if (filterBytes !== undefined) {
      parameters.set(MessageParam.SUBSCRIPTION_FILTER, [filterBytes]);
      // Update stored filter for future draft-14 replays
      if (this._draftVersion === 14) sub.currentFilter = filterBytes;
    } else if (this._draftVersion === 14 && sub.currentFilter) {
      // Draft-14 §9.10: Start Location and End Group are mandatory inline fields.
      // If no new filter specified, replay the current filter to avoid widening.
      parameters.set(MessageParam.SUBSCRIPTION_FILTER, [sub.currentFilter]);
    }

    // §8: OBJECT/SUBGROUP_DELIVERY_TIMEOUT MAY appear in REQUEST_UPDATE. STAGE the new
    // values on the pending record (drafts 16/18 apply on REQUEST_OK; draft-14 inline
    // below) so a rejected update / write rollback cannot commit them prematurely. An
    // omitted parameter leaves the current value unchanged.
    if (options.objectDeliveryTimeout !== undefined) {
      parameters.set(MessageParam.OBJECT_DELIVERY_TIMEOUT, [options.objectDeliveryTimeout]);
    }
    if (options.subgroupDeliveryTimeout !== undefined) {
      parameters.set(MessageParam.SUBGROUP_DELIVERY_TIMEOUT, [options.subgroupDeliveryTimeout]);
    }
    if (fillBytes !== undefined) {
      parameters.set(FILL_PARAMETERS, [fillBytes]);
      this.registerFillRequest(requestId, sub, options.fill!, options.subscriptionFilter);
    }

    if (this._draftVersion === 14) {
      // Draft-14 §9.10: "There is no control message in response to a
      // SUBSCRIBE_UPDATE." Apply state changes immediately.
      if (requestedForward !== undefined) {
        sub.updateForwardState(requestedForward);
      }
      if (options.subscriptionFilter !== undefined) {
        sub.locationWindow = subscriptionWindow(options.subscriptionFilter, undefined, this._draftVersion);
      }
      if (options.objectDeliveryTimeout !== undefined) {
        sub.requestedDeliveryTimeoutMs = Number(options.objectDeliveryTimeout);
      }
    } else {
      // Draft-16/18: track pending update — ALL state (forward + timeouts) is applied
      // on REQUEST_OK, never at send (a rejected update must not commit anything).
      const pending: {
        existingRequestId: bigint; forward?: ForwardStateValue;
        objectDeliveryTimeoutMs?: number; subgroupDeliveryTimeoutMs?: number;
        subscriptionFilter?: Uint8Array; subscriberPriority?: Varint;
      } = { existingRequestId: existingRequestId as bigint };
      if (requestedForward !== undefined) {
        pending.forward = requestedForward;
      }
      if (options.objectDeliveryTimeout !== undefined) pending.objectDeliveryTimeoutMs = Number(options.objectDeliveryTimeout);
      if (options.subgroupDeliveryTimeout !== undefined) pending.subgroupDeliveryTimeoutMs = Number(options.subgroupDeliveryTimeout);
      if (options.subscriptionFilter !== undefined) {
        pending.subscriptionFilter = parameters.get(MessageParam.SUBSCRIPTION_FILTER)![0] as Uint8Array;
      }
      if (options.subscriberPriority !== undefined) pending.subscriberPriority = options.subscriberPriority;
      this.pendingUpdates.set(requestId as bigint, pending);
    }

    const updateMsg: RequestUpdate = {
      type: 'REQUEST_UPDATE',
      requestId,
      existingRequestId,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(updateMsg)],
    };
  }

  /**
   * draft-18 §10.9.2: send a REQUEST_UPDATE that changes the Track Namespace
   * Prefix of an outbound SUBSCRIBE_NAMESPACE or SUBSCRIBE_TRACKS. The update
   * rides the request's existing (continuing) bidi stream; the new prefix is
   * applied locally only when the matching REQUEST_OK arrives.
   */
  private requestUpdatePrefix(
    existingRequestId: bigint,
    options: RequestUpdateOptions,
  ): RequestResult {
    if (!isRequestStreamDraft(this._draftVersion)) {
      throw new SessionError(
        `Track Namespace Prefix REQUEST_UPDATE requires draft-18 (current draft-${this._draftVersion})`,
        'INVALID_STATE',
      );
    }
    const nsSub = this.namespaceSubscriptions.get(existingRequestId as bigint);
    const trackSub = this.trackSubscriptions.get(existingRequestId as bigint);
    const target: 'namespace' | 'tracks' = nsSub ? 'namespace' : 'tracks';

    if (nsSub && !nsSub.isActive) {
      throw new SessionError(`Cannot update SUBSCRIBE_NAMESPACE ${existingRequestId}: not active`, 'INVALID_STATE');
    }
    if (trackSub && trackSub.state !== 'active') {
      throw new SessionError(`Cannot update SUBSCRIBE_TRACKS ${existingRequestId}: not active`, 'INVALID_STATE');
    }

    const prefix = options.trackNamespacePrefix;
    const forward = this.normalizeLocalForwardState(options.forward, 'REQUEST_UPDATE');
    const supportsForward = isDraft22(this._draftVersion) && trackSub !== undefined;
    if (!prefix && !(supportsForward && forward !== undefined)) {
      throw new SessionError(
        `REQUEST_UPDATE for a ${target === 'namespace' ? 'SUBSCRIBE_NAMESPACE' : 'SUBSCRIBE_TRACKS'} requires trackNamespacePrefix`,
        'INVALID_STATE',
      );
    }
    if (forward !== undefined && !supportsForward) {
      throw new SessionError('FORWARD prefix updates require draft-22 SUBSCRIBE_TRACKS', 'INVALID_STATE');
    }
    try {
      if (prefix) validateTrackNamespacePrefix(prefix);
    } catch (e) {
      throw new SessionError(e instanceof Error ? e.message : 'Malformed Track Namespace Prefix', 'PROTOCOL_VIOLATION');
    }

    const parameters = authorizationParameters(options);
    if (prefix) parameters.set(MessageParam.TRACK_NAMESPACE_PREFIX, [prefix]);
    const requestId = this.requestIdAllocator.allocate();
    if (forward !== undefined) parameters.set(MessageParam.FORWARD, [varint(BigInt(forward))]);
    this.pendingUpdates.set(requestId as bigint, {
      existingRequestId: existingRequestId as bigint,
      ...(prefix === undefined ? {} : { namespacePrefix: prefix }),
      prefixTarget: target,
      ...(forward === undefined ? {} : { forward }),
    });
    const updateMsg: RequestUpdate = { type: 'REQUEST_UPDATE', requestId, existingRequestId, parameters };
    return { requestId, actions: [this.sendControl(updateMsg)] };
  }

  // ─── Fetch Operations ─────────────────────────────────────────────────

  /**
   * Create a new fetch request.
   */
  fetch(
    namespace: Uint8Array[],
    name: Uint8Array,
    options: FetchOptions,
  ): RequestResult {
    this.assertEstablishedOrDraining('fetch');
    const parameters = authorizationParameters(options);

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot create new fetches after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    // Build StandaloneFetch with proper Location fields per §9.16.1
    const startLocation = {
      group: options.startGroup,
      object: options.startObject,
    };
    const endLocation = {
      group: options.endGroup ?? 0n,
      object: options.endObject ?? 0n,
    };

    // §9.16: "End Location MUST specify the same or a larger Location
    // than Start Location for Standalone and Absolute Joining Fetches."
    if (
      endLocation.group < startLocation.group ||
      (endLocation.group === startLocation.group &&
        endLocation.object !== 0n && endLocation.object < startLocation.object)
    ) {
      throw new SessionError(
        `FETCH endLocation (${endLocation.group},${endLocation.object}) < startLocation (${startLocation.group},${startLocation.object}) — §9.16`,
        'INVALID_RANGE',
      );
    }

    const requestId = this.requestIdAllocator.allocate();

    const fetchSm = FetchStateMachine.createAsFetcher(
      requestId,
      options.startGroup,
      options.startObject,
      options.endGroup,
      options.endObject,
      [...namespace, name].map(bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')).join('/'),
    );
    this.fetches.set(requestId as bigint, fetchSm);

    const standaloneFetch: StandaloneFetch = {
      fetchType: 0x1,
      trackNamespace: namespace,
      trackName: name,
      startLocation,
      endLocation,
    };

    // §10.2: a requested Group Order travels as the GROUP_ORDER (0x22) parameter
    // — Ascending = 0x1, Descending = 0x2. Omitted ⇒ Ascending on decode.
    if (options.groupOrder !== undefined) {
      parameters.set(MessageParam.GROUP_ORDER, [varint(options.groupOrder === 'descending' ? 2n : 1n)]);
    }

    const fetchMsg: Fetch = {
      type: 'FETCH',
      requestId,
      fetch: standaloneFetch,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(fetchMsg)],
    };
  }

  /**
   * Create a Joining Fetch (§9.16.2 / draft-18 §10.12.2) referencing one of
   * OUR subscriptions in PENDING or ESTABLISHED state.
   *
   * The referenced subscription SHOULD use the Largest Object filter: on
   * draft-14/16 any other filter is a session-fatal PROTOCOL_VIOLATION at the
   * publisher (§9.16.2); draft-18 gates on Forward State instead (§10.12.2).
   * Joining a PENDING subscription is legal — draft-18 additionally requires
   * the publisher to buffer the fetch until the subscription resolves.
   *
   * @throws {SessionError} INVALID_STATE if `joiningRequestId` is not one of
   *   our subscriptions in PENDING/ESTABLISHED — a reference implementation
   *   never emits a request the peer is required to reject
   *   (INVALID_JOINING_REQUEST_ID).
   */
  joiningFetch(options: JoiningFetchOptions): RequestResult {
    this.assertEstablishedOrDraining('joiningFetch');
    const parameters = authorizationParameters(options);
    if (options.subscriberPriority !== undefined) {
      if (options.subscriberPriority < 0n || options.subscriberPriority > 255n) {
        throw new RangeError(`SUBSCRIBER_PRIORITY must be 0-255, got ${options.subscriberPriority}`);
      }
      parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [options.subscriberPriority]);
    }

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot create new fetches after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    // A subscription WE consume may be our outbound SUBSCRIBE or an inbound
    // PUBLISH we accepted (we are the subscriber for both) — a join may
    // reference either (§9.16.2 / d18 §10.12.2). Peer SUBSCRIBEs we SERVE are
    // not joinable by us. The eligibility matrix mirrors the publisher side:
    // draft-14 requires the subscription ESTABLISHED; 16/18 additionally
    // allow a PENDING outbound SUBSCRIBE (never a pending inbound PUBLISH —
    // it is invalid until our PUBLISH_OK establishes it).
    const inbound = this.incomingSubscriptions.get(options.joiningRequestId as bigint);
    const outbound = this.subscriptions.get(options.joiningRequestId as bigint);
    const sub = outbound ?? (inbound?.isPublishInitiated ? inbound : undefined);
    const joinable = sub !== undefined && (
      sub.state === SubscriptionState.ESTABLISHED
      || (this._draftVersion !== 14 && sub.state === SubscriptionState.PENDING && sub === outbound)
    );
    if (!joinable) {
      throw new SessionError(
        `joiningFetch: request ${options.joiningRequestId} is not a joinable subscription (draft-14: established only; 16/18: established or pending SUBSCRIBE) — §9.16.2`,
        'INVALID_STATE',
      );
    }

    const requestId = this.requestIdAllocator.allocate();
    const fetchType = options.joiningFetchType === 'absolute' ? 0x3 as const : 0x2 as const;

    const fetchSm = FetchStateMachine.createAsJoiningFetcher(requestId, {
      fetchType,
      joiningRequestId: options.joiningRequestId,
      joiningStart: options.joiningStart,
    }, sub.trackKey);
    fetchSm.currentPriority = options.subscriberPriority ?? 128n;
    this.fetches.set(requestId as bigint, fetchSm);

    // No width narrowing here: the field is vi64 on draft-18 (a peer-allocated
    // PUBLISH Request ID may exceed the QUIC-varint range), and the selected
    // draft codec enforces its own width on encode (d14/16 reject out-of-range).
    const joiningFetch: JoiningFetch = {
      fetchType,
      joiningRequestId: options.joiningRequestId,
      joiningStart: options.joiningStart,
    };

    // §10.2: a requested Group Order travels as the GROUP_ORDER (0x22) parameter.
    if (options.groupOrder !== undefined) {
      parameters.set(MessageParam.GROUP_ORDER, [varint(options.groupOrder === 'descending' ? 2n : 1n)]);
    }

    const fetchMsg: Fetch = {
      type: 'FETCH',
      requestId,
      fetch: joiningFetch,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(fetchMsg)],
    };
  }

  /**
   * Resolve an incoming Joining Fetch against the associated subscription's
   * SAVED Joining Location (§9.16.2.1; draft-18 §5.1) — the Largest Location
   * this publisher communicated in SUBSCRIBE_OK / PUBLISH / a Forward-0→1
   * REQUEST_UPDATE_OK — back-filling the publisher-side fetch state
   * machine's range and returning it. There is no app-supplied anchor and no
   * fallback: a subscription with no saved snapshot cannot be joined, and
   * the method throws so the caller rejects with REQUEST_ERROR INVALID_RANGE.
   *
   * @returns the standalone-equivalent range in the FETCH wire convention
   *   (`endLocation.object` is one-past the last delivered object), computed
   *   from the saved anchor via {@link resolveJoiningFetchRange}.
   * @throws {SessionError} INVALID_STATE for an unknown request, a
   *   standalone fetch, or a subscription with no saved Joining Location
   *   (caller maps the last to REQUEST_ERROR INVALID_RANGE);
   *   {@link RangeError} for an Absolute Joining Fetch whose start exceeds
   *   the largest group (same INVALID_RANGE mapping per §9.16.3).
   */
  resolveIncomingJoiningFetch(
    requestId: bigint,
  ): { startLocation: { group: bigint; object: bigint }; endLocation: { group: bigint; object: bigint } } {
    const fetchSm = this.incomingFetches.get(requestId as bigint);
    if (!fetchSm || !fetchSm.isJoining) {
      throw new SessionError(
        `resolveIncomingJoiningFetch: request ${requestId} is not an incoming joining fetch`,
        'INVALID_STATE',
      );
    }
    const joining = fetchSm.joining!;
    // §5.1 (d16:1381 / d18:1948): the SAVED Joining Location — the Largest
    // Location this publisher communicated in SUBSCRIBE_OK (or a d18 Forward
    // 0→1 REQUEST_UPDATE_OK) — is the ONLY valid join anchor. There is
    // deliberately no caller-supplied fallback: a later head can gap or
    // overlap the subscription's delivery boundary, and a subscription whose
    // SUBSCRIBE_OK communicated no Largest has no Joining Location at all —
    // the compliant response to its join is REQUEST_ERROR INVALID_RANGE
    // (which this throw lets the caller map to).
    const anchor = this.incomingJoiningLocations.get(joining.joiningRequestId as bigint);
    if (!anchor) {
      throw new SessionError(
        `resolveIncomingJoiningFetch: subscription ${joining.joiningRequestId} has no saved Joining Location (no LARGEST_OBJECT was communicated) — reject the join with INVALID_RANGE`,
        'INVALID_STATE',
      );
    }
    const range = resolveJoiningFetchRange(
      { fetchType: joining.fetchType, joiningStart: joining.joiningStart },
      anchor,
      { draftVersion: this.draftVersion },
    );
    fetchSm.setResolvedRange(
      range.startLocation.group,
      range.startLocation.object,
      range.endLocation.group,
      range.endLocation.object,
    );
    return range;
  }

  /**
   * Get a fetch by request ID.
   */
  getFetch(requestId: bigint): FetchStateMachine | undefined {
    return this.fetches.get(requestId as bigint);
  }

  /**
   * Cancel an outgoing fetch request, transitioning the fetch to COMPLETED.
   *
   * draft-14/16: returns a FETCH_CANCEL to send on the control stream.
   *   §9.18: "A subscriber sends a FETCH_CANCEL message to a publisher to
   *   indicate it is no longer interested in receiving objects for the fetch
   *   identified by the 'Request ID'."
   *   §5.2: "A subscriber keeps FETCH state until it sends FETCH_CANCEL,
   *   receives REQUEST_ERROR, or receives a FIN or RESET_STREAM for the FETCH
   *   data stream."
   *
   * draft-18: FETCH_CANCEL was removed (§3.3.2); this marks the fetch completed
   * and returns NO actions — the I/O layer cancels the request + data streams
   * (STOP_SENDING / RESET_STREAM).
   *
   * @see draft-ietf-moq-transport-16 §5.2, §9.18; draft-ietf-moq-transport-18 §3.3.2
   */
  fetchCancel(requestId: bigint): SessionOutboundAction[] {
    const fetch = this.fetches.get(requestId as bigint);
    if (!fetch) {
      throw new SessionError(
        `Unknown fetch ${requestId} for FETCH_CANCEL`,
        'INVALID_STATE',
      );
    }

    // Capture the phase BEFORE sendFetchCancel transitions the SM.
    const established = fetch.isTransferring;
    fetch.sendFetchCancel();
    this.requests.end('sent', requestId);

    // Drop the fetch from tracking. Record a crossed-message shadow ONLY for a
    // Pending FETCH cancellation: a transferring FETCH has received its
    // FETCH_OK, so no crossed FETCH_OK is possible and — §5.2 — no REQUEST_ERROR is
    // legal after the OK, so an established fetch needs no shadow at all. The pending
    // shadow is ONE-SHOT (the first crossed FETCH_OK / REQUEST_ERROR reclaims it),
    // sparing the now-COMPLETED state machine an assertion-close on a crossed message.
    this.fetches.delete(requestId as bigint);
    if (!established) this.recordCancellation(requestId, 'fetch', false);

    if (isRequestStreamDraft(this._draftVersion)) {
      // draft-18 removed the FETCH_CANCEL control message (§3.3.2): cancellation
      // is STOP_SENDING / RESET_STREAM on the request + data streams, performed by
      // the I/O layer. No control message is emitted.
      return [];
    }

    const fetchCancelMsg: FetchCancel = {
      type: 'FETCH_CANCEL',
      requestId,
    };

    return [this.sendControl(fetchCancelMsg)];
  }

  /**
   * §5.2: the fetcher keeps FETCH state until it sends FETCH_CANCEL, receives
   * REQUEST_ERROR, or the FETCH data stream FINs/resets. The I/O layer calls this on
   * that data-stream close to RECLAIM the completed outgoing fetch (bounded — the
   * fetch is done, no crossed control response is expected after a clean end).
   * No-op if the fetch is already gone.
   */
  handleFetchStreamFinished(requestId: bigint): void {
    const fetch = this.fetches.get(requestId as bigint);
    if (!fetch) return;
    // Malformed-Track cancellation owns the request reset. A locally discarded
    // reader must not reclaim that state and turn the reset into a clean FIN.
    if (isRequestStreamDraft(this._draftVersion) && fetch.isCompleted) return;
    // §10.13: the data stream ended. Reclaim only once the FETCH_OK response has
    // ALSO been seen; if it has NOT arrived yet, KEEP the fetch so a later FETCH_OK
    // is matched (not treated as an unknown-request §9.1 close). handleFetchOk
    // reclaims when it lands after the data.
    fetch.markDataFinished();
    if (fetch.isFetcherComplete) this.fetches.delete(requestId as bigint);
  }

  /**
   * PUBLISHER side: the response stream for an incoming FETCH has closed (§10.13).
   * §10.13 lets the data stream close BEFORE FETCH_OK is sent, so RECLAIM only once
   * BOTH are done; otherwise keep the fetch so a later acceptFetch still finds it.
   * No-op if already gone.
   */
  reclaimServedFetch(requestId: bigint): void {
    const fetch = this.incomingFetches.get(requestId as bigint);
    if (!fetch) return;
    fetch.markDataFinished();
    if (fetch.isPublisherComplete) this.incomingFetches.delete(requestId as bigint);
  }

  // ─── Track Alias Operations ───────────────────────────────────────────

  /**
   * Get track info by alias.
   */
  getTrackByAlias(alias: bigint) {
    return this.trackAliases.getByAlias(alias);
  }

  /** Live subscriber-side requests sharing one peer-assigned Track Alias. */
  getSubscriberRequestsForAlias(alias: bigint): SubscriptionStateMachine[] {
    const result: SubscriptionStateMachine[] = [];
    const owners = this.trackAliases.ownerView(alias);
    if (!owners) return result;
    for (const id of owners) {
      const sub = this.subscriptions.get(id) ?? this.incomingSubscriptions.get(id);
      if (sub && !sub.isTerminated) result.push(sub);
    }
    return result;
  }

  // ─── Namespace Discovery Operations ──────────────────────────────────

  /**
   * Create a new namespace subscription.
   * Returns an open_namespace_stream action — the adapter should open a bidi
   * stream, send the SUBSCRIBE_NAMESPACE message on it, and associate the
   * stream with the requestId for routing future messages.
   * @see draft-ietf-moq-transport-16 §6.1, §9.25
   */
  subscribeNamespace(
    namespacePrefix: Uint8Array[],
    subscribeOptions: Varint = varint(0n),
    options: AuthorizationOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('subscribeNamespace');
    const parameters = authorizationParameters(options);

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot create new namespace subscriptions after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    const requestId = this.requestIdAllocator.allocate();

    const nsSm = NamespaceStateMachine.createAsSubscriber(requestId, namespacePrefix);
    this.namespaceSubscriptions.set(requestId as bigint, nsSm);

    const subscribeMsg: SubscribeNamespace = {
      type: 'SUBSCRIBE_NAMESPACE',
      requestId,
      trackNamespacePrefix: namespacePrefix,
      ...(this._draftVersion === 14 ? {} : { subscribeOptions }),
      parameters,
    };

    if (this._draftVersion === 14) {
      // Draft-14 §9.28: SUBSCRIBE_NAMESPACE is sent on the control stream
      return {
        requestId,
        actions: [this.sendControl(subscribeMsg)],
      };
    }

    // Draft-16 §6.1: SUBSCRIBE_NAMESPACE opens a bidi stream
    this.requests.message(subscribeMsg, 'sent', this._draftVersion);
    const action: OpenNamespaceStreamAction = {
      type: 'open_namespace_stream',
      requestId,
      message: subscribeMsg,
    };

    return {
      requestId,
      actions: [action],
    };
  }

  // ─── SUBSCRIBE_TRACKS Operations (draft-18 §10.19) ───────────────────

  /**
   * Create a SUBSCRIBE_TRACKS request (draft-18 §10.19): ask a publisher for
   * PUBLISH messages for all tracks within matching namespaces. Like
   * SUBSCRIBE_NAMESPACE, it travels on a CONTINUING bidi request stream; the
   * I/O layer opens the stream and routes the first REQUEST_OK / REQUEST_ERROR
   * plus follow-up PUBLISH_BLOCKED messages.
   */
  subscribeTracks(namespacePrefix: Uint8Array[], options: AuthorizationOptions = {}): RequestResult {
    this.assertEstablishedOrDraining('subscribeTracks');
    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot create new track subscriptions after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }
    if (!isRequestStreamDraft(this._draftVersion)) {
      throw new SessionError('SUBSCRIBE_TRACKS is a draft-18 message', 'INVALID_STATE');
    }

    const parameters = authorizationParameters(options);
    const requestId = this.requestIdAllocator.allocate();
    this.trackSubscriptions.set(requestId as bigint, {
      trackNamespacePrefix: namespacePrefix,
      state: 'pending',
      blockedTracks: [],
      forward: ForwardState.ACTIVE,
    });

    const msg: SubscribeTracks = {
      type: 'SUBSCRIBE_TRACKS',
      requestId,
      trackNamespacePrefix: namespacePrefix,
      parameters,
    };
    return { requestId, actions: [this.sendControl(msg)] };
  }

  /** Get a SUBSCRIBE_TRACKS request's local state by Request ID. */
  getTrackSubscription(requestId: bigint): TrackSubscriptionState | undefined {
    return this.trackSubscriptions.get(requestId as bigint);
  }

  /**
   * Handle a message received on a SUBSCRIBE_TRACKS response stream AFTER the
   * first REQUEST_OK — i.e. PUBLISH_BLOCKED (§10.20). The first REQUEST_OK /
   * REQUEST_ERROR is routed through the normal stamped pipeline, not here.
   */
  handleSubscribeTracksStreamMessage(requestId: bigint, msg: ControlMessage): SessionOutboundAction[] {
    const ts = this.trackSubscriptions.get(requestId as bigint);
    if (!ts) {
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown request ID ${requestId} for SUBSCRIBE_TRACKS stream message`,
      );
    }
    if (msg.type === 'PUBLISH_BLOCKED') {
      if (ts.state !== 'active') {
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          'PUBLISH_BLOCKED received before SUBSCRIBE_TRACKS was accepted',
        );
      }
      const pb = msg as PublishBlocked;
      ts.blockedTracks.push({ trackNamespaceSuffix: pb.trackNamespaceSuffix, trackName: pb.trackName });
      return [];
    }
    return this.closeWithError(
      SessionErrorCode.PROTOCOL_VIOLATION,
      `Unexpected ${msg.type} on a SUBSCRIBE_TRACKS response stream`,
    );
  }

  /** Handle FIN / reset on a SUBSCRIBE_TRACKS response stream — terminate it. */
  handleSubscribeTracksStreamClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('sent', requestId);
    const ts = this.trackSubscriptions.get(requestId as bigint);
    if (!ts) return [];
    ts.state = 'terminated';
    this.trackSubscriptions.delete(requestId as bigint);
    return [];
  }

  // ─── PUBLISH_NAMESPACE Operations (§6.2) ──────────────────────────────

  /**
   * Advertise a namespace that this endpoint can publish on.
   *
   * Sends PUBLISH_NAMESPACE on the control stream. The peer responds
   * with PUBLISH_NAMESPACE_OK or PUBLISH_NAMESPACE_ERROR.
   *
   * @param namespace The namespace to advertise
   * @returns The request ID and actions to execute
   * @see draft-ietf-moq-transport-16 §6.2
   */
  publishNamespace(
    namespace: Uint8Array[],
    options: AuthorizationOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('publishNamespace');
    this.assertNotReservedNamespace(namespace, 'publishNamespace');
    const parameters = authorizationParameters(options);

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot send PUBLISH_NAMESPACE after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    const requestId = this.requestIdAllocator.allocate();
    this.publishedNamespaces.set(requestId as bigint, {
      namespace,
      state: 'pending',
    });

    const publishNsMsg: PublishNamespace = {
      type: 'PUBLISH_NAMESPACE',
      requestId,
      trackNamespace: namespace,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(publishNsMsg)],
    };
  }

  /**
   * Withdraw an accepted namespace — stops serving new subscriptions.
   *
   * draft-14/16: emits PUBLISH_NAMESPACE_DONE on the control stream.
   * draft-18: PUBLISH_NAMESPACE_DONE was removed; withdrawal is a cancellation of
   * the PUBLISH_NAMESPACE request stream (§3.3.2). This method only terminates
   * local state and returns NO send_control action — the I/O layer cancels the
   * request stream.
   *
   * @param requestId The request ID from publishNamespace()
   * @throws If requestId is unknown or namespace is not yet accepted
   * @see draft-ietf-moq-transport-16 §9.22, draft-ietf-moq-transport-18 §3.3.2
   */
  publishNamespaceDone(requestId: bigint): SessionOutboundAction[] {
    this.assertEstablishedOrDraining('publishNamespaceDone');

    const entry = this.publishedNamespaces.get(requestId as bigint);
    if (!entry) {
      throw new SessionError(
        `Unknown request ID ${requestId} for publishNamespaceDone`,
        'INVALID_STATE',
      );
    }
    if (entry.state !== 'active') {
      throw new SessionError(
        `Cannot withdraw pending namespace (requestId=${requestId})`,
        'INVALID_STATE',
      );
    }

    this.publishedNamespaces.delete(requestId as bigint);

    // draft-18 §3.3.2: no PUBLISH_NAMESPACE_DONE on the wire — withdrawal is a
    // request-stream cancellation handled by the I/O layer. Terminate state only.
    if (isRequestStreamDraft(this._draftVersion)) {
      return [];
    }

    // v16 §9.22: PUBLISH_NAMESPACE_DONE { RequestID }
    // v14 §9.26: PUBLISH_NAMESPACE_DONE { TrackNamespace (tuple) }
    const msg: PublishNamespaceDone = this._draftVersion === 14
      ? { type: 'PUBLISH_NAMESPACE_DONE', trackNamespace: entry.namespace }
      : { type: 'PUBLISH_NAMESPACE_DONE', requestId };

    return [this.sendControl(msg)];
  }

  // ─── TRACK_STATUS Operations (§9.19) ──────────────────────────────────

  /**
   * Send a TRACK_STATUS request to query the current status of a track.
   *
   * §9.19: "A potential subscriber sends a TRACK_STATUS message on the control
   * stream to obtain information about the current status of a given track."
   *
   * Does NOT create subscription state. Response arrives via REQUEST_OK or REQUEST_ERROR.
   * The publisher does not send PUBLISH_DONE, and the subscriber cannot send
   * REQUEST_UPDATE or UNSUBSCRIBE for this request.
   *
   * @see draft-ietf-moq-transport-16 §9.19
   */
  trackStatus(
    namespace: Uint8Array[],
    name: Uint8Array,
    options: AuthorizationOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('trackStatus');
    const parameters = authorizationParameters(options);

    if (this._state === SessionState.DRAINING) {
      throw new SessionDrainingError(
        'Cannot send TRACK_STATUS after GOAWAY; session is DRAINING',
        this._newSessionUri ?? '',
      );
    }

    const requestId = this.requestIdAllocator.allocate();

    // §9.19: No subscription state created
    this.pendingTrackStatuses.set(requestId as bigint, { namespace, name });

    const trackStatusMsg: TrackStatus = {
      type: 'TRACK_STATUS',
      requestId,
      trackNamespace: namespace,
      trackName: name,
      parameters,
    };

    return {
      requestId,
      actions: [this.sendControl(trackStatusMsg)],
    };
  }

  /**
   * Resolve Track Properties (§2.5) for an outbound message. The `trackProperties`
   * send API is draft-18-only: draft-14/16 carry the legacy "Track Extensions" but
   * this API does not target them, so non-empty Track Properties on draft-14/16
   * throw rather than being silently encoded. Returns the map to attach (possibly
   * empty).
   */
  private resolveTrackProperties(trackProperties: TrackProperties | undefined, context: string): TrackProperties {
    const props = trackProperties ?? new Map();
    if (!isRequestStreamDraft(this._draftVersion) && props.size > 0) {
      throw new SessionError(
        `Track Properties on ${context} require draft-18 (current draft-${this._draftVersion})`,
        'INVALID_STATE',
      );
    }
    const fault = this.receivedTrackPropertyFault(props);
    if (fault) throw new SessionError(`${context}: ${fault}`, 'INVALID_STATE');
    return props;
  }

  /**
   * Accept an incoming TRACK_STATUS request (publisher-side, TRACK_STATUS_OK).
   *
   * §9.19: "If successful, the publisher responds with a REQUEST_OK message
   * with the same parameters it would have set in a SUBSCRIBE_OK." draft-18 also
   * allows Track Properties (§2.5) on the TRACK_STATUS_OK.
   *
   * Backwards-compatible: the second argument may be the legacy `Parameters` map,
   * or a {@link TrackStatusAcceptOptions} carrying `parameters` and/or
   * `trackProperties`. Non-empty Track Properties on draft-14/16 throw (no such
   * field exists on the wire there).
   *
   * @see draft-ietf-moq-transport-16 §9.19, draft-ietf-moq-transport-18 §10.14
   */
  acceptTrackStatus(
    requestId: bigint,
    paramsOrOptions: Parameters | TrackStatusAcceptOptions = new Map(),
  ): SessionOutboundAction[] {
    const entry = this.incomingTrackStatuses.get(requestId as bigint);
    if (!entry) {
      throw new SessionError(
        `Unknown incoming TRACK_STATUS ${requestId}`,
        'INVALID_STATE',
      );
    }

    // The legacy second arg is a Parameters Map; otherwise it is an options object.
    const opts: TrackStatusAcceptOptions =
      paramsOrOptions instanceof Map ? { parameters: paramsOrOptions } : paramsOrOptions;
    const parameters = opts.parameters ?? new Map();
    const trackProperties = this.resolveTrackProperties(opts.trackProperties, 'TRACK_STATUS_OK');

    this.incomingTrackStatuses.delete(requestId as bigint);

    const requestOk: RequestOk = {
      type: 'REQUEST_OK',
      requestId,
      parameters,
      // Carry Track Properties only when present; the codec encodes an empty
      // block as zero bytes regardless, but keeping it absent is cleaner for
      // draft-14/16 (whose codec has no Track Properties field).
      ...(trackProperties.size > 0 ? { trackProperties } : {}),
    };

    return [this.sendControl(requestOk)];
  }

  /**
   * Reject an incoming TRACK_STATUS request (publisher-side).
   *
   * §9.19: "A publisher responds to a failed TRACK_STATUS with an
   * appropriate REQUEST_ERROR message."
   *
   * @see draft-ietf-moq-transport-16 §9.19
   */
  rejectTrackStatus(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction[] {
    const entry = this.incomingTrackStatuses.get(requestId as bigint);
    if (!entry) {
      throw new SessionError(
        `Unknown incoming TRACK_STATUS ${requestId}`,
        'INVALID_STATE',
      );
    }

    this.incomingTrackStatuses.delete(requestId as bigint);

    const requestError: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode,
      retryInterval: varint(0n),
      errorReason,
      requestKind: 'TRACK_STATUS', // draft-14 → TRACK_STATUS_ERROR; ignored by 16/18
    };

    return [this.sendControl(requestError)];
  }

  /**
   * Get an incoming TRACK_STATUS request by request ID.
   * @see draft-ietf-moq-transport-16 §9.19
   */
  getIncomingTrackStatus(requestId: bigint): { namespace: Uint8Array[]; name: Uint8Array } | undefined {
    return this.incomingTrackStatuses.get(requestId as bigint);
  }

  /**
   * Get a still-pending OUTGOING TRACK_STATUS request (one we sent, awaiting its
   * REQUEST_OK / REQUEST_ERROR). Cleared once the response is handled.
   * @see draft-ietf-moq-transport-16 §9.19
   */
  getPendingTrackStatus(requestId: bigint): { namespace: Uint8Array[]; name: Uint8Array } | undefined {
    return this.pendingTrackStatuses.get(requestId as bigint);
  }

  /**
   * Handle a message received on a namespace discovery bidi stream.
   * The adapter routes messages by the requestId associated with the stream.
   * @see draft-ietf-moq-transport-16 §6.1
   */
  /**
   * Handle a FIN / reset on a SUBSCRIBE_NAMESPACE response stream.
   *
   * §6.1 / §10.18: "When a subscriber receives a stream reset or FIN on a
   * SUBSCRIBE_NAMESPACE response stream, it SHOULD treat this as though each
   * active namespace received a NAMESPACE_DONE." We terminate the (subscriber)
   * namespace subscription and drop it. No-op for an unknown / already-terminated
   * request.
   */
  handleNamespaceStreamClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('sent', requestId);
    const nsSm = this.namespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) return [];
    if (nsSm.isActive) {
      nsSm.handleNamespaceDone(); // ACTIVE → TERMINATED (treat actives as done)
    }
    this.namespaceSubscriptions.delete(requestId as bigint);
    return [];
  }

  /** Admit a draft-16 namespace opener and reject unsupported serving (§4 / §6.1). */
  handleNamespaceStreamRequest(msg: SubscribeNamespace): SessionOutboundAction[] {
    this.requests.message(msg, 'received', this._draftVersion);
    if (this._draftVersion !== 16
        || (this._state !== SessionState.ESTABLISHED && this._state !== SessionState.DRAINING)
        || msg.type !== 'SUBSCRIBE_NAMESPACE') {
      return this.closeWithError(SessionErrorCode.PROTOCOL_VIOLATION, 'Invalid namespace stream opener');
    }
    const paramError = this.validateControlMessageParams(msg);
    if (paramError) return this.closeWithError(paramError.error, paramError.reason);
    if (msg.subscribeOptions !== 0n && msg.subscribeOptions !== 1n && msg.subscribeOptions !== 2n) {
      return this.closeWithError(SessionErrorCode.PROTOCOL_VIOLATION, 'Invalid SUBSCRIBE_NAMESPACE Subscribe Options (9.24)');
    }
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;
    try {
      validateTrackNamespacePrefix(msg.trackNamespacePrefix);
    } catch (error) {
      return this.closeWithError(SessionErrorCode.PROTOCOL_VIOLATION,
        error instanceof Error ? error.message : 'Malformed namespace prefix');
    }
    return [...this.handleUnsupportedControlMessage(msg), ...(validated.replenish ?? [])];
  }

  handleNamespaceStreamMessage(
    requestId: bigint,
    msg: ControlMessage,
  ): SessionOutboundAction[] {
    this.requests.message({ ...msg, requestId } as ControlMessage, 'received', this._draftVersion);
    const nsSm = this.namespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) {
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown request ID ${requestId} for namespace stream message`,
      );
    }

    switch (msg.type) {
      case 'REQUEST_OK':
        nsSm.handleRequestOk();
        return [];

      case 'REQUEST_ERROR': {
        const errMsg = msg as RequestErrorMsg;
        nsSm.handleRequestError(errMsg.errorCode, errMsg.errorReason);
        return [];
      }

      case 'NAMESPACE': {
        const nsMsg = msg as Namespace;
        // §2.4.1: Combined prefix + suffix must satisfy namespace constraints
        const nsValidationError = this.validateCombinedNamespace(
          nsSm.namespacePrefix, nsMsg.trackNamespaceSuffix,
        );
        if (nsValidationError) return nsValidationError;
        // draft-23 §9.15: NAMESPACE carries Parameters, but none are defined for it.
        if (isDraft23(this._draftVersion) && (nsMsg.parameters?.size ?? 0) > 0) {
          const paramError = this.validateMessageParams(nsMsg.parameters!, 'NAMESPACE');
          if (paramError) return this.closeWithError(paramError.error, paramError.reason);
        }
        nsSm.handleNamespace(nsMsg.trackNamespaceSuffix);
        return [];
      }

      case 'NAMESPACE_DONE': {
        const ndMsg = msg as NamespaceDone;
        // §2.4.1: Combined prefix + suffix must satisfy namespace constraints
        const ndValidationError = this.validateCombinedNamespace(
          nsSm.namespacePrefix, ndMsg.trackNamespaceSuffix,
        );
        if (ndValidationError) return ndValidationError;
        // §6.1: "If a subscriber receives a NAMESPACE_DONE before the
        // corresponding NAMESPACE, it MUST close the session with a
        // 'PROTOCOL_VIOLATION'."
        if (!nsSm.hasDiscoveredSuffix(ndMsg.trackNamespaceSuffix)) {
          return this.closeWithError(
            // draft-23 §12.2: a message in the wrong order is UNEXPECTED_MESSAGE.
            isDraft23(this._draftVersion) ? SessionErrorCode.UNEXPECTED_MESSAGE : SessionErrorCode.PROTOCOL_VIOLATION,
            `NAMESPACE_DONE for suffix not previously announced via NAMESPACE (§6.1)`,
          );
        }
        // DONE withdraws only this suffix; discovery continues (d16 §9.23,
        // d18 §10.17–10.18, d22 §4.2).
        nsSm.withdrawNamespace(ndMsg.trackNamespaceSuffix);
        return [];
      }

      default:
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          `Unexpected message type ${msg.type} on namespace stream`,
        );
    }
  }

  /**
   * Get a namespace subscription by request ID.
   */
  getNamespaceSubscription(requestId: bigint): NamespaceStateMachine | undefined {
    return this.namespaceSubscriptions.get(requestId as bigint);
  }

  // ─── Namespace Discovery on Control Stream ──────────────────────────

  /**
   * Handle incoming PUBLISH_NAMESPACE on the control stream.
   *
   * §6.2 (v14 + v16): "A subscriber MUST send exactly one
   * [PUBLISH_NAMESPACE_OK / PUBLISH_NAMESPACE_ERROR | REQUEST_OK /
   * REQUEST_ERROR] in response to a PUBLISH_NAMESPACE."
   *
   * Draft-14 (§9.23 / §9.25): ack via `PUBLISH_NAMESPACE_OK` /
   *   `PUBLISH_NAMESPACE_ERROR (UNINTERESTED 0x4)`.
   * Draft-16 (§6.2 / §9.20): ack via `REQUEST_OK` / `REQUEST_ERROR`.
   *
   * Behavior:
   * - Match found (we previously sent SUBSCRIBE_NAMESPACE with a matching
   *   prefix): record namespace, ack OK, notify_namespace under that
   *   subscription's requestId.
   * - No match:
   *   - v14: ack UNINTERESTED (preserves existing v14 semantics).
   *   - v16: ack OK and notify_namespace under the publisher's requestId.
   *     Per §6.2 a publisher MAY push PUBLISH_NAMESPACE without a prior
   *     SUBSCRIBE_NAMESPACE; the application layer decides interest.
   *
   * @see draft-ietf-moq-transport-14 §9.23, §6.2
   * @see draft-ietf-moq-transport-16 §9.20, §6.2
   */
  private handleIncomingPublishNamespace(msg: PublishNamespace): SessionOutboundAction[] {
    // §2.4.1: validate the Track Namespace BEFORE creating any namespace state.
    const nsError = this.validateNamespace18(msg.trackNamespace);
    if (nsError) return nsError;

    // Validate incoming request ID and auto-replenish MAX_REQUEST_ID §9.5
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    // §3.2: reserved `.`/`.session` namespace → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(msg.trackNamespace, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    const match = this.findNamespaceSubscriptionByPrefix(msg.trackNamespace);
    const isV14 = this._draftVersion === 14;

    if (!match) {
      if (isV14) {
        // §9.25: UNINTERESTED (0x4) — "The namespace is not of interest."
        const errorMsg: PublishNamespaceError = {
          type: 'PUBLISH_NAMESPACE_ERROR',
          requestId: msg.requestId,
          errorCode: varint(0x4n),
          errorReason: 'No matching namespace subscription',
        };
        return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
      }
      // v16: surface to application + ack OK. The publisher's requestId
      // is the dispatch key (no internal namespace subscription exists).
      const okMsg: RequestOk = {
        type: 'REQUEST_OK',
        requestId: msg.requestId,
        parameters: new Map(),
      };
      const notifyAction: NotifyNamespaceAction = {
        type: 'notify_namespace',
        requestId: msg.requestId,
        message: msg,
      };
      // draft-18: track the inbound announce so a stream FIN/reset can withdraw it.
      if (isRequestStreamDraft(this._draftVersion)) {
        this.incomingPublishNamespaces.set(msg.requestId as bigint, { namespace: msg.trackNamespace });
      }
      return [this.sendControl(okMsg), notifyAction, ...(validated.replenish ?? [])];
    }

    // Match found — record the announced namespace. Draft 23 allows overlapping
    // namespace subscriptions (§4.2), so every one that matches sees it.
    const matches = isDraft23(this._draftVersion) ? this.findNamespaceSubscriptionsByPrefix(msg.trackNamespace) : [match];
    for (const m of matches) m.nsSm.handleNamespace(msg.trackNamespace);
    if (isRequestStreamDraft(this._draftVersion)) {
      this.incomingPublishNamespaces.set(msg.requestId as bigint, { namespace: msg.trackNamespace });
    }

    const okMsg: ControlMessage = isV14
      ? { type: 'PUBLISH_NAMESPACE_OK', requestId: msg.requestId }
      : { type: 'REQUEST_OK', requestId: msg.requestId, parameters: new Map() };

    const notifyActions: NotifyNamespaceAction[] = matches.map((m) => ({
      type: 'notify_namespace',
      requestId: m.nsSm.requestId,
      message: msg,
    }));

    return [this.sendControl(okMsg), ...notifyActions, ...(validated.replenish ?? [])];
  }

  /**
   * Withdraw an inbound PUBLISH_NAMESPACE on a FIN/reset of its request stream
   * (draft-18 §3.3.2 — PUBLISH_NAMESPACE_DONE was removed). If we tracked the
   * announce, drop it and withdraw it from any matching namespace subscription.
   * No-op if no state exists for `requestId` (e.g. already withdrawn). Returns no
   * outbound actions — the withdrawal signal is the stream close itself.
   *
   * @see draft-ietf-moq-transport-18 §3.3.2
   */
  handleInboundPublishNamespaceClosed(requestId: bigint): SessionOutboundAction[] {
    const entry = this.incomingPublishNamespaces.get(requestId as bigint);
    if (!entry) return [];
    this.incomingPublishNamespaces.delete(requestId as bigint);
    const matches = isDraft23(this._draftVersion)
      ? this.findNamespaceSubscriptionsByPrefix(entry.namespace)
      : [this.findNamespaceSubscriptionByPrefix(entry.namespace)];
    for (const match of matches) match?.nsSm.withdrawNamespace(entry.namespace);
    return [];
  }

  // ─── Inbound SUBSCRIBE_NAMESPACE (publisher side, draft-18 §10.18) ─────────

  /**
   * Handle an incoming SUBSCRIBE_NAMESPACE (we are the publisher). Validates the
   * Request ID (d18 inbound policy) and the prefix, then either:
   *   - rejects an overlapping prefix with REQUEST_ERROR / PREFIX_OVERLAP (NOT a
   *     session close — the request simply fails); or
   *   - creates a PENDING publisher-side {@link NamespaceStateMachine} and returns
   *     no response, leaving accept/reject to the application.
   * A malformed prefix or params closes the session with PROTOCOL_VIOLATION.
   *
   * @see draft-ietf-moq-transport-18 §10.18
   */
  private handleIncomingSubscribeNamespace(msg: SubscribeNamespace): SessionOutboundAction[] {
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    // Malformed prefix (>32 fields or >4096 bytes) → PROTOCOL_VIOLATION.
    try {
      validateTrackNamespacePrefix(msg.trackNamespacePrefix);
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : 'Malformed SUBSCRIBE_NAMESPACE prefix',
      );
    }

    // §3.2: reserved `.`/`.session` prefix → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(msg.trackNamespacePrefix, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    // Reject a prefix that overlaps an existing non-terminated incoming sub.
    // Draft 23 allows overlapping SUBSCRIBE_NAMESPACE prefixes (§4.2).
    for (const existing of isDraft23(this._draftVersion) ? [] : this.incomingNamespaceSubscriptions.values()) {
      if (existing.isTerminated) continue;
      if (prefixesOverlap(existing.namespacePrefix, msg.trackNamespacePrefix)) {
        const errorMsg: RequestErrorMsg = {
          type: 'REQUEST_ERROR',
          requestId: msg.requestId,
          errorCode: RequestErrorCode.PREFIX_OVERLAP,
          retryInterval: varint(0n),
          errorReason: 'Track Namespace Prefix overlaps an existing SUBSCRIBE_NAMESPACE',
          requestKind: 'SUBSCRIBE_NAMESPACE', // draft-14 → SUBSCRIBE_NAMESPACE_ERROR; ignored by 16/18
        };
        return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
      }
    }

    const nsSm = NamespaceStateMachine.createAsPublisher(msg.requestId as bigint, msg.trackNamespacePrefix);
    this.incomingNamespaceSubscriptions.set(msg.requestId as bigint, nsSm);
    // No auto-ack — the application accepts/rejects via accept/rejectSubscribeNamespace.
    return validated.replenish ?? [];
  }

  /**
   * Accept an incoming SUBSCRIBE_NAMESPACE: send REQUEST_OK and move the
   * publisher-side machine PENDING → ACTIVE. The request stream stays open for
   * NAMESPACE / NAMESPACE_DONE announcements.
   */
  acceptSubscribeNamespace(requestId: bigint, params: Parameters = new Map()): SessionOutboundAction[] {
    const nsSm = this.incomingNamespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_NAMESPACE ${requestId}`, 'INVALID_STATE');
    }
    nsSm.sendRequestOk(); // PENDING → ACTIVE
    const requestOk: RequestOk = { type: 'REQUEST_OK', requestId, parameters: params };
    return [this.sendControl(requestOk)];
  }

  /**
   * Reject an incoming SUBSCRIBE_NAMESPACE: send REQUEST_ERROR and drop the
   * publisher-side state. The I/O layer FINs the request stream afterward.
   */
  rejectSubscribeNamespace(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction[] {
    const nsSm = this.incomingNamespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_NAMESPACE ${requestId}`, 'INVALID_STATE');
    }
    this.incomingNamespaceSubscriptions.delete(requestId as bigint);
    const errorMsg: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode,
      retryInterval: varint(0n),
      errorReason,
      requestKind: 'SUBSCRIBE_NAMESPACE', // draft-14 → SUBSCRIBE_NAMESPACE_ERROR; ignored by 16/18
    };
    return [this.sendControl(errorMsg)];
  }

  /**
   * Announce a matching namespace on an accepted incoming SUBSCRIBE_NAMESPACE
   * stream (NAMESPACE, §10.18). The stream stays ACTIVE for further updates.
   */
  sendNamespace(requestId: bigint, suffix: Uint8Array[]): SessionOutboundAction[] {
    const nsSm = this.requireActiveIncomingNamespaceSub(requestId, 'sendNamespace');
    nsSm.sendNamespace(suffix);
    const msg: Namespace = { type: 'NAMESPACE', trackNamespaceSuffix: suffix };
    return [this.sendControl(msg)];
  }

  /**
   * Publisher-side: emit NAMESPACE_DONE for a previously announced suffix on an
   * accepted incoming SUBSCRIBE_NAMESPACE stream (d18 §10.18). Both endpoints
   * keep discovery ACTIVE while withdrawing only this suffix.
   */
  sendNamespaceDone(requestId: bigint, suffix: Uint8Array[]): SessionOutboundAction[] {
    const nsSm = this.requireActiveIncomingNamespaceSub(requestId, 'sendNamespaceDone');
    nsSm.withdrawNamespace(suffix); // per-suffix removal; machine stays ACTIVE
    const msg: NamespaceDone = { type: 'NAMESPACE_DONE', trackNamespaceSuffix: suffix };
    return [this.sendControl(msg)];
  }

  private requireActiveIncomingNamespaceSub(requestId: bigint, op: string): NamespaceStateMachine {
    const nsSm = this.incomingNamespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_NAMESPACE ${requestId}`, 'INVALID_STATE');
    }
    if (!nsSm.isActive) {
      throw new SessionError(`Cannot ${op} for SUBSCRIBE_NAMESPACE ${requestId}: not accepted`, 'INVALID_STATE');
    }
    return nsSm;
  }

  /** Whether we are serving an accepted incoming SUBSCRIBE_NAMESPACE. */
  getIncomingNamespaceSubscription(requestId: bigint): NamespaceStateMachine | undefined {
    return this.incomingNamespaceSubscriptions.get(requestId as bigint);
  }

  /**
   * Cancel an incoming SUBSCRIBE_NAMESPACE on a FIN/reset of its request stream
   * (draft-18 §10.18). Drops publisher-side state; no-op if none exists. The
   * cancellation signal is the stream close itself, so no outbound actions.
   */
  handleInboundSubscribeNamespaceClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('received', requestId);
    this.incomingNamespaceSubscriptions.delete(requestId as bigint);
    return [];
  }

  // ─── Inbound SUBSCRIBE_TRACKS (publisher side, draft-18 §10.19) ────────────

  /**
   * Handle an incoming SUBSCRIBE_TRACKS (we are the publisher). Validates the
   * Request ID (d18 inbound policy) and the prefix, then either:
   *   - rejects an overlapping prefix — only against OTHER incoming
   *     SUBSCRIBE_TRACKS, never SUBSCRIBE_NAMESPACE — with REQUEST_ERROR /
   *     PREFIX_OVERLAP (NOT a session close); or
   *   - records a PENDING incoming track subscription and returns no response,
   *     leaving accept/reject to the application.
   * A malformed prefix closes the session with PROTOCOL_VIOLATION.
   *
   * @see draft-ietf-moq-transport-18 §10.19
   */
  private handleIncomingSubscribeTracks(msg: SubscribeTracks): SessionOutboundAction[] {
    const validated = this.validateAndReplenish(msg.requestId);
    if (validated.error) return validated.error;

    // Draft 23 §1.6 / §12.3: refuse unsupported fills rather than promise them.
    if (isDraft23(this._draftVersion) && msg.parameters.has(FILL_PARAMETERS)) {
      return [this.sendControl({
        type: 'REQUEST_ERROR', requestId: msg.requestId,
        errorCode: RequestErrorCode.NOT_SUPPORTED, retryInterval: varint(0n),
        errorReason: 'SUBSCRIBE_TRACKS fills are not supported',
      }), ...(validated.replenish ?? [])];
    }

    const filterError = this.rejectUnsupportedRangeFilters(msg.requestId, msg.parameters);
    if (filterError) return filterError;

    try {
      validateTrackNamespacePrefix(msg.trackNamespacePrefix);
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        e instanceof Error ? e.message : 'Malformed SUBSCRIBE_TRACKS prefix',
      );
    }

    // §3.2: reserved `.`/`.session` prefix → REQUEST_ERROR DOES_NOT_EXIST.
    const reserved = this.rejectReservedNamespace(msg.trackNamespacePrefix, msg.requestId, validated.replenish);
    if (reserved) return reserved;

    // Overlap is checked ONLY against other incoming SUBSCRIBE_TRACKS — a
    // SUBSCRIBE_TRACKS prefix may coexist with a SUBSCRIBE_NAMESPACE prefix.
    // Draft 23 allows overlapping SUBSCRIBE_TRACKS prefixes (§3.6).
    for (const existing of isDraft23(this._draftVersion) ? [] : this.incomingTrackSubscriptions.values()) {
      if (prefixesOverlap(existing.trackNamespacePrefix, msg.trackNamespacePrefix)) {
        const errorMsg: RequestErrorMsg = {
          type: 'REQUEST_ERROR',
          requestId: msg.requestId,
          errorCode: RequestErrorCode.PREFIX_OVERLAP,
          retryInterval: varint(0n),
          errorReason: 'Track Namespace Prefix overlaps an existing SUBSCRIBE_TRACKS',
        };
        return [this.sendControl(errorMsg), ...(validated.replenish ?? [])];
      }
    }

    this.incomingTrackSubscriptions.set(msg.requestId as bigint, {
      trackNamespacePrefix: msg.trackNamespacePrefix,
      state: 'pending',
      parameters: new Map(msg.parameters),
      forward: isDraft22(this._draftVersion) && msg.parameters.get(MessageParam.FORWARD)?.[0] === 0n
        ? ForwardState.PAUSED : ForwardState.ACTIVE,
    });
    return validated.replenish ?? [];
  }

  /**
   * Accept an incoming SUBSCRIBE_TRACKS: send REQUEST_OK and mark it ACTIVE. The
   * request stream stays open for PUBLISH (new streams) and PUBLISH_BLOCKED.
   */
  acceptSubscribeTracks(requestId: bigint, params: Parameters = new Map()): SessionOutboundAction[] {
    const ts = this.incomingTrackSubscriptions.get(requestId as bigint);
    if (!ts) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_TRACKS ${requestId}`, 'INVALID_STATE');
    }
    ts.state = 'active';
    const requestOk: RequestOk = { type: 'REQUEST_OK', requestId, parameters: params };
    return [this.sendControl(requestOk)];
  }

  /**
   * Reject an incoming SUBSCRIBE_TRACKS: send REQUEST_ERROR and drop state. The
   * I/O layer FINs the request stream afterward.
   */
  rejectSubscribeTracks(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction[] {
    const ts = this.incomingTrackSubscriptions.get(requestId as bigint);
    if (!ts) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_TRACKS ${requestId}`, 'INVALID_STATE');
    }
    this.incomingTrackSubscriptions.delete(requestId as bigint);
    const errorMsg: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode,
      retryInterval: varint(0n),
      errorReason,
    };
    return [this.sendControl(errorMsg)];
  }

  /**
   * Indicate a Track cannot be served within an accepted incoming
   * SUBSCRIBE_TRACKS (PUBLISH_BLOCKED, §10.20). Valid only after the request is
   * ACTIVE; the stream stays open (no seal/close).
   */
  sendPublishBlocked(requestId: bigint, suffix: Uint8Array[], trackName: Uint8Array): SessionOutboundAction[] {
    const ts = this.incomingTrackSubscriptions.get(requestId as bigint);
    if (!ts) {
      throw new SessionError(`Unknown incoming SUBSCRIBE_TRACKS ${requestId}`, 'INVALID_STATE');
    }
    if (ts.state !== 'active') {
      throw new SessionError(`Cannot sendPublishBlocked for SUBSCRIBE_TRACKS ${requestId}: not accepted`, 'INVALID_STATE');
    }
    const msg: PublishBlocked = { type: 'PUBLISH_BLOCKED', trackNamespaceSuffix: suffix, trackName };
    return [this.sendControl(msg)];
  }

  /** Whether we are serving an incoming SUBSCRIBE_TRACKS (pending or active). */
  getIncomingTrackSubscription(requestId: bigint): { trackNamespacePrefix: Uint8Array[]; state: 'pending' | 'active'; forward: ForwardStateValue } | undefined {
    return this.incomingTrackSubscriptions.get(requestId as bigint);
  }

  /**
   * Cancel an incoming SUBSCRIBE_TRACKS on a FIN/reset of its request stream
   * (draft-18 §10.19). Drops publisher-side state; no-op if none exists.
   */
  handleInboundSubscribeTracksClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('received', requestId);
    this.incomingTrackSubscriptions.delete(requestId as bigint);
    return [];
  }

  /**
   * Cancel an inbound PUBLISH / SUBSCRIBE / FETCH / TRACK_STATUS on a FIN/reset of its request
   * stream (draft-18 §3.3.2) — a normal lifecycle end, not a protocol error. Drops
   * the publisher-/subscriber-side request state; no-op if none exists. UNREGISTERS
   * the request's Track Alias from the session registry so a later request may
   * reuse it (an inbound PUBLISH registered its publisher-chosen alias at receipt,
   * §9.13). The I/O layer keeps its own bounded late-object guard — a separate,
   * adapter-level concern.
   */
  handleInboundRequestClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('received', requestId);
    const sub = this.incomingSubscriptions.get(requestId as bigint);
    if (sub?.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
    this.removeSubscription(this.incomingSubscriptions, requestId as bigint, 'request-closed');
    this.incomingJoiningLocations.delete(requestId as bigint);
    this.incomingFetches.delete(requestId as bigint);
    this.incomingTrackStatuses.delete(requestId as bigint);
    // §5.1: the PUBLISH went away before acceptance — discard any staged collision
    // so the local SUBSCRIBE it would have superseded stays alive.
    this.pendingCollisions.delete(requestId as bigint);
    // §11.4.1: the request stream is gone — drop any REQUEST_UPDATE still pending
    // against it, else its record (and REQUEST_OK expectation) leaks forever.
    this.dropPendingUpdatesFor(requestId);
    return [];
  }

  /** Drop every pending REQUEST_UPDATE that targets the (now-gone) request `targetId`. */
  private dropPendingUpdatesFor(targetId: bigint): void {
    for (const [updateId, pending] of [...this.pendingUpdates]) {
      if (pending.existingRequestId === (targetId as bigint)) this.pendingUpdates.delete(updateId);
    }
  }

  /**
   * Clean local state for an OUTBOUND request whose bidi request stream the PEER
   * closed (FIN/reset). §11.4.1: "Termination of a bidi request stream terminates
   * the Subscription, Fetch, Track Status, Publish Namespace, or Subscribe
   * Namespace request." Drops every map keyed by this Request ID and unregisters a
   * SUBSCRIBE's Track Alias. No-op for a request already ended. (The continuing
   * SUBSCRIBE_NAMESPACE / SUBSCRIBE_TRACKS streams have their own closed handlers —
   * {@link handleNamespaceStreamClosed} / {@link handleSubscribeTracksStreamClosed}.)
   *
   * @see draft-ietf-moq-transport-18 §11.4.1
   */
  /**
   * Roll back an OUTBOUND request that failed before/at emission.
   *
   * Two distinct failure classes require different provenance handling:
   * - Ordinary rollback (default): the request's bytes never left this endpoint
   *   (e.g. a pre-send ownership callback threw). No response can ever arrive,
   *   so all state — including any cancellation shadow — is dropped.
   * - `retainCancellationProvenance`: the send FAILED AMBIGUOUSLY — bytes may
   *   have reached the peer, so a response may still cross. The request's kind
   *   and phase are recorded in `recentlyCancelled` BEFORE cleanup, so a crossed
   *   SUBSCRIBE_OK / FETCH_OK / REQUEST_ERROR / PUBLISH_DONE is tolerated as
   *   known-cancelled instead of closing the session as unknown-request.
   */
  rollbackRequest(
    requestId: bigint,
    options?: { retainCancellationProvenance?: boolean },
  ): void {
    const retain = options?.retainCancellationProvenance === true;
    this.requests.end('sent', requestId);
    const sub = this.subscriptions.get(requestId as bigint);
    if (retain) {
      if (sub) this.recordCancellation(requestId, 'subscribe', !sub.isPending);
      else if (this.fetches.has(requestId as bigint)) this.recordCancellation(requestId, 'fetch', false);
    }
    if (sub) {
      if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
      this.removeSubscription(this.subscriptions, requestId as bigint, 'rollback');
      this.subscriptionTracks.delete(requestId as bigint);
    }
    this.fetches.delete(requestId as bigint);
    this.pendingTrackStatuses.delete(requestId as bigint);
    this.removeSubscription(this.outgoingPublishes, requestId as bigint, 'rollback');
    this.incomingJoiningLocations.delete(requestId as bigint);
    this.publishedNamespaces.delete(requestId as bigint);
    this.dropPendingUpdatesFor(requestId);
    if (!retain) this.recentlyCancelled.delete(requestId as bigint);
  }

  /** Roll back a proven-unsent request and reclaim its latest allocation. */
  rollbackUnsentRequest(requestId: bigint): boolean {
    this.requests.end('sent', requestId, 'unsent');
    this.rollbackRequest(requestId);
    return this.requestIdAllocator.releaseUnsent(requestId);
  }

  /**
   * Roll back an outbound PUBLISH whose bytes were proven not to leave this
   * endpoint. Legacy drafts require gap-free Request IDs, so the allocation is
   * reusable only when no later request was allocated reentrantly.
   */
  rollbackUnsentPublish(requestId: bigint): boolean {
    if (!this.outgoingPublishes.has(requestId as bigint)) return false;
    return this.rollbackUnsentRequest(requestId);
  }

  handleOutboundRequestClosed(requestId: bigint): SessionOutboundAction[] {
    this.requests.end('sent', requestId);
    const sub = this.subscriptions.get(requestId as bigint);
    if (sub) {
      if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
      this.removeSubscription(this.subscriptions, requestId as bigint, 'request-closed');
      this.subscriptionTracks.delete(requestId as bigint);
    }
    this.fetches.delete(requestId as bigint);
    this.pendingTrackStatuses.delete(requestId as bigint);
    this.removeSubscription(this.outgoingPublishes, requestId as bigint, 'request-closed');
    this.incomingJoiningLocations.delete(requestId as bigint);
    this.publishedNamespaces.delete(requestId as bigint);
    // §11.4.1: drop any REQUEST_UPDATE still pending against this gone request.
    this.dropPendingUpdatesFor(requestId);
    // draft-18: the request stream is gone — no crossed terminal can arrive now, so
    // reclaim any cancellation provenance for it (keeps the bounded map lean).
    this.recentlyCancelled.delete(requestId as bigint);
    return [];
  }

  /**
   * Handle PUBLISH_NAMESPACE_DONE on the control stream.
   *
   * Per-namespace withdrawal — the subscription stays ACTIVE.
   *
   * Wire format diverges between drafts:
   * - v14 (§9.26): includes the Track Namespace tuple — lookup by prefix.
   * - v16 (§9.22, Figure 23): includes only the Request ID of the
   *   original PUBLISH_NAMESPACE — surface to application unchanged.
   *
   * @see draft-ietf-moq-transport-14 §9.26
   * @see draft-ietf-moq-transport-16 §9.22
   */
  private handlePublishNamespaceDone(msg: PublishNamespaceDone): SessionOutboundAction[] {
    if (this._draftVersion === 14) {
      const namespace = msg.trackNamespace;
      if (!namespace) {
        return this.closeWithError(
          SessionErrorCode.PROTOCOL_VIOLATION,
          'PUBLISH_NAMESPACE_DONE on control stream must include trackNamespace (v14)',
        );
      }

      const match = this.findNamespaceSubscriptionByPrefix(namespace);
      if (!match) return [];

      match.nsSm.withdrawNamespace(namespace);

      const notifyAction: NotifyNamespaceAction = {
        type: 'notify_namespace',
        requestId: match.nsSm.requestId,
        message: msg,
      };
      return [notifyAction];
    }

    // v16: keyed by requestId of the original PUBLISH_NAMESPACE.
    if (msg.requestId === undefined) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        'PUBLISH_NAMESPACE_DONE on control stream must include requestId (v16)',
      );
    }
    const notifyAction: NotifyNamespaceAction = {
      type: 'notify_namespace',
      requestId: msg.requestId,
      message: msg,
    };
    return [notifyAction];
  }

  /**
   * Handle PUBLISH_NAMESPACE_CANCEL on the control stream (draft-14 only).
   *
   * Per-namespace withdrawal with error info. Subscription stays ACTIVE.
   *
   * @see draft-ietf-moq-transport-14 §9.27
   */
  private handlePublishNamespaceCancel(msg: PublishNamespaceCancel): SessionOutboundAction[] {
    const namespace = msg.trackNamespace;
    if (!namespace) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        'PUBLISH_NAMESPACE_CANCEL on control stream must include trackNamespace',
      );
    }

    const match = this.findNamespaceSubscriptionByPrefix(namespace);
    if (!match) {
      return [];
    }

    match.nsSm.withdrawNamespace(namespace);

    const notifyAction: NotifyNamespaceAction = {
      type: 'notify_namespace',
      requestId: match.nsSm.requestId,
      message: msg,
    };
    return [notifyAction];
  }

  /**
   * Handle PUBLISH_NAMESPACE_OK on the control stream (draft-14 only).
   *
   * Response to our publishNamespace() — peer accepted the namespace.
   * Resolves the pending publish namespace.
   *
   * @see draft-ietf-moq-transport-14 §9.24: "The subscriber sends a
   *   PUBLISH_NAMESPACE_OK control message to acknowledge the successful
   *   authorization and acceptance of a PUBLISH_NAMESPACE message."
   * @see draft-ietf-moq-transport-14 §6.2: "A subscriber MUST send exactly
   *   one PUBLISH_NAMESPACE_OK or PUBLISH_NAMESPACE_ERROR in response to
   *   a PUBLISH_NAMESPACE."
   */
  private handlePublishNamespaceOk(msg: PublishNamespaceOk): SessionOutboundAction[] {
    const pubNs = this.publishedNamespaces.get(msg.requestId as bigint);
    if (pubNs && pubNs.state === 'pending') {
      pubNs.state = 'active';
      return [];
    }

    // §9.1: Unknown request ID or duplicate response
    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for PUBLISH_NAMESPACE_OK`,
    );
  }

  /**
   * Handle PUBLISH_NAMESPACE_ERROR on the control stream (draft-14 only).
   *
   * Response to our publishNamespace() — peer rejected the namespace.
   * Resolves the pending publish namespace.
   *
   * @see draft-ietf-moq-transport-14 §9.25: "The subscriber sends a
   *   PUBLISH_NAMESPACE_ERROR control message for tracks that failed
   *   authorization."
   *
   * Error codes per §9.25:
   *   INTERNAL_ERROR (0x0), UNAUTHORIZED (0x1), TIMEOUT (0x2),
   *   NOT_SUPPORTED (0x3), UNINTERESTED (0x4),
   *   MALFORMED_AUTH_TOKEN (0x10), EXPIRED_AUTH_TOKEN (0x12)
   */
  private handlePublishNamespaceError(msg: PublishNamespaceError): SessionOutboundAction[] {
    const pubNs = this.publishedNamespaces.get(msg.requestId as bigint);
    if (pubNs && pubNs.state === 'pending') {
      this.publishedNamespaces.delete(msg.requestId as bigint);
      return [];
    }

    // §9.1: Unknown request ID or duplicate response
    return this.closeWithError(
      SessionErrorCode.INVALID_REQUEST_ID,
      `Unknown request ID ${msg.requestId} for PUBLISH_NAMESPACE_ERROR`,
    );
  }

  /**
   * Handle incoming UNSUBSCRIBE_NAMESPACE on the control stream (draft-14 only).
   *
   * The subscriber is cancelling a previous SUBSCRIBE_NAMESPACE.
   * In draft-16, this is replaced by closing the bidi stream (§6.1).
   *
   * Currently we don't track publisher-side namespace subscriptions
   * received on the control stream, so this is a graceful no-op that
   * prevents falling through to the PROTOCOL_VIOLATION default handler.
   *
   * @see draft-ietf-moq-transport-14 §9.31: "A subscriber issues a
   *   UNSUBSCRIBE_NAMESPACE message to a publisher indicating it is no
   *   longer interested in PUBLISH_NAMESPACE, PUBLISH_NAMESPACE_DONE and
   *   PUBLISH messages for the specified track namespace prefix."
   */
  private handleIncomingUnsubscribeNamespace(_msg: UnsubscribeNamespace): SessionOutboundAction[] {
    // Graceful no-op: publisher-side SUBSCRIBE_NAMESPACE handling on the
    // control stream is not implemented (draft-14 only, §9.28–§9.31).
    // The important thing is NOT to close the session with PROTOCOL_VIOLATION.
    return [];
  }

  /**
   * Cancel a namespace subscription (draft-14 only).
   *
   * Sends UNSUBSCRIBE_NAMESPACE and terminates the state machine.
   *
   * @see draft-ietf-moq-transport-14 §9.31: "A subscriber issues a
   *   UNSUBSCRIBE_NAMESPACE message to a publisher indicating it is no
   *   longer interested."
   */
  cancelNamespace(requestId: bigint): SessionOutboundAction[] {
    const nsSm = this.namespaceSubscriptions.get(requestId as bigint);
    if (!nsSm) {
      throw new SessionError(`Unknown namespace subscription ${requestId}`, 'INVALID_STATE');
    }

    const unsubMsg: UnsubscribeNamespace = {
      type: 'UNSUBSCRIBE_NAMESPACE',
      trackNamespacePrefix: nsSm.namespacePrefix,
    };

    // Terminate the state machine
    nsSm.handleNamespaceDone();

    return [this.sendControl(unsubMsg)];
  }

  /**
   * Find the namespace subscription whose prefix matches the given namespace.
   * A namespace matches if it starts with the subscription's prefix.
   *
   * O(n) scan over active namespace subscriptions — typically 1-3.
   */
  private findNamespaceSubscriptionByPrefix(
    namespace: Uint8Array[],
  ): { nsSm: NamespaceStateMachine } | undefined {
    return this.findNamespaceSubscriptionsByPrefix(namespace, 1)[0];
  }

  /** Every active outgoing namespace subscription whose prefix matches `namespace` (at most `limit`). */
  private findNamespaceSubscriptionsByPrefix(
    namespace: Uint8Array[],
    limit = Infinity,
  ): { nsSm: NamespaceStateMachine }[] {
    const found: { nsSm: NamespaceStateMachine }[] = [];
    for (const nsSm of this.namespaceSubscriptions.values()) {
      if (found.length >= limit) break;
      if (!nsSm.isActive) continue;

      const prefix = nsSm.namespacePrefix;
      if (namespace.length < prefix.length) continue;

      let matches = true;
      for (let i = 0; i < prefix.length; i++) {
        const a = prefix[i]!, b = namespace[i]!;
        if (a.length !== b.length) { matches = false; break; }
        for (let j = 0; j < a.length; j++) {
          if (a[j] !== b[j]) { matches = false; break; }
        }
        if (!matches) break;
      }

      if (matches) found.push({ nsSm });
    }
    return found;
  }

  // ─── Publisher-Side Operations ───────────────────────────────────────

  /**
   * Accept an incoming subscription request.
   * Sends SUBSCRIBE_OK and transitions the subscription to ESTABLISHED.
   *
   * `options` (draft-18) may carry SUBSCRIBE_OK `parameters` and `trackProperties`
   * (§2.5); non-empty Track Properties on draft-14/16 throw. The two-argument form
   * remains valid.
   *
   * @see draft-ietf-moq-transport-16 §9.10, draft-ietf-moq-transport-18 §10.4
   */
  acceptSubscribe(
    requestId: bigint,
    trackAlias: bigint,
    options: { parameters?: Parameters; trackProperties?: TrackProperties } = {},
  ): SessionOutboundAction[] {
    const sub = this.incomingSubscriptions.get(requestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown incoming subscription ${requestId}`,
        'INVALID_STATE',
      );
    }

    if (sub.isPublishInitiated) {
      // PUBLISH_OK / REQUEST_OK is the subscriber's Forward-State authority.
      // Reject local misuse before sendSubscribeOk() establishes the state
      // machine or installs any alias authority.
      this.assertLocalForwardParameter(options.parameters, 'PUBLISH acceptance');
      if (isDraft22(this._draftVersion)) {
        const error = this.validateMessageParams(options.parameters ?? new Map(), 'PUBLISH_OK');
        if (error) throw new SessionError(error.reason, 'INVALID_STATE');
      }
    }

    // Validate ALL misuse up-front, BEFORE any state mutation: draft-14/16 Track
    // Properties, and Track Properties on a PUBLISH acceptance (which is a
    // REQUEST_OK / PUBLISH_OK, not a SUBSCRIBE_OK — §10.10). sendSubscribeOk()
    // mutates the subscription to ESTABLISHED, so it must run only after these
    // checks pass.
    const trackProperties = this.resolveTrackProperties(options.trackProperties, 'SUBSCRIBE_OK');
    if (sub.isPublishInitiated && trackProperties.size > 0) {
      throw new SessionError(
        'Track Properties are not valid on a PUBLISH acceptance (only SUBSCRIBE_OK / TRACK_STATUS_OK / FETCH_OK)',
        'INVALID_STATE',
      );
    }

    if (!sub.isPublishInitiated && isDraft22(this._draftVersion)) {
      this.assertPublisherAliasAvailable(trackAlias, sub.trackNamespace!, sub.trackName!);
      const error = this.validateMessageParams(options.parameters ?? new Map(), 'SUBSCRIBE_OK');
      if (error) throw new SessionError(error.reason, 'INVALID_STATE');
    }

    sub.sendSubscribeOk(trackAlias);

    // PUBLISH-initiated subscriptions respond with a publish-acceptance message
    // (PUBLISH_OK / REQUEST_OK), not SUBSCRIBE_OK.
    if (sub.isPublishInitiated) {
      // §5.1: if a pending local SUBSCRIBE for this track was superseded by this
      // PUBLISH, it MUST reach Terminated BEFORE PUBLISH_OK. Perform the staged
      // cancellation now and emit its actions ahead of the acceptance.
      const preActions = this.cancelStagedCollision(requestId);
      // If the cancellation itself forced a session close (superseded-set at
      // capacity), return ONLY the close — do NOT also append an acceptance.
      if (preActions.some((a) => a.type === 'close_connection')) return preActions;
      let responseParameters: Parameters;
      if (isRequestStreamDraft(this._draftVersion)) {
        responseParameters = options.parameters ?? new Map();
      } else {
        // Draft-14/16 §9.14: derived initial-state fields first, with caller-
        // supplied response parameters taking precedence.
        responseParameters = this.buildPublishOkParamsFromPublish(sub.publishParameters);
        for (const [key, values] of options.parameters ?? new Map()) {
          responseParameters.set(key, values);
        }
      }

      // Apply the exact value communicated on the wire, including the default
      // of 1 when FORWARD is absent, so the two endpoints cannot disagree.
      const acceptFwd = responseParameters.get(MessageParam.FORWARD)?.[0];
      if (!isDraft22(this._draftVersion)) {
        sub.updateForwardState(
          typeof acceptFwd === 'bigint' && acceptFwd === 0n
            ? ForwardState.PAUSED
            : ForwardState.ACTIVE,
        );
      }

      if (isRequestStreamDraft(this._draftVersion)) {
        // draft-18 §10.10: PUBLISH_OK is REQUEST_OK shorthand (wire 0x07, no
        // Request ID); the I/O layer writes it on the inbound PUBLISH request
        // stream, not the control stream. Caller-supplied response parameters
        // ride it verbatim.
        const requestOk: RequestOk = {
          type: 'REQUEST_OK',
          requestId,
          parameters: responseParameters,
        };
        return [...preActions, this.sendControl(requestOk)];
      }
      const publishOk: PublishOk = {
        type: 'PUBLISH_OK',
        requestId,
        parameters: responseParameters,
      };
      return [...preActions, this.sendControl(publishOk)];
    }

    // §5.1: SAVE the Largest Location communicated in this SUBSCRIBE_OK — it
    // becomes the subscription's Joining Location, the mandatory anchor for
    // any Joining FETCH while the subscription is active.
    const communicated = this.extractLargestObjectParam(options.parameters);
    if (communicated) this.incomingJoiningLocations.set(requestId as bigint, communicated);

    if (isDraft22(this._draftVersion)) {
      sub.publisherGroupOrder = trackProperties.get(0x22n)?.[0] === 2n ? 'descending' : 'ascending';
    }
    // d14 §9.7 / d16 §9.9 / d18 §5.1.2: publisher sends stay inside the requested range.
    sub.locationWindow = subscriptionWindow(
      sub.currentFilter === undefined ? undefined : decodeSubscriptionFilter(sub.currentFilter, this._draftVersion),
      communicated ?? undefined, this._draftVersion,
    );

    const subscribeOk: SubscribeOk = {
      type: 'SUBSCRIBE_OK',
      requestId,
      trackAlias,
      parameters: options.parameters ?? new Map(),
      trackProperties,
    };

    return [this.sendControl(subscribeOk)];
  }

  /**
   * Reject an incoming subscription request.
   * Sends REQUEST_ERROR and transitions the subscription to TERMINATED.
   * @see draft-ietf-moq-transport-16 §9.8
   */
  rejectSubscribe(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction[] {
    const sub = this.incomingSubscriptions.get(requestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown incoming subscription ${requestId}`,
        'INVALID_STATE',
      );
    }

    sub.sendRequestError(errorCode, errorReason);

    // §5.1: rejecting the PUBLISH discards any staged collision — the local
    // SUBSCRIBE it would have superseded stays ALIVE (never accepted PUBLISH_OK).
    this.pendingCollisions.delete(requestId as bigint);

    // Release the Track Alias so a later request may reuse it. An inbound PUBLISH
    // registered its publisher-chosen alias at receipt (§9.13); rejecting it must
    // unregister so a subsequent PUBLISH on the same alias is a per-request matter,
    // not a session-fatal DUPLICATE_TRACK_ALIAS. (No-op for an incoming SUBSCRIBE
    // rejected before acceptSubscribe assigned an alias.)
    if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);

    // REQUEST_ERROR is the request's first AND terminal response — RECLAIM the
    // incoming subscription state (bounded; a peer cannot grow the map with valid
    // unique requests the application rejects). The adapter's stream teardown seals
    // the context, so its later close callback will not run this cleanup.
    this.removeSubscription(this.incomingSubscriptions, requestId as bigint, 'request-error');
    this.incomingJoiningLocations.delete(requestId as bigint);

    // PUBLISH-initiated subscriptions respond with a publish-rejection message:
    // draft-14 PUBLISH_ERROR, drafts 16/18 REQUEST_ERROR (§10.10). Shared with the
    // §5.1 duplicate path so both get the draft split right (PUBLISH_ERROR is a
    // draft-14-only type and is unencodable on draft-16).
    if (sub.isPublishInitiated) {
      return [this.buildPublishReject(requestId, errorCode, errorReason)];
    }

    const requestError: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode,
      retryInterval: varint(0n),
      errorReason,
      requestKind: 'SUBSCRIBE', // draft-14 → SUBSCRIBE_ERROR; ignored by 16/18
    };

    return [this.sendControl(requestError)];
  }

  /**
   * Handle PUBLISH_DONE received on an inbound PUBLISH stream (draft-18 §10.11):
   * terminate the PUBLISH-initiated subscription and UNREGISTER its Track Alias
   * (owner-conditional) so the alias may be reused. The I/O layer removes its
   * routing immediately and installs a bounded early-discard guard for any late
   * streams — it does NOT retain routing indefinitely.
   */
  handleInboundPublishDone(requestId: bigint, statusCode?: bigint): SessionOutboundAction[] {
    this.requests.publishDone('received', requestId, statusCode, this._draftVersion);
    const sub = this.incomingSubscriptions.get(requestId as bigint);
    if (!sub || !sub.isPublishInitiated) {
      return this.closeWithError(
        SessionErrorCode.INVALID_REQUEST_ID,
        `Unknown PUBLISH ${requestId} for PUBLISH_DONE`,
      );
    }
    const pending = sub.isPending;
    if (pending) sub.sendRequestError(0n, 'Publication ended before acceptance');
    else sub.sendPublishDone(varint(0n), 'Publication ended');
    this.dropPendingUpdatesFor(requestId);
    // Release the publisher-chosen Track Alias from the session registry so a
    // later PUBLISH may reuse it (the I/O layer keeps its own bounded tombstone
    // to discard late streams — that is a separate, adapter-level concern).
    if (sub.trackAlias !== undefined) this.trackAliases.unregister(sub.trackAlias, sub.requestId);
    this.removeSubscription(this.incomingSubscriptions, requestId as bigint, 'publish-done');
    this.incomingJoiningLocations.delete(requestId as bigint);
    // §5.1: PUBLISH ended before acceptance — discard any staged collision.
    this.pendingCollisions.delete(requestId as bigint);
    // Drafts 14 and 16 §5.1 require exactly one response even if the publication ended.
    return pending && !isRequestStreamDraft(this._draftVersion)
      ? [this.buildPublishReject(requestId, 0n, 'Publication ended before acceptance')] : [];
  }

  /**
   * Build a REQUEST_UPDATE for a PUBLISH-initiated (incoming) subscription
   * (draft-18). The publisher opened the stream; as the subscriber we update the
   * subscription (e.g. FORWARD) by writing REQUEST_UPDATE on that PUBLISH stream.
   * The matching REQUEST_OK / REQUEST_ERROR applies the update (see the REQUEST_OK
   * handler, which also looks up incoming subscriptions).
   */
  updateIncomingSubscription(
    existingRequestId: bigint,
    options: RequestUpdateOptions = {},
  ): RequestResult {
    this.assertEstablishedOrDraining('updateIncomingSubscription');
    const sub = this.incomingSubscriptions.get(existingRequestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown incoming subscription ${existingRequestId} for REQUEST_UPDATE`,
        'INVALID_STATE',
      );
    }
    if (!sub.isPublishInitiated || options.trackNamespacePrefix !== undefined
        || (this._draftVersion === 16 && options.subgroupDeliveryTimeout !== undefined)) {
      throw new SessionError('Invalid incoming publication update', 'INVALID_STATE');
    }
    if (sub.state !== 'established') {
      throw new SessionError(
        `Cannot update incoming subscription in state ${sub.state}; expected established`,
        'INVALID_STATE',
      );
    }

    const requestedForward = this.normalizeLocalForwardState(options.forward, 'REQUEST_UPDATE');
    if (options.fill !== undefined && !isDraft22(this._draftVersion)) {
      throw new RangeError(`FILL_PARAMETERS needs draft 22; this session speaks draft ${this._draftVersion}`);
    }
    if (isDraft22(this._draftVersion) && this._peerMaxRequestUpdates > 0n) {
      const pending = [...this.pendingUpdates.values()].filter((p) => p.existingRequestId === existingRequestId).length;
      if (BigInt(pending) >= this._peerMaxRequestUpdates) throw new SessionError('MAX_REQUEST_UPDATES exceeded', 'INVALID_STATE');
    }
    const filterBytes = options.subscriptionFilter === undefined ? undefined : encodeSubscriptionFilter(options.subscriptionFilter, this._draftVersion);
    const fillBytes = options.fill === undefined ? undefined : encodeFillParameters(options.fill.filter, options.fill.groupOrder, options.fill.subscriberPriority);
    const parameters = authorizationParameters(options);
    const requestId = this.requestIdAllocator.allocate();
    if (filterBytes !== undefined) parameters.set(MessageParam.SUBSCRIPTION_FILTER, [filterBytes]);
    if (fillBytes !== undefined) {
      parameters.set(FILL_PARAMETERS, [fillBytes]);
      this.registerFillRequest(requestId, sub, options.fill!, options.subscriptionFilter);
    }
    if (requestedForward !== undefined) {
      parameters.set(MessageParam.FORWARD, [varint(BigInt(requestedForward))]);
    }
    if (options.subscriberPriority !== undefined) {
      parameters.set(MessageParam.SUBSCRIBER_PRIORITY, [options.subscriberPriority]);
    }
    // §8: a PUBLISH-initiated subscription can carry delivery-timeout updates too.
    if (options.objectDeliveryTimeout !== undefined) {
      parameters.set(MessageParam.OBJECT_DELIVERY_TIMEOUT, [options.objectDeliveryTimeout]);
    }
    if (options.subgroupDeliveryTimeout !== undefined) {
      parameters.set(MessageParam.SUBGROUP_DELIVERY_TIMEOUT, [options.subgroupDeliveryTimeout]);
    }

    // Stage ALL changes on the pending record — applied on REQUEST_OK, never at send.
    this.pendingUpdates.set(requestId as bigint, {
      existingRequestId,
      ...(filterBytes !== undefined ? { subscriptionFilter: filterBytes } : {}),
      ...(options.subscriberPriority !== undefined ? { subscriberPriority: options.subscriberPriority } : {}),
      ...(requestedForward !== undefined
        ? { forward: requestedForward }
        : {}),
      ...(options.objectDeliveryTimeout !== undefined
        ? { objectDeliveryTimeoutMs: Number(options.objectDeliveryTimeout) }
        : {}),
      ...(options.subgroupDeliveryTimeout !== undefined
        ? { subgroupDeliveryTimeoutMs: Number(options.subgroupDeliveryTimeout) }
        : {}),
    });

    const updateMsg: RequestUpdate = { type: 'REQUEST_UPDATE', requestId, existingRequestId, parameters };
    return { requestId, actions: [this.sendControl(updateMsg)] };
  }

  /**
   * Send PUBLISH_DONE for an established subscription.
   * Terminates the subscription from the publisher side.
   * @see draft-ietf-moq-transport-16 §9.15
   */
  publishDone(requestId: bigint, statusCode: Varint, errorReason: string): SessionOutboundAction[] {
    // PUBLISH_DONE applies to a publisher-side subscription — either one we serve
    // for a peer SUBSCRIBE (incomingSubscriptions) or one WE initiated via an
    // outbound PUBLISH (outgoingPublishes, draft-18 §10.10).
    const sub = this.incomingSubscriptions.get(requestId as bigint)
      ?? this.outgoingPublishes.get(requestId as bigint);
    if (!sub) {
      throw new SessionError(
        `Unknown incoming subscription ${requestId} for PUBLISH_DONE`,
        'INVALID_STATE',
      );
    }

    sub.sendPublishDone(statusCode, errorReason);
    // §10.11: DONE terminates the subscription — reclaim publisher-side state
    // (a duplicate publishDone for the same request then throws Unknown).
    this.removeSubscription(this.outgoingPublishes, requestId as bigint, 'publish-done');
    this.removeSubscription(this.incomingSubscriptions, requestId as bigint, 'publish-done');
    this.incomingJoiningLocations.delete(requestId as bigint);

    const publishDoneMsg: PublishDone = {
      type: 'PUBLISH_DONE',
      requestId,
      statusCode,
      streamCount: sub.streamCount, // §9.15: number of data streams opened
      errorReason,
    };

    return [this.sendControl(publishDoneMsg)];
  }

  /**
   * Get an incoming subscription (publisher-side) by request ID.
   */
  getIncomingSubscription(requestId: bigint): SubscriptionStateMachine | undefined {
    return this.incomingSubscriptions.get(requestId as bigint);
  }

  /**
   * Accept an incoming fetch request.
   * Omitting response metadata promises the known requested coverage. A shorter
   * actual end, or an unresolved joining range, requires explicit metadata.
   * @see draft-ietf-moq-transport-16 §9.17
   */
  acceptFetch(requestId: bigint, options: FetchAcceptOptions = {}): SessionOutboundAction[] {
    const fetch = this.incomingFetches.get(requestId as bigint);
    if (!fetch) {
      throw new SessionError(
        `Unknown incoming fetch ${requestId}`,
        'INVALID_STATE',
      );
    }

    if (isDraft23(this._draftVersion) && (options.endOfTrack ?? 0) !== 0) {
      // draft-23 §11.4.2.2: End Of Track moved to the data stream. Refuse it
      // rather than drop it, so the fetcher still learns where the Track ends.
      throw new SessionError(
        'draft 23 has no End Of Track in the FETCH response; send an End of Track marker on the data stream (sendFetchEndMarker)',
        'INVALID_STATE',
      );
    }
    // Draft 23 §3.2: report Largest Object when it lies in the requested range.
    if (isDraft23(this._draftVersion) && options.largestObject === undefined
      && !options.parameters?.has(MessageParam.LARGEST_OBJECT as bigint)) {
      const largestObject = this.fetchLargestLocationProvider?.(requestId);
      if (largestObject === null) {
        return this.rejectFetch(requestId, RequestErrorCode.INVALID_RANGE, 'No Objects published for this track');
      }
      if (largestObject != null) options = { ...options, largestObject };
    }
    const trackProperties = this.resolveTrackProperties(options.trackProperties, 'FETCH_OK');
    let endLocation = options.endLocation;
    // draft 23 answers with REQUEST_OK, which carries no End Location.
    if (endLocation === undefined && !isDraft23(this._draftVersion)) {
      if (fetch.endGroup === undefined) {
        throw new SessionError('FETCH response End Location is required until the joining range is resolved', 'INVALID_STATE');
      }
      endLocation = isDraft22(this._draftVersion) ? requestedFetchEnd(fetch)!
        : { group: fetch.endGroup, object: fetch.endObject ?? 0n };
    }

    const response: FetchOk | RequestOk = isDraft23(this._draftVersion)
      ? {
        // draft-23 §9.3: a FETCH is answered with REQUEST_OK. End Of Track moves to
        // the data stream (an End of Track marker, §11.4.2.2).
        type: 'REQUEST_OK',
        requestId,
        parameters: fetchOkParameters23(fetch, options),
        trackProperties,
      }
      : {
        type: 'FETCH_OK',
        requestId,
        endOfTrack: options.endOfTrack ?? 0,
        endLocation: endLocation!,
        parameters: options.parameters ?? new Map(),
        trackProperties,
      };

    // Validate all response metadata before committing the response state (§3.2).
    fetch.sendFetchOk();

    // §10.13: the response stream may have closed BEFORE this FETCH_OK. If so, both
    // are now done — reclaim the served fetch; otherwise keep it (reclaimServedFetch
    // reclaims when the data stream later closes).
    if (fetch.isPublisherComplete) this.incomingFetches.delete(requestId as bigint);

    return [this.sendControl(response)];
  }

  /**
   * Reject an incoming fetch request.
   * Sends REQUEST_ERROR and transitions the fetch to COMPLETED.
   * @see draft-ietf-moq-transport-16 §9.8
   */
  rejectFetch(requestId: bigint, errorCode: bigint, errorReason: string): SessionOutboundAction[] {
    const fetch = this.incomingFetches.get(requestId as bigint);
    if (!fetch) {
      throw new SessionError(
        `Unknown incoming fetch ${requestId}`,
        'INVALID_STATE',
      );
    }

    fetch.sendRequestError(errorCode, errorReason);
    // REQUEST_ERROR is terminal — RECLAIM the incoming fetch state (bounded; a peer
    // cannot grow incomingFetches with valid unique rejected requests). The adapter
    // seals the request context, so its close callback will not run this cleanup.
    this.incomingFetches.delete(requestId as bigint);

    const requestError: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode,
      retryInterval: varint(0n),
      errorReason,
      requestKind: 'FETCH', // draft-14 → FETCH_ERROR; ignored by 16/18
    };

    return [this.sendControl(requestError)];
  }

  /**
   * Get an incoming fetch (publisher-side) by request ID.
   */
  getIncomingFetch(requestId: bigint): FetchStateMachine | undefined {
    return this.incomingFetches.get(requestId as bigint);
  }

  // ─── Session Lifecycle ────────────────────────────────────────────────

  /**
   * Close the session.
   */
  close(error?: Varint, reason?: string): SessionOutboundAction[] {
    this._state = SessionState.CLOSED;
    this.requests.close();
    this.retainClosedSubscriptions();
    this.fillRequests.clear();

    const closeAction: CloseConnectionAction = {
      type: 'close_connection',
      error: error ?? varint(0n),
      reason: reason ?? '',
    };

    return [closeAction];
  }

  /**
   * State-only transition to CLOSED for a TRANSPORT-level close (the underlying
   * WebTransport session ended remotely or failed). Unlike {@link close} this
   * emits NO close_connection action — there is no live transport to send a
   * CONNECTION_CLOSE capsule on. After this, the session refuses new requests
   * (subscribe/fetch/etc. assert ESTABLISHED), so nothing allocates state
   * against a dead transport. Idempotent.
   * @see draft-ietf-moq-transport-18 §3 (session termination)
   */
  handleTransportClosed(): void {
    this._state = SessionState.CLOSED;
    this.requests.close();
    this.retainClosedSubscriptions();
    this.fillRequests.clear();
  }

  /**
   * Close the session with a specific error code.
   * Used internally for protocol violations.
   */
  private closeWithError(error: Varint, reason: string): SessionOutboundAction[] {
    this._state = SessionState.CLOSED;
    this.requests.close();
    this.retainClosedSubscriptions();
    this.fillRequests.clear();

    return [{
      type: 'close_connection',
      error,
      reason,
    }];
  }

  // ─── Helpers ──────────────────────────────────────────────────────────

  private assertState(expected: SessionStateValue, operation: string): void {
    if (this._state !== expected) {
      throw new SessionError(
        `Cannot ${operation} in state ${this._state}; expected ${expected}`,
        'INVALID_STATE',
      );
    }
  }

  private assertEstablishedOrDraining(operation: string): void {
    if (this._state !== SessionState.ESTABLISHED && this._state !== SessionState.DRAINING) {
      throw new SessionError(
        `Cannot ${operation} in state ${this._state}; session must be ESTABLISHED`,
        'INVALID_STATE',
      );
    }
  }

  /**
   * §3.2.1 / §3.2.2: the Application MUST NOT publish tracks or namespaces whose
   * first Track Namespace field is reserved — exactly `.` (a single period) or
   * `.session` (session-level, managed by the implementation). Reject such local
   * API calls before any wire is emitted (cf. the invalid-filter local guard).
   * @throws {SessionError} for local misuse of a reserved namespace.
   */
  private assertNotReservedNamespace(namespace: Uint8Array[], operation: string): void {
    if (isReservedSessionNamespace(namespace)) {
      throw new SessionError(
        `Cannot ${operation} under the reserved .session namespace (§3.2.2)`,
        'PROTOCOL_VIOLATION',
      );
    }
    if (isReservedDotNamespace(namespace)) {
      throw new SessionError(
        `Cannot ${operation} under the reserved '.' namespace (§3.2.1)`,
        'PROTOCOL_VIOLATION',
      );
    }
  }

  /**
   * §3.2.1 / §3.2.2: a draft-18 inbound request for a track or namespace whose
   * Track Namespace first field is reserved — exactly `.` (§3.2.1) or `.session`
   * (§3.2.2, and we recognize no session-level tracks) — MUST be rejected
   * per-request with REQUEST_ERROR DOES_NOT_EXIST, NOT a session close. Other
   * `.`-prefixed namespaces are unrecognized reserved namespaces that §3.2.1
   * leaves application-visible, so they pass through here.
   *
   * Returns the reject actions (REQUEST_ERROR + replenish) when reserved — built
   * BEFORE any request state is created, so nothing is left dangling — otherwise
   * `undefined`. draft-14/16 are unaffected (§3.2 is a draft-18 rule).
   * @see draft-ietf-moq-transport-18 §3.2.1, §3.2.2
   */
  private rejectReservedNamespace(
    namespace: Uint8Array[],
    requestId: bigint,
    replenish: SessionOutboundAction[] | undefined,
  ): SessionOutboundAction[] | undefined {
    if (!isRequestStreamDraft(this._draftVersion)) return undefined;
    const isDot = isReservedDotNamespace(namespace);
    if (!isDot && !isReservedSessionNamespace(namespace)) return undefined;
    const errorMsg: RequestErrorMsg = {
      type: 'REQUEST_ERROR',
      requestId,
      errorCode: RequestErrorCode.DOES_NOT_EXIST,
      retryInterval: varint(0n),
      errorReason: isDot
        ? "Reserved '.' namespace does not exist (§3.2.1)"
        : 'Unrecognized .session namespace does not exist (§3.2.2)',
    };
    return [this.sendControl(errorMsg), ...(replenish ?? [])];
  }

  /**
   * Validate combined namespace (prefix + suffix) per §2.4.1.
   * "Track Namespace is an ordered set of between 1 and 32 Track Namespace Fields"
   * "The length of a Track Namespace is the sum of the Track Namespace Field Length fields.
   * If an endpoint receives a Track Namespace...exceeding 4,096 bytes, it MUST close the
   * session with a PROTOCOL_VIOLATION."
   * @returns close_connection actions if invalid, undefined if valid
   */
  private validateCombinedNamespace(
    prefix: Uint8Array[],
    suffix: Uint8Array[],
  ): SessionOutboundAction[] | undefined {
    const combined = [...prefix, ...suffix];
    try {
      // §2.4.1: draft-18 permits a zero-field full namespace; draft-14/16 do not.
      validateTrackNamespace(combined, { allowEmpty: isRequestStreamDraft(this._draftVersion) });
    } catch (e) {
      return this.closeWithError(
        SessionErrorCode.PROTOCOL_VIOLATION,
        `Combined namespace (prefix=${prefix.length} + suffix=${suffix.length} = ${combined.length} fields) violates §2.4.1: ${(e as Error).message}`,
      );
    }
    return undefined;
  }

  private sendControl(message: ControlMessage): SendControlAction {
    this.requests.message(message, 'sent', this._draftVersion);
    return {
      type: 'send_control',
      message,
    };
  }

  /**
   * Check whether a known message parameter is valid for a control message type.
   *
   * Draft-14 includes GROUP_ORDER inline on PUBLISH; draft-16 does not.
   */
  private isParamValidForMessageType(key: bigint, messageType: string): boolean {
    if (
      this._draftVersion === 14 &&
      key === MessageParam.GROUP_ORDER &&
      messageType === 'PUBLISH'
    ) {
      return true;
    }

    const table = isDraft23(this._draftVersion)
      ? VALID_PARAMS_FOR_MESSAGE_TYPE_23
      : isDraft22(this._draftVersion)
      ? VALID_PARAMS_FOR_MESSAGE_TYPE_22
      : isRequestStreamDraft(this._draftVersion)
        ? VALID_PARAMS_FOR_MESSAGE_TYPE_18
        : VALID_PARAMS_FOR_MESSAGE_TYPE;
    return table.get(key as bigint)?.has(messageType) ?? false;
  }

  /** We advertise the default MAX_FILTER_RANGES=0; never silently ignore a filter. */
  private rejectUnsupportedRangeFilters(requestId: bigint, params: Parameters): SessionOutboundAction[] | undefined {
    if (!isDraft22(this._draftVersion)) return undefined;
    const nested = params.get(FILL_PARAMETERS)?.[0];
    const fill = nested instanceof Uint8Array ? decodeFillParameters(nested).parameters : undefined;
    if (![...RANGE_FILTER_PARAMS_22].some((type) => params.has(type) || fill?.has(type))) return undefined;
    return [this.sendControl({ type: 'REQUEST_ERROR', requestId, errorCode: varint(0x36n),
      retryInterval: varint(0n), errorReason: 'Range filters exceed MAX_FILTER_RANGES=0 (9.1.6)',
    })];
  }

  /**
   * draft-23 §3.2: a FETCH whose Location Filter is relative to the Largest
   * Object gets REQUEST_ERROR INVALID_RANGE. Draft 22 leaves such a filter for
   * the receiver to resolve.
   */
  private rejectRelativeFetchFilter(msg: Fetch, replenish?: SessionOutboundAction[]): SessionOutboundAction[] | undefined {
    if (!isDraft23(this._draftVersion)) return undefined;
    const filter = msg.parameters.get(MessageParam.SUBSCRIPTION_FILTER as bigint)?.[0];
    if (!(filter instanceof Uint8Array) || !isRelativeLocationFilter(filter)) return undefined;
    return [this.sendControl({ type: 'REQUEST_ERROR', requestId: msg.requestId,
      errorCode: RequestErrorCode.INVALID_RANGE, retryInterval: varint(0n),
      errorReason: 'A FETCH Location Filter cannot be relative to the Largest Object (3.2)',
      requestKind: 'FETCH',
    }), ...(replenish ?? [])];
  }

  /**
   * Validate parameter scope, multiplicity, and values using the selected draft.
   * Draft 23 closes with INVALID_PARAMETER where earlier drafts use
   * PROTOCOL_VIOLATION (§9.19, §9.19.1).
   */
  private validateMessageParams(params: Parameters, messageType: string): { error: Varint; reason: string } | undefined {
    const error = this.validateMessageParamsForDraft(params, messageType);
    if (error && isDraft23(this._draftVersion) && error.error === SessionErrorCode.PROTOCOL_VIOLATION) {
      return { error: SessionErrorCode.INVALID_PARAMETER, reason: error.reason };
    }
    return error;
  }

  private validateMessageParamsForDraft(params: Parameters, messageType: string): { error: Varint; reason: string } | undefined {
    const isDraft18 = isRequestStreamDraft(this._draftVersion);
    const knownParams = isDraft23(this._draftVersion)
      ? KNOWN_MESSAGE_PARAMS_23
      : isDraft22(this._draftVersion)
      ? KNOWN_MESSAGE_PARAMS_22
      : isDraft18 ? KNOWN_MESSAGE_PARAMS_18 : KNOWN_MESSAGE_PARAMS;
    for (const [key, values] of params) {
      // §9.2: Unknown message parameters are a protocol violation (draft-16/18).
      // Draft-14: ignore unknown params — different param sets between versions.
      if (!knownParams.has(key as bigint)) {
        if (this._draftVersion === 14) continue;
        return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `Unknown message parameter type: ${key}` };
      }

      // Scope check. draft-18 §10.2.1: a KNOWN parameter out of scope MUST close
      // with PROTOCOL_VIOLATION. draft-14/16 §9.2.2: it MUST be ignored instead.
      if (!this.isParamValidForMessageType(key, messageType)) {
        if (isDraft18) {
          return {
            error: SessionErrorCode.PROTOCOL_VIOLATION,
            reason: `Parameter 0x${(key as bigint).toString(16)} is out of scope for ${messageType} (§10.2.1)`,
          };
        }
        continue; // draft-14/16: ignore parameters not defined for this message type
      }

      // §9.2.2.1: AUTHORIZATION_TOKEN may appear multiple times
      // All other known message parameters must be unique
      // draft-22 §3.3.2: Range Filters may repeat (one per SetID / Property Type).
      if (key !== MessageParam.AUTHORIZATION_TOKEN && values.length > 1
          && !(isDraft22(this._draftVersion) && RANGE_FILTER_PARAMS_22.has(key as bigint))) {
        return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `Duplicate message parameter type: ${key}` };
      }

      // §9.2.2.1: Process AUTHORIZATION_TOKEN through alias cache + uniqueness check
      if (key === MessageParam.AUTHORIZATION_TOKEN) {
        const authError = this.processMessageAuthTokens(values);
        if (authError) return authError;
        continue;
      }

      // Value constraint validation for each parameter type
      for (const value of values) {
        const error = this.validateParamValue(key, value, messageType);
        if (error) return error;
      }
    }
    return undefined;
  }

  /** Validate a locally-authored binary FORWARD parameter before side effects. */
  private assertLocalForwardParameter(params: Parameters | undefined, context: string): void {
    const values = params?.get(MessageParam.FORWARD);
    if (values === undefined) return;
    if (values.length !== 1 || typeof values[0] !== 'bigint'
        || (values[0] !== 0n && values[0] !== 1n)) {
      throw new SessionError(
        `${context}: FORWARD must be exactly one value, 0 or 1`,
        'INVALID_STATE',
      );
    }
  }

  /** Normalize a locally-authored Forward State before allocating request state. */
  private normalizeLocalForwardState(
    forward: unknown,
    context: string,
  ): ForwardStateValue | undefined {
    if (forward === undefined) return undefined;
    if (forward === false || forward === ForwardState.PAUSED) return ForwardState.PAUSED;
    if (forward === true || forward === ForwardState.ACTIVE) return ForwardState.ACTIVE;
    throw new SessionError(
      `${context}: Forward State must be 0 or 1`,
      'INVALID_STATE',
    );
  }

  /**
   * Validate individual parameter value constraints.
   * Even-type parameters are varints — checked for value constraints (§9.2.2).
   * Odd-type parameters are bytes — checked for structural validity (§3.4).
   * @see draft-ietf-moq-transport-16 §9.2.2, §3.4
   * @returns Error with code and reason if validation fails, undefined if valid
   */
  private validateParamValue(key: bigint, value: ParameterValue, messageType: string): { error: Varint; reason: string } | undefined {
    // Even-type parameters: varint value constraint checks → PROTOCOL_VIOLATION
    if (typeof value === 'bigint') {
      switch (key) {
        case 0x35n:
          if (isDraft22(this._draftVersion) && value !== 0n && value !== 1n) {
            return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `INCLUDE_PROPERTIES must be 0 or 1, got ${value}` };
          }
          break;
        // DELIVERY_TIMEOUT (0x02). draft-16 §9.2.2.2: MUST be > 0. draft-14 allows
        // 0; draft-18 §10.2.4 renames it OBJECT_DELIVERY_TIMEOUT where 0 means
        // "no timeout" (and SUBGROUP_DELIVERY_TIMEOUT 0x06 is unconstrained) — so
        // only draft-16 rejects 0.
        case MessageParam.DELIVERY_TIMEOUT:
          if (value === 0n && this._draftVersion === 16) {
            return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: 'DELIVERY_TIMEOUT must be greater than 0' };
          }
          break;

        // §9.2.2.8: FORWARD must be 0 or 1
        case MessageParam.FORWARD:
          if (value !== 0n && value !== 1n) {
            return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `FORWARD must be 0 or 1, got ${value}` };
          }
          break;

        // §9.2.2.3: SUBSCRIBER_PRIORITY must be 0-255
        case MessageParam.SUBSCRIBER_PRIORITY:
          if (value < 0n || value > 255n) {
            return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `SUBSCRIBER_PRIORITY must be 0-255, got ${value}` };
          }
          break;

        // §9.2.2.4: GROUP_ORDER validation is context-dependent in draft-14:
        // - SUBSCRIBE/FETCH: 0x0 = "use publisher's order" (valid), 0x1/0x2 valid, >0x2 error
        // - PUBLISH/PUBLISH_OK: 0x0 is a protocol error, only 0x1/0x2 valid
        // Draft-16: GROUP_ORDER is always 0x1 or 0x2 (no 0x0 anywhere)
        case MessageParam.GROUP_ORDER:
          if (this._draftVersion === 14 && (messageType === 'SUBSCRIBE' || messageType === 'FETCH')) {
            // Draft-14 §9.7/§9.16: 0x0 means "use publisher's order"
            if (value > 0x2n) {
              return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `GROUP_ORDER must be 0x0-0x2, got ${value}` };
            }
          } else {
            if (value !== 0x1n && value !== 0x2n) {
              return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `GROUP_ORDER must be Ascending (0x1) or Descending (0x2), got ${value}` };
            }
          }
          break;
      }
      return undefined;
    }

    // Non-varint parameter values. Draft-14/16 carry a byte string that is
    // validated structurally (§3.4 KEY_VALUE_FORMATTING_ERROR). Draft-18 carries
    // a typed Location for LARGEST_OBJECT, which is valid by construction.
    if (value instanceof Uint8Array) {
      switch (key) {
        case FILL_PARAMETERS:
          if (isDraft22(this._draftVersion)) {
            try { decodeFillParameters(value); }
            catch (err) {
              return { error: SessionErrorCode.PROTOCOL_VIOLATION, reason: `Invalid FILL_PARAMETERS: ${String(err)}` };
            }
          }
          break;
        // §9.2.2.7: LARGEST_OBJECT is a Location structure (two varints).
        case MessageParam.LARGEST_OBJECT:
          return this.validateLargestObject(value);

        // §9.2.2.5 / §5.1.2: SUBSCRIPTION_FILTER is a Subscription Filter structure.
        case MessageParam.SUBSCRIPTION_FILTER: {
          const reason = validateSubscriptionFilter(value, this._draftVersion);
          return reason ? { error: SessionErrorCode.PROTOCOL_VIOLATION, reason } : undefined;
        }
      }
      return undefined;
    }

    // Track Namespace tuple value (draft-18): only TRACK_NAMESPACE_PREFIX is a
    // namespace tuple. The prefix handler validates its shape (≤32 fields) and
    // overlap; here we only reject the tuple form on any other parameter.
    if (Array.isArray(value)) {
      if (key !== MessageParam.TRACK_NAMESPACE_PREFIX) {
        return {
          error: SessionErrorCode.KEY_VALUE_FORMATTING_ERROR,
          reason: `Parameter 0x${(key as bigint).toString(16)} must not be encoded as a Track Namespace tuple`,
        };
      }
      return undefined;
    }

    // Typed Location value (draft-18): only LARGEST_OBJECT is defined as a
    // Location. Any other parameter supplied as a Location is malformed.
    if (key !== MessageParam.LARGEST_OBJECT) {
      return {
        error: SessionErrorCode.KEY_VALUE_FORMATTING_ERROR,
        reason: `Parameter 0x${(key as bigint).toString(16)} must not be encoded as a Location`,
      };
    }
    return undefined; // LARGEST_OBJECT as a typed Location is valid by construction
  }

  /**
   * Validate LARGEST_OBJECT parameter bytes as a Location (§9.2.2.7, §1.4.1).
   * Must contain exactly two varints (group, object) with no trailing bytes.
   * @returns Error if malformed, undefined if valid
   */
  private validateLargestObject(bytes: Uint8Array): { error: Varint; reason: string } | undefined {
    try {
      const { bytesRead } = readLocation(bytes, 0);
      if (bytesRead !== bytes.length) {
        return {
          error: SessionErrorCode.KEY_VALUE_FORMATTING_ERROR,
          reason: `LARGEST_OBJECT has ${bytes.length - bytesRead} trailing bytes after Location`,
        };
      }
    } catch {
      return {
        error: SessionErrorCode.KEY_VALUE_FORMATTING_ERROR,
        reason: 'LARGEST_OBJECT is not a valid Location structure',
      };
    }
    return undefined;
  }

  /**
   * Validate message parameters for any control message that has them.
   * Setup messages are excluded (handled separately with different rules).
   * @returns Error with code and reason if validation fails, undefined if valid
   */
  private validateControlMessageParams(msg: ControlMessage): { error: Varint; reason: string } | undefined {
    // Messages with parameters field (excluding setup messages)
    if ('parameters' in msg && msg.parameters instanceof Map) {
      // Skip CLIENT_SETUP and SERVER_SETUP - they have setup parameters, not message parameters
      if (msg.type === 'CLIENT_SETUP' || msg.type === 'SERVER_SETUP') {
        return undefined;
      }
      // draft-18 §10.5: REQUEST_OK is a context-sensitive shorthand (PUBLISH_OK /
      // REQUEST_UPDATE_OK / TRACK_STATUS_OK / namespace responses). Its parameter
      // scope depends on WHICH request it answers, which is only known once the
      // request stream is resolved — so defer to handleRequestOk. (draft-14/16
      // REQUEST_OK keeps the by-type scope here.)
      if (isRequestStreamDraft(this._draftVersion) && msg.type === 'REQUEST_OK') {
        return undefined;
      }
      return this.validateMessageParams(msg.parameters, msg.type);
    }
    return undefined;
  }

  /**
   * Build a PUBLISH_OK parameter set from an inbound PUBLISH.
   *
   * PUBLISH and PUBLISH_OK do not share parameter semantics wholesale, so
   * only carry fields that intentionally define the initial subscription
   * state across both messages.
   */
  private buildPublishOkParamsFromPublish(params: Parameters): Parameters {
    const publishOkParams: Parameters = new Map();

    const forward = params.get(varint(MessageParam.FORWARD));
    if (forward && forward.length > 0) {
      publishOkParams.set(varint(MessageParam.FORWARD), [...forward]);
    }

    if (this._draftVersion === 14) {
      const groupOrder = params.get(varint(MessageParam.GROUP_ORDER));
      if (groupOrder && groupOrder.length > 0) {
        publishOkParams.set(varint(MessageParam.GROUP_ORDER), [...groupOrder]);
      } else {
        // Draft-14 encodes Group Order inline on PUBLISH_OK and forbids 0x0.
        publishOkParams.set(varint(MessageParam.GROUP_ORDER), [varint(1n)]);
      }
    }

    return publishOkParams;
  }
}
