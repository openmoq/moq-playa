import { expect, vi } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from '../src/player.js';
import type { AudioDecoderLike } from '../src/interfaces.js';
import type { MoqtPlayerConfig } from '../src/config.js';

export const video = { name: 'video', role: 'video', packaging: 'loc', codec: 'av01.0.08M.10',
  width: 640, height: 360, bitrate: 500000, framerate: 30, isLive: true, renderGroup: 1, altGroup: 1 };
export const audio = { name: 'audio', role: 'audio', packaging: 'loc', codec: 'opus',
  samplerate: 48000, channelConfig: '2', bitrate: 32000, isLive: true, renderGroup: 1, altGroup: 2, lang: 'en' };
export const timeline = (name: string, depends: string[], trackDuration?: number) => ({ name, depends, trackDuration,
  packaging: 'mediatimeline', mimeType: 'application/json', isLive: false });
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** Real catalog deltas and subscription streams; decoder output is modeled. */
export async function timelinesFixture(draft: 18 | 22, tracks: object[], config: Partial<MoqtPlayerConfig> = {}) {
  const { a, b } = createLoopback(), client = new MoqtConnection(draft), server = new MoqtConnection(draft, { role: 'server' });
  const requests: { id: bigint; name: string }[] = [], errors: string[] = [], loaded: string[] = [], durations: number[] = [];
  const unsubscribed: bigint[] = [], accepted = new Map<string, bigint>(), streams: bigint[] = [];
  const wire = vi.spyOn(server.session, 'handleControlMessage');
  server.onSubscribe = (id, _namespace, name) => { requests.push({ id, name: new TextDecoder().decode(name) }); };
  const unsubscribe = client.unsubscribe.bind(client);
  vi.spyOn(client, 'unsubscribe').mockImplementation(async id => { unsubscribed.push(BigInt(id)); return unsubscribe(id); });
  server.onFetch = () => {};
  server.setLargestLocationProvider(() => ({ group: 0n, object: 0n }));
  let serving: Promise<void> | undefined, now = 1_000_000;
  const player = new MoqtPlayer({ url: 'https://timelines.invalid/moq', namespace: ['live'], draftVersion: draft,
    clock: { now: () => now }, catalogBootstrap: 'subscribe', autoQuality: false, startLevel: 0, livenessTimeoutMs: 0, logLevel: 'none',
    selection: { videoTrack: { name: 'video' }, audioTrack: { name: 'audio' } },
    createConnection: () => client, createTransport: async () => { serving = server.connect(b); return a; },
    createVideoDecoder: () => ({ configure() {}, decode() {}, reset() {}, destroy() {}, flush: async () => {}, queueDepth: 0, onFrame: null, onError: null }),
    createRenderer: () => ({ enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null }),
    createAudioDecoder: () => {
      const decoder: AudioDecoderLike = { configure() {}, decode(chunk, at, input) { decoder.onData?.({ timestamp: chunk.timestamp, close() {} }, at, input); },
        reset() {}, destroy() {}, flush: async () => {}, queueDepth: 0, onData: null, onError: null }; return decoder;
    },
    createAudioOutput: () => ({ schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0 }),
    ...config,
  });
  player.on('error', e => errors.push(e.error.message));
  player.on('timeline_loaded', e => loaded.push(e.trackName));
  player.on('duration_changed', e => durations.push(e.durationMs));
  const request = (name: string) => { const r = requests.filter(r => r.name === name).at(-1); expect(r, name).toBeDefined(); return r!; };
  let alias = 100n, catalogObject = 0n;
  const accept = async (name: string, properties?: Map<bigint, bigint[]>) => {
    const id = ++alias; await server.acceptSubscribe(request(name).id, id, properties ? { trackProperties: properties } : undefined); accepted.set(name, id); await flush(256); return id;
  };
  const send = async (name: string, value: unknown, group = 0n) => {
    if (!accepted.has(name)) await accept(name);
    const stream = await server.openSubgroup(accepted.get(name)!, group, 0n, { publisherPriority: 128 }); streams.push(stream);
    await server.sendObject(stream, 0n, encode(value)); await server.closeSubgroup(stream); await flush(256);
  };
  await player.load(); await flush(256);
  // A catalog supplied through the configuration has no catalog subscription.
  if (!config.catalog) await accept('catalog');
  const catalogStream = config.catalog ? 0n : await server.openSubgroup(accepted.get('catalog')!, 0n, 0n, { publisherPriority: 128 });
  if (!config.catalog) await server.sendObject(catalogStream, 0n, encode({ version: 'draft-02', tracks: [...tracks, { ...video, name: 'unselected', bitrate: 100000 }] }));
  await flush(512);
  if (requests.some(r => r.name === 'video')) await accept('video');
  if (requests.some(r => r.name === 'audio')) await accept('audio');
  player.play();
  return { player, client, server, requests, request, accept, send, errors, loaded, durations, unsubscribed, wire,
    async update(op: string, tracks: object[]) {
      await server.sendObject(catalogStream, ++catalogObject, encode({ generatedAt: Number(catalogObject), deltaUpdate: [{ op, tracks }] }));
      await flush(512); expect(errors).toEqual([]);
    },
    async media(name: string, group = 1n) {
      const stream = await server.openSubgroup(accepted.get(name)!, group, 0n, { publisherPriority: 128, hasExtensions: true });
      await server.sendObject(stream, 0n, Uint8Array.of(0x10, 0, 0, 0), encodeLocHeaders({
        captureTimestamp: BigInt(config.clock?.now() ?? now), ...(name.startsWith('video') ? { videoFrameMarking: { independent: true, discardable: false, baseLayerSync: false, temporalId: 0, startOfFrame: true, endOfFrame: true } } : {}),
      }, { wireProfile: locWireProfileForDraft(draft) }));
      await server.closeSubgroup(stream); await flush(512); now += 20_000; player.tick(); await flush(512);
    },
    async disconnect() { a.close({ closeCode: 0, reason: 'peer disconnected' }); await flush(256); },
    async close() { await player.destroy(); await server.close(); await serving; },
  };
}
