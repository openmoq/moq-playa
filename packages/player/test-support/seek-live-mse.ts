import { observeSeekFetches } from './seek-fetch-observer.js';
import { refuseTimelineJoin } from './timeline-join.js';
import { expect, vi, type MockInstance } from 'vitest';
import { decodeFetchLocationFilter, decodeSubscriptionFilter, decodeFillParameters, MessageParam, type ControlMessage, type DataStreamHeader } from '@openmoq/transport';
import { MoqtConnection } from '@openmoq/webtransport';
import { LocmafEncoder, LocmafGroupState, parseLocmafTrackContext, serializeLocmafObject } from '@openmoq/locmaf';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { readFirstSamplePresentationTime } from '../../browser/src/mp4-box.js';
import { buildInit, buildChunk, SYNC_FLAGS, NON_SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MoqtPlayer } from '../src/player.js';
import type { MoqtPlayerConfig } from '../src/config.js';
import type { MediaAppendObserver, MediaSeekResource, MediaSeekSample, MediaSourceLike } from '../src/interfaces.js';


const enc = new TextEncoder(), dec = new TextDecoder();
export const init = buildInit({ trackId: 1, timescale: 1000, handler: 'vide' });
export const locations = [[4000, [3, 0], 0], [6000, [3, 1], 0], [8000, [3, 2], 0]] as const;
export const expectedPayloads = [Uint8Array.of(41, 42, 43, 44), Uint8Array.of(51, 52, 53, 54), Uint8Array.of(61, 62, 63, 64), Uint8Array.of(71, 72, 73, 74)];

export const soundInit = buildInit({ trackId: 2, timescale: 1000, handler: 'soun' });
function objects(initial = init, trackId = 1, first = 4000n) {
  const encoder = new LocmafEncoder({ version: '0.3' }), state = new LocmafGroupState(), context = parseLocmafTrackContext(initial);
  return [0n, 2000n, 4000n, 6000n].map((offset, index) => {
    const bmdt = first + offset;
    const cmaf = buildChunk({ trackId, bmdt, samples: [{ duration: 2000, size: 4, flags: index ? NON_SYNC_FLAGS : SYNC_FLAGS }], mdat: expectedPayloads[index]! });
    const object = encoder.encode(cmaf, state, context, false, BigInt(index));
    if (object.kind !== 'moof' || object.header.full !== (index === 0)) throw new Error('Expected one full LOCMAF header followed by a delta');
    return serializeLocmafObject(object);
  });
}
export const payloads = objects();
export const soundPayloads = objects(soundInit, 2);
/** One audio Group of four 2 s Objects whose first sample is at `first` ms. */
export const soundGroup = (first: bigint) => objects(soundInit, 2, first);
type Index = readonly (readonly [number, readonly [number, number], number])[];
type CatalogDocument = { version: string; tracks: Array<Record<string, unknown> & { name: string }> };
export function mdat(bytes: Uint8Array): Uint8Array {
  for (let offset = 0; offset + 8 <= bytes.length;) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    if (size < 8 || offset + size > bytes.length) throw new Error('Invalid native CMAF boxes');
    if (dec.decode(bytes.subarray(offset + 4, offset + 8)) === 'mdat') return bytes.slice(offset + 8, offset + size);
    offset += size;
  }
  throw new Error('Native media had no mdat');
}

