import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { encodeLocHeaders, locWireProfileForDraft } from '../../loc/src/index.js';
import { varint } from '@openmoq/transport';
import type { VideoRendererLike, VideoDecoderLike, AudioDecoderLike, AudioOutputLike, PlayerEventMap, TypedEmitter } from '@openmoq/player';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { Player } from './player.js';

let now = 1000;
const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => {
  now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('document', { hidden: true, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {}); vi.stubGlobal('MediaSource', class {});
});
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const enc = new TextEncoder(), dec = new TextDecoder();

// Real facade, engine and transport; native output callbacks are controlled.
async function fixture(options: { canvasRenderer?: CanvasRenderer; timeline?: 'empty' | 'reject' | 'veto' | 'other' | 'namespace' | 'malformed' | 'rollback'; audio?: boolean; rate?: number; draft?: 18 | 22; earlyPlay?: boolean; audioEnabled?: boolean } = {}) {
  const { a, b } = createLoopback();
  let transport = a;
  const client = new MoqtConnection(options.draft ?? 18), server = new MoqtConnection(options.draft ?? 18, { role: 'server' });
  const requests: Array<{ id: bigint; name: string }> = [];
  server.onSubscribe = (id, _ns, name) => { requests.push({ id, name: dec.decode(name) }); };
  server.setLargestLocationProvider(() => ({ group: 0n, object: 0n }));
  const connected = server.connect(b, {});
  if (options.timeline === 'rollback') {
    const subscribe = client.subscribe.bind(client);
    vi.spyOn(client, 'subscribe').mockImplementation(async (...args) => {
      const id = await subscribe(...args);
      if (dec.decode(args[1]) === 'timeline') throw new Error('Subscription send failed after registration');
      return id;
    });
  }
  const outputs: VideoRendererLike[] = [];
  const renderer = (): VideoRendererLike => {
    const value: VideoRendererLike = { enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null,
      onFrameRendered: null, onStall: null, supportsOutputTiming: true, observeFrames: () => () => {}, setPlaybackRate() {} };
    outputs.push(value); return value;
  };
  const videoDecoder = (): VideoDecoderLike => ({ configure() {}, decode() {}, reset() {}, destroy() {}, flush: async () => {}, queueDepth: 0, onFrame: null, onError: null });
  const audioDecoder = (): AudioDecoderLike => ({ configure() {}, decode() {}, reset() {}, destroy() {}, flush: async () => {}, queueDepth: 0, onData: null, onError: null });
  const audioOutput = (): AudioOutputLike => ({ schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0 });
  const native = { currentTime: 0, volume: 1, muted: false };
  const player = new Player(null, { url: 'https://clock.example/moq', namespace: 'live', audioActivation: 'gesture',
    canvas: {} as HTMLCanvasElement, video: native as HTMLVideoElement, moqtPlayerConfig: {
      draftVersion: options.draft ?? 18, logLevel: 'none', catalogBootstrap: 'subscribe', disableAudio: !options.audio && !options.audioEnabled, disableVideo: !!options.audio,
      createConnection: () => client, createTransport: async () => transport, createRenderer: options.canvasRenderer ? () => options.canvasRenderer! : renderer, createVideoDecoder: videoDecoder,
      createAudioDecoder: audioDecoder, createAudioOutput: audioOutput, maxCatchUpRate: options.rate ?? 1,
      createFrameOutput: ({ video, audio }) => ({ ...(video ? { renderer: renderer(), videoDecoder: videoDecoder() } : {}),
        ...(audio ? { audioDecoder: audioDecoder(), audioOutput: audioOutput() } : {}) }),
    } });
  const engine = player.diagnosticSource;
  if (options.timeline === 'veto') engine.hooks.beforeSubscribe.add(intent => intent.trackName === 'timeline' ? null : intent);
  cleanup.push(async () => { await player.destroy(); await server.close(); await connected; });
  await player.load(); await flush(128);
  if (options.earlyPlay) player.play();
  await server.acceptSubscribe(requests.find(r => r.name === 'catalog')!.id, 100n); await flush(64);
  const catalog = await server.openSubgroup(100n, 0n, 0n, { publisherPriority: 128 });
  const tracks = [{ name: options.audio ? 'audio' : 'video', packaging: 'loc', role: options.audio ? 'audio' : 'video',
    codec: options.audio ? 'opus' : 'avc1.640028', isLive: true, renderGroup: 1, width: 640, height: 360,
    samplerate: 48000, channelConfig: '2', bitrate: 500000 }, ...(options.timeline ? [{ name: 'timeline',
      namespace: options.timeline === 'namespace' ? 'other' : undefined, packaging: 'mediatimeline', isLive: true,
      mimeType: 'application/json', depends: [options.timeline === 'other' ? 'other-video' : options.audio ? 'audio' : 'video'] }] : [])];
  await server.sendObject(catalog, 0n, enc.encode(JSON.stringify({ version: '1', tracks }))); await flush(256);
  for (const request of requests.filter(r => r.name !== 'catalog')) {
    if (options.timeline === 'rollback') continue;
    if (request.name === 'timeline' && options.timeline === 'reject') await server.rejectSubscribe(request.id, 1n, 'unavailable');
    else await server.acceptSubscribe(request.id, request.name === 'timeline' ? 300n : 200n,
      request.name === 'timeline' && options.timeline === 'malformed' ? { trackProperties: new Map([[0x78n, [99n]]]) } : {});
  }
  await flush(128);
  let indexObject = 0n;
  const index = (options.timeline === 'empty' || options.timeline === 'malformed') ? await server.openSubgroup(300n, 0n, 0n, { publisherPriority: 128 }) : null;
  const sendIndex = async (value: unknown, raw = false) => {
    await server.sendObject(index!, indexObject++, enc.encode(raw ? String(value) : JSON.stringify(value))); await flush(256);
  };
  if (index !== null && options.timeline !== 'malformed') await sendIndex([]);
  if (options.timeline !== 'rollback' && !options.earlyPlay) player.play();
  // Event injection only for terminal/media-gap cases without a native callback.
  const events = (engine as unknown as { emitter: TypedEmitter<PlayerEventMap> }).emitter;
  return { player, engine, server, requests, outputs, native, events, sendIndex, catalog, tracks, index, setTransport: (value: typeof a) => { transport = value; } };
}

