/**
 * @openmoq/transport — Sans-I/O protocol core for MOQT draft-ietf-moq-transport-16
 * @module
 */

// ─── Primitives ──────────────────────────────────────────────────────
export { varint, readVarint, writeVarint, varintEncodingLength, MAX_VARINT } from './primitives/varint.js';
export type { Varint } from './primitives/varint.js';

// draft-18 variable-length integer (vi64). Operates on raw bigint (full uint64);
// deliberately not the QUIC-varint `Varint` brand. @see draft-18 §1.4.1
export { readVi64, writeVi64, vi64EncodingLength, MAX_VI64 } from './primitives/vi64.js';

// ─── draft-18 wire code tables (foundation; codec lands incrementally) ──
export {
  ControlMessageType18,
  SetupOption18,
  MessageParam18,
  MessageParam22,
  MessageParam23,
  SetupOption22,
  SetupOption23,
  ErrorDetail23,
  PropertyRange18,
  isMandatoryProperty,
} from './control/codes-18.js';
export type { ParamValueKind } from './control/codes-18.js';
export {
  StreamType18,
  PADDING_DATAGRAM_TYPE,
  SubgroupFlags18,
  DatagramFlags18,
  SUBGROUP_ID_MODE_RESERVED,
  subgroupIdMode18,
  isSubgroupHeaderForm18,
  isValidSubgroupHeaderType18,
  isDatagramForm18,
  isValidDatagramType18,
} from './data/codes-18.js';
export { classifyStream18, classifyStreamTypeValue18 } from './data/stream-type-18.js';
export type { StreamClass18, ClassifiedStream18 } from './data/stream-type-18.js';
export {
  encodeMessageParams18,
  decodeMessageParams18,
  messageParams18EncodingLength,
  DEFAULT_MESSAGE_PARAM_REGISTRY,
  DRAFT22_MESSAGE_PARAM_REGISTRY,
  DRAFT23_MESSAGE_PARAM_REGISTRY,
  typedLocationFilterLength,
} from './control/message-params-18.js';
export type {
  MessageParamValue,
  MessageParams18,
  MessageParamRegistry,
} from './control/message-params-18.js';
export { decodeFillParameters, resolveFillWindow } from './control/fill-parameters.js';
export type { FillOptions } from './control/fill-parameters.js';
export {
  encodeTrackProperties18,
  decodeTrackProperties18,
  trackProperties18EncodingLength,
  hasObjectOnlyTrackProperty,
  hasUnsupportedMandatoryTrackProperty,
} from './control/track-properties-18.js';
export { supportedPropertyFault } from './control/property-semantics.js';

export {
  readUint8, writeUint8,
  readBytes,
  readLengthPrefixedBytes, writeLengthPrefixedBytes, lengthPrefixedBytesEncodingLength,
  readTuple, writeTuple, tupleEncodingLength,
  validateTrackNamespace, validateTrackNamespacePrefix, validateTrackNamespaceSuffix, validateFullTrackName,
} from './primitives/bytes.js';

export { readKvpList, writeKvpList, kvpListEncodingLength } from './primitives/kvp.js';
export type { KvpValue } from './primitives/kvp.js';

// Shared ordered property-wire core (draft-14/16/18 KVP + Track Properties).
export {
  decodePropertyBlock, encodePropertyBlock, propertyBlockEncodingLength,
  canonicalOrder, PropertyWireError, MAX_ODD_VALUE_BYTES,
} from './primitives/property-block.js';
export type {
  PropertyEntry, PropertyMap, PropertyValue, PropertyWireProfile, PropertyErrorCategory,
} from './primitives/property-block.js';

export { readLocation, writeLocation, locationEncodingLength } from './primitives/location.js';
export type { Location } from './primitives/location.js';

export { readReasonPhrase, writeReasonPhrase, reasonPhraseEncodingLength } from './primitives/reason.js';

// ─── Error Codes ─────────────────────────────────────────────────────
export { SessionError, RequestError, PublishDoneCode, DataStreamError, ProtocolViolationError } from './errors.js';
// draft-18 error code registries (canonical; the legacy exports above stay draft-14/16).
export { RequestError18, RequestError22, RequestError23, PublishDoneCode18, PublishDoneCode23, StreamResetCode18, StreamResetCode23, DataStreamError18 } from './errors.js';

// ─── Control Messages ────────────────────────────────────────────────
export { MessageType } from './control/codes.js';
export type { MessageTypeCode } from './control/codes.js';

export { SetupParam, MessageParam } from './control/parameters.js';

