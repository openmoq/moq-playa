import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { createStatsSource } from '@openmoq/player/diagnostics';
import type { PlayerStatsReport } from '@openmoq/player/diagnostics';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Fact } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

afterEach(() => vi.useRealTimers());
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture() {
  vi.useFakeTimers();
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
  const source = createStatsSource(engine), registry = new DiagnosticRegistry();
  const read = vi.spyOn(source, 'getStats');
  const installed = installPlayerDiagnostics(engine, { registry, exposure: 'production' });
  const owner = registry.open('owner');
  const attach = () => owner.request(encodeMessage({ channel: 'openmoq-devtools', version: PROTOCOL_VERSION,
    kind: 'attach', requestId: 'attach', target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }));
  const drain = () => {
    const facts: Fact[] = []; let frame;
    while ((frame = owner.pull()) !== null) { const result = decodeMessage(frame);
      if (!result.ok) throw new Error(result.error.message);
      if (result.message.kind === 'batch') facts.push(...result.message.events.map(e => e.fact));
    }
    return facts;
  };
  return { engine, source, read, installed, registry, owner, attach, drain,
    async close() { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); } };
}
it('samples only the report for migrated values and serializes the Map without filling absent members', async () => {
  const h = fixture();
  const entries: PlayerStatsReport = new Map([['subscription', { id: 'subscription', type: 'moq-subscription', timestamp: 1234,
    sessionId: 'session', requestId: 9007199254740993n, jitterEmaMs: 7, groupsBehind: 4n }]]);
  h.read.mockResolvedValue(entries);
  const old = vi.spyOn(h.engine, 'stats', 'get').mockImplementation(() => { throw new Error('old sampling'); });
  try {
    expect(h.installed.source.capabilities).toContain('stats-report');
    h.attach(); await flush();
    expect(h.drain()).toContainEqual({ kind: 'stats_report', entries: [{ ...entries.get('subscription'), requestId: '9007199254740993', groupsBehind: '4' }] });
    expect(old).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999); expect(h.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(h.read).toHaveBeenCalledTimes(2);
    h.owner.close(); await vi.advanceTimersByTimeAsync(3000); expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.drain()).toEqual([]);
  } finally { old.mockRestore(); await h.close(); }
});
it('allows one in-flight read and suppresses a result after detach', async () => {
  const h = fixture(); let resolve!: (value: PlayerStatsReport) => void;
  h.read.mockImplementation(() => new Promise(r => { resolve = r; }));
  try {
    h.attach(); await vi.advanceTimersByTimeAsync(5000); expect(h.read).toHaveBeenCalledTimes(1);
    h.owner.close(); resolve(new Map()); await flush(); expect(h.drain()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000); expect(h.read).toHaveBeenCalledTimes(1);
  } finally { await h.close(); }
});
it('drains exactly one final report after destruction and stops reading', async () => {
  const h = fixture();
  try {
    h.attach(); await flush(); h.drain();
    await h.engine.destroy(); await flush();
    const facts = h.drain(), reports = facts.filter(f => f.kind === 'stats_report');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ type: 'playback', state: 'ended' })]) });
    expect(facts.at(-1)).toMatchObject({ kind: 'source_state', state: 'ended' });
    const calls = h.read.mock.calls.length; await vi.advanceTimersByTimeAsync(3000);
    expect(h.read).toHaveBeenCalledTimes(calls); expect(h.drain()).toEqual([]);
  } finally { await h.close(); }
});

it('discards an in-flight live result before reading the final report', async () => {
  const h = fixture(); let resolve!: (value: PlayerStatsReport) => void;
  h.read.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  try {
    h.attach(); await h.engine.destroy();
    expect(h.read).toHaveBeenCalledTimes(1);
    resolve(new Map()); await flush();
    expect(h.drain().filter(f => f.kind === 'stats_report')).toHaveLength(1);
    expect(h.read).toHaveBeenCalledTimes(2);
  } finally { await h.close(); }
});