it('holds startup for five seconds and starts at the first successful presentation', async () => {
  const f = await fixture(); now += 5000;
  expect(f.player.currentTime).toBe(0);
  expect(f.engine.stats.playbackDurationMs).toBe(5000);
  f.outputs[0]!.onFirstFrame?.(); now += 1000;
  expect(f.player.currentTime).toBe(1000);
});

it('retains presentation eligibility across a paused preview and same-output resume', async () => {
  const f = await fixture(); now += 5000; f.player.pause(); f.outputs[0]!.onFirstFrame?.(); now += 5000;
  expect(f.player.currentTime).toBe(0); f.player.play(); now += 1000;
  expect(f.player.currentTime).toBe(1000); f.player.pause(); now += 2000; f.player.play(); now += 1000;
  expect(f.player.currentTime).toBe(2000);
});

it('ignores stalls before presentation and media gaps, and freezes a real stall idempotently', async () => {
  const f = await fixture(), output = f.outputs[0]!;
  output.onStall?.(500); output.onStallRecovered?.(500); now += 5000;
  expect(f.player.currentTime).toBe(0);
  output.onFirstFrame?.(); now += 1000;
  f.events.emit('stall', { type: 'stall', durationMs: 100, cause: 'media-gap' }); now += 1000;
  expect(f.player.currentTime).toBe(2000);
  output.onStall?.(500); output.onStall?.(600); now += 1000; output.onFirstFrame?.();
  expect(f.player.currentTime).toBe(2000);
  output.onStallRecovered?.(1500); output.onStallRecovered?.(1500); now += 1000;
  expect(f.player.currentTime).toBe(3000);
});

it.each(['ended', 'error', 'destroy'] as const)('holds a stalled clock through %s and late recovery', async terminal => {
  const f = await fixture(), output = f.outputs[0]!;
  now += 5000; expect(f.player.currentTime).toBe(0);
  output.onFirstFrame?.(); now += 1000; output.onStall?.(500);
  if (terminal === 'destroy') await f.player.destroy();
  else f.events.emit('state_changed', { type: 'state_changed', from: 'playing', to: terminal });
  now += 5000; output.onStallRecovered?.(5000); output.onFirstFrame?.();
  expect(f.player.currentTime).toBe(1000);
});

