import { describe, expect, it } from 'vitest';
import { decodeMessage, encodeMessage, projectObservation, PROTOCOL_VERSION } from './index.js';

const entry = { id: 'connection-1-subscription-7', type: 'moq-subscription', timestamp: 1700000000000,
  sessionId: 'connection-1-session', requestId: '9007199254740993', groupsBehind: '3', jitterEmaMs: 4.5 };
const observation = (entries: unknown) => ({ clockId: 'clock', timeMs: 1, fact: { kind: 'stats_report', entries } });
describe('stats report facts', () => {
  it('preserves report names, decimal identifiers, units and omitted members', () => {
    expect(projectObservation(observation([entry]))).toEqual(observation([entry]));
    expect(projectObservation(observation([{ id: 'codec-["video","avc1"]', type: 'moq-codec', timestamp: 1, codec: 'avc1' }])).fact.kind).toBe('stats_report');
  });
  it.each([
    { ...entry, timestamp: NaN }, { ...entry, requestId: 7 }, { ...entry, requestId: '-1' },
    { ...entry, requestId: '18446744073709551616' }, { ...entry, id: '' }, { ...entry, type: 'future' },
  ])('skips an unusable entry while preserving its neighbor %j', value => {
    expect(projectObservation(observation([value, { ...entry, id: 'valid' }]))).toEqual({
      ...observation([{ ...entry, id: 'valid' }]), fact: { kind: 'stats_report', entries: [{ ...entry, id: 'valid' }], omitted: 1 },
    });
  });
  it('omits invalid optional members and counts unknown members without losing valid fields', () => {
    const value = { ...entry, jitterEmaMs: NaN, groupsBehind: null, future: 'ignored' };
    const { jitterEmaMs, groupsBehind, ...valid } = entry;
    expect(projectObservation(observation([value])).fact).toEqual({ kind: 'stats_report', entries: [valid], omitted: 3 });
  });
  it('skips duplicate identities and only the malformed nested field', () => {
    expect(projectObservation(observation([entry, entry])).fact).toEqual({ kind: 'stats_report', entries: [entry], omitted: 1 });
    const session = { id: 'session', type: 'moq-session', timestamp: 1, draft: 18, state: 'established', objectsReceived: 7 };
    expect(projectObservation(observation([{ ...session, close: { code: 5, reason: 9 } }])).fact)
      .toEqual({ kind: 'stats_report', entries: [{ ...session, close: { code: 5 } }], omitted: 1 });
  });
  it('negotiates the additive minor with sources that do and do not offer reports', () => {
    expect(PROTOCOL_VERSION).toEqual({ major: 1, minor: 4 });
    for (const minor of [0, 1, 2, 3, 4]) for (const capabilities of [[], ['stats-report']]) {
      const message = { channel: 'openmoq-devtools', version: { major: 1, minor }, kind: 'hello', requestId: 'discover', ownerId: 'owner', sources: [
        { sourceId: 'source', runId: 'run', kind: 'attached', exposure: 'production', label: null, synthetic: false, modules: [], capabilities },
      ] } as const;
      expect(decodeMessage(encodeMessage(message))).toEqual({ ok: true, message });
    }
  });
});

it('accepts display counts and fractional seconds while omitting invalid values', () => {
  const base = { id: 'video', type: 'video-playout', timestamp: 1 };
  const valid = { ...base, freezeCount: 2, totalFreezesDuration: .25, pauseCount: 1, totalPausesDuration: 5.1 };
  expect(projectObservation(observation([valid]))).toEqual(observation([valid]));
  expect(projectObservation(observation([{ ...base, freezeCount: 1.5, totalFreezesDuration: -1,
    pauseCount: -1, totalPausesDuration: Infinity }])).fact).toEqual({ kind: 'stats_report', entries: [base], omitted: 4 });
});