type WireFetch = { id: bigint; namespace: string[]; name: string; start: { group: bigint; object: bigint }; end: { group: bigint; object: bigint }; filter?: readonly bigint[] };
// Real player + SDK/Session + format consumers. Native append and landing are controlled witnesses, not browser decoding.
export async function fixture(draft: 18 | 22, live: boolean, indexed: Index = locations, options: { createPlayer?: (config: MoqtPlayerConfig) => MoqtPlayer; audio?: boolean; audioTimeline?: boolean | Index; catalog?: (document: CatalogDocument) => void; reconnect?: () => MoqtConnection; connectionTimeoutMs?:number; receiptClock?:boolean; startPaused?: boolean; playerConfig?: Partial<MoqtPlayerConfig>; buffers?: { min?: number; target?: number }; rateOutput?: Pick<MediaSourceLike, 'setPlaybackRate' | 'getBufferAheadUs'>} = {}) {
  let now = 100_000;
  const { a, b } = createLoopback();
  const client = new MoqtConnection(draft, { terminatedAliasTtlMs: 50 }), server = new MoqtConnection(draft, { role: 'server' });
  const subscriptions: Array<{ id: bigint; namespace: string[]; name: string; message: ControlMessage }> = [], fetches: WireFetch[] = [], errors: string[] = [];
  const joins: Array<{ id: bigint; message: ControlMessage }> = [], headers: Array<{ id: bigint; header: DataStreamHeader }> = [];
  const wire = vi.spyOn(server.session, 'handleControlMessage');
  const opened = new Map<bigint, bigint>();
  const published = new Map<bigint, { group: bigint; object: bigint }>();
  const streams: bigint[] = [], terminals: Array<{ id: bigint; terminal: string }> = [];
  const observers = new Set<MediaAppendObserver>(), nativeBytes: Uint8Array[] = [];
  const submissions: Array<{ bytes: Uint8Array; token: object; completed: boolean; owner: MediaSeekResource }> = [], resources: MediaSeekResource[] = [];
  const nativeByResource = new Map<MediaSeekResource, Uint8Array[]>();
  const coverage = (owner: MediaSeekResource) => ({ start:4, end:4+(nativeByResource.get(owner)?.length ?? 0)*2 });
  const placements: Array<MockInstance<CmafAssembler['setPresentationPlacement']>> = [];
  const seeked = vi.fn(), ended = vi.fn();
  let resource: MediaSeekResource | null = null, sample: MediaSeekSample | null = null, nativeTime = 90;
  let positionResolve: ((sample: MediaSeekSample) => void) | undefined;
  const source: MediaSourceLike = { ...options.rateOutput, mediaElement: {}, supportsTrackIdentity: true, onFirstFrame: null, onError: null, onStall: null,
    initialize: vi.fn(() => true), appendChunk: vi.fn(), reset: vi.fn(), destroy: vi.fn(), endOfStream: vi.fn(),
    getTimestampOffset: () => 0, setTimestampOffset: vi.fn(), setPlaybackIntent: vi.fn(),
    observeAppends(observer) { observers.add(observer); return () => { observers.delete(observer); }; },
    beginSeek(epoch) {
      resource?.cancel(); sample = null;
      const identity = {};
      const owned: MediaSeekResource = { epoch, resource: identity, get current() { return resource === owned; },
        initialize: vi.fn(() => true), whenAttached: async () => {},
        appendChunk(_role, bytes, _name, _group, token) {
          if (!token) throw new Error('Native append requires an observation token');
          submissions.push({ bytes: bytes.slice(), token, completed: false, owner: owned });
        },
        observeAppends(observer) { observers.add(observer); return () => { observers.delete(observer); }; },
        getTimestampOffset: () => 0, setTimestampOffset: vi.fn(), setPlaybackIntent: vi.fn(),
        position: vi.fn(() => new Promise<MediaSeekSample>(resolve => { positionResolve = resolve; })),
        sample: () => sample && { ...sample, currentTime: nativeTime },
        cancel: vi.fn(() => { if (resource === owned) resource = null; }),
      };
      resource = owned; resources.push(owned); nativeByResource.set(owned,[]); return owned;
    },
  };
  server.onSubscribe = (id, namespace, name) => {
    const message = wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === id);
    if (!message || message.type !== 'SUBSCRIBE') throw new Error('Missing actual decoded SUBSCRIBE');
    subscriptions.push({ id, namespace: namespace.map(field => dec.decode(field)), name: dec.decode(name), message });
  };
  server.setLargestLocationProvider(id => {
    const name = subscriptions.find(sub => sub.id === id)?.name;
    const alias = name === 'catalog' ? 100n : name === 'timeline' ? 300n : name === 'audio-timeline' ? 301n : 200n;
    return published.get(alias) ?? null;
  });
  server.onFetch = (id, message) => {
    if (refuseTimelineJoin(server, id, message, subscriptions) || refuseTimelineJoin(server, id, message, subscriptions, 'audio-timeline')) return;
    const request = message.fetch;
    if (request.fetchType !== 1) { joins.push({ id, message }); return; }
    const raw = message.parameters.get(0x21n)?.[0];
    fetches.push({ id, namespace: request.trackNamespace.map(field => dec.decode(field)), name: dec.decode(request.trackName),
      start: request.startLocation, end: request.endLocation,
      ...(raw instanceof Uint8Array ? { filter: decodeFetchLocationFilter(raw) } : {}) });
  };
  server.onError = error => { errors.push(`peer: ${error.message}`); };
  const connected = server.connect(b); void connected.catch(error => { errors.push(String(error)); });
  let connections = 0;
  const player = (options.createPlayer ?? (config => new MoqtPlayer(config)))({ ...options.playerConfig, url: 'https://seek-live.invalid/moq', namespace: ['live', 'show'], draftVersion: draft,
    ...(options.receiptClock ? { clock: { now: () => now } } : {}),
    connectionTimeoutMs: options.connectionTimeoutMs ?? 10_000, disableAudio: !options.audio, catalogBootstrap: 'subscribe', locmafDecoding: 'mse', logLevel: 'none',
    createConnection: () => connections++ && options.reconnect ? options.reconnect() : client, createTransport: async () => a, createMediaSource: () => source,
    createCmafAssembler: callbacks => {
      const assembler = new CmafAssembler(callbacks); placements.push(vi.spyOn(assembler, 'setPresentationPlacement')); return assembler;
    },
  });
  player.on('error', event => { errors.push(event.error.message); }); player.on('seeked', seeked); player.on('track_ended', ended);
  async function send(alias: bigint, bytes: Uint8Array, group = 0n) {
    const stream = await server.openSubgroup(alias, group, 0n, { publisherPriority: 128 }); streams.push(stream);
    await server.sendObject(stream, 0n, bytes); published.set(alias, { group, object: 0n }); await flush(256);
    return stream;
  }
  try {
    await player.load(); await connected; await flush(256);
    observeSeekFetches(client, { onClosed(terminal, { streamId }) {
      if (streamId !== null) terminals.push({ id: streamId, terminal });
    } });
    const onDataStream = client.onDataStream;
    client.onDataStream = (id, header) => {
      headers.push({ id, header });
      if (header.type === 'fetch') opened.set(header.header.requestId, id);
      onDataStream?.(id, header);
    };
    const onStreamClosed = client.onStreamClosed;
    client.onStreamClosed = (id, error, terminal) => { terminals.push({ id, terminal }); onStreamClosed?.(id, error, terminal); };
    await server.acceptSubscribe(subscriptions.find(sub => sub.name === 'catalog')!.id, 100n);
    const document = { version: '1', initDataList: [{ id: 'video-init', type: 'inline', data: Buffer.from(init).toString('base64') },
      ...(options.audio ? [{ id: 'audio-init', type: 'inline', data: Buffer.from(soundInit).toString('base64') }] : [])], tracks: [
      { name: 'video', packaging: 'locmaf', locmafVersion: '0.3', role: 'video', isLive: live, buffers: options.buffers, codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000, initRef: 'video-init' },
      ...(options.audio ? [{ name: 'audio', packaging: 'locmaf', locmafVersion: '0.3', role: 'audio', isLive: live,
        codec: 'mp4a.40.2', samplerate: 48000, channelConfig: '2', initRef: 'audio-init' }] : []),
      { name: 'timeline', packaging: 'mediatimeline', isLive: live, mimeType: 'application/json', depends: options.audio && !options.audioTimeline ? ['video', 'audio'] : ['video'] },
      // Audio's own index on a second timeline track, with the same entries unless its own are given.
      ...(options.audioTimeline ? [{ name: 'audio-timeline', packaging: 'mediatimeline', isLive: live, mimeType: 'application/json', depends: ['audio'] }] : []),
    ] };
    options.catalog?.(document);
    const catalogStream = await send(100n, enc.encode(JSON.stringify(document)));
    expect(subscriptions.find(sub => sub.name === 'video'), JSON.stringify({ subscriptions, errors }, (_key, value) => typeof value === 'bigint' ? value.toString() : value)).toBeDefined();
    await server.acceptSubscribe(subscriptions.find(sub => sub.name === 'video')!.id, 200n);
    await server.acceptSubscribe(subscriptions.find(sub => sub.name === 'timeline')!.id, 300n);
    if (options.audio) await server.acceptSubscribe(subscriptions.find(sub => sub.name === 'audio')!.id, 203n);
    await send(300n, enc.encode(JSON.stringify(live ? indexed : locations.slice(0, 2))));
    if (options.audioTimeline) {
      await server.acceptSubscribe(subscriptions.find(sub => sub.name === 'audio-timeline')!.id, 301n);
      await send(301n, enc.encode(JSON.stringify(options.audioTimeline !== true ? options.audioTimeline : live ? indexed : locations.slice(0, 2))));
    }
    expect(source.initialize).toHaveBeenCalledOnce(); player.play(); if (options.startPaused !== false) player.pause();
    async function accept(index: number, endObject: bigint, endOfTrack: 0 | 1) {
      const request = fetches[index]; if (!request) throw new Error(`FETCH ${index + 1} was not issued`);
      await server.acceptFetch(request.id, { endOfTrack, endLocation: { group: 3n, object: draft === 22 ? endObject - 1n : endObject } });
    }
    async function begin(index: number) {
      const request = fetches[index]; if (!request) throw new Error(`FETCH ${index + 1} was not issued`);
      const stream = await server.openFetchStream(request.id); await flush(128); return stream;
    }
    async function close(stream: bigint) {
      await server.closeFetchStream(stream);
    }
    return { player, client, server, a, b, draft, subscriptions, joins, headers, wire, opened, fetches, errors, submissions, nativeBytes, resources, placements, seeked, ended, source, terminals, nativeByResource,
      accept, begin, close, catalogStream, document, setNow: (value: number) => { now = value; },
      async updateIndex(next: Index, group = 1n, alias = 300n) { await send(alias, enc.encode(JSON.stringify(next)), group); },
      advance(time: number) { nativeTime = time; },
      publishHead(head: {group:bigint;object:bigint}) { published.set(200n,head); },
      async liveObject(index: number, close = true) {
        const stream = await server.openSubgroup(201n,3n,BigInt(index),{publisherPriority:128}); streams.push(stream);
        await server.sendObject(stream,BigInt(index),payloads[index]!); published.set(200n,{group:3n,object:BigInt(index)}); if(close) await server.closeSubgroup(stream);
        await flush(512); return stream;
      },
      async open(index: number, endObject: bigint, endOfTrack: 0 | 1) {
        await accept(index, endObject, endOfTrack); return begin(index);
      },
      async object(stream: bigint, index: number) {
        await server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128, payload: payloads[index]! });
        await flush(256);
      },
      complete(index: number) {
        const pending = submissions[index]; if (!pending || pending.completed) throw new Error('Expected one pending native append');
        pending.completed = true; nativeBytes.push(pending.bytes); nativeByResource.get(pending.owner)!.push(pending.bytes);
        if (sample && resource === pending.owner && sample.resource === pending.owner.resource) sample = { ...sample, buffered: coverage(pending.owner) };
        for (const observer of [...observers]) observer({ token: pending.token, state: 'appended', reason: null });
      },
      land(time = 5.125) {
        if (!resource || !positionResolve) throw new Error('Native positioning has not started');
        nativeTime = time; sample = { epoch: resource.epoch, resource: resource.resource, currentTime: nativeTime,
          buffered: coverage(resource) };
        positionResolve(sample);
      },
      async destroy() { for (const stream of streams) await server.closeSubgroup(stream); await player.destroy(); await server.close(); },
    };
  } catch (error) { await player.destroy(); await server.close(); throw error; }
}


