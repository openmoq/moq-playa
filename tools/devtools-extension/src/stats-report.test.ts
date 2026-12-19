import { expect, it } from 'vitest';
import { batchFixture, snapshotFixture } from '@openmoq/devtools-protocol/fixtures';
import { decodeMessage, encodeMessage } from '@openmoq/devtools-protocol';
import type { KnownFact, Snapshot } from '@openmoq/devtools-protocol';
import { ProtocolSource } from './adapter.js';

type Report = Extract<KnownFact, { kind: 'stats_report' }>;
const entries: Report['entries'] = [
  { id: 'transport', type: 'moq-transport', timestamp: 1700000000000, kind: 'webtransport', smoothedRtt: 12.5 },
  { id: 'session', type: 'moq-session', timestamp: 1700000000000, draft: 18, state: 'established', payloadBytesReceived: 1000, objectsReceived: 3,
    requests: { sent: { SUBSCRIBE: { total: 2, accepted: 1, refused: 1, ended: 0, unsent: 0 } }, received: {},
      refusals: { sent: { byCode: {}, overflow: 0 }, received: { byCode: { DOES_NOT_EXIST: 1 }, overflow: 0 } },
      publishDone: { sent: { byCode: {}, overflow: 0 }, received: { byCode: {}, overflow: 0 } } } },
  { id: 'sub', type: 'moq-subscription', timestamp: 1700000000000, sessionId: 'session', requestId: '9007199254740993', jitterEmaMs: 2.5, groupsBehind: '3' },
  { id: 'video', type: 'video-playout', timestamp: 1700000000000, framesDecoded: 9, framesRendered: 8, framesDropped: 1 },
  { id: 'audio', type: 'audio-playout', timestamp: 1700000000000, runDryCount: 2 },
  { id: 'context', type: 'audio-context', timestamp: 1700000000000, averageLatency: 0.025, underrunEvents: 1 },
  { id: 'playback', type: 'playback', timestamp: 1700000000000, state: 'playing', avSkewMs: -4, videoBufferDepth: 1.5 },
];
function apply(source: ProtocolSource, report: Report['entries']) {
  const snapshot: Snapshot = { ...snapshotFixture, facts: [{ clockId: snapshotFixture.clocks[0]!.id, timeMs: Number(report[0]?.timestamp ?? 1), fact: { kind: 'stats_report', entries: report } }] };
  const decoded = decodeMessage(encodeMessage(snapshot));
  if (!decoded.ok || decoded.message.kind !== 'snapshot') throw new Error('snapshot');
  source.applySnapshot(decoded.message);
  return source.build();
}
it('groups every report entry with exact values, nested counts and documented units', () => {
  const source = new ProtocolSource(() => {}), vm = apply(source, entries);
  expect(vm.stats).toHaveLength(entries.length);
  expect(vm.stats.find(e => e.id === 'context')?.fields).toContainEqual({ field: 'averageLatency', value: '0.025', unit: 's' });
  expect(vm.stats.find(e => e.id === 'transport')?.fields).toContainEqual({ field: 'smoothedRtt', value: '12.5', unit: 'ms' });
  expect(vm.stats.find(e => e.id === 'session')?.fields).toContainEqual({ field: 'requests.refusals.received.byCode.DOES_NOT_EXIST', value: '1', unit: 'count' });
  expect(vm.stats.find(e => e.id === 'sub')?.fields).toContainEqual({ field: 'requestId', value: '9007199254740993', unit: '' });
  expect(vm.stats.find(e => e.id === 'video')?.fields.some(f => f.field === 'keyframesSubmitted')).toBe(false);
  expect(vm.stats[0]?.fields.find(f => f.field === 'timestamp')?.value).toContain('2023-11-14');
});
it('feeds current sparklines from report values and clears absent fields', () => {
  const source = new ProtocolSource(() => {}), vm = apply(source, entries);
  for (const [name, value] of [['round trip time', '12.5 ms'], ['frame transit jitter', '2.5 ms'], ['groups behind', '3 count'],
    ['run dry count', '2 count'], ['frames dropped', '1 count'], ['video decode submissions', '9 count'], ['frames rendered', '8 count'], ['av skew', '-4 ms'], ['video buffer depth', '1.50 s']]) {
    expect(vm.sparks).toContainEqual(expect.objectContaining({ name: expect.stringContaining(name!), now: value }));
  }
  const next = apply(source, [{ id: 'video', type: 'video-playout', timestamp: 1700000001000 }]);
  expect(next.sparks.some(s => s.name.includes('frames dropped'))).toBe(false);
  expect(next.stats).toHaveLength(1);
});
it('derives session bitrate only across comparable report counter samples', () => {
  const source = new ProtocolSource(() => {});
  apply(source, entries);
  const sample = (timestamp: number, payloadBytesReceived: number) => apply(source, [{ id: 'session', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesReceived }]);
  expect(sample(1700000001000, 3000).sparks).toContainEqual(expect.objectContaining({ name: 'session receive bitrate · session', now: '16.0 kbps' }));
  expect(sample(1700000002000, 3000).sparks).toContainEqual(expect.objectContaining({ name: 'session receive bitrate · session', now: '0 bps' }));
  expect(sample(1700000003000, 10).sparks.some(s => s.name.startsWith('session receive bitrate'))).toBe(false);
  expect(sample(1700000010000, 1000).sparks.some(s => s.name.startsWith('session receive bitrate'))).toBe(false);
});
it('works without report capability or report facts', () => {
  const source = new ProtocolSource(() => {}); source.applySnapshot(snapshotFixture);
  expect(source.build().stats).toEqual([]);
  expect(source.build().sparks.length).toBeGreaterThan(0);
});

