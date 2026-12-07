import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseCatalog, type CatalogState } from '@openmoq/msf';
import type { MediaSelectionSnapshot, MoqtPlayer, PlayerEventMap as EngineEvents, TypedEmitter } from '@openmoq/player';
import { mediaSelectionFixture, mediaRefs } from '../../player/test-support/media-selection.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, type ReadyEvent, type LivechangeEvent, type PlayerOptions } from './index.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());

function catalog(video: boolean | undefined, audio: boolean | undefined): CatalogState {
  return parseCatalog(JSON.stringify({ version: 1, tracks: [
    ...(video === undefined ? [] : [{ name: 'video', role: 'video', codec: 'avc1.42c028', packaging: 'loc', isLive: video }]),
    ...(audio === undefined ? [] : [{ name: 'audio', role: 'audio', codec: 'opus', packaging: 'loc', isLive: audio }]),
  ] }));
}

function fixture(moqtPlayerConfig: PlayerOptions['moqtPlayerConfig'] = {}) {
  const player = new Player(null, { url: 'https://unused.invalid', namespace: 'stream', audioActivation: 'gesture', moqtPlayerConfig });
  // Model engine notifications without a connection or browser media output.
  const internal = player as unknown as {
    engine: { emitter: TypedEmitter<EngineEvents> } & Pick<MoqtPlayer, 'selectMedia'>;
    audioCtx: { state: string; close(): Promise<void> };
  };
  const received = (catalog: CatalogState) => internal.engine.emitter.emit('catalog_received', { type: 'catalog_received', catalog });
  const updated = (catalog: CatalogState) => internal.engine.emitter.emit('catalog_updated', { type: 'catalog_updated', catalog });
  const adopt = (catalog: CatalogState, name = 'audio') => {
    const identity = (name: string) => ({ name, namespaceFields: ['stream'] });
    const selection: MediaSelectionSnapshot = {
      revision: 1, scope: { kind: 'unassigned' }, autoQuality: true,
      video: catalog.tracks.some(t => t.role === 'video') ? identity('video') : null,
      audio: catalog.tracks.some(t => t.role === 'audio') ? identity(name) : null,
      videoAlternatives: catalog.tracks.filter(t => t.role === 'video').map(t => identity(t.name)),
      audioChoices: catalog.tracks.filter(t => t.role === 'audio').map(t => identity(t.name)),
    };
    internal.engine.emitter.emit('selection_changed', { type: 'selection_changed', selection, catalog });
  };
  const ready: ReadyEvent[] = [], changes: LivechangeEvent[] = [], order: string[] = [];
  player.on('ready', event => { ready.push(event); order.push('ready'); expect(player.isLive).toBe(event.isLive); });
  player.on('livechange', event => { changes.push(event); order.push('livechange'); expect(player.isLive).toBe(event.isLive); });
  return { player, internal, received, updated, adopt, ready, changes, order };
}

it.each([
  [true, true, true], [false, false, false], [false, true, true], [true, false, true],
  [undefined, true, true], [undefined, false, false], [true, undefined, true], [false, undefined, false],
])('reports selected liveness at ready with video %s and audio %s', async (video, audio, expected) => {
  const h = fixture();
  try {
    expect(h.player.isLive).toBeUndefined();
    h.received(catalog(video, audio));
    expect(h.ready).toHaveLength(1);
    expect(h.ready[0]!.isLive).toBe(expected);
    expect(h.player.isLive).toBe(expected);
    expect(h.changes).toEqual([]);
  } finally { await h.player.destroy(); }
});

it('reports only changed catalog values, including a return to live', async () => {
  const h = fixture();
  try {
    h.received(catalog(true, false)); h.adopt(catalog(true, false));
    h.updated(catalog(true, false));
    expect(h.changes).toEqual([]);
    h.updated(catalog(false, false)); h.adopt(catalog(false, false));
    expect(h.changes).toEqual([{ isLive: false }]);
    h.updated(catalog(false, false));
    h.updated(catalog(true, false)); h.adopt(catalog(true, false));
    expect(h.changes).toEqual([{ isLive: false }, { isLive: true }]);
    expect(h.order).toEqual(['ready', 'livechange', 'livechange']);
  } finally { await h.player.destroy(); }
});