it('holds a declared empty index and continues from its last value after malformed data', async () => {
  const f = await fixture({ timeline: 'malformed' }); f.outputs[0]!.onFirstFrame?.(); now += 5000;
  expect(f.engine.hasApplicableMediaTimeline).toBe(true); expect(f.player.currentTime).toBe(0);
  await f.sendIndex('{', true); now += 5000;
  expect(f.engine.hasApplicableMediaTimeline).toBe(false); expect(f.player.currentTime).toBe(0);
  now += 1000; expect(f.player.currentTime).toBe(1000);
});

it('uses one-times eligible elapsed time for hidden reads at a faster catch-up rate', async () => {
  const f = await fixture({ rate: 1.05 }); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.setPlaybackRate?.(1.05); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  expect(f.player.currentTime).toBe(1000);
});

it('holds indefinitely when a custom renderer never reports its first presentation', async () => {
  const f = await fixture(); now += 60_000; expect(f.player.currentTime).toBe(0);
});

it('control: audio-only compatibility time starts at play and survives pause', async () => {
  const f = await fixture({ audio: true }); now += 1000; expect(f.player.currentTime).toBe(1000);
  f.player.pause(); now += 1000; expect(f.player.currentTime).toBe(1000);
  f.player.play(); now += 1000; expect(f.player.currentTime).toBe(2000);
});

it.each(['reject', 'rollback', 'veto', 'other', 'namespace', undefined] as const)('reports no applicable video timeline for %s', async timeline => {
  const f = await fixture(timeline ? { timeline } : {}); expect(f.engine.hasApplicableMediaTimeline).toBe(false);
});

it('retains declaration on normal timeline completion, and drops it on destruction', async () => {
  const f = await fixture({ timeline: 'empty' }); expect(f.engine.hasApplicableMediaTimeline).toBe(true);
  await f.server.closeSubgroup(f.index!);
  await f.server.publishDone(f.requests.find(r => r.name === 'timeline')!.id, varint(2n), 'complete'); await flush(256);
  expect(f.engine.hasApplicableMediaTimeline).toBe(true);
  await f.player.destroy(); expect(f.engine.hasApplicableMediaTimeline).toBe(false);
});


it('re-evaluates applicability against replacement declarations without back-credit', async () => {
  const f = await fixture({ timeline: 'empty' }); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  expect(f.player.currentTime).toBe(0);
  const replace = async (tracks: typeof f.tracks, group: bigint) => {
    const stream = await f.server.openSubgroup(100n, group, 0n, { publisherPriority: 128 });
    await f.server.sendObject(stream, 0n, enc.encode(JSON.stringify({ version: '1', tracks })));
    await f.server.closeSubgroup(stream); await flush(512);
  };
  await replace(f.tracks.filter(track => track.packaging !== 'mediatimeline'), 1n);
  expect(f.engine.hasApplicableMediaTimeline).toBe(false);
  expect(f.player.currentTime).toBe(0); now += 1000; expect(f.player.currentTime).toBe(1000);
  await replace(f.tracks, 2n); expect(f.engine.hasApplicableMediaTimeline).toBe(true);
  now += 5000; await f.player.destroy(); expect(f.player.currentTime).toBe(1000);
});