it('keeps a large group distance exact without an unsafe numeric history', () => {
  const source = new ProtocolSource(() => {});
  const vm = apply(source, [{ id: 'sub', type: 'moq-subscription', timestamp: 1, sessionId: 'session', requestId: '1', groupsBehind: '9007199254740993' }]);
  expect(vm.sparks).toContainEqual(expect.objectContaining({ name: 'groups behind · sub', now: '9,007,199,254,740,993 count', bars: [] }));
});

it('hides unfilled fixed charts for reports and for a declared report capability', () => {
  const source = new ProtocolSource(() => {});
  expect(apply(source, entries).sparks.some(s => s.na === 'not reported by this source')).toBe(false);
  source.applySnapshot({ ...snapshotFixture, source: { ...snapshotFixture.source, capabilities: ['stats-report'] }, facts: [] });
  expect(source.build().sparks).toEqual([]);
});
it('orders entry types by usefulness and preserves identity case', () => {
  const source = new ProtocolSource(() => {});
  const vm = apply(source, [...entries].reverse().concat([{ id: 'Codec-AvC', type: 'moq-codec', timestamp: 1, codec: 'avc1' }]));
  expect(vm.stats.map(e => e.type)).toEqual(['moq-transport', 'moq-session', 'moq-subscription', 'video-playout', 'audio-playout', 'audio-context', 'playback', 'moq-codec']);
  expect(vm.stats.at(-1)?.id).toBe('Codec-AvC');
});
it('keeps overlapping sessions and subscriptions separate and states each rate interval', () => {
  const source = new ProtocolSource(() => {});
  const report = (timestamp: number, a: number, b: number): Report['entries'] => [
    { id: 'a', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesReceived: a },
    { id: 'b', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesReceived: b },
    { id: 'sub-A', type: 'moq-subscription', timestamp, sessionId: 'a', requestId: '1', jitterEmaMs: 3 },
    { id: 'sub-B', type: 'moq-subscription', timestamp, sessionId: 'b', requestId: '1', jitterEmaMs: 9 },
  ];
  apply(source, report(1000, 100, 500));
  const vm = apply(source, report(2500, 3100, 2000));
  expect(vm.sparks).toContainEqual(expect.objectContaining({ name: 'session receive bitrate · a', now: '16.0 kbps', definition: expect.stringContaining('1500 ms') }));
  expect(vm.sparks).toContainEqual(expect.objectContaining({ name: 'session receive bitrate · b', now: '8.0 kbps', definition: expect.stringContaining('1500 ms') }));
  expect(vm.sparks).toContainEqual(expect.objectContaining({ name: 'frame transit jitter · sub-A', now: '3 ms' }));
  expect(vm.sparks).toContainEqual(expect.objectContaining({ name: 'frame transit jitter · sub-B', now: '9 ms' }));
  expect(vm.sparks.some(s => s.name === 'receive bitrate')).toBe(false);
});
it('shows skipped report entries and fields for only the latest report', () => {
  const source = new ProtocolSource(() => {});
  source.applySnapshot(snapshotFixture);
  for (let i = 0; i < 10; i++) {
    const seq = String(6 + i);
    const decoded = decodeMessage(encodeMessage({ ...batchFixture, fromSeq: seq, toSeq: seq,
      events: [{ ...batchFixture.events[0], seq, fact: { kind: 'stats_report', entries: [
        { id: 'future', type: 'future', timestamp: i },
        { id: 'video', type: 'video-playout', timestamp: i, framesRendered: -1, framesDecoded: 7 },
      ] } }] }));
    if (!decoded.ok || decoded.message.kind !== 'batch') throw new Error('batch');
    expect(source.applyBatch(decoded.message).kind).toBe('accept');
    expect(source.build().hookStats).toContain('2 skipped report entries or fields');
    expect(source.build().hookStats).not.toContain('unknown facts');
    expect(source.unknownFacts).toBe(0);
  }
  expect(source.build().stats).toHaveLength(1);
  expect(source.applyBatch({ ...batchFixture, fromSeq: '16', toSeq: '16', events: [{ ...batchFixture.events[0], seq: '16', fact: { kind: 'stats_report', entries } }] }).kind).toBe('accept');
  expect(source.build().hookStats).not.toContain('skipped report');
  source.applySnapshot({ ...snapshotFixture, watermark: '16', facts: [] });
  expect(source.build().hookStats).not.toContain('skipped report');
});
it('orders numeric parts of entry ids numerically within each type', () => {
  const source = new ProtocolSource(() => {});
  const ids = ['connection-10-subscription-2', 'connection-2-subscription-10', 'connection-2-subscription-2'];
  const vm = apply(source, ids.map(id => ({ id, type: 'moq-subscription', timestamp: 1, sessionId: 'session', requestId: '1' })));
  expect(vm.stats.map(entry => entry.id)).toEqual([ids[2], ids[1], ids[0]]);
});