export async function landHistory(f: Awaited<ReturnType<typeof fixture>>) {
  await f.player.seek(5000); await flush(512);
  expect(f.fetches).toHaveLength(1);
  expect(f.fetches[0]).toMatchObject({ namespace:['live','show'], name:'video', start:{group:3n,object:0n}, end:{group:3n,object:2n} });
  const stream = await f.open(0, 2n, 0);
  await f.object(stream, 0); await f.object(stream, 1); await f.close(stream); await flush(256);
  expect(f.submissions).toHaveLength(1); expect(f.seeked).not.toHaveBeenCalled();
  f.complete(0); await flush(512);
  expect(f.submissions).toHaveLength(2); f.complete(1); await flush(512);
  f.land(); await flush(1024);
  expect(f.nativeBytes.map(mdat)).toEqual(expectedPayloads.slice(0,2));
  expect(f.nativeBytes.map(readFirstSamplePresentationTime)).toEqual([4000n,6000n]);
  expect(f.resources).toHaveLength(1); expect(f.resources[0]!.initialize).toHaveBeenCalledOnce();
  expect(f.resources[0]!.position).toHaveBeenCalledExactlyOnceWith(5);
  expect(f.player.playbackPositionMs).toBe(5125); expect(f.seeked).toHaveBeenCalledOnce();
  expect(f.ended).not.toHaveBeenCalled(); expect(f.errors).toEqual([]);
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Lands a seek at 5125 ms on video and audio, each fetched from Group 3 of its own index. */
export async function landAudioVideoHistory(f: Fixture) {
  await f.player.seek(5000); await flush(512);
  expect(f.fetches.map(request => request.name)).toEqual(['video', 'audio']);
  for (const [index, objects] of [payloads, soundPayloads].entries()) {
    const stream = await f.open(index, 2n, 0);
    for (const [objectId, payload] of objects.slice(0, 2).entries()) {
      await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(objectId), publisherPriority: 128, payload });
    }
    await f.close(stream); await flush(256);
  }
  for (let index = 0; index < f.submissions.length; index++) { if (!f.submissions[index]!.completed) f.complete(index); await flush(512); }
  f.land(); await flush(1024);
  expect(f.player.playbackPositionMs).toBe(5125); expect(f.seeked).toHaveBeenCalledOnce(); expect(f.errors).toEqual([]);
}

