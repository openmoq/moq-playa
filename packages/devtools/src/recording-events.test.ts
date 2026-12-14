import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import type { PlayerDiagnosticTrack, PlayerEventMap } from '@openmoq/player';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Fact, Message } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

afterEach(() => vi.useRealTimers());
const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
const marker = '[devtools_observation:v1] ';
const kinds = new Set(['stall', 'quality_switch', 'recovery_action', 'gap_jump']);
interface Timed { readonly time: number; readonly fact: Fact }
const messages = (frames: readonly string[]) => frames.map(frame => { const r = decodeMessage(frame); if (!r.ok) throw new Error(r.error.message); return r.message; });

function fixture(tracks: readonly PlayerDiagnosticTrack[] = []) {
  vi.useFakeTimers();
  const origin = Date.now(), clock = { id: 'test', now: () => Date.now() - origin };
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
  const snapshot = engine.diagnosticSnapshot.bind(engine);
  if (tracks.length) vi.spyOn(engine, 'diagnosticSnapshot').mockImplementation(() => ({ ...snapshot(), tracks }));
  const listeners = new Map<string, (event: never) => void>();
  const on = engine.on.bind(engine);
  vi.spyOn(engine, 'on').mockImplementation((event, listener) => {
    listeners.set(event, listener);
    return on(event, listener);
  });
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  const installed = installPlayerDiagnostics(engine, { registry, exposure: 'production', clock });
  const attached = messages(owner.request(encodeMessage({ ...common, kind: 'attach', requestId: 'attach',
    target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }))).find(m => m.kind === 'snapshot');
  if (!attached || attached.kind !== 'snapshot') throw new Error('attach');
  const request = (message: Record<string, unknown>) => messages(owner.request(encodeMessage({ ...common, target: attached.target, ...message } as Message)));
  const live: Timed[] = [];
  const drain = () => {
    for (let frame = owner.pull(); frame !== null; frame = owner.pull()) for (const message of messages([frame])) {
      if (message.kind === 'batch') for (const event of message.events) live.push({ time: event.timeMs, fact: event.fact });
    }
    return live;
  };
  let started: Extract<Message, { kind: 'record.started' }> | undefined;
  return {
    installed, live, drain,
    fire<K extends keyof PlayerEventMap>(type: K, event: Omit<PlayerEventMap[K], 'type'>) {
      listeners.get(type)!({ type, ...event } as never);
    },
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    start() {
      const reply = request({ kind: 'record.start', requestId: 'record' }).find(m => m.kind === 'record.started');
      if (!reply || reply.kind !== 'record.started') throw new Error('recording did not start');
      started = reply;
    },
    stop() { request({ kind: 'record.stop', requestId: 'stop', recordingId: started!.recordingId, token: started!.token }); },
    exported() {
      const replies = request({ kind: 'record.export', requestId: 'export', recordingId: started!.recordingId, token: started!.token });
      let data = '', final = false;
      for (let i = 0; i < 400 && !final; i++) {
        for (const reply of replies.splice(0)) if (reply.kind === 'export.chunk') { data += reply.data; final = reply.final; }
        if (!final) { const raw = owner.pull(); if (raw !== null) replies.push(...messages([raw])); }
      }
      expect(final).toBe(true);
      const records = data.split('\x1e').map(part => part.trim()).filter(Boolean).map(part => JSON.parse(part));
      const facts: Timed[] = records.flatMap(record => {
        const message = record.data?.message;
        return typeof message === 'string' && message.startsWith(marker) ? [{ time: record.time, fact: JSON.parse(message.slice(marker.length)) }] : [];
      });
      const baseline: Fact[] = records.flatMap(record => record.data?.kind === 'diagnostic_baseline' ? record.data.data.facts : []);
      return { data, facts, baseline };
    },
    async close() { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); },
  };
}
const events = (facts: readonly Timed[]) => facts.filter(entry => kinds.has(entry.fact.kind));

