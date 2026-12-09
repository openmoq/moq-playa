import { expect, it } from 'vitest';
import type { Fact } from '@openmoq/devtools-protocol';
import { createRecorder } from './observation.js';

const marker = '[devtools_observation:v1] ';
function recording(maxBytes: number) {
  const clock = { id: 'test', value: 0, now() { return this.value; } };
  const writers = new Set<(fact: Fact) => void>();
  const recorder = createRecorder('run', clock, maxBytes, writers, () => []);
  recorder.start();
  return { clock, recorder,
    write(fact: Fact) { for (const write of writers) write(fact); },
    read() {
      const records = recorder.dump().split('\x1e').map(part => part.trim()).filter(Boolean).map(part => JSON.parse(part));
      const facts = records.map(record => record.data?.message)
        .filter((message): message is string => typeof message === 'string' && message.startsWith(marker))
        .map(message => JSON.parse(message.slice(marker.length)) as Fact);
      return { window: records.at(-1).data, facts };
    } };
}
const object = (n: number): Fact => ({ kind: 'object', deliveryId: `delivery-${n}`, sessionId: 'session', requestId: '1', trackId: 'track-1',
  trackAlias: '7', groupId: String(n), objectId: '0', subgroupId: '0', streamId: null, payloadBytes: 1200, objectStatus: '0', independence: 'unknown' });
const control = (n: number): Fact => ({ kind: 'control', sessionId: 'session', streamId: null, requestId: String(n), messageType: 'SUBSCRIBE', direction: 'sent' });
const request = (n: number): Fact => ({ kind: 'request', sessionId: 'session', requestId: String(n), requestType: 'SUBSCRIBE', trackId: null, trackAlias: null, state: 'pending' });
const ids = (facts: readonly Fact[], kind: 'object' | 'request') =>
  facts.flatMap(fact => fact.kind === 'object' && kind === 'object' ? [fact.deliveryId] : fact.kind === 'request' && kind === 'request' ? [fact.requestId] : []);

it('keeps its first object and state facts however long the recording runs', () => {
  const r = recording(8 * 1024 * 1024);
  r.write(request(0)); r.write(object(0));
  // Ten minutes: past both the 30 s capture window and five minutes.
  for (let n = 1; n <= 60; n++) { r.clock.value = n * 10_000; r.write(object(n)); }
  r.recorder.stop();
  const { window, facts } = r.read();
  expect(ids(facts, 'object')).toEqual(Array.from({ length: 61 }, (_, n) => `delivery-${n}`));
  expect(ids(facts, 'request')).toEqual(['0']);
  expect(window).toMatchObject({ capture_start: 0, capture_end: 600_000, earliest_retained: 0,
    dense: { retained: 61, evicted: false }, sparse: { retained: 1, evicted: false } });
});

it('is not cut by an event count while it is within its byte budget', () => {
  const r = recording(32 * 1024 * 1024);
  for (let n = 0; n <= 50_000; n++) r.write(control(n));
  for (let n = 0; n <= 10_000; n++) r.write(request(n));
  r.recorder.stop();
  const { window } = r.read();
  expect(window.dense).toMatchObject({ retained: 50_001, evicted: false });
  expect(window.sparse).toMatchObject({ retained: 10_001, evicted: false });
  expect(window.dense.bytes).toBeLessThan(16 * 1024 * 1024);
  expect(window.sparse.bytes).toBeLessThan(8 * 1024 * 1024);
});

it('evicts its oldest events and says so once the byte budget is full', () => {
  const budget = 64 * 1024, r = recording(budget);
  for (let n = 0; n < 500; n++) { r.clock.value = n; r.write(object(n)); }
  r.recorder.stop();
  const { window, facts } = r.read();
  const kept = ids(facts, 'object');
  expect(kept.length).toBeGreaterThan(0);
  expect(kept).toEqual(Array.from({ length: kept.length }, (_, n) => `delivery-${500 - kept.length + n}`));
  expect(window.dense).toMatchObject({ retained: kept.length, evicted: true, evicted_events: 500 - kept.length });
  expect(window.dense.bytes).toBeLessThanOrEqual(budget / 2);
  expect(window.earliest_retained).toBe(500 - kept.length);
});