it('keeps ordinary spark history when a refresh replays the report first', () => {
  const source = new ProtocolSource(() => {});
  const metric = (timeMs: number, value: number) => ({ clockId: snapshotFixture.clocks[0]!.id, timeMs,
    fact: { kind: 'metric' as const, name: 'frames_decoded', sessionId: null, trackId: null,
      value, unit: 'count' as const, unavailable: null, definition: 'Decoder outputs', windowMs: null, uncertaintyMs: null } });
  source.applySnapshot({ ...snapshotFixture, facts: [metric(100, 1)] });
  source.applySnapshot({ ...snapshotFixture, facts: [metric(200, 2)] });
  source.applySnapshot({ ...snapshotFixture, facts: [
    { clockId: snapshotFixture.clocks[0]!.id, timeMs: 150, fact: { kind: 'stats_report', entries } }, metric(200, 2),
  ] });
  expect(source.build().sparks.find(s => s.name === 'frames decoded')?.bars).toHaveLength(2);
});

it.each([false, true])('shares the chart budget while preserving ordinary metrics (report first: %s)', reportFirst => {
  const source = new ProtocolSource(() => {}, { budgets: { metrics: 3 } });
  const clockId = snapshotFixture.clocks[0]!.id;
  const metric = { clockId, timeMs: 1, fact: { kind: 'metric' as const, name: 'frames_decoded', sessionId: null, trackId: null,
    value: 7, unit: 'count' as const, unavailable: null, definition: 'Decoder outputs', windowMs: null, uncertaintyMs: null } };
  const report = { clockId, timeMs: 1, fact: { kind: 'stats_report' as const, entries: [
    { id: 'sub', type: 'moq-subscription', timestamp: 1, sessionId: 'session', requestId: '1', groupsBehind: '9007199254740993' },
    { id: 'video', type: 'video-playout', timestamp: 1, framesDecoded: 10, framesRendered: 9, framesDropped: 1 },
  ] satisfies Report['entries'] } };
  source.applySnapshot({ ...snapshotFixture, facts: reportFirst ? [report, metric] : [metric, report] });
  const check = () => {
    const sparks = source.build().sparks;
    expect(sparks).toHaveLength(3);
    expect(sparks).toContainEqual(expect.objectContaining({ name: 'frames decoded', now: '7 count' }));
    expect(source.metrics.size).toBeLessThanOrEqual(3);
    expect(source.metricHistory.size).toBeLessThanOrEqual(3);
  };
  check();
  for (let seq = 6; seq < 9; seq++) {
    expect(source.applyBatch({ ...batchFixture, fromSeq: String(seq), toSeq: String(seq),
      events: [{ ...report, seq: String(seq) }] }).kind).toBe('accept');
    check();
  }
  expect(source.build().sparks).toContainEqual(expect.objectContaining({ name: 'groups behind · sub', bars: [] }));
});