it.each([[false, false], [true, false], [true, true]])('control: follows the migrated session; timeline=%s, destination=%s', async (indexed, destination) => {
  const f = await fixture(indexed ? { timeline: 'empty' } : {}); expect(f.engine.hasApplicableMediaTimeline).toBe(indexed);
  now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000; const held = indexed ? 0 : 1000;
  expect(f.player.currentTime).toBe(held);
  const pair = createLoopback(), client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
  const requests: Array<{ id: bigint; name: string }> = [];
  server.onSubscribe = (id, _namespace, name) => { requests.push({ id, name: dec.decode(name) }); };
  const connected = server.connect(pair.b, {}); f.setTransport(pair.a);
  cleanup.push(async () => { await client.close(); await server.close(); await connected; });
  const moving = f.engine.migrate(client); void moving.catch(() => {}); await flush(512);
  const catalog = requests.find(r => r.name === 'catalog')!; expect(catalog).toBeDefined();
  await server.acceptSubscribe(catalog.id, 100n); await flush(128);
  const stream = await server.openSubgroup(100n, 0n, 0n, { publisherPriority: 128 });
  await server.sendObject(stream, 0n, enc.encode(JSON.stringify({ version: '1', tracks: destination ? f.tracks : f.tracks.filter(t => t.packaging !== 'mediatimeline') })));
  await server.closeSubgroup(stream); await flush(512);
  for (const request of requests.filter(r => r.name === 'video' || r.name === 'timeline')) await server.acceptSubscribe(request.id, request.name === 'video' ? 200n : 300n);
  await flush(256);
  const media = await server.openSubgroup(200n, 3n, 0n, { publisherPriority: 128, hasExtensions: true });
  await server.sendObject(media, 0n, Uint8Array.of(0, 0, 0, 2, 0x65, 0x88), encodeLocHeaders({ captureTimestamp: 1_000_000n,
    videoFrameMarking: { independent: true, startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } },
    { wireProfile: locWireProfileForDraft(18) }));
  await server.closeSubgroup(media); await flush(1024); await moving;
  expect(requests.filter(request => request.name === 'timeline')).toHaveLength(destination ? 1 : 0);
  expect(f.engine.hasApplicableMediaTimeline).toBe(destination);
  expect(f.player.currentTime).toBe(held);
  expect(f.outputs).toHaveLength(1); // Compatible migration retains this presented output.
  now += 5000; const continued = destination ? held : held + 5000;
  expect(f.player.currentTime).toBe(continued);
  f.outputs.at(-1)!.onFirstFrame?.(); now += 1000; expect(f.player.currentTime).toBe(destination ? held : continued + 1000);
});

it('clears a detected stall on explicit play and pause without needing another first frame', async () => {
  const f = await fixture(), output = f.outputs[0]!; now += 5000; expect(f.player.currentTime).toBe(0);
  output.onFirstFrame?.(); now += 1000; output.onStall?.(500);
  f.player.play(); now += 1000; expect(f.player.currentTime).toBe(2000);
  output.onStall?.(500); f.player.pause(); now += 2000; f.player.play(); now += 1000;
  expect(f.player.currentTime).toBe(3000);
});

it.each(['ended', 'error', 'destroy'] as const)('samples eligible time at %s without a preceding read', async terminal => {
  const f = await fixture(); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000;
  if (terminal === 'destroy') await f.player.destroy();
  else f.events.emit('state_changed', { type: 'state_changed', from: 'playing', to: terminal });
  now += 5000; expect(f.player.currentTime).toBe(1000);
});

it('control: applicability reads publish no event or change engine statistics', async () => {
  const f = await fixture({ timeline: 'empty' }), emit = vi.spyOn(f.events, 'emit');
  const stats = f.engine.stats;
  for (let i = 0; i < 10; i++) expect(f.engine.hasApplicableMediaTimeline).toBe(true);
  expect(emit).not.toHaveBeenCalled(); expect(f.engine.stats).toEqual(stats);
});

it('carries playback time across element and frame output selection', async () => {
  const f = await fixture(); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000; expect(f.player.currentTime).toBe(1000);
  // Control the accepted selection notification and native element clock; the
  // real facade listener handles the output-path transition.
  const state = f.engine as unknown as { _catalogState: import('@openmoq/msf').CatalogState };
  const catalog = state._catalogState;
  f.native.currentTime = 5;
  f.events.emit('selection_changed', { type: 'selection_changed', selection: f.engine.selection,
    catalog: { ...catalog, tracks: catalog.tracks.map(track => ({ ...track, packaging: 'cmaf' as const })) } });
  f.native.currentTime = 5; expect(f.player.currentTime).toBe(1000);
  f.native.currentTime = 6; expect(f.player.currentTime).toBe(2000);
  f.events.emit('selection_changed', { type: 'selection_changed', selection: f.engine.selection, catalog });
  expect(f.player.currentTime).toBe(2000); now += 1000; expect(f.player.currentTime).toBe(3000);
});