export type {
  ControlMessage,
  Parameters,
  TrackProperties,
  TrackPropertyValue,
  TrackExtensions,
  Redirect,
  ClientSetup,
  ServerSetup,
  Goaway,
  MaxRequestId,
  RequestsBlocked,
  RequestOk,
  RequestErrorMsg,
  Subscribe,
  SubscribeOk,
  RequestUpdate,
  Unsubscribe,
  Publish,
  PublishOk,
  PublishError,
  PublishDone,
  Fetch,
  StandaloneFetch,
  JoiningFetch,
  FetchOk,
  FetchCancel,
  TrackStatus,
  PublishNamespace,
  Namespace,
  PublishNamespaceDone,
  NamespaceDone,
  PublishNamespaceCancel,
  SubscribeNamespace,
  SubscribeTracks,
  PublishBlocked,
  PublishStateNotify,
  UnsubscribeNamespace,
  PublishNamespaceOk,
  PublishNamespaceError,
  RequestId,
  TrackAlias,
  Setup,
  SetupOptionMap,
  SetupOptionValue,
  ParameterValue,
} from './control/messages.js';

export { encodeControlMessage } from './control/encoder.js';
export { decodeControlMessage } from './control/decoder.js';

export { createControlCodec } from './control/codec.js';
export type { ControlCodec, DraftVersion, DecodedControlMessage } from './control/codec.js';

// ─── Profile (per-draft behavior bundle) ─────────────────────────────
export { DEFAULT_DRAFT_VERSION, isDraft22, isDraft23, isRequestStreamDraft, requestStreamDraftOf, isWiredDraft, WIRED_DRAFTS } from './versions.js';
export type { RequestStreamDraft } from './versions.js';
export { getProtocolProfile } from './profile.js';
export type { ProtocolProfile, ProfileCapabilities } from './profile.js';
export { getRequestPolicy } from './session/request-policy.js';
export type { RequestPolicy, InboundValidation } from './session/request-policy.js';

// ─── Data Plane ──────────────────────────────────────────────────────
export {
  ObjectStatus,
  DataStreamType,
  SubgroupFlags,
  SubgroupIdMode,
  DatagramFlags,
  FetchFlags,
  FetchSubgroupMode,
  FetchSpecialFlags,
  isSubgroupHeaderType,
  isDatagramType,
  isValidSubgroupIdMode,
  isValidDatagramFlags,
  getSubgroupIdMode,
} from './data/codes.js';

export type {
  GroupOrder,
  SubgroupHeader,
  SubgroupObject,
  FetchHeader,
  FetchObject,
  FetchEndOfRange,
  FetchEndMarker,
  FetchRangeKind,
  ObjectDatagram,
  DataStreamHeader,
  MoqtObject,
  MoqtObjectData,
  MoqtObjectGap,
  ObjectHeaderLayout,
} from './data/types.js';

export {
  decodeSubgroupHeader,
  decodeSubgroupObject,
  decodeFetchHeader,
  decodeFetchObject,
  decodeFetchObjectV14,
  decodeObjectDatagram,
} from './data/decoder.js';
export type { FetchPriorContext, DecodedFetchItem, FetchObjectHeaderLayout } from './data/decoder.js';

export {
  decodeSubgroupHeader18,
  decodeSubgroupObject18,
  decodeObjectDatagram18,
  decodeFetchHeader18,
  decodeFetchObject18,
} from './data/decoder-18.js';
// GroupOrder is exported above from the neutral './data/types.js' (its home).
export type { FetchObjectPrior18, FetchObjectHeaderLayout18 } from './data/decoder-18.js';

export { createDataCodec } from './data/data-codec.js';
export type { DataCodec, StreamClass, DatagramClass } from './data/data-codec.js';

export {
  encodeSubgroupHeader,
  encodeSubgroupObject,
  encodeFetchHeader,
  encodeFetchObject,
  encodeFetchEndOfRange,
  encodeObjectDatagram,
} from './data/encoder.js';
export {
  encodeSubgroupHeader18,
  encodeSubgroupObject18,
  encodeObjectDatagram18,
  encodeFetchHeader18,
  encodeFetchObject18,
  encodeFetchEndOfRange18,
  encodeFetchEndMarker23,
} from './data/encoder-18.js';
export type { FetchObjectFields } from './data/encoder-18.js';

// ─── qlog (draft-pardue-moq-qlog-moq-events-06) ─────────────────────
export { QlogTrace, MOQT_EVENT_SCHEMA } from './qlog/trace.js';
export type { QlogTraceEvent, QlogTraceJson, QlogTraceEntry } from './qlog/trace.js';