it('records each player event as a fact at its emission time', async () => {
  const h = fixture();
  try {
    expect(h.installed.source.capabilities).toContain('player-events');
    await h.advance(100); h.start();
    await h.advance(100); h.fire('stall', { durationMs: 250 });
    await h.advance(100); h.fire('stall_recovered', { durationMs: 900 });
    await h.advance(100); h.fire('quality_switching', { fromTrackName: 'video-720p', toTrackName: 'video-360p', reason: 'abr' });
    await h.advance(100); h.fire('quality_switched', { fromTrackName: 'video-720p', toTrackName: 'video-360p', reason: 'abr' });
    await h.advance(100); h.fire('quality_switch_failed', { fromTrackName: 'video-360p', toTrackName: 'video-1080p', reason: 'manual', error: new Error('init') });
    await h.advance(100); h.fire('recovery_action', { action: { type: 'jump_to_live', trigger: 'stalls', byMs: 4000 } });
    await h.advance(100); h.fire('stall', { durationMs: 400, cause: 'media-gap' });
    h.fire('gap_jump', { from: 10.2, to: 10.6, holeSec: 0.4, waitedMs: 300 });
    await h.advance(100); h.stop();
    const switchTracks = { fromTrackId: null, toTrackId: null };
    expect(events(h.exported().facts)).toEqual([
      { time: 200, fact: { kind: 'stall', phase: 'started', durationMs: 250, cause: null } },
      { time: 300, fact: { kind: 'stall', phase: 'recovered', durationMs: 900, cause: null } },
      { time: 400, fact: { kind: 'quality_switch', phase: 'switching', ...switchTracks, fromTrackName: 'video-720p', toTrackName: 'video-360p', reason: 'abr' } },
      { time: 500, fact: { kind: 'quality_switch', phase: 'switched', ...switchTracks, fromTrackName: 'video-720p', toTrackName: 'video-360p', reason: 'abr' } },
      { time: 600, fact: { kind: 'quality_switch', phase: 'failed', ...switchTracks, fromTrackName: 'video-360p', toTrackName: 'video-1080p', reason: 'manual' } },
      { time: 700, fact: { kind: 'recovery_action', action: 'jump_to_live', trigger: 'stalls', rung: null, method: null, byMs: 4000,
        mediaType: null, trackName: null, attempt: null, startGroup: null, reason: null } },
      { time: 800, fact: { kind: 'stall', phase: 'started', durationMs: 400, cause: 'media-gap' } },
      { time: 800, fact: { kind: 'gap_jump', fromSec: 10.2, toSec: 10.6, holeSec: 0.4, waitedMs: 300 } },
    ]);
  } finally { await h.close(); }
});

it('redacts terminate reasons, keeps other recovery reasons and drops the switch error', async () => {
  const h = fixture();
  try {
    h.start();
    h.fire('recovery_action', { action: { type: 'terminate', reason: 'repeated decode error: decoder-secret' } });
    h.fire('recovery_action', { action: { type: 'reduce_quality', reason: 'stall' } });
    h.fire('recovery_action', { action: { type: 'pause_subscription', reason: 'p'.repeat(70) } });
    h.fire('quality_switch_failed', { fromTrackName: 'a', toTrackName: 'b', reason: 'manual', error: new Error('switch-secret') });
    h.stop();
    const { data, facts } = h.exported();
    expect(data).not.toContain('decoder-secret');
    expect(data).not.toContain('switch-secret');
    const recorded = events(facts).map(entry => entry.fact);
    expect(recorded).toContainEqual(expect.objectContaining({ kind: 'recovery_action', action: 'terminate', reason: '[redacted]' }));
    expect(recorded).toContainEqual(expect.objectContaining({ kind: 'recovery_action', action: 'reduce_quality', reason: 'stall' }));
    expect(recorded).toContainEqual(expect.objectContaining({ kind: 'recovery_action', action: 'pause_subscription', reason: 'p'.repeat(64) }));
  } finally { await h.close(); }
});

