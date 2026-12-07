import { expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { MoqtConnection } from '@openmoq/webtransport';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Message } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
const decode = (frames: readonly string[]) => frames.map(frame => {
  const result = decodeMessage(frame); if (!result.ok) throw new Error(result.error.message); return result.message;
});
it.each([['development', 'refusal'], ['production', 'refusal'], ['development', 'close'], ['production', 'close']] as const)(
  'redacts %s %s text in facts and exports', async (exposure, outcome) => {
  vi.useFakeTimers();
  const { a, b } = createLoopback(), client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
  const requests: bigint[] = []; server.onSubscribe = id => { requests.push(id); };
  const engine = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', draftVersion: 18,
    createConnection: () => client, createTransport: async () => { void server.connect(b); return a; },
    catalog: { tracks: [{ name: 'video', role: 'video', packaging: 'loc', codec: 'av01.0.08M.08', isLive: true }] }, disableAudio: true });
  const registry = new DiagnosticRegistry(), installed = installPlayerDiagnostics(engine, { registry, exposure }), owner = registry.open('owner');
  const secret = 'denied https://user:password@relay.example/moq?token=PRIVATE_SENTINEL#secret';
  try {
    await engine.load(); await flush(100); expect(requests.length).toBeGreaterThan(0);
    const snapshot = decode(owner.request(encodeMessage({ ...common, kind: 'attach', requestId: 'attach',
      target: { ownerId: 'owner', sourceId: installed.source.sourceId, runId: installed.source.runId } }))).find(m => m.kind === 'snapshot');
    if (!snapshot || snapshot.kind !== 'snapshot') throw new Error('attach');
    const request = (message: Record<string, unknown>) => decode(owner.request(encodeMessage({ ...common, target: snapshot.target, ...message } as Message)));
    const started = request({ kind: 'record.start', requestId: 'record' }).find(m => m.kind === 'record.started');
    if (!started || started.kind !== 'record.started') throw new Error('record');
    const frames: string[] = []; let frame;
    if (outcome === 'refusal') {
      await server.rejectSubscribe(requests[0]!, 1n, secret); await flush(100);
      expect(client.getStats!().endedSubscriptions[0]?.errorReason).toContain('PRIVATE_SENTINEL');
    } else {
      // The loopback close promise models a browser-delivered peer close, through the real binding.
      a.close({ closeCode: 7, reason: secret }); await flush(100);
      expect(client.getStats!().close).toEqual({ code: 7, reason: secret });
    }
    await vi.advanceTimersByTimeAsync(1000);
    while ((frame = owner.pull()) !== null) frames.push(frame);
    expect(frames.join('')).not.toContain('PRIVATE_SENTINEL');
    expect(frames.join('')).toContain('[redacted]');
    expect(frames.join('')).toContain(outcome === 'refusal' ? '"errorCode":"1"' : '"close":{"code":7,"reason":"[redacted]"}');
    request({ kind: 'record.stop', requestId: 'stop', recordingId: started.recordingId, token: started.token });
    const replies = request({ kind: 'record.export', requestId: 'export', recordingId: started.recordingId, token: started.token });
    let data = '', final = false;
    for (let i = 0; i < 200 && !final; i++) {
      for (const reply of replies.splice(0)) if (reply.kind === 'export.chunk') { data += reply.data; final = reply.final; }
      if (!final) { const raw = owner.pull(); if (raw !== null) replies.push(...decode([raw])); }
    }
    expect(final).toBe(true); expect(data).not.toContain('PRIVATE_SENTINEL');
    const marker = '[devtools_observation:v1] ';
    const facts = data.split('\x1e').map(p => p.trim()).filter(Boolean).map(p => JSON.parse(p)?.data?.message)
      .filter((m): m is string => typeof m === 'string' && m.startsWith(marker)).map(m => JSON.parse(m.slice(marker.length)));
    const entries = facts.filter(f => f.kind === 'stats_report').flatMap(f => f.entries);
    expect(entries).toContainEqual(expect.objectContaining(outcome === 'refusal'
      ? { errorCode: '1', errorReason: '[redacted]' } : { close: { code: 7, reason: '[redacted]' } }));
  } finally { owner.close(); installed.dispose(); registry.dispose(); await engine.destroy(); await server.close(); vi.useRealTimers(); }
});
