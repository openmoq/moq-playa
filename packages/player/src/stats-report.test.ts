import { MessageParam, varint } from '@openmoq/transport';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { describe, expect, it, vi } from 'vitest';
import { Player } from '../../playa/src/player.js';
import { MoqtConnection } from '@openmoq/webtransport';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';
import type { PlayerConnectionObservation } from './diagnostics.js';
import type { MoqtPlayerConfig } from './config.js';
import type { VideoDecoderLike, VideoRendererLike } from './interfaces.js';

function fixture(known = false, config: Partial<MoqtPlayerConfig> = {}) {
  const { a, b } = createLoopback();
  const client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
  const requests: bigint[] = [];
  server.onSubscribe = (id, _namespace, name) => { if (new TextDecoder().decode(name) === 'video') requests.push(id); };
  const player = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', draftVersion: 18,
    createConnection: () => client, createTransport: async () => { void server.connect(b); return a; },
    ...(known ? { knownTracks: { video: { name: 'video', codec: 'av01.0.08M.08' } } }
      : { catalog: { tracks: [{ name: 'video', role: 'video', packaging: 'loc' as const, codec: 'av01.0.08M.08' }] } }), disableAudio: true, ...config });
  return { player, client, server, requests, async close() { await player.destroy(); await server.close(); } };
}

describe('optional stats report', () => {
  it('caches the source without adding methods to the engine', async () => {
    const h = fixture();
    try {
      // Exercise the facade's actual getter with its engine slot, without constructing browser adapters.
      const facade = Object.create(Player.prototype) as Player;
      Object.defineProperty(facade, 'engine', { value: h.player });
      expect(createStatsSource(h.player)).toBe(createStatsSource(facade.diagnosticSource));
      expect('getStats' in facade).toBe(false);
      expect('getStats' in h.player).toBe(false);
      const source = createStatsSource(h.player);
      expect('diagnosticSource' in source && source.diagnosticSource).toBe(h.player);
    } finally { await h.close(); }
  });

  it('projects loopback counters with stable ids and omits unavailable measurements', async () => {
    const h = fixture();
    try {
      const source = createStatsSource(h.player);
      await h.player.load(); await flush(100);
      await h.server.acceptSubscribe(h.requests[0]!, 77n); await flush(100);
      const stream = await h.server.openSubgroup(77n, 2n, 0n, { publisherPriority: 128 });
      await h.server.sendObject(stream, 0n, Uint8Array.of(1)); await flush(100);
      const first = await source.getStats(), second = await source.getStats();
      expect([...first.keys()]).toEqual([...second.keys()]);
      expect(new Set([...first.values()].map(s => s.type))).toEqual(new Set([
        'moq-session', 'moq-transport', 'moq-subscription', 'moq-codec', 'video-playout', 'playback',
      ]));
      const session = [...first.values()].find(s => s.type === 'moq-session')!;
      expect(session).toMatchObject({ ...h.client.getStats!().totals, lastObjectReceivedMs: performance.timeOrigin + h.client.getStats!().totals.lastObjectReceivedMs });
      expect(subscriptionIdentity(first)).not.toHaveProperty('trackNamespace');
      const subscription = [...first.values()].find(s => s.type === 'moq-subscription' && s.requestId === h.requests[0])!;
      expect(subscription).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 1 });
      const video = [...first.values()].find(s => s.type === 'video-playout')!;
      expect(video).toMatchObject({ framesDecoded: h.player.stats.framesDecoded, framesDropped: h.player.stats.framesDropped });
      expect(video).not.toHaveProperty('freezeCount');
      const playback = [...first.values()].find(s => s.type === 'playback')!;
      expect(playback).not.toHaveProperty('captureTimestampAgeMs');
      expect(playback).toMatchObject({ reconnectCount: h.player.stats.reconnectCount });
      for (const [id, value] of first) expect({ ...second.get(id), timestamp: 0 }).toEqual({ ...value, timestamp: 0 });
    } finally { await h.close(); }
  });

  it('freezes before destroy waits for a transport', async () => {
    const h = fixture();
    let release!: () => void;
    try {
      await h.player.load(); await flush(100);
      const source = createStatsSource(h.player), read = vi.spyOn(h.player, 'stats', 'get');
      const close = h.client.close.bind(h.client);
      vi.spyOn(h.client, 'close').mockImplementation(async () => { await new Promise<void>(resolve => { release = resolve; }); await close(); });
      const destroying = h.player.destroy();
      expect(read).toHaveBeenCalledTimes(2);
      const first = await source.getStats();
      read.mockClear();
      expect(await source.getStats()).toEqual(first);
      expect(read).not.toHaveBeenCalled();
      release(); await destroying;
      const session = [...(await source.getStats()).values()].find(s => s.type === 'moq-session');
      expect(session).toMatchObject({ close: h.client.getStats!().close, state: 'closed' });
      expect((await source.getStats()).get('playback')).toMatchObject({ state: h.player.state });
    } finally { release?.(); await h.close(); }
  });

  it.each(['peer', 'local'] as const)('retains final values on %s session close', async origin => {
    const h = fixture();
    try {
      await h.player.load(); await flush(100);
      const source = createStatsSource(h.player);
      await (origin === 'local' ? h.client : h.server).close(7, 'finished'); await flush(100);
      expect(h.client.getStats!().close?.code).toBe(origin === 'local' ? 7 : 3);
      const first = await source.getStats();
      expect([...first.values()].find(s => s.type === 'moq-session')).toMatchObject({ close: h.client.getStats!().close });
      const stats = h.player.stats;
      vi.spyOn(h.player, 'stats', 'get').mockReturnValue({ ...stats, framesDecoded: 40 });
      expect((await source.getStats()).get('video-playout')).toMatchObject({ framesDecoded: origin === 'peer' ? stats.framesDecoded : 40 });
      await h.player.destroy();
      expect((await source.getStats()).get('video-playout')).toMatchObject({ framesDecoded: origin === 'peer' ? stats.framesDecoded : 40 });
    } finally { await h.close(); }
  });
});

