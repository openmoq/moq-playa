import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseCatalog, type CatalogState } from '@openmoq/msf';
import type { MediaSelectionSnapshot, PlayerEventMap as EngineEvents, TypedEmitter } from '@openmoq/player';
import { Player, type QualitychangefailedEvent } from './index.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
const video = { name: 'video', role: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, bitrate: 1000, altGroup: 1 };
const audio = { name: 'audio', role: 'audio', codec: 'opus', packaging: 'loc', isLive: true, lang: 'en' };
const catalog = (extra: object[] = []): CatalogState => {
  const parsed = parseCatalog(JSON.stringify({ version: 1, tracks: [video, audio, ...extra] }));
  return { ...parsed, tracks: [...parsed.tracks] };
};
const expanded = () => catalog([{ ...video, name: 'high', bitrate: 2000 }, { ...audio, name: 'spanish', lang: 'es' }]);

function fixture() {
  const player = new Player(null, { url: 'https://unused.invalid', namespace: 'stream', audioActivation: 'gesture' });
  // Model notifications to exercise synchronous listener reentrancy and shutdown.
  const internal = player as unknown as { engine: { emitter: TypedEmitter<EngineEvents> }; audioCtx: { state: string; close(): Promise<void> } };
  const adopt = (offered: CatalogState, videoName = 'video', audioName = 'audio', autoQuality = true) => {
    const identity = (name: string) => ({ name, namespaceFields: ['stream'] });
    const selection: MediaSelectionSnapshot = { revision: 1, scope: { kind: 'unassigned' }, autoQuality,
      video: identity(videoName), audio: identity(audioName),
      videoAlternatives: offered.tracks.filter(t => t.role === 'video').map(t => identity(t.name)),
      audioChoices: offered.tracks.filter(t => t.role === 'audio').map(t => identity(t.name)) };
    internal.engine.emitter.emit('selection_changed', { type: 'selection_changed', selection, catalog: offered });
  };
  const received = (offered: CatalogState) => internal.engine.emitter.emit('catalog_received', { type: 'catalog_received', catalog: offered });
  const updated = (offered: CatalogState) => internal.engine.emitter.emit('catalog_updated', { type: 'catalog_updated', catalog: offered });
  const seen: string[] = [];
  player.on('levelschange', e => { expect(player.levels).toBe(e.levels); seen.push('levels'); });
  player.on('audiotrackschange', e => { expect(player.audioTracks).toBe(e.audioTracks); seen.push('audio'); });
  return { player, internal, adopt, received, updated, seen };
}

it('publishes only after ready dispatch and suppresses delivery during destruction', async () => {
  const h = fixture(), seen: QualitychangefailedEvent[] = [], order: string[] = [];
  const fail = (toTrackName = 'high') => h.internal.engine.emitter.emit('quality_switch_failed', {
    type: 'quality_switch_failed', fromTrackName: 'video', toTrackName, fromNamespace: ['stream'], toNamespace: ['stream'],
    reason: 'bandwidth', error: new Error('Video switch staging capacity exhausted'),
  });
  h.player.on('qualitychangefailed', e => { order.push('failure'); seen.push(e); });
  h.adopt(expanded()); fail(); await Promise.resolve(); expect(seen).toEqual([]);
  h.player.on('ready', () => { fail(); expect(seen).toEqual([]); order.push('ready'); });
  h.received(expanded()); await Promise.resolve();
  expect(order).toEqual(['ready', 'failure']); expect(seen[0]!.level).toBe(h.player.levels[0]);
  fail(); h.adopt(catalog()); await Promise.resolve(); expect(seen[1]!.level).toBeNull();
  let release!: () => void;
  h.internal.audioCtx = { state: 'running', close: () => new Promise<void>(resolve => { release = resolve; }) };
  fail(); const closing = h.player.destroy(); fail(); await Promise.resolve();
  expect(seen).toHaveLength(2); release(); await closing; fail(); await Promise.resolve(); expect(seen).toHaveLength(2);
});