/** The WebCodecs factories the Playa facade supplies; each returns a fake. */
function frameFactories(): Partial<MoqtPlayerConfig> {
  return {
    createVideoDecoder: vi.fn(() => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0, onFrame: null, onError: null })),
    createAudioDecoder: vi.fn(() => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0, onData: null, onError: null })),
    createRenderer: vi.fn(() => ({ enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn(), onFirstFrame: null, onFrameRendered: null, onStall: null })),
    createAudioOutput: vi.fn(() => ({ schedule: vi.fn(), flush: vi.fn(), currentPlayoutTimeUs: 0, destroy: vi.fn() })),
  };
}

/** MSE-only sessions by selected roles. All but the first get the frame factories, which they must not use. */
export const mseShapes = {
  'video without frame factories': () => ({}),
  'video': () => ({ playerConfig: frameFactories() }),
  'video with audio listed and disabled': () => ({ playerConfig: frameFactories(), catalog: (document: CatalogDocument) => {
    document.tracks.push({ name: 'audio', packaging: 'locmaf', locmafVersion: '0.3', role: 'audio', isLive: document.tracks[0]!.isLive,
      codec: 'mp4a.40.2', samplerate: 48000, channelConfig: '2', initData: Buffer.from(soundInit).toString('base64') });
  } }),
  'video and audio': () => ({ audio: true, audioTimeline: true, playerConfig: frameFactories() }),
} satisfies Record<string, () => NonNullable<Parameters<typeof fixture>[3]>>;
export const mseShapeNames = Object.keys(mseShapes) as Array<keyof typeof mseShapes>;

