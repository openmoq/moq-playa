import { MoqtConnection } from '@openmoq/webtransport';
import { expect, it, vi } from 'vitest';
import { liveLocFixture } from '../test-support/live-loc.js';
import { mediaSelectionMseFixture } from '../test-support/media-selection-mse.js';
import { createStatsSource } from './media-diagnostics.js';

it('reports measured jitter on the feeding video and audio subscriptions, excluding a staged target', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture();
  let switching: Promise<unknown> | undefined;
  try {
    const reports = createStatsSource(f.player);
    const subscriptions = async () => [...(await reports.getStats()).values()].filter(s => s.type === 'moq-subscription');
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('pipelineJitter');
    for (const sub of await subscriptions()) {
      expect(sub).not.toHaveProperty('jitterEmaMs');
      expect(sub).not.toHaveProperty('jitterVarMs');
    }
    f.player.play();
    await f.send('v', 1n); await f.send('a', 1n);
    await f.send('v', 1n, 1n); await f.send('a', 1n, 1n, 20_000n);
    expect(f.player.diagnosticSnapshot().pipelineJitter).toEqual([
      { connection: f.client, requestId: f.requestOf('v')!.id, jitterEmaMs: 2.5, jitterVarMs: 5 },
      { connection: f.client, requestId: f.requestOf('a')!.id, jitterEmaMs: 5, jitterVarMs: 10 },
    ]);
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('currentVideoGroup');
    switching = f.player.selectVideoTrack('v2').catch(() => {});
    await f.acceptAlternative();
    // Put the staged target first to make iteration order an adversarial input.
    const ownership = f.player as unknown as { activeSubscriptions: Map<bigint, unknown> };
    const entries = [...ownership.activeSubscriptions];
    ownership.activeSubscriptions.clear();
    for (const [id, sub] of entries.reverse()) ownership.activeSubscriptions.set(id, sub);
    const values = await subscriptions();
    expect(values.find(s => s.name === 'v')).toMatchObject({ jitterEmaMs: 2.5, jitterVarMs: 5 });
    expect(values.find(s => s.name === 'a')).toMatchObject({ jitterEmaMs: 5, jitterVarMs: 10 });
    const target = values.find(s => s.name === 'v2');
    expect(target).toBeDefined();
    expect(target).not.toHaveProperty('jitterEmaMs');
    expect(target).not.toHaveProperty('jitterVarMs');
  } finally { await f.close(); await switching; vi.useRealTimers(); }
});

it('offers frame jitter while leaving media-source subscriptions unmeasured', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const loc = await liveLocFixture({ disableAudio: true });
  try {
    loc.player.play(); await loc.send('v', 1n);
    const source = createStatsSource(loc.player);
    const first = [...(await source.getStats()).values()].find(s => s.type === 'moq-subscription' && s.name === 'v');
    expect(first).not.toHaveProperty('jitterEmaMs');
    expect(first).not.toHaveProperty('jitterVarMs');
    await loc.send('v', 1n, 1n);
    const values = [...(await source.getStats()).values()];
    expect(values.find(s => s.type === 'moq-subscription' && s.name === 'v')).toMatchObject({ jitterEmaMs: 2.5, jitterVarMs: 5 });
    const mse = await mediaSelectionMseFixture();
    try {
      expect(mse.sourceAppends.length).toBeGreaterThan(0);
      expect(mse.player.diagnosticSnapshot()).not.toHaveProperty('pipelineJitter');
      const subs = [...(await createStatsSource(mse.player).getStats()).values()].filter(s => s.type === 'moq-subscription');
      expect(subs.filter(s => s.mediaType === 'video' || s.mediaType === 'audio')).toHaveLength(2);
      for (const sub of subs) {
        expect(sub).not.toHaveProperty('jitterEmaMs');
        expect(sub).not.toHaveProperty('jitterVarMs');
      }
    } finally { await mse.destroy(); }
  } finally { await loc.close(); vi.useRealTimers(); }
});

it.each(['v', 'a'] as const)('attributes jitter to the last delivering %s subscription when an older match iterates first', async name => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture();
  // Model a same-track overlap; Objects still arrive through the real loopback.
  const ownership = f.player as unknown as {
    activeSubscriptions: Map<bigint, { trackAlias: bigint | null }>;
  };
  try {
    const id = f.requestOf(name)!.id, current = ownership.activeSubscriptions.get(id)!;
    ownership.activeSubscriptions.delete(id);
    ownership.activeSubscriptions.set(999n, { ...current, trackAlias: 91n });
    ownership.activeSubscriptions.set(id, current);
    f.player.play(); await f.send(name, 1n); await f.send(name, 1n, 1n);
    expect(f.player.diagnosticSnapshot().pipelineJitter).toEqual([
      { connection: f.client, requestId: id, jitterEmaMs: 2.5, jitterVarMs: 5 },
    ]);
    const values = [...(await createStatsSource(f.player).getStats()).values()];
    expect(values.find(s => s.type === 'moq-subscription' && s.requestId === id)).toMatchObject({ jitterEmaMs: 2.5, jitterVarMs: 5 });
    expect(values.find(s => s.type === 'moq-subscription' && s.requestId === 999n)).not.toHaveProperty('jitterEmaMs');
  } finally { ownership.activeSubscriptions.delete(999n); await f.close(); vi.useRealTimers(); }
});

it.each(['connection', 'LOC seek', 'SUBSCRIBE_OK', 'selected track'] as const)('omits measured jitter without a current owner: %s', async guard => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture();
  try {
    f.player.play(); await f.send('v', 1n); await f.send('a', 1n);
    await f.send('v', 1n, 1n); await f.send('a', 1n, 1n);
    expect(f.player.diagnosticSnapshot().pipelineJitter).toHaveLength(2);
    // Model ownership boundaries only during reads, retaining measured pipeline samples.
    const ownership = f.player as unknown as {
      activeSubscriptions: Map<bigint, { trackAlias: bigint | null; trackName: string }>;
      supersededRouting: { conn: MoqtConnection; aliases: Set<bigint> } | null;
      activeLocSeek: unknown;
    };
    const previousRouting = ownership.supersededRouting, previousSeek = ownership.activeLocSeek;
    const aliases = [...ownership.activeSubscriptions.values()].map(sub => [sub, sub.trackAlias, sub.trackName] as const);
    const retired = new MoqtConnection(18);
    try {
      if (guard === 'connection') ownership.supersededRouting = { conn: retired, aliases: new Set([77n, 78n]) };
      else if (guard === 'LOC seek') ownership.activeLocSeek = { playback: { videoDiagnosticGraphs: [] } };
      else if (guard === 'SUBSCRIBE_OK') for (const [sub] of aliases) sub.trackAlias = null;
      else for (const [sub] of aliases) sub.trackName = 'unselected';
      expect(f.player.diagnosticSnapshot()).not.toHaveProperty('pipelineJitter');
      const values = [...(await createStatsSource(f.player).getStats()).values()].filter(s => s.type === 'moq-subscription');
      for (const sub of values) {
        expect(sub).not.toHaveProperty('jitterEmaMs');
        expect(sub).not.toHaveProperty('jitterVarMs');
      }
    } finally {
      ownership.supersededRouting = previousRouting; ownership.activeLocSeek = previousSeek;
      for (const [sub, alias, name] of aliases) { sub.trackAlias = alias; sub.trackName = name; }
      await retired.close();
    }
  } finally { await f.close(); vi.useRealTimers(); }
});
