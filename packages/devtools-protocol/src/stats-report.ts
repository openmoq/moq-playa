import { array, integer, InvalidField, nonnegative, number, object, oneOf, record, text, uint64 } from './schema.js';
import type { Reader } from './schema.js';

type Data = string | number | readonly Data[] | { readonly [key: string]: Data };
type Entry = { readonly id: string; readonly type: string; readonly timestamp: number; readonly [key: string]: Data };
const label = text(4096);
const identity = text(4096, /.+/);
const fields = (read: Reader<Data>, names: string): Record<string, Reader<Data>> =>
  Object.fromEntries(names.split(' ').map(name => [name, read]));
function optional(shape: Record<string, Reader<Data>>): Reader<Record<string, Data>> {
  return (value, path, onOmission) => {
    const input = record(value, path), result: Record<string, Data> = {};
    for (const key of Object.keys(input)) {
      const read = Object.hasOwn(shape, key) ? shape[key] : undefined;
      if (!read) { onOmission?.(); continue; }
      if (input[key] === undefined) continue;
      try { result[key] = read(input[key], `${path}.${key}`, onOmission); }
      catch (error) { if (!(error instanceof InvalidField)) throw error; onOmission?.(); }
    }
    return result;
  };
}
function counts(read: Reader<Data> = integer, max = 16): Reader<Record<string, Data>> {
  return (value, path) => {
    const entries = Object.entries(record(value, path));
    if (entries.length > max) throw new InvalidField(path, 'bounded breakdown');
    return Object.fromEntries(entries.map(([key, item]) => [text(4096)(key, path), read(item, `${path}.${key}`)]));
  };
}
const outcomes = object(fields(integer, 'total accepted refused ended unsent'));
const codes = object({ byCode: counts(), overflow: integer });
const directions = object({ sent: codes, received: codes });
const requests = object({ sent: counts(outcomes, 8), received: counts(outcomes, 8), refusals: directions, publishDone: directions });
const receive = { ...fields(integer, 'objectsReceived payloadBytesReceived subgroupStreamResetsOverflow'),
  lastObjectReceivedMs: nonnegative, subgroupStreamResetsByCode: counts() };
const send = { ...fields(integer, 'objectsSent payloadBytesSent subgroupStreamsOpened subgroupStreamsClosed subgroupStreamResetsSentOverflow objectsRefusedOverflow datagramsSent openSubgroupStreams objectsInFlight'),
  lastObjectSentMs: nonnegative, subgroupStreamResetsSentByCode: counts(), objectsRefusedByReason: counts() };
