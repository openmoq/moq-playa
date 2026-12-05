import { MoqtConnection } from '@openmoq/webtransport';
import { MessageParam } from '@openmoq/transport';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { expect, it, vi } from 'vitest';
import { liveLocFixture } from '../test-support/live-loc.js';
import { createStatsSource } from './media-diagnostics.js';

it('reports distance from the consumed Group to this subscription’s Largest Object', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture({ disableAudio: true });
  const source = createStatsSource(f.player);
  const video = async () => [...(await source.getStats()).values()].find(s => s.type === 'moq-subscription' && s.name === 'v');
  try {
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('currentVideoGroup');
    expect(await video()).not.toHaveProperty('groupsBehind');
    f.player.play(); await f.send('v', 3n);
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('currentVideoGroup');
    expect(await video()).not.toHaveProperty('groupsBehind');
    f.tick(25);
    expect(f.player.diagnosticSnapshot().currentVideoGroup).toMatchObject({ connection: f.client, requestId: f.requestOf('v')!.id, groupId: 3n });
    expect(await video()).toMatchObject({ groupsBehind: 0n });
    await f.send('v', 7n);
    expect(await video()).toMatchObject({ largestLocation: { groupId: 7n }, groupsBehind: 4n });
    // Readers do not advance the pipeline or maintain a second position.
    expect(await video()).toMatchObject({ groupsBehind: 4n });
    expect(f.player.diagnosticSnapshot().currentVideoGroup).toMatchObject({ connection: f.client, requestId: f.requestOf('v')!.id, groupId: 3n });
  } finally { await f.close(); vi.useRealTimers(); }
});

it.each([43n, 9n])('does not assign the consuming Group to a staged target at %s', async largest => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture({ disableAudio: true });
  try {
    f.player.play(); await f.send('v', 37n); f.tick(25);
    const reports = createStatsSource(f.player);
    const switching = f.player.selectVideoTrack('v2').catch(() => {});
    f.server.setLargestLocationProvider(() => ({ group: largest, object: 0n }));
    await flush(128);
    await f.server.acceptSubscribe(f.requestOf('v2')!.id, 79n, { parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: largest, object: 0n }]]]) });
    await flush(128);
    const objects = [...(await reports.getStats()).values()];
    const target = objects.find(s => s.type === 'moq-subscription' && s.name === 'v2');
    expect(target).toMatchObject({ largestLocation: { groupId: largest } });
    expect(target).not.toHaveProperty('groupsBehind');
    expect(objects.find(s => s.type === 'moq-subscription' && s.name === 'v')).toMatchObject({ groupsBehind: 0n });
    expect(f.player.diagnosticSnapshot().currentVideoGroup).toMatchObject({ connection: f.client, requestId: f.requestOf('v')!.id, groupId: 37n });
    await f.close(); await switching;
  } finally { await f.close(); vi.useRealTimers(); }
});

it.each(['selected track', 'connection', 'LOC seek'] as const)('guards the consuming Group by %s', async guard => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture({ disableAudio: true });
  let switching: Promise<unknown> | undefined;
  try {
    f.player.play(); await f.send('v', 37n); f.tick(25);
    expect(f.player.diagnosticSnapshot().currentVideoGroup?.groupId).toBe(37n);
    // Model ownership boundaries only during the snapshot read; playback uses the real loopback.
    const ownership = f.player as unknown as {
      activeSubscriptions: Map<bigint, unknown>;
      supersededRouting: { conn: MoqtConnection; aliases: Set<bigint> } | null;
      activeLocSeek: unknown;
    };
    if (guard === 'selected track') {
      switching = f.player.selectVideoTrack('v2').catch(() => {});
      await flush(128);
      await f.server.acceptSubscribe(f.requestOf('v2')!.id, 79n); await flush(128);
      const entries = [...ownership.activeSubscriptions];
      try {
        ownership.activeSubscriptions.clear();
        for (const [id, sub] of entries.reverse()) ownership.activeSubscriptions.set(id, sub);
        expect(f.player.diagnosticSnapshot().currentVideoGroup?.requestId).toBe(f.requestOf('v')!.id);
      } finally {
        ownership.activeSubscriptions.clear();
        for (const [id, sub] of entries.reverse()) ownership.activeSubscriptions.set(id, sub);
      }
    } else if (guard === 'connection') {
      const previous = ownership.supersededRouting, retired = new MoqtConnection(18);
      try {
        ownership.supersededRouting = { conn: retired, aliases: new Set([77n]) };
        expect(f.player.diagnosticSnapshot()).not.toHaveProperty('currentVideoGroup');
      } finally { ownership.supersededRouting = previous; await retired.close(); }
    } else {
      const previous = ownership.activeLocSeek;
      try {
        ownership.activeLocSeek = { playback: { videoDiagnosticGraphs: [] } };
        expect(f.player.diagnosticSnapshot()).not.toHaveProperty('currentVideoGroup');
      } finally { ownership.activeLocSeek = previous; }
    }
  } finally { await f.close(); await switching; vi.useRealTimers(); }
});

it('attributes a modeled overlapping same-track subscription to the request delivering video', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture({ disableAudio: true });
  try {
    // Model an older subscription still present before the current request; delivery uses the real loopback.
    const ownership = f.player as unknown as {
      activeSubscriptions: Map<bigint, { trackName: string; mediaType: 'video'; trackAlias: bigint | null }>;
    };
    const id = f.requestOf('v')!.id, current = ownership.activeSubscriptions.get(id)!;
    ownership.activeSubscriptions.delete(id);
    ownership.activeSubscriptions.set(999n, { ...current, trackAlias: 91n });
    ownership.activeSubscriptions.set(id, current);
    f.player.play(); await f.send('v', 7n); f.tick(25);
    expect(f.player.diagnosticSnapshot().currentVideoGroup).toMatchObject({ requestId: id, groupId: 7n });
    const report = [...(await createStatsSource(f.player).getStats()).values()];
    expect(report.find(s => s.type === 'moq-subscription' && s.requestId === id)).toMatchObject({ groupsBehind: 0n });
    expect(report.find(s => s.type === 'moq-subscription' && s.requestId === 999n)).not.toHaveProperty('groupsBehind');
    ownership.activeSubscriptions.delete(999n);
  } finally { await f.close(); vi.useRealTimers(); }
});

it('omits distance when a publisher has renumbered below the consumed Group', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const f = await liveLocFixture({ disableAudio: true });
  try {
    f.player.play(); await f.send('v', 100n); f.tick(25);
    const sub = f.client.session.getSubscription(f.requestOf('v')!.id)!;
    // Model a new publisher location while the pipeline still holds its previous Group.
    vi.spyOn(f.client.session, 'getSubscription').mockReturnValue({ ...sub, largestLocation: { groupId: 5n, objectId: 0n } });
    const report = [...(await createStatsSource(f.player).getStats()).values()];
    expect(report.find(s => s.type === 'moq-subscription' && s.name === 'v')).not.toHaveProperty('groupsBehind');
  } finally { vi.restoreAllMocks(); await f.close(); vi.useRealTimers(); }
});
