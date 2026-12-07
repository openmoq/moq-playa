import { afterEach, expect, it, vi } from 'vitest';
import { connectedPair, ns, nm } from '../../webtransport/src/testkit/pair.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { createConnectionStatsSource } from '../../webtransport/src/stats.js';
import { varint } from '@openmoq/transport';
import type { MoqtConnection } from '@openmoq/webtransport';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Fact, SourceDescriptor } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installConnectionDiagnostics } from './connection.js';

afterEach(() => vi.useRealTimers());
const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
function attach(registry: DiagnosticRegistry, source: SourceDescriptor) {
  const owner = registry.open('owner');
  const facts: Fact[] = [];
  const read = (frames: readonly string[]) => {
    for (const frame of frames) {
      const r = decodeMessage(frame);
      if (!r.ok) throw new Error(r.error.message);
      if (r.message.kind === 'snapshot') facts.push(...r.message.facts.map(e => e.fact));
      if (r.message.kind === 'batch') facts.push(...r.message.events.map(e => e.fact));
    }
  };
  read(owner.request(encodeMessage({ ...common, kind: 'attach', requestId: 'attach',
    target: { ownerId: 'owner', sourceId: source.sourceId, runId: source.runId } })));
  return { owner, facts, request(id: bigint) {
    let frame; while ((frame = owner.pull()) !== null) read([frame]);
    return facts.filter(f => f.kind === 'request' && f.requestId === String(id)).at(-1);
  } };
}
function sources(registry: DiagnosticRegistry) {
  const owner = registry.open('discovery');
  try {
    const replies = owner.request(encodeMessage({ ...common, kind: 'discover', requestId: 'discover', ownerId: 'discovery' })).map(decodeMessage);
    const reply = replies.find(r => r.ok && r.message.kind === 'hello');
    if (!reply?.ok || reply.message.kind !== 'hello') throw new Error('discovery');
    return reply.message.sources;
  } finally { owner.close(); }
}
// The testkit uses source types; the package declaration has a separate private identity.
// The test runner resolves both imports to this same implementation.
const install = (connection: Awaited<ReturnType<typeof connectedPair>>['client'], registry: DiagnosticRegistry) =>
  installConnectionDiagnostics(connection as unknown as MoqtConnection, { registry, exposure: 'production' });