it('rounds the displayed bitrate window without rounding the rate interval', () => {
  const source = new ProtocolSource(() => {});
  const sample = (timestamp: number, payloadBytesReceived: number) => apply(source, [
    { id: 'session', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesReceived },
  ]);
  sample(1000, 100);
  const spark = sample(2000.4, 2100).sparks.find(s => s.name === 'session receive bitrate · session');
  expect(spark?.definition).toContain('(1000 ms window)');
  expect(spark?.definition).toContain(`exact ${16000000 / (2000.4 - 1000)} bps`);
});

it('shows display interruption counts and durations in seconds', () => {
  const vm = apply(new ProtocolSource(() => {}), [{ id: 'video', type: 'video-playout', timestamp: 1,
    freezeCount: 2, totalFreezesDuration: .25, pauseCount: 1, totalPausesDuration: 5.1 }]);
  for (const [field, value, unit] of [['freezeCount', '2', 'count'], ['totalFreezesDuration', '0.25', 's'],
    ['pauseCount', '1', 'count'], ['totalPausesDuration', '5.1', 's']]) {
    expect(vm.stats[0]?.fields).toContainEqual({ field, value, unit });
  }
});

it('lists the native video frame total as a count beside dropped frames', () => {
  const source = new ProtocolSource(() => {});
  const vm = apply(source, [{ id: 'video', type: 'video-playout', timestamp: 1, framesDropped: 3, totalVideoFrames: 100 }]);
  expect(vm.stats[0]?.fields).toContainEqual({ field: 'framesDropped', value: '3', unit: 'count' });
  expect(vm.stats[0]?.fields).toContainEqual({ field: 'totalVideoFrames', value: '100', unit: 'count' });
  expect(source.build().stats[0]?.fields.some(f => f.field === 'dropRatio')).toBe(false);
});

it('lists the startup join as a label without a unit', () => {
  const vm = apply(new ProtocolSource(() => {}), [{ id: 'playback', type: 'playback', timestamp: 1, state: 'playing',
    firstFrameRenderedMs: 420, startupJoin: 'current-group' }]);
  expect(vm.stats[0]?.fields).toContainEqual({ field: 'startupJoin', value: 'current-group', unit: '' });
  expect(vm.stats[0]?.fields).toContainEqual({ field: 'firstFrameRenderedMs', value: '420', unit: 'ms' });
  expect(vm.sparks.some(spark => spark.name.includes('startup'))).toBe(false);
});

it('orders publisher entries and charts session sends and publication backlog', () => {
  const source = new ProtocolSource(() => {});
  const report: Report['entries'] = [
    { id: 'queue', type: 'publish-queue', timestamp: 1, objectsQueued: 2 },
    { id: 'audio', type: 'audio-encoder', timestamp: 1, framesEncoded: 4 },
    { id: 'video', type: 'video-encoder', timestamp: 1, framesEncoded: 5 },
    { id: 'camera', type: 'media-source', timestamp: 1, frames: 6, totalSamplesDuration: .5 },
    { id: 'pub', type: 'moq-publication', timestamp: 1, sessionId: 'session', requestId: '7', openSubgroupStreams: 2, objectsInFlight: 3, lastObjectSentMs: 1700000000000 },
    { id: 'session', type: 'moq-session', timestamp: 1, draft: 18, state: 'established', objectsSent: 8, payloadBytesSent: 100 },
    { id: 'transport', type: 'moq-transport', timestamp: 1, kind: 'webtransport', estimatedSendRate: 1000 },
  ];
  const vm = apply(source, report);
  expect(vm.stats.map(e => e.type)).toEqual(['moq-transport', 'moq-session', 'moq-publication', 'media-source', 'video-encoder', 'audio-encoder', 'publish-queue']);
  for (const [name, now] of [['session objects sent · session', '8 count'], ['session payload bytes sent · session', '100 B'],
    ['objects in flight · pub', '3 count'], ['open subgroup streams · pub', '2 count']]) {
    expect(vm.sparks).toContainEqual(expect.objectContaining({ name, now }));
  }
  expect(vm.stats.find(e => e.id === 'transport')?.fields).toContainEqual({ field: 'estimatedSendRate', value: '1000', unit: 'bps' });
  expect(vm.stats.find(e => e.id === 'pub')?.fields).toContainEqual(expect.objectContaining({ field: 'lastObjectSentMs', unit: 'epoch ms' }));
  source.applySnapshot({ ...snapshotFixture, source: { ...snapshotFixture.source, label: 'Connection' }, facts: [] });
  expect(source.build().picker.name).toBe('Connection');
  expect(source.build().instances[0]?.name).toBe('Connection');
});

