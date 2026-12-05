import { afterEach, expect, it, vi } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { createConnectionStatsSource } from '@openmoq/webtransport/stats';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import type { Fact } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installConnectionDiagnostics } from './connection.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function fixture(supplied = true) {
  vi.useFakeTimers();
  const connection = new MoqtConnection(18), registry = new DiagnosticRegistry();
  vi.spyOn(connection, 'transportInfo', 'get').mockReturnValue({ kind: 'webtransport', protocol: 'moqt-18' });
  const state = vi.spyOn(connection.session, 'state', 'get').mockReturnValue('established');
  const native = connection.getStats!();
  // The concrete connection supplies this optional interface method.
  vi.spyOn(connection as MoqtConnection & Required<Pick<MoqtConnection, 'getStats'>>, 'getStats').mockImplementation(() => ({ ...native,
    close: { code: 1, reason: 'secret' }, publications: [{ ...native.sendTotals, requestId: 9007199254740993n,
      trackAlias: 7n, trackNamespace: [[108]], trackName: [118], initiatedBy: 'subscribe', endedBy: null,
      terminationCode: undefined, errorCode: undefined, errorReason: 'secret', state: 'established' }] }));
  const source = createConnectionStatsSource(connection, supplied ? {
    entries: () => [{ id: 'encoder', type: 'video-encoder', timestamp: 1, framesEncoded: 4 }],
    publicationMetadata: () => ({ codecId: 'codec', encoderId: 'encoder' }),
  } : {});
  const read = vi.spyOn(source, 'getStats');
  const installed = installConnectionDiagnostics(connection, { registry, exposure: 'production',
    clock: { id: 'test', now: () => Date.now() }, ...(supplied ? { source } : {}) });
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
  return { connection, registry, source, read, installed, owner, attach, drain, state,
    close() { owner.close(); installed.dispose(); registry.dispose(); } };
}
it('emits connection and request facts with supplied application reports every second', async () => {
  const h = fixture();
  try {
    expect(h.read).not.toHaveBeenCalled(); expect(h.installed.source.label).toBe('Connection');
    const replies = h.attach().map(decodeMessage); await flush();
    const facts = [...replies.flatMap(r => r.ok && r.message.kind === 'snapshot' ? r.message.facts.map(e => e.fact) : []), ...h.drain()];
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'session', state: 'ready', draft: 18 }));
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'request', requestId: '9007199254740993', requestType: 'SUBSCRIBE', state: 'accepted' }));
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'stats_report', entries: expect.arrayContaining([
      expect.objectContaining({ type: 'video-encoder', framesEncoded: 4 }),
      expect.objectContaining({ type: 'moq-publication', requestId: '9007199254740993', codecId: 'codec', encoderId: 'encoder', errorReason: '[redacted]' }),
      expect.objectContaining({ type: 'moq-session', close: { code: 1, reason: '[redacted]' } }),
    ]) }));
    expect(JSON.stringify(facts)).not.toContain('secret');
    await vi.advanceTimersByTimeAsync(999); expect(h.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.drain().filter(f => f.kind === 'stats_report')).toHaveLength(1);
  } finally { h.close(); }
});
it('uses the cached default and ends after a final report at close', async () => {
  const h = fixture(false);
  try {
    h.attach(); await flush(); h.drain(); h.state.mockReturnValue('closed');
    await vi.advanceTimersByTimeAsync(250); await flush();
    const facts = h.drain();
    expect(facts.filter(f => f.kind === 'stats_report')).toHaveLength(1);
    expect(facts.at(-1)).toMatchObject({ kind: 'source_state', state: 'ended' });
    const count = h.read.mock.calls.length; await vi.advanceTimersByTimeAsync(3000);
    expect(h.read).toHaveBeenCalledTimes(count); expect(h.drain()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { h.close(); }
});
it('stops pending and future collection on disposal and refuses duplicate installs', async () => {
  const h = fixture(); let resolve!: (value: ReadonlyMap<string, never>) => void;
  h.read.mockImplementation(() => new Promise(r => { resolve = r; }));
  try {
    expect(() => installConnectionDiagnostics(h.connection, { registry: h.registry, exposure: 'production' })).toThrow(/already/);
    h.attach(); h.installed.dispose(); resolve(new Map<string, never>()); await flush();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.read).toHaveBeenCalledTimes(1); expect(h.drain().filter(f => f.kind === 'stats_report')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { h.close(); }
});
it('stops sampling on last detach', async () => {
  const h = fixture();
  try {
    h.attach(); await flush(); h.owner.close(); const count = h.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000); expect(h.read).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
  } finally { h.close(); }
});

it('discards an in-flight live report and collects exactly one final report', async () => {
  const h = fixture(); let resolve!: (value: ReadonlyMap<string, never>) => void;
  h.read.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  try {
    h.attach(); h.state.mockReturnValue('closed'); await vi.advanceTimersByTimeAsync(250);
    expect(h.read).toHaveBeenCalledTimes(1);
    resolve(new Map<string, never>()); await flush();
    const facts = h.drain();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(facts.filter(f => f.kind === 'stats_report')).toHaveLength(1);
    expect(facts.at(-1)).toMatchObject({ kind: 'source_state', state: 'ended' });
  } finally { h.close(); }
});
it('withdraws a closed connection even when a report never settles', async () => {
  const h = fixture(); h.read.mockImplementation(() => new Promise(() => {}));
  try {
    h.attach(); h.state.mockReturnValue('closed'); await vi.advanceTimersByTimeAsync(1250);
    const replies = h.owner.request(encodeMessage({ channel: 'openmoq-devtools', version: PROTOCOL_VERSION,
      kind: 'discover', requestId: 'discover', ownerId: 'owner' })).map(decodeMessage);
    expect(replies).toContainEqual(expect.objectContaining({ ok: true, message: expect.objectContaining({ kind: 'hello', sources: [] }) }));
    expect(vi.getTimerCount()).toBe(0);
  } finally { h.close(); }
});
