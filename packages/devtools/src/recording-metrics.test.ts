import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Fact, Message } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

afterEach(() => vi.useRealTimers());
const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
const marker = '[devtools_observation:v1] ';
type Metric = Extract<Fact, { kind: 'metric' }>;
interface Sample { readonly time: number; readonly fact: Metric }
const messages = (frames: readonly string[]) => frames.map(frame => { const r = decodeMessage(frame); if (!r.ok) throw new Error(r.error.message); return r.message; });
const named = (samples: readonly Sample[], name: string) => samples.filter(sample => sample.fact.name === name);

it('records a metric when it changes, with every metric at start, each five seconds and at stop', async () => {
  vi.useFakeTimers();
  const origin = Date.now(), clock = { id: 'test', now: () => Date.now() - origin };
  const video = { currentTime: 1, paused: false, seeking: false, buffered: { length: 0, start: () => 0, end: () => 0 }, ownerDocument: { visibilityState: 'visible' } };
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  const installed = installPlayerDiagnostics(engine, { registry, exposure: 'development', clock, video });
  const snapshot = messages(owner.request(encodeMessage({ ...common, kind: 'attach', requestId: 'attach',
    target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }))).find(m => m.kind === 'snapshot');
  if (!snapshot || snapshot.kind !== 'snapshot') throw new Error('attach');
  const request = (message: Record<string, unknown>) => messages(owner.request(encodeMessage({ ...common, target: snapshot.target, ...message } as Message)));
  const live: Sample[] = [];
  const drain = () => {
    for (let frame = owner.pull(); frame !== null; frame = owner.pull()) for (const message of messages([frame])) {
      if (message.kind === 'batch') for (const event of message.events) if (event.fact.kind === 'metric') live.push({ time: event.timeMs, fact: event.fact });
    }
  };
  try {
    // Record between two 250 ms samples, as a click would.
    await vi.advanceTimersByTimeAsync(1100); drain(); live.length = 0;
    const started = request({ kind: 'record.start', requestId: 'record' }).find(m => m.kind === 'record.started');
    if (!started || started.kind !== 'record.started') throw new Error('recording did not start');
    for (let elapsed = 0; elapsed < 12_000; elapsed += 50) {
      if (elapsed === 3300) video.currentTime = 2;
      if (elapsed === 7000) video.paused = true;
      await vi.advanceTimersByTimeAsync(50); drain();
    }
    request({ kind: 'record.stop', requestId: 'stop', recordingId: started.recordingId, token: started.token });
    const replies = request({ kind: 'record.export', requestId: 'export', recordingId: started.recordingId, token: started.token });
    let data = '', final = false;
    for (let i = 0; i < 400 && !final; i++) {
      for (const reply of replies.splice(0)) if (reply.kind === 'export.chunk') { data += reply.data; final = reply.final; }
      if (!final) { const raw = owner.pull(); if (raw !== null) replies.push(...messages([raw])); }
    }
    expect(final).toBe(true);
    const records = data.split('\x1e').map(part => part.trim()).filter(Boolean).map(part => JSON.parse(part));
    const recorded: Sample[] = records.flatMap(record => {
      const message = record.data?.message;
      if (typeof message !== 'string' || !message.startsWith(marker)) return [];
      const fact: Fact = JSON.parse(message.slice(marker.length));
      return fact.kind === 'metric' ? [{ time: record.time, fact }] : [];
    });

    // The panel still receives every metric on every sample.
    const names = [...new Set(live.map(sample => sample.fact.name))];
    expect(names).toHaveLength(20);
    expect(live).toHaveLength(48 * names.length);
    for (const name of names) expect(named(live, name).map(sample => sample.time)).toEqual(Array.from({ length: 48 }, (_, tick) => 1250 + tick * 250));

    // A constant metric holds its start value, the two keyframes and the stop value.
    expect(named(recorded, 'diagnostic_limit_events').map(sample => [sample.time, sample.fact.value])).toEqual([[1100, 0], [6250, 0], [11250, 0], [13100, 0]]);
    expect(named(recorded, 'frames_decoded').map(sample => [sample.time, sample.fact.unavailable])).toEqual(
      [[1100, 'unsupported'], [6250, 'unsupported'], [11250, 'unsupported'], [13100, 'unsupported']]);
    // A changed metric adds exactly its change points.
    expect(named(recorded, 'video_playhead').map(sample => [sample.time, sample.fact.value])).toEqual([[1100, 1], [4500, 2], [6250, 2], [11250, 2], [13100, 2]]);
    expect(named(recorded, 'video_paused').map(sample => [sample.time, sample.fact.value])).toEqual([[1100, 0], [6250, 0], [8250, 1], [11250, 1], [13100, 1]]);
    // Every set is complete.
    for (const time of [1100, 6250, 11250, 13100]) expect(recorded.filter(sample => sample.time === time).map(sample => sample.fact.name).sort()).toEqual([...names].sort());
    expect(recorded.length).toBe(4 * names.length + 2);

    // The recording says how to read it, and holding each value until its next record gives the sampled series.
    expect(records).toContainEqual(expect.objectContaining({ name: 'playa:metadata',
      data: { kind: 'trace_capabilities', data: expect.objectContaining({ metric_encoding: 'on-change', metric_keyframe_ms: 5000 }) } }));
    for (const sample of live) {
      const held = named(recorded, sample.fact.name).filter(record => record.time <= sample.time).at(-1);
      expect(held?.fact).toEqual(sample.fact);
    }
  } finally { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); }
});