it('reports an outbound publication pending until acceptance', async () => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry(); vi.useFakeTimers();
  const id = await p.client.publish(ns('live'), nm('video'), 42n); await flush(128);
  const installed = install(p.client, registry), a = attach(registry, installed.source);
  try {
    expect(a.request(id)).toMatchObject({ requestType: 'PUBLISH', state: 'pending' });
    await p.server.acceptSubscribe(id, 42n); await flush(128); await vi.advanceTimersByTimeAsync(250);
    expect(a.request(id)).toMatchObject({ requestType: 'PUBLISH', state: 'accepted' });
  } finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
it('identifies a pending inbound publication as PUBLISH', async () => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry();
  const id = await p.client.publish(ns('live'), nm('video'), 42n); await flush(128);
  const installed = install(p.server, registry), a = attach(registry, installed.source);
  try { expect(a.request(id)).toMatchObject({ requestType: 'PUBLISH', state: 'pending' }); }
  finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
it.each(['refused', 'done'] as const)('keeps inbound publication identity through %s', async outcome => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry(); vi.useFakeTimers();
  const id = await p.client.publish(ns('live'), nm('video'), 42n); await flush(128);
  const installed = install(p.server, registry), a = attach(registry, installed.source);
  try {
    if (outcome === 'refused') await p.server.rejectSubscribe(id, varint(1n), 'refused');
    else {
      await p.server.acceptSubscribe(id, 42n); await flush(128);
      await p.client.publishDone(id, varint(0n), 'done');
    }
    await flush(128); await vi.advanceTimersByTimeAsync(250);
    expect(a.request(id)).toMatchObject({ requestType: 'PUBLISH', state: outcome });
  } finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
it('reports an unsubscribed receive request as cancelled', async () => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry(); vi.useFakeTimers();
  const id = await p.client.subscribe(ns('live'), nm('video'));
  await flush(128); await p.server.acceptSubscribe(id, 42n); await flush(128);
  const installed = install(p.client, registry), a = attach(registry, installed.source);
  try {
    expect(a.request(id)).toMatchObject({ requestType: 'SUBSCRIBE', state: 'accepted' });
    await p.client.unsubscribe(id); await flush(128); await vi.advanceTimersByTimeAsync(250);
    expect(a.request(id)).toMatchObject({ requestType: 'SUBSCRIBE', state: 'cancelled' });
  } finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
it.each(['local', 'remote', 'detached'] as const)('releases an inactive source on %s close', async mode => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry();
  const installed = install(p.client, registry);
  try {
    if (mode === 'detached') { const a = attach(registry, installed.source); await flush(128); a.owner.close(); }
    if (mode === 'remote') { p.a.close({ closeCode: 7, reason: 'remote' }); await flush(128); }
    else await p.client.close();
    expect(sources(registry)).toEqual([]);
  } finally { installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
it('reuses registry capacity across 33 closed connections without explicit disposal', async () => {
  const registry = new DiagnosticRegistry();
  try {
    for (let i = 0; i < 33; i++) {
      const p = await connectedPair(18);
      try { install(p.client, registry); } finally { await p.client.close(); await p.server.close(); }
    }
    expect(sources(registry)).toEqual([]);
  } finally { registry.dispose(); }
});

it('emits closed session and request facts before the final report and end without a polling tick', async () => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry(); vi.useFakeTimers();
  const id = await p.client.publish(ns('live'), nm('video'), 42n); await flush(128);
  const installed = install(p.client, registry), a = attach(registry, installed.source);
  try {
    await flush(128); a.request(id); a.facts.length = 0;
    await p.client.close(); await flush(128);
    expect(a.request(id)).toMatchObject({ requestType: 'PUBLISH', state: 'done' });
    expect(a.facts).toContainEqual(expect.objectContaining({ kind: 'session', state: 'closed' }));
    expect(a.facts.filter(f => f.kind === 'stats_report')).toHaveLength(1);
    expect(a.facts.at(-1)).toMatchObject({ kind: 'source_state', state: 'ended' });
  } finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});

it.each(['local', 'remote'] as const)('refuses installation inside a %s close observer without retaining a source', async mode => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry();
  let error: unknown;
  p.client.observeClose(() => { try { install(p.client, registry); } catch (cause) { error = cause; } });
  try {
    if (mode === 'local') await p.client.close();
    else { p.a.close({ closeCode: 7, reason: 'remote' }); await flush(128); }
    expect(error).toBeInstanceOf(Error); expect(String(error)).toContain('closed');
    expect(sources(registry)).toEqual([]);
  } finally { registry.dispose(); await p.client.close(); await p.server.close(); }
});

it('delivers frozen application values and closed session facts after observer cleanup', async () => {
  const p = await connectedPair(18), registry = new DiagnosticRegistry(); vi.useFakeTimers();
  let frames = 5, state: string | undefined;
  const source = createConnectionStatsSource(p.client, { entries: () => [
    { id: 'encoder', type: 'video-encoder', timestamp: 1, framesEncoded: frames },
  ] });
  // Package declarations and testkit source refer to the same runtime class.
  const installed = installConnectionDiagnostics(p.client as unknown as MoqtConnection, { registry, exposure: 'production', source });
  const a = attach(registry, installed.source);
  p.client.observeClose(() => { state = p.client.session.state; frames = 99; void p.client.close(); });
  try {
    await flush(128); a.request(0n); a.facts.length = 0;
    await p.client.close(); await flush(128); a.request(0n);
    expect(state).toBe('closed');
    expect(a.facts).toContainEqual(expect.objectContaining({ kind: 'session', state: 'closed' }));
    expect(a.facts.filter(f => f.kind === 'stats_report')).toEqual([
      expect.objectContaining({ entries: expect.arrayContaining([expect.objectContaining({ id: 'encoder', framesEncoded: 5 })]) }),
    ]);
    expect(a.facts.at(-1)).toMatchObject({ kind: 'source_state', state: 'ended' });
  } finally { a.owner.close(); installed.dispose(); registry.dispose(); await p.client.close(); await p.server.close(); }
});