const encoder = fields(integer, 'framesSubmitted framesEncoded bytesEncoded encodeErrorCount targetBitrate encodeQueueSize');
const shapes: Record<string, Record<string, Reader<Data>>> = {
  'moq-transport': { ...fields(nonnegative, 'connectionStatsReadMs smoothedRtt minRtt rttVariation estimatedSendRate'),
    kind: oneOf('webtransport', 'quic'), protocol: label,
    connectionStatsStatus: oneOf('available', 'unavailable-in-browser', 'unavailable', 'not-read'),
    datagrams: optional(fields(integer, 'droppedIncoming expiredIncoming expiredOutgoing lostOutgoing')) },
  'moq-session': { ...receive, ...send, ...fields(integer, 'fetchObjectsSent fetchPayloadBytesSent'), transportId: identity, draft: integer, state: label,
    close: optional({ code: integer, reason: label }), requests },
  'moq-subscription': { ...receive, ...fields(identity, 'sessionId codecId playoutId'),
    ...fields(uint64, 'requestId trackAlias errorCode terminationCode groupsBehind'),
    ...fields(label, 'name mediaType state endedBy errorReason'), namespace: array(label, 32),
    largestLocation: object({ groupId: uint64, objectId: uint64 }), ...fields(nonnegative, 'jitterEmaMs jitterVarMs') },
  'moq-publication': { ...send, ...fields(identity, 'sessionId codecId encoderId'),
    ...fields(uint64, 'requestId trackAlias subscriberPriority terminationCode errorCode'),
    ...fields(label, 'name state endedBy errorReason'), namespace: array(label, 32),
    initiatedBy: oneOf('subscribe', 'publish'), forwardState: integer },
  'media-source': { ...fields(label, 'kind trackIdentifier'), ...fields(integer, 'width height frames'), totalSamplesDuration: nonnegative },
  'video-encoder': { ...encoder, ...fields(integer, 'keyFramesEncoded frameWidth frameHeight') },
  'audio-encoder': encoder,
  'publish-queue': { kind: label, ...fields(integer, 'objectsQueued objectsDroppedByReasonOverflow queueOverflowCount'), objectsDroppedByReason: counts() },
  'moq-codec': fields(label, 'codec mediaType packaging'),
  'video-playout': { ...fields(integer, 'framesDecoded framesDropped framesRendered totalVideoFrames keyframesSubmitted freezeCount pauseCount'),
    ...fields(nonnegative, 'totalFreezesDuration totalPausesDuration') },
  'audio-playout': { runDryCount: integer, ...fields(nonnegative, 'runDrySilenceMs scheduledDurationMs') },
  'audio-context': { underrunEvents: integer, ...fields(nonnegative, 'underrunDuration totalDuration averageLatency minimumLatency maximumLatency') },
  playback: { ...fields(label, 'state startupJoin'),
    ...fields(integer, 'qualitySwitchCount qualitySwitchCountByReasonOverflow seeksStarted seeksLanded seeksFailed stallCount gapCount gapJumpCount recoveryActionCount decodeErrorCount reconnectCount'),
    ...fields(number, 'timeToFirstFrameMs totalStallDurationMs currentStallDurationMs videoBufferDepth captureTimestampAgeMs avSkewMs avSkewEwmaMs renderCushionMs encodeToPresentationMs loadCalledMs transportConnectedMs setupCompleteMs catalogReceivedMs firstObjectReceivedMs decoderConfiguredMs firstFrameRenderedMs'),
    qualitySwitchCountByDirection: counts(), qualitySwitchCountByReason: counts() },
};
const required: Record<string, Record<string, Reader<Data>>> = {
  'moq-transport': { kind: shapes['moq-transport']!.kind! },
  'moq-session': { draft: integer, state: label },
  'moq-subscription': { sessionId: identity, requestId: uint64 },
  'moq-publication': { sessionId: identity, requestId: uint64 },
  'moq-codec': { codec: label }, playback: { state: label },
};
export const statsReport: Reader<{ readonly kind: 'stats_report'; readonly entries: readonly Entry[]; readonly omitted?: number }> = (value, path) => {
  const input = record(value, path), entries: Entry[] = [], ids = new Set<string>();
  let omitted = input.omitted === undefined ? 0 : integer(input.omitted, `${path}.omitted`);
  const omit = () => { omitted++; };
  for (const value of array((item: unknown) => item)(input.entries, `${path}.entries`)) {
    try {
      const item = record(value, path), type = text(64)(item.type, `${path}.type`);
      if (!Object.hasOwn(shapes, type)) throw new InvalidField(path, 'report entry type');
      const id = identity(item.id, `${path}.id`), timestamp = nonnegative(item.timestamp, `${path}.timestamp`);
      if (ids.has(id)) throw new InvalidField(path, 'unique report identity');
      const requiredFields = object(required[type] ?? {})(item, path);
      const fields = optional({ ...shapes[type], id: identity, type: text(64), timestamp: nonnegative })(item, path, omit);
      entries.push({ ...fields, ...requiredFields, id, type, timestamp }); ids.add(id);
    } catch (error) { if (!(error instanceof InvalidField)) throw error; omit(); }
  }
  return { kind: 'stats_report', entries, ...(omitted ? { omitted: integer(omitted, path) } : {}) };
};
