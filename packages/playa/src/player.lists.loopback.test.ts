import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MoqtPlayer, MediaSelectionSnapshot } from '@openmoq/player';
import { audioPeer } from '../../player/test-support/audio-selection.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, type PlayerOptions, type ReadyEvent, type LevelschangeEvent, type AudiotrackschangeEvent } from './index.js';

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

it('reports changed menus once through ordered catalog adoption', async () => {
  const h = await fixture();
  try {
    await h.catalog([video, audio]);
    expect(h.levels).toEqual([]); expect(h.tracks).toEqual([]);
    await h.wire.accept(ref('video'), 200n); await h.wire.accept(ref('audio'), 201n);
    const alternate = { ...video, name: 'alternate', bitrate: 2000 };
    const spanish = { ...audio, name: 'spanish', lang: 'es' };
    const before = h.order.length;
    await h.catalog([video, alternate, audio, spanish]);
    expect(h.order.slice(before)).toEqual(['selection', 'updated']);
    expect(h.levels).toHaveLength(1); expect(h.tracks).toHaveLength(1);
    expect(h.levels[0]!.levels.map(level => level.trackName)).toEqual(['alternate', 'video']);
    expect(h.tracks[0]!.audioTracks.map(track => track.language)).toEqual(['en', 'es']);
    await h.catalog([video, alternate, audio, spanish]);
    expect(h.levels).toHaveLength(1); expect(h.tracks).toHaveLength(1);
    await h.catalog([video, audio]);
    expect(h.levels).toHaveLength(2); expect(h.tracks).toHaveLength(2);
    expect(h.levels[1]!.levels).toHaveLength(1); expect(h.tracks[1]!.audioTracks).toHaveLength(1);
    await h.catalog([video, { ...audio, label: 'Commentary' }]);
    expect(h.levels).toHaveLength(2); expect(h.tracks).toHaveLength(3);
    expect(h.tracks[2]!.audioTracks[0]!.label).toBe('Commentary');
  } finally { await h.close(); }
});

it('reports a rate-only catalog change once with an unchanged label', async () => {
  const h = await fixture();
  try {
    await h.catalog([video, audio]);
    await h.wire.accept(ref('video'), 200n); await h.wire.accept(ref('audio'), 201n);
    const label = h.player.levels[0]!.label;
    await h.catalog([{ ...video, framerate: 60 }, audio]);
    expect(h.levels).toHaveLength(1);
    expect(h.levels[0]!.levels[0]).toMatchObject({ label, framerate: 60 });
    await h.catalog([{ ...video, framerate: 60 }, audio]);
    expect(h.levels).toHaveLength(1);
    expect(h.tracks).toEqual([]);
  } finally { await h.close(); }
});
