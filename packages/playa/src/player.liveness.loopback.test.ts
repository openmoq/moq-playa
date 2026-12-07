import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MoqtPlayer, MediaSelectionSnapshot } from '@openmoq/player';
import { audioPeer } from '../../player/test-support/audio-selection.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, type PlayerOptions, type ReadyEvent } from './index.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
const ref = (name: string) => ({ name, namespace: ['stream'] });
const video = { name: 'video', role: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, bitrate: 1000, framerate: 25, altGroup: 1 };
const audio = { name: 'audio', role: 'audio', codec: 'opus', packaging: 'loc', isLive: true, bitrate: 1000, samplerate: 48000, channelConfig: '2', lang: 'en' };

async function fixture(config: PlayerOptions['moqtPlayerConfig'] = {}) {
  const wire = audioPeer(23);
  // Real transport and engine; decoding and rendering are modeled outputs.
  const player = new Player(null, { url: 'https://unused.invalid', namespace: ['stream'], audioActivation: 'gesture',
    moqtPlayerConfig: { draftVersion: 23, catalogBootstrap: 'subscribe', reconnectAttempts: 0,
      createTransport: async () => wire.start(), createConnection: () => wire.client,
      createVideoDecoder: () => ({ configure() {}, decode() {}, flush: async () => {}, reset() {}, destroy() {}, onFrame: null, onError: null }),
      createAudioDecoder: () => ({ configure() {}, decode() {}, flush: async () => {}, reset() {}, destroy() {}, onData: null, onError: null }),
      createAudioOutput: () => ({ schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0 }),
      createRenderer: () => ({ enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null }),
      ...config } });
  // Observe real adoption notifications without synthesizing engine events.
  const engine = (player as unknown as { engine: Pick<MoqtPlayer, 'on' | 'selection'> }).engine;
  const ready: ReadyEvent[] = [], changes: boolean[] = [], selections: MediaSelectionSnapshot[] = [], order: string[] = [];
  player.on('ready', e => { ready.push(e); order.push('ready'); });
  player.on('livechange', e => changes.push(e.isLive));
  engine.on('selection_changed', e => { selections.push(e.selection); order.push('selection'); });
  engine.on('catalog_received', () => order.push('catalog'));
  await player.load(); await wire.accept(ref('catalog'), 100n);
  const errors: string[] = [];
  player.on('error', e => errors.push(e.message));
  let group = 0n;
  return { player, wire, engine, ready, changes, selections, order,
    async catalog(tracks: readonly object[]) {
      await wire.send(ref('catalog'), new TextEncoder().encode(JSON.stringify({ version: 'draft-02', tracks })), ++group);
      await flush(512);
      if (order.length === 0) throw new Error(errors.join('; '));
    },
    async close() { await player.destroy(); await wire.close(); },
  };
}

it('keeps an unsatisfied initial output unknown through real catalog arrival', async () => {
  const h = await fixture({ audioConstraints: { lang: 'es' } });
  try {
    await h.catalog([audio]);
    expect(h.order).toEqual(['selection', 'catalog']);
    expect(h.selections[0]).toMatchObject({ video: null, audio: null });
    expect(h.ready).toEqual([]);
    expect(h.player.isLive).toBeUndefined();
    expect(h.changes).toEqual([]);
  } finally { await h.close(); }
});

it('retains live liveness while a changed declaration is torn down and adopted again', async () => {
  const h = await fixture();
  try {
    await h.catalog([video]); await h.wire.accept(ref('video'), 200n);
    expect(h.player.isLive).toBe(true);
    const before = h.selections.length;
    await h.catalog([{ ...video, keyframeSpacing: 15 }]);
    const requests = h.wire.requests.filter(request => request.name === 'video');
    expect(requests).toHaveLength(2);
    expect(h.selections.slice(before).some(selection => selection.video === null && selection.audio === null)).toBe(true);
    await h.wire.server.acceptSubscribe(requests[1]!.id, 201n); await flush(512);
    expect(h.engine.selection.video?.name).toBe('video');
    expect(h.player.isLive).toBe(true);
    expect(h.changes).toEqual([]);
  } finally { await h.close(); }
});

it('keeps planned liveness across a catalog update before first adoption', async () => {
  const h = await fixture();
  try {
    await h.catalog([video]);
    expect(h.ready.map(event => event.isLive)).toEqual([true]);
    const before = h.selections.length;
    await h.catalog([video, { ...video, name: 'alternate' }]);
    expect(h.selections.length).toBeGreaterThan(before);
    expect(h.engine.selection).toMatchObject({ video: null, audio: null });
    expect(h.player.isLive).toBe(true);
    expect(h.changes).toEqual([]);
    await h.wire.accept(ref('video'), 200n);
    expect(h.changes).toEqual([]);
  } finally { await h.close(); }
});

it('control: a recorded declaration changes adopted liveness exactly once', async () => {
  const h = await fixture();
  try {
    await h.catalog([video]); await h.wire.accept(ref('video'), 200n);
    await h.catalog([{ ...video, isLive: false }]);
    await h.catalog([{ ...video, isLive: false }]);
    expect(h.engine.selection.video?.name).toBe('video');
    expect(h.player.isLive).toBe(false);
    expect(h.changes).toEqual([false]);
  } finally { await h.close(); }
});

it('control: dropping live video uses the remaining adopted recorded audio', async () => {
  const h = await fixture();
  try {
    const recorded = { ...audio, isLive: false };
    await h.catalog([video, recorded]);
    await h.wire.accept(ref('video'), 200n); await h.wire.accept(ref('audio'), 201n);
    expect(h.player.isLive).toBe(true);
    const before = h.selections.length;
    await h.catalog([{ ...video, role: 'caption' }, recorded]);
    const requests = h.wire.requests.filter(item => item.name === 'audio');
    expect(requests).toHaveLength(2);
    await h.wire.server.acceptSubscribe(requests[1]!.id, 202n); await flush(512);
    expect(h.selections.slice(before).some(selection => selection.video === null && selection.audio?.name === 'audio')).toBe(true);
    expect(h.player.isLive).toBe(false);
    expect(h.changes).toEqual([false]);
  } finally { await h.close(); }
});
