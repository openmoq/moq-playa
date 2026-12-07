import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { decodeMessage, encodeMessage, PROTOCOL_VERSION } from '@openmoq/devtools-protocol';
import { DiagnosticRegistry } from './registry.js';
import { installPlayerDiagnostics } from './player.js';

const common = { channel: 'openmoq-devtools', version: PROTOCOL_VERSION } as const;
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const engine = () => new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live' });
afterEach(() => vi.useRealTimers());

function attach(owner: ReturnType<DiagnosticRegistry['open']>, source: { sourceId: string; runId: string }) {
  const replies = owner.request(encodeMessage({ ...common, kind: 'attach', requestId: `attach-${source.runId}`,
    target: { ownerId: 'owner', sourceId: source.sourceId, runId: source.runId } })).map(decodeMessage);
  const snap = replies.find(r => r.ok && r.message.kind === 'snapshot');
  if (!snap || !snap.ok || snap.message.kind !== 'snapshot') throw new Error(`attach failed ${JSON.stringify(replies)}`);
  return snap.message.target;
}
function drain(owner: ReturnType<DiagnosticRegistry['open']>) {
  const kinds: string[] = []; let frame;
  while ((frame = owner.pull()) !== null) {
    const r = decodeMessage(frame);
    if (!r.ok) { kinds.push('invalid'); continue; }
    if (r.message.kind === 'batch') kinds.push(...r.message.events.map(e => e.fact.kind));
    else kinds.push(`${r.message.kind}${r.message.kind === 'error' ? ':' + r.message.code : ''}`);
  }
  return kinds;
}
function discover(owner: ReturnType<DiagnosticRegistry['open']>) {
  const r = decodeMessage(owner.request(encodeMessage({ ...common, kind: 'discover', requestId: 'd', ownerId: 'owner' }))[0]);
  return r.ok && r.message.kind === 'hello' ? r.message.sources.map(s => s.sourceId) : [];
}

it('destroying an attached player (app never calls dispose) withdraws it, so the panel can follow a replacement', async () => {
  vi.useFakeTimers();
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  const a = engine(), ia = installPlayerDiagnostics(a, { registry, exposure: 'development' });
  attach(owner, ia.source); drain(owner);
  await a.destroy(); await flush(); await vi.advanceTimersByTimeAsync(1000);
  const afterDestroy = drain(owner);
  const b = engine(), ib = installPlayerDiagnostics(b, { registry, exposure: 'development' });
  const listed = discover(owner);
  try {
    expect(afterDestroy).toContain('error:not-found');
    expect(listed).toEqual([ib.source.sourceId]);
  } finally { owner.close(); ib.dispose(); registry.dispose(); await b.destroy(); }
});

it('forty attach-then-destroy cycles without explicit dispose keep registering new players', async () => {
  vi.useFakeTimers();
  const registry = new DiagnosticRegistry(), owner = registry.open('owner');
  let target: ReturnType<typeof attach> | null = null, failedAt: number | null = null;
  for (let i = 0; i < 40 && failedAt === null; i++) {
    const p = engine();
    let installed;
    try { installed = installPlayerDiagnostics(p, { registry, exposure: 'development' }); }
    catch { failedAt = i; await p.destroy(); break; }
    // A user following each new player: detach the previous (if still bound), attach this one.
    if (target) { owner.request(encodeMessage({ ...common, kind: 'detach', requestId: `detach-${i}`, target })); }
    drain(owner);
    target = attach(owner, installed.source);
    await p.destroy(); await flush(); await vi.advanceTimersByTimeAsync(1000); drain(owner);
    expect(discover(owner)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  }
  owner.close(); registry.dispose();
  expect(failedAt).toBeNull();
});

it('guards disposal errors at the withdrawal deadline', async () => {
  vi.useFakeTimers();
  const registry = new DiagnosticRegistry(), owner = registry.open('owner'), player = engine();
  const installed = installPlayerDiagnostics(player, { registry, exposure: 'development' });
  attach(owner, installed.source);
  await player.destroy(); await flush();
  const dispose = vi.spyOn(installed, 'dispose').mockImplementationOnce(() => { throw new Error('cleanup failed'); });
  try {
    await expect(vi.advanceTimersByTimeAsync(1000)).resolves.toBeDefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(drain(owner)).toContain('source_state');
    expect(vi.getTimerCount()).toBe(0);
  } finally { dispose.mockRestore(); installed.dispose(); owner.close(); registry.dispose(); }
});
