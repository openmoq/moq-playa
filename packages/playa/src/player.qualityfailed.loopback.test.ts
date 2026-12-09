import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MoqtPlayer, MediaSelectionSnapshot } from '@openmoq/player';
import { audioPeer } from '../../player/test-support/audio-selection.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, type PlayerOptions, type ReadyEvent, type LevelschangeEvent, type QualitychangefailedEvent, type AudiotrackschangeEvent } from './index.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
const ref = (name: string) => ({ name, namespace: ['stream'] });
const video = { name: 'video', role: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, bitrate: 1000, framerate: 25, altGroup: 1 };

async function fixture(config: PlayerOptions['moqtPlayerConfig'] = {}) {
  const wire = audioPeer(23);
  // Real transport and engine; decoding and rendering are modeled outputs.
  const player = new Player(null, { url: 'https://unused.invalid', namespace: 'stream', audioActivation: 'gesture',
    moqtPlayerConfig: { draftVersion: 23, catalogBootstrap: 'subscribe', reconnectAttempts: 0, startLevel: 'lowest', autoQuality: false, livenessTimeoutMs: 0,
      createTransport: async () => wire.start(), createConnection: () => wire.client,
      createVideoDecoder: () => ({ configure() {}, decode() {}, flush: async () => {}, reset() {}, destroy() {}, queueDepth: 0, onFrame: null, onError: null }),
      createAudioDecoder: () => ({ configure() {}, decode() {}, flush: async () => {}, reset() {}, destroy() {}, queueDepth: 0, onData: null, onError: null }),
      createAudioOutput: () => ({ schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0 }),
      createRenderer: () => ({ enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null }),
      ...config } });
  // Observe real adoption notifications without synthesizing engine events.
  const engine = (player as unknown as { engine: MoqtPlayer }).engine;
  const ready: ReadyEvent[] = [], changes: boolean[] = [], selections: MediaSelectionSnapshot[] = [], order: string[] = [];
  player.on('ready', e => { ready.push(e); order.push('ready'); });
  player.on('livechange', e => changes.push(e.isLive));
  engine.on('selection_changed', e => { selections.push(e.selection); order.push('selection'); });
  engine.on('catalog_received', () => order.push('catalog'));
  engine.on('catalog_updated', () => order.push('updated'));
  const levels: LevelschangeEvent[] = [], tracks: AudiotrackschangeEvent[] = [];
  player.on('levelschange', e => { expect(player.levels).toBe(e.levels); levels.push(e); });
  player.on('audiotrackschange', e => { expect(player.audioTracks).toBe(e.audioTracks); tracks.push(e); });
  await player.load(); await wire.accept(ref('catalog'), 100n);
  const errors: string[] = [];
  player.on('error', e => errors.push(e.message));
  let group = 0n;
  return { player, wire, engine, ready, changes, selections, order, levels, tracks,
    async catalog(tracks: readonly object[]) {
      await wire.send(ref('catalog'), new TextEncoder().encode(JSON.stringify({ version: 'draft-02', tracks })), ++group);
      await flush(512);
      if (order.length === 0) throw new Error(errors.join('; '));
    },
    async close() { await player.destroy(); await wire.close(); },
  };
}

const target = { ...video, name: 'target', bitrate: 2000 };

it.each(['refusal', 'deadline', 'automatic', 'recovery'] as const)('reports final %s with the old level still current', async cause => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const h = await fixture();
  try {
    await h.catalog([video, target]); await h.wire.accept(ref('video'), 200n);
    const old = h.player.currentLevel, level = h.player.levels.find(l => l.trackName === 'target')!;
    const failed: QualitychangefailedEvent[] = [];
    h.player.on('qualitychangefailed', e => { expect(h.player.currentLevel).toBe(old); failed.push(e); });
    if (cause === 'recovery') await h.engine.selectVideoTrack(ref('target'), 'recovery');
    else if (cause === 'automatic') await h.engine.selectVideoTrack(ref('target'), 'bandwidth');
    else await h.player.setQuality(level.index);
    expect(failed).toEqual([]);
    if (cause === 'refusal') await h.wire.reject(ref('target'));
    else await vi.advanceTimersByTimeAsync(3001);
    await flush(256);
    expect(failed).toEqual([{ level, auto: cause === 'automatic' || cause === 'recovery', message: expect.stringMatching(/refused|deadline/) }]);
    expect(h.player.currentLevel).toBe(old);
  } finally { await h.close(); vi.useRealTimers(); }
});

it('identifies the refused target among equal names across namespaces', async () => {
  const h = await fixture();
  try {
    await h.catalog([video, { ...target, namespace: 'first' }, { ...target, namespace: 'second', bitrate: 3000 }]);
    await h.wire.accept(ref('video'), 200n);
    const level = h.player.levels.find(l => l.namespace?.[0] === 'second')!;
    const failed: QualitychangefailedEvent[] = [];
    const identities: Array<{ fromNamespace?: readonly string[]; toNamespace?: readonly string[] }> = [];
    h.player.on('qualitychangefailed', e => failed.push(e));
    h.engine.on('quality_switching', e => identities.push(e));
    h.engine.on('quality_switch_failed', e => identities.push(e));
    await h.player.setQuality(level.index);
    await h.wire.reject({ name: 'target', namespace: ['second'] });
    expect(failed).toEqual([{ level, auto: false, message: expect.stringContaining('refused') }]);
    expect(identities).toHaveLength(2);
    for (const e of identities) expect([e.fromNamespace, e.toNamespace]).toEqual([['stream'], ['second']]);
  } finally { await h.close(); }
});

it('suppresses rejected spacing failures and supersession before a later refusal', async () => {
  const h = await fixture();
  try {
    await h.catalog([video, target, { ...target, name: 'incompatible', keyframeSpacing: 1000 }]);
    await h.wire.accept(ref('video'), 200n);
    const failed: QualitychangefailedEvent[] = [];
    h.player.on('qualitychangefailed', e => failed.push(e));
    await expect(h.player.setQuality(h.player.levels.find(l => l.trackName === 'incompatible')!.index)).rejects.toThrow(/keyframeSpacing/);
    await flush(256); expect(failed).toEqual([]);
    const level = h.player.levels.find(l => l.trackName === 'target')!;
    await h.player.setQuality(level.index);
    await h.player.setQuality(h.player.levels.find(l => l.trackName === 'video')!.index);
    await flush(256); expect(failed).toEqual([]);
    // A new request for the same target is a distinct attempt.
    await h.player.setQuality(level.index); await flush(256);
    const request = h.wire.requests.filter(r => r.name === 'target').at(-1)!;
    await h.wire.server.rejectSubscribe(request.id, 0x10n, 'candidate unavailable'); await flush(512);
    expect(failed).toHaveLength(1); expect(failed[0]!.level).toBe(level);
  } finally { await h.close(); }
});