// ─── qlog files (draft-ietf-quic-qlog-main-schema-14) ───────────────
export {
  QLOG_FILE_SCHEMA_CONTAINED,
  QLOG_FILE_SCHEMA_SEQUENTIAL,
  QLOG_FORMAT_JSON,
  QLOG_FORMAT_JSON_SEQ,
  QlogEventLog,
  assertEventName,
  parseSeq,
  seqHeader,
  seqRecord,
  serializeSeq,
  toContainedFile,
} from './qlog/file.js';
export type {
  QlogClock,
  QlogCommonFields,
  QlogContainedTrace,
  QlogEventRecord,
  QlogFileContained,
  QlogFileMeta,
  QlogFileSeqHeader,
  QlogReferenceTime,
  QlogSeqParseResult,
  QlogTraceSpec,
  QlogVantagePoint,
} from './qlog/file.js';
export type {
  QlogEvent,
  QlogControlMessageCreated,
  QlogControlMessageParsed,
  QlogStreamTypeSet,
  QlogObjectDatagramParsed,
  QlogSubgroupHeaderParsed,
  QlogSubgroupObjectParsed,
  QlogFetchHeaderParsed,
  QlogFetchObjectParsed,
  QlogImportance,
  QlogStreamType,
  QlogOwner,
  QlogRawInfo,
  QlogExtensionHeader,
} from './qlog/types.js';


// ─── Session Layer ──────────────────────────────────────────────────────
export {
  SessionState,
  EndpointRole,
  SubscriptionState,
  ForwardState,
  FetchState,
  NamespaceState,
} from './session/types.js';
export type {
  SessionStateValue,
  EndpointRoleValue,
  SubscriptionStateValue,
  ForwardStateValue,
  FetchStateValue,
  NamespaceStateValue,
  SessionInboundEvent,
  SessionOutboundAction,
  SessionEmittedEvent,
  ControlMessageEvent,
  DataStreamOpenedEvent,
  ObjectReceivedEvent,
  StreamClosedEvent,
  ConnectionClosedEvent,
  SendControlAction,
  OpenDataStreamAction,
  SendObjectAction,
  CloseStreamAction,
  ResetStreamAction,
  StopSendingAction,
  OpenNamespaceStreamAction,
  NotifyNamespaceAction,
  CloseConnectionAction,
  SessionStateChangedEvent,
  SubscriptionStateChangedEvent,
  FetchStateChangedEvent,
  ObjectDeliveryEvent,
} from './session/types.js';

export { RequestIdAllocator, RequestIdError } from './session/request-id.js';
export type { RequestEndpoint } from './session/request-endpoint.js';
export { SetupGate, SetupError } from './session/setup.js';
export type { SetupResult } from './session/setup.js';
export { SubscriptionStateMachine } from './session/subscription.js';
export type { Location as SubscriptionLocation } from './session/subscription.js';
export { FetchStateMachine } from './session/fetch.js';
export { NamespaceStateMachine } from './session/namespace.js';
export { TrackAliasManager } from './session/track-alias.js';
export type { TrackIdentity } from './session/track-alias.js';
export { Session } from './session/session.js';
export { SessionError as SessionProtocolError, SessionDrainingError } from './session/session.js';
export type { SetupOptions, AuthorizationOptions, SubscribeOptions, RequestUpdateOptions, FetchOptions, JoiningFetchOptions, FetchAcceptOptions, TrackStatusAcceptOptions, RequestResult } from './session/session.js';
export { AliasType, encodeAuthorizationToken, encodeAuthorizationToken18, parseAuthorizationToken, parseAuthorizationToken18 } from './control/auth-token.js';
export type { AuthorizationToken as WireAuthorizationToken } from './control/auth-token.js';
export { resolveJoiningFetchRange, type JoiningFetchFields } from './session/joining.js';
export {
  decodeSubscriptionFilter,
  encodeFillParameters,
  encodeTypedLocationFilter,
  encodeFetchLocationFilter,
  decodeFetchLocationFilter,
  subscriptionWindow,
  windowContains,
} from './control/subscription-filter.js';
export type { SubscriptionFilter, SubscriptionWindow } from './control/subscription-filter.js';

/** @experimental Receive and send statistics and detached connection snapshots. */
export type { SendStats, PublicationSendStats, SessionStats, ReceiveStats, SubscriptionReceiveStats, SessionReceiveStats, SubscriptionEndedBy } from './session/subscription.js';

export type { RequestKind, RequestCounts, RequestCodeCounts, SessionRequestStats } from './session/request-stats.js';