it('reports adopted audio changes while ignoring unchanged selections', async () => {
  const h = fixture();
  const offered = parseCatalog(JSON.stringify({ version: 1, tracks: [
    { name: 'audio', role: 'audio', codec: 'opus', packaging: 'loc', isLive: true, altGroup: 1 },
    { name: 'recorded', role: 'audio', codec: 'opus', packaging: 'loc', isLive: false, altGroup: 1 },
  ] }));
  try {
    h.received(offered); h.adopt(offered);
    h.adopt(offered, 'recorded'); h.adopt(offered, 'recorded');
    expect(h.player.isLive).toBe(false);
    expect(h.changes).toEqual([{ isLive: false }]);
    h.adopt(offered);
    expect(h.changes).toEqual([{ isLive: false }, { isLive: true }]);
  } finally { await h.player.destroy(); }
});

it('carries the initial value in ready even when adoption precedes the catalog notification', async () => {
  const h = fixture();
  try {
    h.adopt(catalog(true, undefined)); h.adopt(catalog(false, undefined));
    expect(h.changes).toEqual([]);
    h.received(catalog(false, undefined));
    expect(h.ready[0]!.isLive).toBe(false);
    expect(h.order).toEqual(['ready']);
  } finally { await h.player.destroy(); }
});

it('suppresses changes during and after destruction', async () => {
  const h = fixture();
  h.received(catalog(true, undefined)); h.adopt(catalog(true, undefined));
  h.updated(catalog(false, undefined));
  expect(h.changes).toEqual([{ isLive: false }]);
  let release!: () => void;
  h.internal.audioCtx = { state: 'running', close: () => new Promise<void>(resolve => { release = resolve; }) };
  const destroyed = h.player.destroy();
  try {
    h.updated(catalog(true, undefined)); h.adopt(catalog(true, undefined));
    expect(h.changes).toEqual([{ isLive: false }]);
    expect(h.player.isLive).toBe(false);
  } finally { release(); await destroyed; }
  h.updated(catalog(true, undefined)); h.adopt(catalog(true, undefined));
  expect(h.changes).toEqual([{ isLive: false }]);
});

it('suppresses ready while destruction waits for audio shutdown', async () => {
  const h = fixture();
  // Keep shutdown pending so late catalog notifications still reach the facade.
  let release!: () => void;
  h.internal.audioCtx = { state: 'running', close: () => new Promise<void>(resolve => { release = resolve; }) };
  const destroyed = h.player.destroy();
  try {
    h.received(catalog(true, undefined));
    expect(h.ready).toEqual([]);
    expect(h.changes).toEqual([]);
  } finally { release(); await destroyed; }
});

it.each([undefined, false])('retains an omitted live video with audio %s', async audio => {
  const h = fixture();
  try {
    h.received(catalog(true, audio)); h.adopt(catalog(true, audio));
    h.updated(catalog(undefined, audio));
    expect(h.player.isLive).toBe(true);
    expect(h.changes).toEqual([]);
    h.updated(catalog(false, audio));
    expect(h.changes).toEqual([{ isLive: false }]);
  } finally { await h.player.destroy(); }
});

it('leaves an unselected initial catalog unknown', async () => {
  const h = fixture({ audioConstraints: { lang: 'es' } });
  try {
    h.received(catalog(undefined, true));
    expect(h.player.isLive).toBeUndefined();
    expect(h.ready).toEqual([]);
  } finally { await h.player.destroy(); }
});

function adoptProgram(h: ReturnType<typeof fixture>, group: number, offered: CatalogState) {
  const identity = (name: string) => ({ name, namespaceFields: ['stream'] });
  const video = identity(`video-${group}`), audio = identity(`audio-${group}`);
  h.internal.engine.emitter.emit('selection_changed', { type: 'selection_changed', catalog: offered,
    selection: { revision: group, scope: { kind: 'render-group', renderGroup: group },
      video, audio, videoAlternatives: [video], audioChoices: [audio], autoQuality: true } });
}

function programs(): CatalogState {
  return { version: 1, tracks: [1, 2].flatMap(group => catalog(group === 1, group === 1).tracks.map(track =>
    ({ ...track, name: `${track.name}-${group}`, renderGroup: group }))) };
}

it.each(['audiochange', 'programchange', 'viewchange'] as const)('commits liveness before %s', async event => {
  const h = fixture(), offered = programs();
  try {
    adoptProgram(h, 1, offered); h.received(offered);
    const seen: unknown[] = [];
    h.player.on(event, () => seen.push([event, h.player.isLive]));
    h.player.on('livechange', e => seen.push(['livechange', e.isLive]));
    adoptProgram(h, 2, offered);
    expect(seen).toEqual([[event, false], ['livechange', false]]);
  } finally { await h.player.destroy(); }
});

