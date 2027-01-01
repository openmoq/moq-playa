import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseCatalog, type CatalogState } from '@openmoq/msf';
import type { MediaSelectionSnapshot, PlayerEventMap as EngineEvents, TypedEmitter } from '@openmoq/player';
import { Player } from './index.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
const video = { name: 'video', role: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: true, bitrate: 1000, altGroup: 1 };
const audio = { name: 'audio', role: 'audio', codec: 'opus', packaging: 'loc', isLive: true, lang: 'en' };
const catalog = (extra: object[] = []) => parseCatalog(JSON.stringify({ version: 1, tracks: [video, audio, ...extra] }));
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

it('reports changed view metadata after ready even before adoption', async () => {
  const h = fixture(), changed = vi.fn();
  h.player.on('programschange', changed);
  const offered = (other?: string) => parseCatalog(JSON.stringify({ version: 1, tracks: [
    { ...video, lang: 'en' }, { ...video, name: 'high', label: 'View 1', lang: other }, audio,
  ] }));
  try {
    h.updated(expanded());
    h.received(catalog());
    expect(changed).not.toHaveBeenCalled();
    h.updated(offered('en'));
    const programs = h.player.programs;
    expect(changed).toHaveBeenCalledExactlyOnceWith({ programs });
    expect(programs[0]!.views[0]).toMatchObject({ label: 'View 1', labelSource: 'catalog', language: 'en' });
    h.updated(offered('en')); h.adopt(offered('en'));
    expect(changed).toHaveBeenCalledOnce();
    h.updated(offered('fr'));
    expect(h.player.views[0]).not.toHaveProperty('language');
    h.updated(offered());
    expect(h.player.views[0]).not.toHaveProperty('language');
    expect(changed).toHaveBeenCalledTimes(2);
    await h.player.destroy();
    h.updated(catalog());
    expect(changed).toHaveBeenCalledTimes(2);
    expect(h.player.programs).toEqual([]);
  } finally { await h.player.destroy(); }
});

it('ignores quality and audio switches after reporting a changed list', async () => {
  const h = fixture();
  try {
    h.adopt(catalog()); h.received(catalog()); h.adopt(expanded());
    expect(h.seen).toEqual(['levels', 'audio']);
    h.adopt(expanded(), 'high'); h.adopt(expanded(), 'video', 'audio', false);
    h.adopt(expanded(), 'video', 'spanish', false); h.updated(expanded());
    expect(h.seen).toEqual(['levels', 'audio']);
  } finally { await h.player.destroy(); }
});

it('suppresses notifications before ready and during and after shutdown', async () => {
  const h = fixture();
  h.adopt(expanded()); h.adopt(catalog()); expect(h.seen).toEqual([]);
  h.received(catalog()); expect(h.seen).toEqual([]);
  h.adopt(expanded()); expect(h.seen).toEqual(['levels', 'audio']);
  let release!: () => void;
  h.internal.audioCtx = { state: 'running', close: () => new Promise<void>(resolve => { release = resolve; }) };
  const closing = h.player.destroy();
  try {
    h.adopt(catalog()); h.updated(catalog());
    expect(h.seen).toEqual(['levels', 'audio']);
  } finally { release(); await closing; }
  h.adopt(catalog()); h.updated(catalog()); expect(h.seen).toEqual(['levels', 'audio']);
});

it('defers reentrant changes until all ready listeners finish', async () => {
  const h = fixture();
  try {
    h.adopt(catalog());
    h.player.on('programschange', () => h.seen.push('programs'));
    h.player.on('ready', () => { h.adopt(expanded()); expect(h.seen).toEqual([]); });
    h.player.on('ready', () => { expect(h.seen).toEqual([]); h.seen.push('ready'); });
    h.received(catalog()); expect(h.seen).toEqual(['ready', 'levels', 'audio', 'programs']);
    h.updated(expanded()); expect(h.seen).toEqual(['ready', 'levels', 'audio', 'programs']);
  } finally { await h.player.destroy(); }
});

it.each(['levelschange', 'audiotrackschange', 'ready'] as const)('keeps committed lists when %s throws', async event => {
  const h = fixture();
  try {
    h.adopt(catalog());
    if (event !== 'ready') h.received(catalog());
    const fail = () => { if (event === 'ready') h.adopt(expanded()); throw new Error('listener failed'); };
    h.player.on(event, fail);
    expect(() => event === 'ready' ? h.received(catalog()) : h.adopt(expanded())).toThrow('listener failed');
    expect(h.player.levels).toHaveLength(2); expect(h.player.audioTracks).toHaveLength(2);
    h.player.off(event, fail); h.updated(expanded());
    expect(h.seen).toEqual(['levels', 'audio']);
  } finally { await h.player.destroy(); }
});

it.each([
  ['width', 1920], ['height', 1080], ['bitrate', 3000], ['codec', 'avc1.640028'], ['name', 'renamed'],
] as const)('reports changed level %s', async (field, value) => {
  const h = fixture();
  try {
    h.adopt(catalog()); h.received(catalog());
    const changed = { ...catalog(), tracks: [{ ...catalog().tracks[0]!, [field]: value }, catalog().tracks[1]!] };
    h.adopt(changed, field === 'name' ? 'renamed' : 'video'); h.updated(changed);
    expect(h.seen).toEqual(['levels']);
  } finally { await h.player.destroy(); }
});

it.each([['lang', 'fr'], ['label', 'Commentary'], ['codec', 'flac'], ['name', 'renamed']] as const)(
  'reports changed audio %s', async (field, value) => {
    const h = fixture();
    try {
      h.adopt(catalog()); h.received(catalog());
      const changed = { ...catalog(), tracks: [catalog().tracks[0]!, { ...catalog().tracks[1]!, [field]: value }] };
      h.adopt(changed, 'video', field === 'name' ? 'renamed' : 'audio'); h.updated(changed);
      expect(h.seen).toEqual(['audio']);
    } finally { await h.player.destroy(); }
  });