it('carries time into an adopted output that has already presented', async () => {
  const f = await fixture(); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000; expect(f.player.currentTime).toBe(1000);
  // Exercise the supplied output factory/adoption boundary independently of
  // seek's separate position owner. Its native successful draw is modeled.
  const { config } = f.engine as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  const output = config.createFrameOutput!({ video: true, audio: false, clock: { now: () => now * 1000 } });
  Object.defineProperty(output.renderer!, 'videoPresentation', { value: { frameTimestampUs: 0n, timestampDomain: 'unknown', renderedAtUs: now * 1000 } });
  output.onAdopt?.({ playing: true }); now += 1000; expect(f.player.currentTime).toBe(2000);
});


it('removes video timeline applicability on destruction', async () => {
  const f = await fixture({ timeline: 'empty' }); expect(f.engine.hasApplicableMediaTimeline).toBe(true);
  await f.player.destroy(); expect(f.engine.hasApplicableMediaTimeline).toBe(false);
});

it('holds an applicable but unparseable index without estimating media progress', async () => {
  const f = await fixture({ timeline: 'empty' }); f.outputs[0]!.onFirstFrame?.();
  await f.sendIndex('{', true); now += 60_000;
  expect(f.player.currentTime).toBe(0); expect(f.engine.hasApplicableMediaTimeline).toBe(true);
});

it('waits for a fresh adopted output to present while retaining accumulated time', async () => {
  const f = await fixture(); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000; expect(f.player.currentTime).toBe(1000);
  // Model native adoption at the supplied factory boundary; no first-draw
  // evidence belongs to the fresh renderer until its engine notification.
  const { config } = f.engine as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  const output = config.createFrameOutput!({ video: true, audio: false, clock: { now: () => now * 1000 } });
  output.onAdopt?.({ playing: true }); now += 1000; expect(f.player.currentTime).toBe(1000);
  f.events.emit('first_frame', { type: 'first_frame' }); now += 1000;
  expect(f.player.currentTime).toBe(2000);
});

it('snapshots owned elapsed time on destroy without reading borrowed clocks', async () => {
  const f = await fixture(); now += 5000; expect(f.player.currentTime).toBe(0);
  f.outputs[0]!.onFirstFrame?.(); now += 1000;
  const read = vi.spyOn(f.engine, 'playbackPositionMs', 'get').mockImplementation(() => { throw new Error('Borrowed clock'); });
  const work = f.player.destroy(); expect(f.player.destroy()).toBe(work); await work;
  expect(read).not.toHaveBeenCalled(); expect(f.player.currentTime).toBe(1000);
});


// Model accepted selection notifications and native element evidence; all clock
// decisions still run through the real facade and engine listeners.
function selectPath(f: Awaited<ReturnType<typeof fixture>>, mse: boolean) {
  const catalog = (f.engine as unknown as { _catalogState: import('@openmoq/msf').CatalogState })._catalogState;
  f.events.emit('selection_changed', { type: 'selection_changed', selection: f.engine.selection,
    catalog: { ...catalog, tracks: catalog.tracks.map(track => ({ ...track, packaging: mse ? 'cmaf' : 'loc' })) } });
}

it('counts element progress before the first read after changing from frames', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  f.native.currentTime = 5; selectPath(f, true); f.native.currentTime = 6;
  expect(f.player.currentTime).toBe(2000);
});

it('carries unread element progress when returning to frames', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  f.native.currentTime = 5; selectPath(f, true); expect(f.player.currentTime).toBe(1000);
  f.native.currentTime = 6; selectPath(f, false);
  expect(f.player.currentTime).toBe(2000); now += 1000; expect(f.player.currentTime).toBe(3000);
});

it('samples unread eligible time before a timeline begins holding', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 2000;
  vi.spyOn(f.engine, 'hasApplicableMediaTimeline', 'get').mockReturnValue(true);
  expect(f.player.currentTime).toBe(2000); now += 5000; expect(f.player.currentTime).toBe(2000);
});

it('control: starts audio compatibility time when play precedes the catalog', async () => {
  const f = await fixture({ audio: true, earlyPlay: true }); now += 1000;
  expect(f.player.currentTime).toBe(1000);
});