it.each(['audiochange', 'programchange', 'viewchange'] as const)('keeps committed liveness when %s throws', async event => {
  const h = fixture(), offered = programs();
  try {
    adoptProgram(h, 1, offered); h.received(offered);
    h.player.on(event, () => { throw new Error('listener failed'); });
    expect(() => adoptProgram(h, 2, offered)).toThrow('listener failed');
    expect(h.player.isLive).toBe(false);
  } finally { await h.player.destroy(); }
});

it.each([false, true])('finishes ready dispatch before reporting final liveness %s', async final => {
  const h = fixture();
  try {
    h.adopt(catalog(true, undefined));
    const seen: unknown[] = [];
    h.player.on('ready', e => {
      seen.push(['first', e.isLive, h.player.isLive]);
      h.updated(catalog(false, undefined));
      h.updated(catalog(true, undefined));
      h.updated(catalog(final, undefined));
    });
    h.player.on('ready', e => seen.push(['second', e.isLive, h.player.isLive]));
    h.player.on('livechange', e => seen.push(['livechange', e.isLive, h.player.isLive]));
    h.received(catalog(true, undefined));
    expect(seen).toEqual([['first', true, true], ['second', true, true], ...(final ? [] : [['livechange', false, false]])]);
  } finally { await h.player.destroy(); }
});

it('control: reports planned mixed liveness before adoption of recorded audio alone', async () => {
  const h = fixture();
  try {
    h.received(catalog(true, false));
    expect(h.ready[0]!.isLive).toBe(true);
    h.adopt(catalog(undefined, false));
    expect(h.player.isLive).toBe(false);
    expect(h.changes).toEqual([{ isLive: false }]);
  } finally { await h.player.destroy(); }
});

it('control: drops the declaration when its role is no longer adopted', async () => {
  const h = fixture();
  try {
    h.received(catalog(true, false)); h.adopt(catalog(true, false));
    h.adopt(catalog(undefined, false));
    expect(h.player.isLive).toBe(false);
    expect(h.changes).toEqual([{ isLive: false }]);
  } finally { await h.player.destroy(); }
});

it('commits liveness during a runtime program change through the engine', async () => {
  const f = await mediaSelectionFixture(), h = fixture();
  // Forward real loopback adoption; decoder and output witnesses are modeled.
  f.player.on('selection_changed', e => h.internal.engine.emitter.emit('selection_changed', e));
  f.player.on('catalog_updated', e => h.internal.engine.emitter.emit('catalog_updated', e));
  const select = vi.spyOn(h.internal.engine, 'selectMedia').mockImplementation(f.player.selectMedia.bind(f.player));
  try {
    const offered = parseCatalog(new TextDecoder().decode(f.catalog));
    h.internal.engine.emitter.emit('selection_changed', { type: 'selection_changed', catalog: offered, selection: f.player.selection });
    h.received(offered);
    const updated = { ...offered, tracks: offered.tracks.map(track => ({ ...track, isLive: track.renderGroup !== 2 })) };
    await f.wire.send(mediaRefs.catalog, new TextEncoder().encode(JSON.stringify(updated)), 2n);
    void f.player.mediaTimelineReference;
    await f.sendOld(10_040_000n, 1n);
    const reference = f.player.mediaTimelineReference!;
    const target = h.player.programs.find(program => program.renderGroup === 2)!;
    const seen: unknown[] = [];
    h.player.on('programchange', () => seen.push(['programchange', h.player.isLive]));
    h.player.on('livechange', e => seen.push(['livechange', e.isLive]));
    const changing = h.player.selectProgram(target.id, { timeline: { kind: 'reference-map', referenceToken: reference.token,
      video: { sourceTimeUs: 90_000_000n, referenceTimeUs: 10_000_000n },
      audio: { sourceTimeUs: 900_000_000n, referenceTimeUs: 10_000_000n } } });
    await flush(512); await f.accept('nextVideo'); await f.accept('nextAudio');
    await f.send('nextVideo', 90_080_000n); await f.send('nextAudio', 900_080_000n);
    f.tick(0); await flush(512);
    await changing;
    expect(h.player.currentProgram).toBe(target.id);
    expect(seen).toEqual([['programchange', false], ['livechange', false]]);
  } finally { select.mockRestore(); await h.player.destroy(); await f.destroy(); }
});