it('passes through optional native request accounting and leaves absent counters unavailable', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    const source = createStatsSource(h.player), native = h.client.getStats!();
    const requests = { sent: { subscribe: 2 }, refusedByCode: { 3: 1 } };
    vi.spyOn(h.client, 'getStats').mockReturnValue({ ...native, requests } as typeof native & { requests: typeof requests });
    const report = await source.getStats();
    expect([...report.values()].find(s => s.type === 'moq-session')).toMatchObject({ requests });
    Object.defineProperty(h.client, 'getStats', { value: undefined, configurable: true });
    const without = [...(await source.getStats()).values()].find(s => s.type === 'moq-session')!;
    expect(without).not.toHaveProperty('requests');
    expect(without).not.toHaveProperty('objectsReceived');
    expect(without).not.toHaveProperty('lastObjectReceivedMs');
  } finally { await h.close(); }
});

function subscriptionIdentity(report: Awaited<ReturnType<ReturnType<typeof createStatsSource>['getStats']>>) {
  return [...report.values()].find(s => s.type === 'moq-subscription' && s.name === 'video');
}
it('notifies existing destruction listeners after the final state', async () => {
  const h = fixture(), states: string[] = [];
  createStatsSource(h.player);
  h.player.observeDestroy(() => states.push(h.player.state));
  await h.close();
  expect(states).toEqual(['ended']);
});
it('reads one snapshot and tolerates an unavailable connection counter provider', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    const source = createStatsSource(h.player), snapshot = vi.spyOn(h.player, 'diagnosticSnapshot');
    await source.getStats(); expect(snapshot).toHaveBeenCalledTimes(1);
    vi.spyOn(h.client, 'getStats').mockImplementation(() => { throw new Error('unavailable'); });
    const report = await source.getStats();
    for (const object of report.values()) if (object.type === 'moq-session' || object.type === 'moq-subscription') {
      expect(object).not.toHaveProperty('objectsReceived');
    }
  } finally { await h.close(); }
});
it('keeps ended subscription metadata once and returns detached values', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    const source = createStatsSource(h.player);
    await h.server.acceptSubscribe(h.requests[0]!, 77n); await flush(100);
    const first = await source.getStats(), identity = subscriptionIdentity(first)!;
    expect(identity).not.toHaveProperty('trackName');
    (identity as { namespace: string[] }).namespace[0] = 'changed';
    (first as Map<string, unknown>).clear();
    await h.client.unsubscribe(h.requests[0]!); await flush(100);
    const ended = subscriptionIdentity(await source.getStats());
    expect(ended).toMatchObject({ id: identity.id, namespace: ['live'], name: 'video', mediaType: 'video', endedBy: 'unsubscribed' });
    expect(h.player.diagnosticSnapshot().subscriptions[0]?.namespace).toEqual(['live']);
  } finally { await h.close(); }
});
it('does not infer undeclared codec metadata from player counters', async () => {
  const h = fixture(true);
  try {
    await h.player.load(); await flush(100);
    expect(h.player.stats.currentVideoCodec).toBeTruthy();
    expect([...(await createStatsSource(h.player).getStats()).values()].some(s => s.type === 'moq-codec')).toBe(false);
  } finally { await h.close(); }
});