it('accepts the native video frame total beside dropped frames', () => {
  const base = { id: 'video', type: 'video-playout', timestamp: 1, framesDropped: 3 };
  expect(projectObservation(observation([{ ...base, totalVideoFrames: 100 }]))).toEqual(observation([{ ...base, totalVideoFrames: 100 }]));
  expect(projectObservation(observation([{ ...base, totalVideoFrames: 99.5 }])).fact).toEqual({ kind: 'stats_report', entries: [base], omitted: 1 });
});

it('accepts the startup join label on playback', () => {
  const base = { id: 'playback', type: 'playback', timestamp: 1, state: 'playing', firstFrameRenderedMs: 420 };
  expect(projectObservation(observation([{ ...base, startupJoin: 'next-group-fallback' }]))).toEqual(observation([{ ...base, startupJoin: 'next-group-fallback' }]));
  expect(projectObservation(observation([{ ...base, startupJoin: 3 }])).fact).toEqual({ kind: 'stats_report', entries: [base], omitted: 1 });
});

const sent = { objectsSent: 1, payloadBytesSent: 2, subgroupStreamsOpened: 3, subgroupStreamsClosed: 4,
  subgroupStreamResetsSentByCode: { 2: 5 }, subgroupStreamResetsSentOverflow: 6,
  objectsRefusedByReason: { paused: 7 }, objectsRefusedOverflow: 8, datagramsSent: 9, lastObjectSentMs: 1700000000000 };
const publication = { id: 'pub', type: 'moq-publication', timestamp: 1, sessionId: 'session', requestId: '9007199254740993',
  trackAlias: '7', namespace: ['live'], name: 'video', initiatedBy: 'publish', codecId: 'codec', encoderId: 'encoder',
  state: 'established', forwardState: 1, subscriberPriority: '128', openSubgroupStreams: 2, objectsInFlight: 3,
  ...sent, endedBy: 'publish-done', terminationCode: '0', errorCode: '1', errorReason: '[redacted]' };
it('decodes all publisher members without omissions', () => {
  const encoder = { framesSubmitted: 1, framesEncoded: 2, bytesEncoded: 3, encodeErrorCount: 4, targetBitrate: 5, encodeQueueSize: 6 };
  const entries = [publication,
    { id: 'session', type: 'moq-session', timestamp: 1, draft: 18, state: 'established', ...sent,
      fetchObjectsSent: 4, fetchPayloadBytesSent: 5, openSubgroupStreams: 6, objectsInFlight: 7 },
    { id: 'transport', type: 'moq-transport', timestamp: 1, kind: 'webtransport', estimatedSendRate: 100.5 },
    { id: 'source', type: 'media-source', timestamp: 1, kind: 'video', trackIdentifier: 'camera', width: 640, height: 480, frames: 3, totalSamplesDuration: .25 },
    { id: 'video', type: 'video-encoder', timestamp: 1, ...encoder, keyFramesEncoded: 1, frameWidth: 640, frameHeight: 480 },
    { id: 'audio', type: 'audio-encoder', timestamp: 1, ...encoder },
    { id: 'queue', type: 'publish-queue', timestamp: 1, kind: 'audio', objectsQueued: 1,
      objectsDroppedByReason: { overflow: 2 }, objectsDroppedByReasonOverflow: 3, queueOverflowCount: 4 }];
  expect(projectObservation(observation(entries))).toEqual(observation(entries));
});
it.each(['sessionId', 'requestId'])('drops publications missing %s', field => {
  const value: Record<string, unknown> = { ...publication }; delete value[field];
  expect(projectObservation(observation([value, entry])).fact).toEqual({ kind: 'stats_report', entries: [entry], omitted: 1 });
});
it('omits malformed publisher fields and bounded maps independently', () => {
  const base = { id: 'p', type: 'moq-publication', timestamp: 1, sessionId: 's', requestId: '1' };
  expect(projectObservation(observation([{ ...base, objectsSent: '1', subscriberPriority: 128, lastObjectSentMs: -1,
    objectsRefusedByReason: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, 1])) }])).fact)
    .toEqual({ kind: 'stats_report', entries: [base], omitted: 4 });
});