it('ignores stale video stall eligibility after selecting audio only', async () => {
  const f = await fixture({ audioEnabled: true }); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  const catalog = (f.engine as unknown as { _catalogState: import('@openmoq/msf').CatalogState })._catalogState;
  f.events.emit('selection_changed', { type: 'selection_changed', selection: { ...f.engine.selection, video: null, videoAlternatives: [],
    audio: { name: 'audio', namespaceFields: ['live'] } },
    catalog: { ...catalog, tracks: [{ name: 'audio', packaging: 'loc', codec: 'opus', role: 'audio', isLive: true }] } });
  f.events.emit('stall', { type: 'stall', durationMs: 500 }); now += 1000;
  expect(f.player.currentTime).toBe(2000);
});

it('paused output transitions retain the held value', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000; f.player.pause();
  f.native.currentTime = 5; selectPath(f, true); now += 1000;
  expect(f.player.currentTime).toBe(1000); f.player.play(); f.native.currentTime = 6;
  expect(f.player.currentTime).toBe(2000); f.player.pause(); f.native.currentTime = 7;
  selectPath(f, false); expect(f.player.currentTime).toBe(2000);
});

it.each(['reject', 'empty'] as const)('control: draft 22 timeline terminal %s retains the declared applicability contract', async timeline => {
  const f = await fixture({ draft: 22, timeline });
  if (timeline === 'empty') {
    await f.server.closeSubgroup(f.index!);
    await f.server.publishDone(f.requests.find(r => r.name === 'timeline')!.id, varint(2n), 'complete'); await flush(256);
  }
  expect(f.engine.hasApplicableMediaTimeline).toBe(timeline === 'empty');
});

it('preserves the renderer factory receiver and returned identity', () => {
  let receiver: unknown;
  const output: VideoRendererLike = { enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null };
  const player = new Player(null, { url: 'https://clock.example/moq', namespace: 'live', canvas: {} as HTMLCanvasElement,
    audioActivation: 'gesture', moqtPlayerConfig: { createRenderer: function () { receiver = this; return output; } } });
  cleanup.push(() => player.destroy());
  // Exercise the same config method call used by pipeline construction.
  const { config } = player.diagnosticSource as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  expect(config.createRenderer!()).toBe(output); expect(receiver).toBe(config);
});

it('does not evaluate lifecycle accessors before output validation', () => {
  const read = vi.fn(() => undefined), output = Object.defineProperty({}, 'onAdopt', { get: read });
  const player = new Player(null, { url: 'https://clock.example/moq', namespace: 'live', canvas: {} as HTMLCanvasElement,
    audioActivation: 'gesture', moqtPlayerConfig: { createFrameOutput: () => output } });
  cleanup.push(() => player.destroy());
  // Inspect the factory boundary before the engine validates the returned record.
  const { config } = player.diagnosticSource as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  const factory = config.createFrameOutput!;
  expect(factory({ video: true, audio: false, clock: { now: () => 0 } })).toBe(output);
  expect(read).not.toHaveBeenCalled();
});

it('preserves invalid prepared records for engine validation', () => {
  let receiver: unknown;
  const output = Object.create({ inherited: true });
  const player = new Player(null, { url: 'https://clock.example/moq', namespace: 'live', canvas: {} as HTMLCanvasElement,
    audioActivation: 'gesture', moqtPlayerConfig: { createFrameOutput: function () { receiver = this; return output; } } });
  cleanup.push(() => player.destroy());
  const { config } = player.diagnosticSource as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  const factory = config.createFrameOutput!;
  expect(Object.getPrototypeOf(factory({ video: true, audio: false, clock: { now: () => 0 } }))).not.toBe(Object.prototype);
  expect(receiver).toBeUndefined();
});


it('control: prepared factories receive no receiver', () => {
  let receiver: unknown;
  const player = new Player(null, { url: 'https://clock.example/moq', namespace: 'live', canvas: {} as HTMLCanvasElement,
    audioActivation: 'gesture', moqtPlayerConfig: { createFrameOutput: function () { receiver = this; return {}; } } });
  cleanup.push(() => player.destroy());
  const { config } = player.diagnosticSource as unknown as { config: import('@openmoq/player').MoqtPlayerConfig };
  const factory = config.createFrameOutput!; factory({ video: false, audio: true, clock: { now: () => 0 } });
  expect(receiver).toBeUndefined();
});