it('freezes the first read when attached after destruction', async () => {
  const h = fixture();
  await h.close();
  const read = vi.spyOn(h.player, 'stats', 'get'), source = createStatsSource(h.player);
  const first = await source.getStats();
  expect(await source.getStats()).toEqual(first);
  expect(read).toHaveBeenCalledTimes(1);
});
it('reports the terminal subscription cause after destruction', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    await h.server.acceptSubscribe(h.requests[0]!, 77n); await flush(100);
    const source = createStatsSource(h.player), before = subscriptionIdentity(await source.getStats());
    await h.player.destroy();
    expect(subscriptionIdentity(await source.getStats())).toMatchObject({
      id: before!.id, state: 'terminated', endedBy: 'session-closed',
      objectsReceived: before!.objectsReceived,
    });
    expect(h.client.getStats!().endedSubscriptions.find(s => s.requestId === h.requests[0])?.endedBy).toBe('session-closed');
  } finally { await h.close(); }
});

it('detaches frozen objects and nested subscription identity from later reads', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    const source = createStatsSource(h.player);
    await h.player.destroy();
    const first = await source.getStats(), expected = structuredClone(first), stats = h.player.stats;
    (first.get('video-playout') as { framesDecoded: number }).framesDecoded = 999;
    (subscriptionIdentity(first) as { namespace: string[] }).namespace[0] = 'changed';
    (first as Map<string, unknown>).clear();
    expect(await source.getStats()).toEqual(expected);
    expect(h.player.stats.framesDecoded).toBe(stats.framesDecoded);
  } finally { await h.close(); }
});
it('retains only four retired connections under modeled ownership changes', async () => {
  const h = fixture(), connections = Array.from({ length: 6 }, () => new MoqtConnection(18));
  let notify!: (event: PlayerConnectionObservation) => void | Promise<void>;
  const snapshot = h.player.diagnosticSnapshot();
  let current = connections[0]!;
  vi.spyOn(h.player, 'diagnosticSnapshot').mockImplementation(() => ({ ...snapshot,
    connections: [{ connection: current, endpoint: null }] }));
  vi.spyOn(h.player, 'observeConnections').mockImplementation(listener => { notify = listener; return () => {}; });
  const source = createStatsSource(h.player), ids: string[] = [];
  try {
    for (let i = 0; i < connections.length; i++) {
      current = connections[i]!;
      const sessions = [...(await source.getStats()).values()].filter(s => s.type === 'moq-session');
      ids.push(sessions[0]!.id);
      expect(sessions.map(s => s.id)).toEqual([ids[i], ...ids.slice(Math.max(0, i - 4), i)]);
      await current.close(); await notify({ kind: 'retired', connection: current });
    }
    const report = await source.getStats();
    expect(report.has(ids[0]!)).toBe(false);
    expect([...report.values()].filter(s => s.type === 'moq-session')).toHaveLength(4);
  } finally { vi.restoreAllMocks(); await h.close(); }
});
it('prunes identity memory when the native ended history evicts subscriptions', async () => {
  const h = fixture(), identities = new Set<Map<unknown, unknown>>();
  try {
    await h.player.load(); await flush(100);
    h.server.onSubscribe = id => { void h.server.acceptSubscribe(id, id + 100n); };
    const source = createStatsSource(h.player), set = Map.prototype.set;
    // Observe allocation without exposing a diagnostics API solely for memory inspection.
    const collect = async () => {
      const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function(this: Map<unknown, unknown>, key: unknown, value: unknown) {
        if (typeof key === 'bigint' && typeof value === 'object' && value !== null
          && 'name' in value && String(value.name).startsWith('prune-')) identities.add(this);
        return set.call(this, key, value);
      });
      try { await source.getStats(); } finally { spy.mockRestore(); }
    };
    for (let i = 0; i < 40; i++) {
      const id = await h.client.subscribe([new TextEncoder().encode('live')], new TextEncoder().encode(`prune-${i}`));
      await flush(100); await collect();
      await h.client.unsubscribe(id); await flush(100); await collect();
    }
    const native = h.client.getStats!();
    expect(native.endedSubscriptions).toHaveLength(32);
    expect(identities.size).toBe(1);
    expect([...identities][0]!.size).toBe(native.subscriptions.length + native.endedSubscriptions.length);
  } finally { await h.close(); }
});

it('retains state and Largest Object for a peer publication', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    h.client.onPublish = () => {};
    const id = await h.server.publish([new TextEncoder().encode('live')], new TextEncoder().encode('incoming'), 91n,
      { parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: 7n, object: 2n }]]]) });
    await flush(100);
    await h.client.acceptSubscribe(id, 91n); await flush(100);
    const report = await createStatsSource(h.player).getStats();
    const subscription = [...report.values()].find(s => s.type === 'moq-subscription' && s.requestId === id);
    expect(subscription).toMatchObject({ state: h.client.session.getIncomingSubscription(id)!.state,
      largestLocation: { groupId: 7n, objectId: 2n } });
  } finally { await h.close(); }
});

