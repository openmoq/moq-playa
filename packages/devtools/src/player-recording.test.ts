import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { createStatsSource } from '@openmoq/player/diagnostics';
import type { PlayerStatsReport } from '@openmoq/player/diagnostics';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Message } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

afterEach(() => vi.useRealTimers());
const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
const messages = (frames: readonly string[]) => frames.map(f => { const r = decodeMessage(f); if (!r.ok) throw new Error(r.error.message); return r.message; });

it.each(['development', 'production'] as const)('exports whole reports or accounts oversized omissions in %s', async exposure => {
  vi.useFakeTimers();
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
  // A report of ordinary size: one session with request counts and four subscriptions (about 3 KB of JSON).
  const t = 1_700_000_000_000, outcomes = { total: 3, accepted: 3, refused: 0, ended: 0, unsent: 0 }, codes = { byCode: {}, overflow: 0 };
  const report = new Map<string, unknown>([
    ['connection-1-session', { id: 'connection-1-session', type: 'moq-session', timestamp: t, draft: 18, state: 'established', close: { code: 7, reason: 'https://user:password@relay.example/?token=PRIVATE_SENTINEL' }, objectsReceived: 11, payloadBytesReceived: 304116, subgroupStreamResetsByCode: {}, subgroupStreamResetsOverflow: 0,
      requests: { sent: { SUBSCRIBE: outcomes, FETCH: outcomes }, received: {}, refusals: { sent: codes, received: codes }, publishDone: { sent: codes, received: codes } } }],
    ...[0, 2, 4, 6].map(i => [`connection-1-subscription-${i}`, { id: `connection-1-subscription-${i}`, type: 'moq-subscription', timestamp: t, sessionId: 'connection-1-session', requestId: BigInt(i), errorCode: 9n, errorReason: 'https://user:password@relay.example/?token=PRIVATE_SENTINEL', trackAlias: BigInt(100 + i),
      objectsReceived: 5, payloadBytesReceived: 41609, subgroupStreamResetsByCode: {}, subgroupStreamResetsOverflow: 0, namespace: ['live-gate'], name: `track-${i}`, state: 'established', largestLocation: { groupId: 1n, objectId: 4n } }] as const),
    ['playback', { id: 'playback', type: 'playback', timestamp: t, state: 'playing', timeToFirstFrameMs: 5778, videoBufferDepth: 0.9171539999999998, stallCount: 0 }],
  ]);
  vi.spyOn(createStatsSource(engine), 'getStats').mockResolvedValue(report as unknown as PlayerStatsReport);
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  const installed = installPlayerDiagnostics(engine, { registry, exposure });
  const snapshot = messages(owner.request(encodeMessage({ ...common, kind: 'attach', requestId: 'attach',
    target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }))).find(m => m.kind === 'snapshot');
  if (!snapshot || snapshot.kind !== 'snapshot') throw new Error('attach');
  const request = (message: Record<string, unknown>) => messages(owner.request(encodeMessage({ ...common, target: snapshot.target, ...message } as Message)));
  try {
    const started = request({ kind: 'record.start', requestId: 'record' }).find(m => m.kind === 'record.started');
    if (!started || started.kind !== 'record.started') throw new Error('recording did not start');
    await vi.advanceTimersByTimeAsync(3000);
    const frames: string[] = []; let frame;
    while ((frame = owner.pull()) !== null) frames.push(frame);
    expect(frames.join('')).not.toContain('PRIVATE_SENTINEL');
    expect(frames.join('')).toContain('[redacted]');
    for (let i = 0; i < 100; i++) report.set(`codec-${i}`, { id: `codec-${i}`, type: 'moq-codec', timestamp: t, codec: 'x'.repeat(3000) });
    await vi.advanceTimersByTimeAsync(1000);
    const oversizedFrames: string[] = [];
    while ((frame = owner.pull()) !== null) oversizedFrames.push(frame);
    const batches = messages(oversizedFrames).filter(m => m.kind === 'batch');
    expect(batches.reduce((sum, batch) => sum + BigInt(batch.dropped.sparse), 0n)).toBe(1n);
    expect(batches.flatMap(batch => batch.events).some(event => event.fact.kind === 'stats_report')).toBe(false);
    request({ kind: 'record.stop', requestId: 'stop', recordingId: started.recordingId, token: started.token });
    const replies = request({ kind: 'record.export', requestId: 'export', recordingId: started.recordingId, token: started.token });
    let data = '', final = false;
    for (let i = 0; i < 200 && !final; i++) {
      for (const reply of replies.splice(0)) if (reply.kind === 'export.chunk') { data += reply.data; final = reply.final; }
      if (final) break;
      const raw = owner.pull(); if (raw !== null) replies.push(...messages([raw]));
    }
    const records = data.split('\x1e').map(p => p.trim()).filter(Boolean).map(p => JSON.parse(p));
    expect(records).toContainEqual(expect.objectContaining({ data: { kind: 'diagnostic_loss', data: { dense: '0', sparse: '1' } } }));
    const marker = '[devtools_observation:v1] ';
    const observations = records.map(r => r?.data?.message).filter((m): m is string => typeof m === 'string' && m.startsWith(marker));
    const malformed = observations.filter(m => { try { JSON.parse(m.slice(marker.length)); return false; } catch { return true; } });
    expect(final).toBe(true);
    expect(malformed).toHaveLength(0);
    expect(data).not.toContain('PRIVATE_SENTINEL');
    const reports = observations.map(m => JSON.parse(m.slice(marker.length))).filter(f => f.kind === 'stats_report');
    expect(reports).toHaveLength(4);
    expect(reports.every(report => report.entries.length === 6)).toBe(true);
    expect(reports[0].entries).toContainEqual(expect.objectContaining({ close: { code: 7, reason: '[redacted]' }, payloadBytesReceived: 304116 }));
    expect(reports[0].entries).toContainEqual(expect.objectContaining({ errorCode: '9', errorReason: '[redacted]' }));
  } finally { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); }
});