it('distinguishes publisher dimensions and flags from counts, including breakdown keys that look like units', () => {
  const vm = apply(new ProtocolSource(() => {}), [
    { id: 'source', type: 'media-source', timestamp: 1, width: 640, height: 480 },
    { id: 'encoder', type: 'video-encoder', timestamp: 1, frameWidth: 640, frameHeight: 480 },
    { id: 'pub', type: 'moq-publication', timestamp: 1, sessionId: 'session', requestId: '1', forwardState: 1,
      subgroupStreamResetsSentByCode: { code: 2 }, objectsRefusedByReason: { timeMs: 3 } },
    { id: 'queue', type: 'publish-queue', timestamp: 1, objectsDroppedByReason: { totalSamplesDuration: 4 } },
  ]);
  const fields = vm.stats.flatMap(e => e.fields);
  for (const field of ['width', 'height', 'frameWidth', 'frameHeight', 'forwardState']) {
    expect(fields.find(f => f.field === field)?.unit).toBe('');
  }
  for (const field of ['subgroupStreamResetsSentByCode.code', 'objectsRefusedByReason.timeMs', 'objectsDroppedByReason.totalSamplesDuration']) {
    expect(fields.find(f => f.field === field)?.unit).toBe('count');
  }
});

it('keeps send bitrate independent by direction, session and run', () => {
  const source = new ProtocolSource(() => {});
  const sample = (timestamp: number, sent: number) => apply(source, [
    { id: 'a', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesSent: sent, payloadBytesReceived: timestamp },
    { id: 'b', type: 'moq-session', timestamp, draft: 18, state: 'established', payloadBytesSent: timestamp / 2 },
  ]).sparks.filter(s => s.name.includes('bitrate'));
  expect(sample(1000, 1000)).toHaveLength(0);
  const rates = sample(2000, 3000);
  expect(rates.find(s => s.name === 'session send bitrate · a')).toMatchObject({ now: '16.0 kbps', definition: expect.stringContaining('1000 ms window') });
  expect(rates.find(s => s.name === 'session receive bitrate · a')?.now).toBe('8.0 kbps');
  expect(rates.find(s => s.name === 'session send bitrate · b')?.now).toBe('4.0 kbps');
  source.applySnapshot({ ...snapshotFixture, source: { ...snapshotFixture.source, runId: 'other' },
    target: { ...snapshotFixture.target, runId: 'other' }, facts: [] });
  expect(sample(3000, 4000)).toHaveLength(0);
});

it('distinguishes zero sends from absent samples and preserves only comparable windows', () => {
  const source = new ProtocolSource(() => {});
  const rate = (timestamp: number, bytes?: number) => apply(source, [
    { id: 's', type: 'moq-session', timestamp, draft: 18, state: 'established', ...(bytes === undefined ? {} : { payloadBytesSent: bytes }) },
  ]).sparks.find(s => s.name === 'session send bitrate · s');
  expect(rate(1, 0)).toBeUndefined();
  expect(rate(1001, 0)?.now).toBe('0 bps');
  expect(rate(1500)).toBeUndefined();
  expect(rate(2000, 10)).toBeUndefined();
  expect(rate(4500, 2510)?.now).toBe('8.0 kbps');
  expect(rate(4500, 2510)?.definition).toContain('2500 ms window');
  expect(rate(4500, 2511)).toBeUndefined();
  expect(rate(7001, 3000)).toBeUndefined();
  expect(rate(8001, 10)).toBeUndefined();
  expect(rate(7500, 20)).toBeUndefined();
});
