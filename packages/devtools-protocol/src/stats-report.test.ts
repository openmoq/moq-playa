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
    expect(PROTOCOL_VERSION).toEqual({ major: 1, minor: 2 });
    for (const minor of [0, 1, 2]) for (const capabilities of [[], ['stats-report']]) {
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
