/** Real player and loopback sessions. Two independently decodable half-second samples per
 * Group. Decoding, PCM scheduling and native buffers are models. */
import { vi } from 'vitest';
import { resolveFillWindow, decodeFillParameters, encodeFetchHeader, encodeFetchObject, FetchFlags, FetchSubgroupMode,
  locationEncodingLength, MessageParam, varint, writeLocation, type Fetch, type Parameters as Params } from '@openmoq/transport';
import { MoqtConnection } from '@openmoq/webtransport';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { readFirstSamplePresentationTime } from '../../browser/src/mp4-box.js';
import { buildChunk, buildInit, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { Player } from '../../playa/src/player.js';
import type { MoqtPlayer } from '../src/player.js';
import type { MoqtPlayerConfig } from '../src/config.js';
import type { AudioDecoderLike, AudioOutputLike, AudioScheduleObserver, MediaAppendObserver,
  MediaSeekResource, MediaSourceLike, VideoDecoderLike } from '../src/interfaces.js';

export type Draft = 16 | 18 | 22;
export type Shape = 'video' | 'audio' | 'both';
export type Format = 'loc' | 'cmaf';
const step = 500;
const now = () => Math.round(performance.now() * 1000);
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (value: Uint8Array) => new TextDecoder().decode(value);
const isAudio = (name: string) => name.startsWith('audio');
const media = (name: string) => name !== 'catalog' && !name.startsWith('timeline');

function outputs(video: boolean, audio: boolean, element: HTMLVideoElement, measureSkew: boolean) {
  const samples: string[] = [], rates: number[] = [];
  const audioSinks = new Set<AudioOutputLike>();
  const renderers = new Set<CanvasRenderer>();
  const decoder = { supportsOutputTiming: true as const, configure() {}, reset() {}, async flush() {}, destroy() {}, queueDepth: 0, onError: null };
  function createVideoDecoder(): VideoDecoderLike {
    return { ...decoder, onFrame: null, decode(chunk, time, input, timing) {
      this.onFrame?.({ timestamp: chunk.timestamp, close() {} }, time, chunk.sourceTimestamp, input, timing);
    } };
  }
  function createRenderer() {
    const canvas = { getContext: () => ({ canvas: { width: 640, height: 360 },
      drawImage(frame: { timestamp: number }) { samples.push('draw ' + frame.timestamp); } }) };
    const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement, { clock: { now } });
    renderers.add(renderer);
    const retire = renderer.destroy.bind(renderer);
    renderer.destroy = () => { renderers.delete(renderer); retire(); };
    return renderer;
  }
  function createAudioDecoder(): AudioDecoderLike {
    return { ...decoder, onData: null, decode(chunk, time, input, context) {
      this.onData?.({ timestamp: chunk.timestamp, numberOfFrames: step * 48, sampleRate: 48000,
        numberOfChannels: 2, close() {} }, time, input, context ? { context, sourceOffsetUs: 0 } : undefined);
    } };
  }
  function createAudioOutput(): AudioOutputLike {
    const listeners = new Set<AudioScheduleObserver>();
    let speed = 1, playhead: number | null = null;
    const queue: { at: number; epoch: object; sourceTimestampUs: bigint }[] = [];
    const sink: AudioOutputLike = { supportsOutputTiming: true, get currentPlayoutTimeUs() { return now(); },
      ...(measureSkew ? { playheadCaptureUs: () => playhead } : {}),
      observeSchedules(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
      schedule(data, at, token, timing) {
        // Model immediate playout for skew observations.
        playhead = (data as { timestamp: number }).timestamp;
        samples.push('pcm ' + playhead);
        if (timing) queue.push({ at: now() + (at - now()) / speed, epoch: timing.context.epoch, sourceTimestampUs: timing.context.sourceTimestampUs });
        if (token) for (const fn of listeners) fn({ state: 'scheduled', token, reason: null });
      },
      sampleSourcePosition(epoch) {
        let head;
        for (const item of queue) if (item.epoch === epoch && item.at <= now()) head = item;
        if (!head) return null;
        const sourceOffsetUs = Math.round((now() - head.at) * speed);
        return sourceOffsetUs < step * 1000 ? { ...head, sourceOffsetUs } : null;
      },
      setPlaybackRate(rate) {
        for (const item of queue) item.at = now() + (item.at - now()) * speed / rate;
        speed = rate;
        rates.push(rate);
      },
      flush() { queue.length = 0; },
      destroy() { queue.length = 0; audioSinks.delete(this); },
    };
    audioSinks.add(sink);
    return sink;
  }
  const observers = new Set<MediaAppendObserver>();
  let owner: MediaSeekResource | undefined, playing = false, first = true, rate = 1;
  const buffered = { video: new Set<number>(), audio: new Set<number>() };
  function range(time: number) {
    const has = (t: number) => (!video || buffered.video.has(t)) && (!audio || buffered.audio.has(t));
    let start = Math.floor(time * 2) / 2, end = start;
    while (has(end)) end += step / 1000;
    while (has(start - step / 1000)) start -= step / 1000;
    return { start, end };
  }
  function reset() {
    buffered.video.clear(); buffered.audio.clear(); first = true;
  }
  let resume = false;
  const offsets = { audio: 0, video: 0 };
  const held = new Map<string, (() => void)[]>();
  const common: Pick<MediaSourceLike, 'initialize' | 'appendChunk'> & Required<Pick<MediaSourceLike, 'getTimestampOffset' | 'setTimestampOffset' | 'setPlaybackIntent' | 'observeAppends'>> = {
    initialize: () => true, getTimestampOffset: role => offsets[role], setTimestampOffset(role, offset) { offsets[role] = offset; },
    setPlaybackIntent(intent: boolean) { playing = intent; },
    observeAppends(fn: MediaAppendObserver) { observers.add(fn); return () => { observers.delete(fn); }; },
    appendChunk(role, bytes, name, _group, token) {
      const queue = held.get(role);
      if (queue) {
        queue.push(() => common.appendChunk(role, bytes, name, _group, token));
        return;
      }
      const pts = Number(readFirstSamplePresentationTime(bytes)) + 1000 * offsets[role];
      samples.push(name + ' ' + bytes.at(-4));
      buffered[role].add(pts / 1000);
      if (resume && range(pts / 1000).end > pts / 1000) {
        element.currentTime = pts / 1000;
        resume = false;
      }
      if (first && range(pts / 1000).end > pts / 1000) {
        first = false;
        if (!owner) element.currentTime = pts / 1000;
        source.onFirstFrame?.();
      }
      if (token) void Promise.resolve().then(() => {
        for (const fn of observers) fn({ token, state: 'appended', reason: null });
      });
    },
  } satisfies Partial<MediaSourceLike>;
  const source: MediaSourceLike = { ...common, mediaElement: element, supportsTrackIdentity: true,
    onFirstFrame: null, onStall: null, onError: null, endOfStream() {}, reset, destroy: reset,
    setLiveResumePending(pending) { resume = pending; samples.push('resume ' + pending); },
    holdQueuedAppends(roles) {
      let current = true;
      for (const role of roles) {
        if (held.has(role)) throw new Error('Already held');
        held.set(role, []);
      }
      function release(commit: boolean) {
        if (!current) return;
        current = false;
        for (const role of roles) {
          const queue = held.get(role)!;
          held.delete(role);
          if (commit) for (const append of queue) append();
        }
      }
      return { get current() { return current; }, resume() { release(true); }, discard() { release(false); } };
    },
    getBufferAheadUs: () => Math.max(0, range(element.currentTime).end - element.currentTime) * 1e6,
    setPlaybackRate(value) { rate = value; element.playbackRate = value; rates.push(rate); },
    seekToLiveEdge() {
      const target = Math.max(...buffered[video ? 'video' : 'audio']) - 1.5;
      if (target <= element.currentTime || range(target).end <= target) return false;
      element.currentTime = target; return true;
    },
    beginSeek(epoch) {
      reset();
      let landed = false;
      const resource = {};
      function sample() {
        return { epoch, resource, currentTime: element.currentTime, buffered: range(element.currentTime), paused: !playing, playbackRate: rate };
      }
      const view: MediaSeekResource = { ...common, epoch, resource, get current() { return owner === view; },
        whenAttached: async () => {}, cancel() { if (owner === view) owner = undefined; },
        async position(t) {
          if (range(t).end <= t) throw new Error('No shared coverage at ' + t);
          element.currentTime = t; landed = true; return sample();
        }, sample: () => landed && view.current ? sample() : null };
      return owner = view;
    },
  };
  const factories: Partial<MoqtPlayerConfig> = { createVideoDecoder, createRenderer, createAudioDecoder, createAudioOutput,
    createFrameOutput: ({ scope, video, audio }) => ({ ...(scope ? { scope } : {}),
      ...(video ? { renderer: createRenderer(), videoDecoder: createVideoDecoder() } : {}),
      ...(audio ? { audioDecoder: createAudioDecoder(), audioOutput: createAudioOutput() } : {}) }),
    createMediaSource: () => source, createCmafAssembler: callbacks => new CmafAssembler(callbacks) };
  // The player exposes rate on the adapter interfaces only.
  function setPlaybackRate(value: number) {
    if (renderers.size === 0 && audioSinks.size === 0) source.setPlaybackRate!(value);
    for (const renderer of renderers) renderer.setPlaybackRate(value);
    for (const sink of audioSinks) sink.setPlaybackRate!(value);
  }
  return { factories, samples, rates, source, renderers, audioSinks, setPlaybackRate, advance(ms: number) {
    if (playing && !first) element.currentTime = Math.min(range(element.currentTime).end, element.currentTime + ms * rate / 1000);
    for (const renderer of renderers) renderer.renderTick(now());
  } };
}

export function stream(draft: Draft, format: Format, shape: Shape, initial = 'video') {
  const video = shape !== 'audio', audio = shape !== 'video';
  const cmaf = format === 'cmaf';
  function track(name: string, renderGroup = 1, altGroup = 1) {
    const sound = isAudio(name);
    return { name, role: sound ? 'audio' : 'video', renderGroup, altGroup, packaging: format, isLive: true,
      ...(sound ? { codec: cmaf ? 'mp4a.40.2' : 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000 }
        : { codec: 'avc1.640028', width: 640, height: 360, bitrate: name === 'low' ? 100000 : 500000 }),
      ...(cmaf ? { initData: Buffer.from(buildInit({ trackId: sound ? 2 : 1, timescale: 1000, handler: sound ? 'soun' : 'vide' })).toString('base64') } : {}) };
  }
  const tracks = [...(video ? [track('video'), track('low'), track('view', 1, 3), track('program', 2, 4)] : []),
    ...(audio ? [track('audio', 1, 2), track('audio2', 1, 2), track('audio3', 2, 5)] : [])];
  const catalog = { version: '1', tracks: [...tracks, { name: 'timeline', packaging: 'mediatimeline',
    mimeType: 'application/json', isLive: true, depends: tracks.map(t => t.name) }] };
  let head = 21, ample = false;
  const groupOf = (i: number) => BigInt(Math.floor(i / 2));
  function object(name: string, group: number) {
    if (name === 'catalog') return { payload: json(catalog) };
    if (name.startsWith('timeline')) return { payload: json(Array.from({ length: group - 1 }, (_, i) => [(i+2)*step, [Math.floor((i+2)/2), i%2], 0])) };
    const timestamp = BigInt(group * step), sound = isAudio(name);
    const size = ample && !sound ? 64000 : 4;
    if (cmaf) {
      const mdat = new Uint8Array(size);
      mdat[size - 4] = group;
      return { payload: buildChunk({ trackId: sound ? 2 : 1, bmdt: timestamp,
        samples: [{ duration: step, size, flags: SYNC_FLAGS }], mdat }) };
    }
    const extensions = encodeLocHeaders({ timestamp, timescale: 1000n, ...(sound ? {} : { videoFrameMarking: {
      independent: true, startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } }) },
      { locVersion: 4, wireProfile: locWireProfileForDraft(draft) });
    const payload = new Uint8Array(size + 2);
    new DataView(payload.buffer).setUint32(0, size - 2);
    payload.set([0x65, 0x88], 4);
    return { payload: sound ? Uint8Array.of(0xf8, 0xff, 0xfe) : payload, extensions };
  }
  function viewer({ pinned = true, measureSkew = false, ...priorities }:
    Pick<MoqtPlayerConfig, 'subscriberPriority' | 'audioSubscriberPriority'> & {
      pinned?: boolean; measureSkew?: boolean;
    } = {}) {
    const element = { currentTime: 0, playbackRate: 1 } as HTMLVideoElement;
    const output = outputs(video, audio, element, measureSkew);
    const errors: string[] = [], wire: unknown[][] = [], events: { type: string }[] = [];
    function peer() {
      const { a, b } = createLoopback();
      const client = new MoqtConnection(draft), server = new MoqtConnection(draft, { role: 'server' });
      const messages = vi.spyOn(server.session, 'handleControlMessage');
      const subs = new Map<bigint, { name: string; alias: bigint; params: Params }>();
      const pending: (() => Promise<void>)[] = [];
      const active = () => [...subs].filter(([id]) =>
        server.session.getIncomingSubscription(id) && client.session.state !== 'closed');
      server.onError = err => errors.push('server ' + err.message);
      const location = () => ({ group: groupOf(head), object: BigInt(head % 2) });
      server.setLargestLocationProvider(id => media(subs.get(id)!.name) ? location() : { group: BigInt(head), object: 0n });
      async function send(alias: bigint, name: string) {
        const { payload, extensions } = object(name, head);
        const index = media(name) ? BigInt(head % 2) : 0n;
        const id = await server.openSubgroup(alias, media(name) ? groupOf(head) : BigInt(head), index, { ...(draft === 16 ? {} : { firstObject: true }), hasExtensions: !!extensions, endOfGroup: !media(name) || index === 1n, publisherPriority: 128 });
        await server.sendObject(id, index, payload, extensions);
        await server.closeSubgroup(id);
      }
      async function history(id: bigint, name: string, start: number, end: number, fill: boolean) {
        if (!fill) {
          if (!server.session.getIncomingFetch(id)) return;
          if (start < head - 64) return server.rejectFetch(id, 0x11n, 'history unavailable');
          await server.acceptFetch(id, { endOfTrack: 0, endLocation: { group: groupOf(end), object: BigInt(end % 2 + (draft === 22 ? 0 : 1)) } });
        }
        // The serving helper only supports modern streams.
        const writer = draft === 16 ? (await b.createUnidirectionalStream()).getWriter() : undefined;
        if (writer) await writer.write(encodeFetchHeader({ requestId: varint(id) }));
        const stream = writer ? 0n : fill ? await server.openFillStream(id) : await server.openFetchStream(id);
        for (let group = start; group <= end; ++group) {
          const { payload, extensions } = object(name, group);
          const data = { groupId: groupOf(group), subgroupId: BigInt(group % 2), objectId: BigInt(group % 2), publisherPriority: 128, payload };
          if (writer) await writer.write(encodeFetchObject({ ...data, extensions, isDatagram: false,
            flags: varint(FetchFlags.GROUP_ID | FetchFlags.OBJECT_ID | FetchFlags.PRIORITY
              | (extensions ? FetchFlags.EXTENSIONS : 0) | FetchSubgroupMode.EXPLICIT) }));
          else await server.sendFetchObject(stream, { ...data, ...(extensions ? { extensions } : {}) });
        }
        if (writer) { await writer.close(); writer.releaseLock(); }
        else await server.closeFetchStream(stream);
      }
      server.onSubscribe = (id, ns, bytes, params) => {
        const name = decode(bytes), alias = 100n + id;
        subs.set(id, { name, alias, params });
        wire.push(['subscribe', ns.map(decode), name, params]);
        pending.push(async () => {
          if (!server.session.getIncomingSubscription(id)) return;
          const largest = location(), encoded = new Uint8Array(locationEncodingLength(largest));
          writeLocation(largest, encoded, 0);
          const raw = params.get(0x23n)?.[0];
          await server.acceptSubscribe(id, alias, media(name) ? {
            parameters: new Map([[MessageParam.LARGEST_OBJECT, [draft === 16 ? encoded : largest]]]) as Params } : {});
          if (!media(name)) await send(alias, name);
          else if (raw instanceof Uint8Array) {
            const filter = decodeFillParameters(raw).filter;
            const window = resolveFillWindow(filter, largest);
            if (!window) return;
            const start = Number(window.start.group) * 2 + Number(window.start.object);
            await history(id, name, start, head, true);
          }
        });
      };
      server.onSubscribeClosed = id => { wire.push(['closed', subs.get(id)?.name]); };
      server.onFetch = (id, message: Fetch) => {
        const f = message.fetch;
        const name = f.fetchType === 1 ? decode(f.trackName) : subs.get(f.joiningRequestId)!.name;
        const start = f.fetchType === 1 ? Number(f.startLocation.group)*2 + Number(f.startLocation.object) : f.fetchType === 3 ? Number(f.joiningStart)*2 : head - head % 2;
        const end = f.fetchType === 1 ? Math.min(head, Number(f.endLocation.group)*2 + Number(f.endLocation.object || 2n) - 1) : head;
        wire.push(['fetch', name, { ...f, joiningRequestId: undefined }, message.parameters]);
        pending.push(() => media(name) ? history(id, name, start, end, false) : server.rejectFetch(id, 0x11n, 'live metadata'));
      };
      let cursor = 0;
      function updates() {
        for (const [msg] of messages.mock.calls.slice(cursor)) {
          if (msg.type === 'REQUEST_UPDATE') wire.push(['update', subs.get(msg.existingRequestId ?? msg.requestId)?.name, msg.parameters]);
          else if (msg.type !== 'SUBSCRIBE' && msg.type !== 'FETCH') wire.push([msg.type, msg]);
        }
        cursor = messages.mock.calls.length;
      }
      return { a, client, server, active, pending, updates, send,
        start() {
          void server.connect(b, draft === 16 ? { maxRequestId: varint(1000n) } : {}).catch(err => errors.push(String(err)));
          return a;
        } };
    }
    const peers: ReturnType<typeof peer>[] = [];
    const config: MoqtPlayerConfig = { ...output.factories, ...priorities, url: 'https://old.example/moq', namespace: 'live',
      draftVersion: draft, catalogBootstrap: 'subscribe', disableVideo: !video, disableAudio: !audio,
      clock: { now }, maxCatchUpRate: 1.05, targetLatencyMs: 500, cmafBootstrapTimeoutMs: 0,
      autoQuality: false, logLevel: 'none',
      ...(pinned ? { selection: { renderGroup: 1, ...(video ? { videoTrack: { name: initial } } : {}),
        ...(audio ? { audioTrack: { name: 'audio' } } : {}) } } : {}),
      createConnection() { const p = peer(); peers.push(p); return p.client; },
      createTransport: async () => peers.at(-1)!.start() };
    const facade = new Player(null, { url: config.url, namespace: 'live', autoQuality: false, audioActivation: 'gesture',
      canvas: {} as HTMLCanvasElement, video: element, moqtPlayerConfig: config });
    // Source and package declarations name the same public class separately.
    const player = facade.diagnosticSource as unknown as MoqtPlayer;
    player.on('error', ({ error }) => errors.push(error.severity + ' ' + error.code + ' ' + error.message));
    const names = [
      'selection_changed', 'session_connecting', 'session_established', 'session_goaway', 'request_goaway',
      'session_migrated', 'session_closed', 'session_error', 'catalog_raw', 'catalog_received',
      'catalog_updated', 'track_subscribed', 'track_unsubscribed', 'track_subscribe_failed', 'decoder_command',
      'media_object', 'gap_detected', 'skip_forward', 'sync_drift', 'sync_skew',
      'keyframe_waiting', 'track_ended', 'partial_group_abandoned', 'recovery_action', 'first_frame',
      'stall', 'stall_recovered', 'gap_jump', 'quality_switching', 'quality_switched',
      'quality_switch_failed', 'catch_up_changed', 'namespace_discovered', 'namespace_done', 'namespace_announced',
      'namespace_announcement_done', 'timeline_loaded', 'timeline_updated', 'duration_changed', 'sap_event',
      'event_timeline', 'locmaf_event', 'seeking', 'seeked', 'state_changed',
    ] as const;
    for (const name of names) player.on(name, e => { events.push(e); });
    facade.on('volumechange', e => { events.push({ type: 'volumechange', ...e }); });
    async function drain() {
      for (let pass = 0; pass < 50; pass++) {
        await flush(128);
        for (const p of peers) p.updates();
        const task = peers.flatMap(p => p.pending.splice(0, 1));
        if (!task.length) return;
        for (const run of task) await run();
      }
      throw new Error('Peer request loop');
    }
    async function publish() {
      for (const p of peers) for (const [id, sub] of p.active()) {
        if (sub.name.startsWith('timeline') && head % 2 === 0) continue;
        if (sub.name !== 'catalog' && p.server.session.getIncomingSubscription(id)?.forwardState === 1) await p.send(sub.alias, sub.name);
      }
      await drain();
    }
    return { player, facade, migrate: () => player.migrate(config.createConnection!()), element, peers, output, errors, events, wire, publish, drain,
      held: () => peers.flatMap(p => p.active().map(([id, s]) => {
        const sub = p.server.session.getIncomingSubscription(id)!;
        return { name: s.name, priority: Number(sub.currentPriority ?? s.params.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0] ?? 128),
          forward: sub.forwardState, parameters: s.params };
      })).sort((a,b) => a.name.localeCompare(b.name)),
      async join() { await player.load(); await drain(); void player.mediaTimelineReference; void player.audioTimelineReference; facade.play(); await drain(); },
      async seek(back: number) { await player.seek(player.duration! - back); await drain(); },
      async close() { await facade.destroy(); for (const p of peers) await p.server.close(); await flush(64); } };
  }
  async function advance(viewers: ReturnType<typeof viewer>[], count: number, ms = step, send: boolean | 'stall' = true) {
    for (let i = 0; i < count; ++i) {
      vi.advanceTimersByTime(ms);
      for (const v of viewers) { v.output.advance(ms); await v.drain(); }
      if (send !== 'stall') ++head;
      if (send === true) for (const v of viewers) await v.publish();
    }
  }
  return { viewer, advance, catalog, ample() { ample = true; }, edge: () => head * step };
}