it('links video subscriptions only when the video playout entry exists', async () => {
  const h = fixture();
  try {
    await h.player.load(); await flush(100);
    const source = createStatsSource(h.player);
    expect(subscriptionIdentity(await source.getStats())).toHaveProperty('playoutId', 'video-playout');
    const snapshot = h.player.diagnosticSnapshot();
    vi.spyOn(h.player, 'diagnosticSnapshot').mockReturnValue({ ...snapshot, keyframesSubmitted: undefined, playbackPaths: { video: false, videoBuffer: false, frame: false, videoFrame: false, mediaElement: false, videoDrops: false } });
    const report = await source.getStats();
    expect(report.has('video-playout')).toBe(false);
    expect(subscriptionIdentity(report)).not.toHaveProperty('playoutId');
  } finally { await h.close(); }
});

it('gathers submitted keyframes only when offered by the diagnostic snapshot', async () => {
  const h = fixture();
  try {
    const source = createStatsSource(h.player);
    expect((await source.getStats()).has('video-playout')).toBe(false);
    const snapshot = h.player.diagnosticSnapshot();
    const read = vi.spyOn(h.player, 'diagnosticSnapshot');
    read.mockReturnValue({ ...snapshot, playbackPaths: undefined, keyframesSubmitted: 7 });
    expect((await source.getStats()).get('video-playout')).toMatchObject({ keyframesSubmitted: 7 });
    read.mockReturnValue({ ...snapshot, playbackPaths: undefined, keyframesSubmitted: 0 });
    expect((await source.getStats()).get('video-playout')).toMatchObject({ keyframesSubmitted: 0 });
    read.mockRestore();
  } finally { await h.close(); }
});

// Modeled decoder and renderer on a manual clock: one frame per chunk, presented when enqueued.
function framePath() {
  let now = 0, presented = 0;
  const decoder: VideoDecoderLike = { configure() {}, flush: async () => {}, reset() {}, destroy() {}, queueDepth: 0, onFrame: null, onError: null,
    decode: (chunk, time, input) => { decoder.onFrame?.({ timestamp: chunk.timestamp, close() {} }, time, null, input); } };
  const renderer: VideoRendererLike = { flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null,
    enqueue: () => { if (presented++ === 0) renderer.onFirstFrame?.(); } };
  return { config: { clock: { now: () => now }, createVideoDecoder: () => decoder, createRenderer: () => renderer },
    async firstFrame(h: ReturnType<typeof fixture>) {
      await h.server.acceptSubscribe(h.requests[0]!, 77n); await flush(100);
      const stream = await h.server.openSubgroup(77n, 2n, 0n, { publisherPriority: 128, hasExtensions: true });
      await h.server.sendObject(stream, 0n, Uint8Array.of(1), encodeLocHeaders({ captureTimestamp: 2_000_000n,
        videoFrameMarking: { startOfFrame: true, endOfFrame: true, independent: true, discardable: false, baseLayerSync: false, temporalId: 0 },
      }, { wireProfile: locWireProfileForDraft(18) })); await flush(100);
      expect(presented).toBe(0);
      expect(h.player.stats.ttffBreakdown?.startupJoin ?? null).toBeNull();
      for (let i = 0; i < 100 && presented === 0; i++) { now += 20_000; h.player.tick(); await flush(8); }
      expect(h.player.stats.timeToFirstFrameMs).not.toBeNull();
    } };
}
it.each([
  ['next-group for a known track subscribed at the next group', true, {}, 'next-group'],
  ['nothing for a known track with an explicit Largest Object filter', true, { subscriptionFilter: { type: 'LargestObject' as const } }, null],
  ['nothing for a catalog track that is not live', false, {}, null],
] as const)('reports %s once its first frame is presented', async (_label, known, config, expected) => {
  const frames = framePath(), h = fixture(known, { ...frames.config, ...config });
  try {
    await h.player.load(); await flush(100); h.player.play();
    expect(h.requests).toHaveLength(1);
    await frames.firstFrame(h);
    expect(h.player.stats.ttffBreakdown?.startupJoin ?? null).toBe(expected);
    const playback = (await createStatsSource(h.player).getStats()).get('playback');
    if (expected) expect(playback).toMatchObject({ startupJoin: expected });
    else expect(playback).not.toHaveProperty('startupJoin');
  } finally { await h.close(); }
});
it('reports no startup join when the known track SUBSCRIBE is refused', async () => {
  const h = fixture(true);
  try {
    await h.player.load(); await flush(100);
    await h.server.rejectSubscribe(h.requests[0]!, varint(0x10n), 'refused'); await flush(100);
    expect(h.player.stats.ttffBreakdown).toMatchObject({ loadCalledMs: 0, firstFrameRenderedMs: null });
    expect(h.player.stats.ttffBreakdown?.startupJoin ?? null).toBeNull();
    expect((await createStatsSource(h.player).getStats()).get('playback')).not.toHaveProperty('startupJoin');
  } finally { await h.close(); }
});