export async function freshLiveSubscription(f: Fixture) {
  const media=f.subscriptions.filter(sub=>sub.name==='video');
  expect(media, 'after finite history FIN, native append and landing, public seek must probe live with a fresh SUBSCRIBE').toHaveLength(2);
  const sub=media[1]!; expect(sub.id).not.toBe(media[0]!.id);
  expect(sub.namespace).toEqual(['live','show']); expect(sub.name).toBe('video');
  if(sub.message.type!=='SUBSCRIBE') throw new Error('Missing actual SUBSCRIBE');
  const filter=sub.message.parameters.get(MessageParam.SUBSCRIPTION_FILTER)?.[0];
  if(!(filter instanceof Uint8Array)) throw new Error('Missing encoded live subscription filter');
  expect(decodeSubscriptionFilter(filter,f.draft)).toEqual({type:'LargestObject'});
  expect(sub.message.parameters.get(MessageParam.GROUP_ORDER)).toEqual([1n]);
  expect(sub.message.parameters.has(0x23n)).toBe(f.draft===22);
  expect(f.fetches).toHaveLength(1); return sub;
}
export async function acknowledgeLive(f: Fixture, sub: Awaited<ReturnType<typeof freshLiveSubscription>>, hold=false,
    head={group:3n,object:2n}) {
  const response=f.a.bidiOut.at(-1)!.in;
  if(hold) response.faults.hold=true;
  f.publishHead(head);
  await f.server.acceptSubscribe(sub.id,201n,{parameters:new Map([[MessageParam.LARGEST_OBJECT,[head]]])});
  await flush(512); return response;
}
export async function retainedHandoff(f: Fixture, early: boolean, beforeNativePrefixComplete?: () => Promise<void>) {
  await landHistory(f); const sub=await freshLiveSubscription(f);
  f.player.play(); await flush(256);
  const response=await acknowledgeLive(f,sub,early);
  let prefix: bigint;
  if(f.draft===22) {
    expect(f.joins).toEqual([]);
    const raw=sub.message.type==='SUBSCRIBE'?sub.message.parameters.get(0x23n)?.[0]:undefined;
    if(!(raw instanceof Uint8Array)) throw new Error('Missing actual FILL_PARAMETERS');
    expect(decodeFillParameters(raw)).toMatchObject({filter:{type:'AbsoluteStart',startGroup:3n,startObject:2n},groupOrder:'ascending'});
    prefix=await f.server.openFillStream(sub.id);
    if(early) {
      await f.liveObject(3); await f.object(prefix,2); await f.close(prefix); await flush(512);
      expect(f.submissions).toHaveLength(2); response.releaseHeld(); await flush(1024);
    } else {
      await f.object(prefix,2); await f.close(prefix); await f.liveObject(3);
    }
    expect(f.headers.some(({header})=>header.type==='fetch'&&header.fill&&header.header.requestId===sub.id)).toBe(true);
  } else {
    if(early) {
      await f.liveObject(3); expect(f.submissions).toHaveLength(2);
      response.releaseHeld(); await flush(1024);
    }
    expect(f.joins).toHaveLength(1);
    const join=f.joins[0]!; expect(join.message.type).toBe('FETCH');
    if(join.message.type!=='FETCH') throw new Error('Missing actual Joining FETCH');
    expect(join.message.fetch).toEqual({fetchType:3,joiningRequestId:sub.id,joiningStart:3n});
    const range=f.server.resolveJoiningFetch(join.id);
    expect(range.startLocation).toEqual({group:3n,object:0n}); expect(range.endLocation).toEqual({group:3n,object:3n});
    if(!early) await f.server.acceptFetch(join.id,{endLocation:range.endLocation});
    prefix=await f.server.openFetchStream(join.id);
    // Immutable replay0/1 is real JOIN input. It must not advance/reset the retained decoder.
    await f.object(prefix,0); await f.object(prefix,1); await f.object(prefix,2); await f.close(prefix);
    if(early) await f.server.acceptFetch(join.id,{endLocation:range.endLocation});
    else await f.liveObject(3);
    await flush(1024);
  }
  expect(f.submissions).toHaveLength(3); expect(f.nativeBytes).toHaveLength(2);
  await beforeNativePrefixComplete?.();
  f.complete(2); await flush(1024);
  expect(f.terminals.some(item=>item.id===prefix&&item.terminal==='fin')).toBe(true);
  // Native output submits the next chunk, then its completion holds forward input credit.
  expect(f.submissions).toHaveLength(4); expect(f.nativeBytes).toHaveLength(3);
  expect(f.errors).toEqual([]); expect(f.ended).not.toHaveBeenCalled(); return sub;
}
export function exactRetainedOutput(f: Fixture) {
  expect(f.nativeBytes.map(mdat)).toEqual(expectedPayloads);
  expect(f.nativeBytes.map(readFirstSamplePresentationTime)).toEqual([4000n,6000n,8000n,10000n]);
  expect(f.resources).toHaveLength(1); expect(f.resources[0]!.initialize).toHaveBeenCalledOnce();
  expect(f.resources[0]!.position).toHaveBeenCalledExactlyOnceWith(5);
  expect(f.resources[0]!.cancel).not.toHaveBeenCalled();
  expect(f.placements.flatMap(spy=>spy.mock.calls)).toEqual([['video',{sourceTimeUs:4_000_000n,rebasedTimeUs:{numerator:4_000_000n,denominator:1n}}]]);
  expect(f.source.reset).not.toHaveBeenCalled(); expect(f.seeked).toHaveBeenCalledOnce(); expect(f.errors).toEqual([]);
}