it('keeps a newer selection when the native getter reenters an output transition', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  const read = vi.fn(() => { selectPath(f, false); return 5; });
  Object.defineProperty(f.native, 'currentTime', { get: read }); selectPath(f, true);
  expect(read).toHaveBeenCalledOnce(); expect(f.player.activeMediaType).toBe('canvas');
  expect(f.player.currentTime).toBe(1000);
});

it('retires a native transition when its getter destroys the facade', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  Object.defineProperty(f.native, 'currentTime', { get: () => { void f.player.destroy(); return 5; } });
  selectPath(f, true); await f.player.destroy(); expect(f.player.currentTime).toBe(1000);
  expect(f.player.activeMediaType).not.toBe('video');
});

it('control: unavailable native evidence holds accumulated time', async () => {
  const f = await fixture(); f.outputs[0]!.onFirstFrame?.(); now += 1000;
  Object.defineProperty(f.native, 'currentTime', { get: () => { throw new Error('Unavailable'); } });
  selectPath(f, true); expect(f.player.currentTime).toBe(1000);
  selectPath(f, false); expect(f.player.currentTime).toBe(1000);
});

it.each(['automatic', 'public', 'short', 'pause'] as const)('holds the LOC clock until the next draw after a stall (%s)', async mode => {
  // Real live lead and renderer, with modeled decoder output and canvas.
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  const draw = vi.fn();
  const renderer = new CanvasRenderer({ getContext: () => ({ drawImage: draw, canvas: { width: 640, height: 360 } }) } as unknown as HTMLCanvasElement,
    { clock: { now: () => now * 1000 } });
  const { engine, player, server } = await fixture({ canvasRenderer: renderer });
  const stall = vi.fn(), unstall = vi.fn(), jumps: string[] = [];
  player.on('stall', stall); player.on('unstall', unstall);
  engine.on('recovery_action', ({ action }) => { if (action.type === 'jump_to_live') jumps.push(action.trigger ?? 'unknown'); });
  const present = () => {
    renderer.enqueue({ timestamp: now * 1000, close() {} }, now * 1000);
    renderer.renderTick(now * 1000);
  };
  present(); now += 900; renderer.renderTick(now * 1000);
  expect(stall).toHaveBeenCalledExactlyOnceWith({ durationMs: 900 });
  const held = player.currentTime;
  if (mode !== 'short') {
    now += 4000;
    for (const group of [1n, 2n]) {
      const stream = await server.openSubgroup(200n, group, 0n, { publisherPriority: 128, hasExtensions: true, endOfGroup: true });
      await server.sendObject(stream, 0n, Uint8Array.of(0, 0, 0, 2, 0x65, 0x88), encodeLocHeaders({ captureTimestamp: group * 6_000_000n,
        videoFrameMarking: { independent: true, startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } },
        { wireProfile: locWireProfileForDraft(18) }));
      await server.closeSubgroup(stream); await flush(256); engine.tick();
    }
    if (mode === 'public') expect(engine.jumpToLive()).toBe(true);
    now += 1100; engine.tick();
  }
  expect(jumps).toEqual(mode === 'automatic' || mode === 'pause' ? ['latency'] : []);
  now += 300;
  expect(player.currentTime).toBe(held);
  expect(unstall).not.toHaveBeenCalled();
  expect(engine.stats.totalStallDurationMs).toBe(0);
  if (mode === 'pause') player.pause();
  present(); present();
  expect(draw).toHaveBeenCalledTimes(3);
  expect(engine.stats.stallCount).toBe(1);
  if (mode === 'pause') {
    expect(unstall).not.toHaveBeenCalled();
    expect(engine.stats.totalStallDurationMs).toBe(0);
  } else {
    expect(unstall).toHaveBeenCalledExactlyOnceWith({ durationMs: now - 1000 });
    expect(engine.stats.totalStallDurationMs).toBe(now - 1000);
    now += 1000; expect(player.currentTime).toBe(held + 1000);
  }
});