it('writes a bigint start group as a decimal string and skips non-finite numbers', async () => {
  const h = fixture();
  try {
    h.start(); h.drain();
    h.fire('recovery_action', { action: { type: 'resubscribe', startGroup: 0xffffffffffffffffn } });
    h.fire('stall', { durationMs: Number.NaN });
    h.fire('gap_jump', { from: 1, to: Number.POSITIVE_INFINITY, holeSec: 1, waitedMs: 1 });
    h.fire('stall_recovered', { durationMs: 50 });
    await h.advance(250); h.stop();
    const expected = [
      expect.objectContaining({ kind: 'recovery_action', action: 'resubscribe', startGroup: '18446744073709551615' }),
      { kind: 'stall', phase: 'recovered', durationMs: 50, cause: null },
    ];
    expect(events(h.exported().facts).map(entry => entry.fact)).toEqual(expected);
    expect(events(h.drain()).map(entry => entry.fact)).toEqual(expected);
    const drops = h.live.map(entry => entry.fact).filter(fact => fact.kind === 'metric' && fact.name === 'diagnostic_limit_events');
    expect(drops.at(-1)).toMatchObject({ value: 2 });
  } finally { await h.close(); }
});

it('references the announced track without announcing it again', async () => {
  const h = fixture([{ namespace: ['live'], name: 'video-720p', mediaType: 'video', codec: 'avc1.640028', packaging: 'cmaf' }]);
  try {
    await h.advance(250); h.start(); h.drain(); h.live.length = 0;
    h.fire('quality_switching', { fromTrackName: 'video-720p', toTrackName: 'video-360p', reason: 'abr', fromNamespace: ['live'] });
    h.stop();
    const { facts, baseline } = h.exported();
    const announced = baseline.flatMap(fact => fact.kind === 'track' ? [fact] : []);
    expect(announced).toEqual([expect.objectContaining({ identity: { namespace: ['6c697665'], name: '766964656f2d37323070' }, mediaType: 'video', codec: 'avc1.640028' })]);
    expect(events(facts).map(entry => entry.fact)).toEqual([expect.objectContaining({ kind: 'quality_switch', fromTrackId: announced[0]?.trackId, toTrackId: null })]);
    expect(facts.filter(entry => entry.fact.kind === 'track')).toEqual([]);
    expect(h.drain().filter(entry => entry.fact.kind === 'track')).toEqual([]);
  } finally { await h.close(); }
});

it('caps the quality switch reason at 64 characters', async () => {
  const h = fixture();
  try {
    h.start(); h.drain();
    h.fire('quality_switched', { fromTrackName: 'a', toTrackName: 'b', reason: 'r'.repeat(100) });
    await h.advance(0); h.stop();
    const reasons = (facts: readonly Timed[]) => events(facts).map(entry => entry.fact.kind === 'quality_switch' ? entry.fact.reason : null);
    expect(reasons(h.exported().facts)).toEqual(['r'.repeat(64)]);
    expect(reasons(h.drain())).toEqual(['r'.repeat(64)]);
  } finally { await h.close(); }
});

it('delivers each event family to a live attachment', async () => {
  const h = fixture();
  try {
    h.drain(); h.live.length = 0;
    h.fire('stall', { durationMs: 100 });
    h.fire('quality_switched', { fromTrackName: 'a', toTrackName: 'b', reason: 'abr' });
    h.fire('recovery_action', { action: { type: 'playhead_recovery', rung: 2, method: 'pulse' } });
    h.fire('gap_jump', { from: 3, to: 3.5, holeSec: 0.5, waitedMs: 120 });
    await h.advance(0);
    expect(events(h.drain()).map(entry => entry.fact.kind)).toEqual(['stall', 'quality_switch', 'recovery_action', 'gap_jump']);
    expect(events(h.live)[2]?.fact).toMatchObject({ rung: 2, method: 'pulse' });
  } finally { await h.close(); }
});

it('records nothing before Record or after Stop', async () => {
  const h = fixture();
  try {
    h.fire('stall', { durationMs: 1 });
    h.start();
    h.fire('stall', { durationMs: 2 });
    h.stop();
    h.fire('stall', { durationMs: 3 });
    expect(events(h.exported().facts).map(entry => entry.fact)).toEqual([{ kind: 'stall', phase: 'started', durationMs: 2, cause: null }]);
    expect(events(h.drain()).map(entry => entry.fact).filter(fact => fact.kind === 'stall')).toHaveLength(3);
  } finally { await h.close(); }
});