it('takes all migrated numeric fields verbatim and never emits the replaced metric facts', async () => {
  const h = fixture();
  const report: PlayerStatsReport = new Map([
    ['session', { id: 'session', type: 'moq-session', timestamp: 1000, draft: 18, state: 'established', objectsReceived: 91, payloadBytesReceived: 8001 }],
    ['video', { id: 'video', type: 'video-playout', timestamp: 1000, framesDecoded: 72, framesRendered: 63, framesDropped: 2 }],
    ['playback', { id: 'playback', type: 'playback', timestamp: 1000, state: 'playing', avSkewMs: -2.5, videoBufferDepth: 0.125 }],
  ]);
  h.read.mockResolvedValue(report);
  const old = vi.spyOn(h.engine, 'stats', 'get').mockImplementation(() => { throw new Error('old numeric source'); });
  try {
    h.attach(); await flush(); const facts = h.drain();
    expect(facts).toContainEqual({ kind: 'stats_report', entries: [...report.values()] });
    const replaced = ['objects_received', 'payload_bytes_received', 'receive_bitrate', 'video_decode_submissions', 'frames_rendered', 'av_skew', 'video_buffer_ahead', 'arrival_jitter', 'end_to_end_latency'];
    expect(facts.filter(f => f.kind === 'metric' && replaced.includes(f.name))).toEqual([]);
    h.read.mockResolvedValue(new Map([['video', { id: 'video', type: 'video-playout', timestamp: 2000 }]]));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.drain().filter(f => f.kind === 'stats_report')).toEqual([{ kind: 'stats_report', entries: [{ id: 'video', type: 'video-playout', timestamp: 2000 }] }]);
    expect(old).not.toHaveBeenCalled();
  } finally { old.mockRestore(); await h.close(); }
});
it('accounts an oversized report as a whole sparse delivery drop', async () => {
  const h = fixture();
  h.read.mockResolvedValue(new Map(Array.from({ length: 1000 }, (_, i) => [`codec-${i}`, {
    id: `codec-${i}`, type: 'moq-codec' as const, timestamp: 1, codec: 'x'.repeat(1000),
  }])));
  try {
    h.attach(); await flush();
    const frame = h.owner.pull(); expect(frame).not.toBeNull();
    const result = decodeMessage(frame);
    expect(result).toMatchObject({ ok: true, message: { kind: 'batch', dropped: { sparse: '1' } } });
    if (result.ok && result.message.kind === 'batch') expect(result.message.events.some(e => e.fact.kind === 'stats_report')).toBe(false);
  } finally { await h.close(); }
});

it('starts a fresh read after reattachment when the previous read settles', async () => {
  const h = fixture(); let resolve!: (value: PlayerStatsReport) => void;
  h.read.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  try {
    const replies = h.attach().map(decodeMessage);
    const snapshot = replies.find(r => r.ok && r.message.kind === 'snapshot');
    if (!snapshot?.ok || snapshot.message.kind !== 'snapshot') throw new Error('attach');
    h.owner.request(encodeMessage({ channel: 'openmoq-devtools', version: PROTOCOL_VERSION, kind: 'detach', requestId: 'detach', target: snapshot.message.target }));
    h.attach(); expect(h.read).toHaveBeenCalledTimes(1);
    resolve(new Map([['old', { id: 'old', type: 'video-playout', timestamp: 1, framesDecoded: 999 }]]));
    await flush();
    expect(h.read).toHaveBeenCalledTimes(2);
    const reports = h.drain().filter(f => f.kind === 'stats_report');
    expect(reports).toHaveLength(1);
    expect(reports.flatMap(report => report.kind === 'stats_report' ? report.entries.map(entry => entry.id) : [])).not.toContain('old');
  } finally { await h.close(); }
});
it('registry disposal suppresses pending reads and all subsequent sampling', async () => {
  const h = fixture(); let resolve!: (value: PlayerStatsReport) => void;
  h.read.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  try {
    h.attach(); h.registry.dispose(); resolve(new Map()); await flush();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read).toHaveBeenCalledTimes(1); expect(h.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { await h.close(); }
});
it('releases capture observers at detach and the cached source observer at engine destruction', async () => {
  vi.useFakeTimers();
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
  const observe = engine.observeConnections.bind(engine); let listeners = 0;
  vi.spyOn(engine, 'observeConnections').mockImplementation(fn => {
    listeners++; const off = observe(fn); let active = true;
    return () => { if (active) { active = false; listeners--; off(); } };
  });
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  const installed = installPlayerDiagnostics(engine, { registry, exposure: 'production' });
  try {
    expect(listeners).toBe(0);
    owner.request(encodeMessage({ channel: 'openmoq-devtools', version: PROTOCOL_VERSION, kind: 'attach', requestId: 'attach',
      target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }));
    await flush(); expect(listeners).toBeGreaterThan(1);
    owner.close(); expect(listeners).toBe(1); expect(vi.getTimerCount()).toBe(0);
    installed.dispose(); expect(listeners).toBe(1);
    await engine.destroy(); expect(listeners).toBe(0);
  } finally { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); }
});

it('withdraws within a second even if destruction has a read that never settles', async () => {
  const h = fixture();
  h.read.mockImplementationOnce(() => new Promise(() => {}));
  try {
    h.attach(); await h.engine.destroy(); await vi.advanceTimersByTimeAsync(1000);
    const replies = h.owner.request(encodeMessage({ channel: 'openmoq-devtools', version: PROTOCOL_VERSION,
      kind: 'discover', requestId: 'discover', ownerId: 'owner' })).map(decodeMessage);
    expect(replies).toContainEqual(expect.objectContaining({ ok: true, message: expect.objectContaining({ kind: 'hello', sources: [] }) }));
    expect(vi.getTimerCount()).toBe(0);
  } finally { await h.close(); }
});
