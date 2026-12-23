/**
 * Ordinary MSE (CMAF) switch whose history retrieval fails: the target restarts
 * on a later independent group, leaving a buffered span between the old and
 * the target ranges wider than the adapter's bounded gap jump. Real player,
 * CmafAssembler and MseMediaSource over the modeled browser API; buffered ranges
 * are derived from the bytes the modeled SourceBuffers accepted, never forced.
 * Audio continues on its own subscription, so the element's buffered ranges are
 * the audio/video intersection. Not Chrome, codec or presentation evidence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MoqtPlayer } from './player.js';
import { Player, type QualitychangefailedEvent } from '../../playa/src/index.js';
import type { MoqtPlayerConfig } from './config.js';
import { MseMediaSource } from '../../browser/src/mse-adapter.js';
import { CmafAssembler } from '../../browser/src/cmaf-assembler.js';
import { MoqtConnection } from '@openmoq/webtransport';
import { locationEncodingLength, writeLocation, ObjectStatus, MessageParam, RequestError, decodeFillParameters, varint, type MoqtObject } from '@openmoq/transport';
import { createLoopback } from '../../webtransport/src/testkit/loopback.js';
import { buildInit, buildChunk, SYNC_FLAGS, NON_SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { parseLocmafTrackContext, readCmafChunkSamples } from '@openmoq/locmaf';
import type { CatalogState, CatalogTrack } from '@openmoq/msf';
import type { MediaAppendObservation } from './interfaces.js';
import { createMediaDiagnostics } from './media-diagnostics.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../../browser/test-support/mse-native.js';

type Draft = 16 | 18 | 22;
type Track = 'video' | 'nextVideo' | 'audio';
type Loc = { group: bigint; object: bigint };
type Cached = { group: bigint; object: bigint; subgroup: bigint; payload: Uint8Array };
type HistoryMode = 'none' | 'serve' | 'refuse';
const ALIAS: Record<Track, bigint> = { video: 10n, nextVideo: 11n, audio: 12n };
const TRACK_ID: Record<Track, number> = { video: 0xa1, nextVideo: 0xb2, audio: 0xc3 };
const TIMESCALE = 1000, SAMPLE_MS = 500, OBJECTS_PER_GROUP = 3n, GROUP_MS = SAMPLE_MS * Number(OBJECTS_PER_GROUP);
const dec = new TextDecoder();
const loc = (g: bigint, o: bigint) => `${g}/${o}`;
const before = (a: Loc, b: Loc) => a.group < b.group || (a.group === b.group && a.object < b.object);
const onePast = (l: Loc): Loc => ({ group: l.group, object: l.object + 1n });
/** Explicit source timeline: every Object is one 20 ms sample; group g starts at g*60 ms (timescale 1000). */
const bmdtOf = (group: bigint, object: bigint) => Number(group) * GROUP_MS + Number(object) * SAMPLE_MS;
const INIT = buildInit({ trackId: 1, timescale: TIMESCALE, handler: 'vide' });
const INIT_CTX = parseLocmafTrackContext(INIT);
const AUDIO_INIT = buildInit({ trackId: 2, timescale: TIMESCALE, handler: 'soun' });
const AUDIO_CTX = parseLocmafTrackContext(AUDIO_INIT);
const SOURCE_KEY: Record<Track, string> = { video: JSON.stringify([['review', 'picture'], 'video']), nextVideo: JSON.stringify([['review', 'picture'], 'nextVideo']),
  audio: JSON.stringify([['review', 'picture'], 'audio']) };

let native: MockMediaSource;
beforeEach(() => {
  vi.useFakeTimers(); native = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return native; } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:review', revokeObjectURL() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Microtasks, then one timer turn (the SDK replays pre-ACK parked Objects on setTimeout(0)), then microtasks. */
async function settle(): Promise<void> {
  for (let i = 0; i < 512; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 512; i++) await Promise.resolve();
}

/** Identity carried in the bytes: mdat = [track id, group, object, 0xee]; bmdt parsed from the moof. */
function identify(bytes: Uint8Array): { track: Track | string; group: bigint; object: bigint; bmdt: number } | null {
  if (String.fromCharCode(...bytes.subarray(4, 8)) !== 'moof') return null;
  const tail = bytes.subarray(bytes.length - 4);
  const track = tail[0] === TRACK_ID.video ? 'video' : tail[0] === TRACK_ID.nextVideo ? 'nextVideo' : tail[0] === TRACK_ID.audio ? 'audio' : `unknown(${tail[0]})`;
  return { track, group: BigInt(tail[1]!), object: BigInt(tail[2]!),
    bmdt: Number(readCmafChunkSamples(bytes, track === 'audio' ? AUDIO_CTX : INIT_CTX).effective.baseMediaDecodeTime) };
}

/** Minimal real-SDK CMAF publisher: per-track cache; Largest is what the cache holds; a live SUBSCRIBE gets only Objects
 *  published after acceptance; history only via Joining FETCH (18) / fill (22) from the cache. One retained subgroup stream
 *  per (track, group), FIN'd only when the test closes the group; FETCH output keeps the original subgroup identity (0). */
function publisherOn(server: MoqtConnection, serverTransport: { uniOut: Array<{ written: Uint8Array[]; faults: { resetAfterBytes?: number } }> },
  requests: Array<{ id: bigint; name: string; parameters?: ReadonlyMap<bigint, readonly unknown[]> }>, groupMs = GROUP_MS) {
  const cache: Record<Track, Cached[]> = { video: [], nextVideo: [], audio: [] };
  const subscribed = new Set<Track>();
  const streams = new Map<string, bigint>();
  const fetches: Array<{ id: bigint; fetch: { fetch: { fetchType: number; joiningRequestId?: bigint } } }> = [];
  const served: string[] = [];
  const resolved: Array<{ id: bigint; start: Loc; end: Loc }> = [];
  let mode: HistoryMode = 'none';
  const largestOf = (track: Track): Loc | null => { const last = cache[track].at(-1); return last ? { group: last.group, object: last.object } : null; };
  const requestOf = (name: Track) => requests.filter(r => r.name === name).at(-1); // the latest request when a track is subscribed again
  server.setLargestLocationProvider(id => { const name = requests.find(r => r.id === id)?.name as Track | undefined; return name ? largestOf(name) : null; });
  function make(track: Track, group: bigint, object: bigint, dependent = false): Cached {
    const payload = buildChunk({ trackId: track === 'audio' ? 2 : 1, bmdt: BigInt(Number(group) * groupMs + Number(object) * SAMPLE_MS),
      samples: [{ duration: SAMPLE_MS, size: 4, flags: track === 'audio' || (object === 0n && !dependent) ? SYNC_FLAGS : NON_SYNC_FLAGS }],
      mdat: Uint8Array.of(TRACK_ID[track], Number(group), Number(object), 0xee) });
    return { group, object, subgroup: 0n, payload };
  }
  /** Publish into the cache and, when subscribed, onto the group's retained subgroup stream. */
  async function publish(track: Track, group: bigint, object: bigint, options: { closeGroup?: boolean; dependent?: boolean } = {}) {
    const item = make(track, group, object, options.dependent); cache[track].push(item);
    if (subscribed.has(track)) {
      const key = `${track}:${group}`;
      const stream = streams.get(key) ?? await server.openSubgroup(ALIAS[track], group, 0n, { publisherPriority: 128, endOfGroup: true });
      streams.set(key, stream);
      await server.sendObject(stream, object, item.payload);
      if (options.closeGroup) { await server.closeSubgroup(stream); streams.delete(key); }
    }
    await settle();
  }
  async function publishGroup(track: Track, group: bigint) { for (let o = 0n; o < OBJECTS_PER_GROUP; o++) await publish(track, group, o, { closeGroup: o === OBJECTS_PER_GROUP - 1n }); }
  async function serveRange(stream: bigint, track: Track, start: Loc, endExclusive: Loc) {
    for (const item of [...cache[track]]) {
      if (before(item, start) || !before(item, endExclusive)) continue;
      await server.sendFetchObject(stream, { groupId: item.group, subgroupId: item.subgroup, objectId: item.object, publisherPriority: 128, payload: item.payload });
      served.push(`${track}:${loc(item.group, item.object)}`);
    }
  }
  server.onFetch = (id, fetch) => {
    const req = (fetch as { fetch: { fetchType: number; joiningRequestId?: bigint; trackName?: Uint8Array; startLocation?: Loc; endLocation?: Loc } }).fetch;
    fetches.push({ id, fetch: { fetch: { fetchType: req.fetchType, ...(req.joiningRequestId === undefined ? {} : { joiningRequestId: req.joiningRequestId }) } } });
    void (async () => {
      if (mode === 'refuse') { await server.rejectFetch(id, RequestError.DOES_NOT_EXIST, 'history unavailable'); return; }
      if (mode !== 'serve') return;
      if (req.fetchType === 3) {                                   // Joining FETCH: publisher-resolved half-open range (d18 §10.12.2.1)
        const range = server.resolveJoiningFetch(id); resolved.push({ id, start: range.startLocation, end: range.endLocation });
        const owner = requests.find(r => r.id === req.joiningRequestId)?.name as Track | undefined; if (!owner) return;
        await server.acceptFetch(id, { endLocation: range.endLocation });
        const stream = await server.openFetchStream(id); await serveRange(stream, owner, range.startLocation, range.endLocation); await server.closeFetchStream(stream);
      } else if (req.trackName && req.startLocation && req.endLocation) {   // standalone FETCH: the wire end is one past the last Object
        const track = dec.decode(req.trackName) as Track;
        await server.acceptFetch(id, { endLocation: req.endLocation });
        const stream = await server.openFetchStream(id); await serveRange(stream, track, req.startLocation, req.endLocation); await server.closeFetchStream(stream);
      }
    })().catch(error => { served.push(`responder-error:${String(error).slice(0, 120)}`); });
  };
  /** draft-22: answer FILL_PARAMETERS on an accepted SUBSCRIBE: FIN on success, transport RESET on refusal, no stream for an empty range (§3.4). */
  async function answerFill(track: Track) {
    const req = requestOf(track); const raw = req?.parameters?.get(0x23n)?.[0];
    if (!(raw instanceof Uint8Array) || mode === 'none') return null;
    const params = decodeFillParameters(raw); const largest = largestOf(track);
    const start: Loc = params.filter?.type === 'AbsoluteStart' ? { group: params.filter.startGroup, object: params.filter.startObject } : { group: 0n, object: 0n };
    if (!largest || !before(start, onePast(largest))) return { params, start, opened: false, reset: false };
    const stream = await server.openFillStream(req!.id);
    if (mode === 'refuse') {
      const pipe = serverTransport.uniOut.at(-1)!; pipe.faults.resetAfterBytes = pipe.written.reduce((n, c) => n + c.length, 0);
      const item = [...cache[track]].find(c => !before(c, start))!;
      try { await server.sendFetchObject(stream, { groupId: item.group, subgroupId: item.subgroup, objectId: item.object, publisherPriority: 128, payload: item.payload }); } catch { /* reset */ }
      return { params, start, opened: true, reset: true };
    }
    await serveRange(stream, track, start, onePast(largest)); await server.closeFetchStream(stream); return { params, start, opened: true, reset: false };
  }
  /** SUBSCRIBE_OK carries the Largest Object actually in the cache (saved Joining Location, d18 §5.1; fill bound, d22 §3.4). */
  async function accept(track: Track) {
    const req = requestOf(track); if (!req) throw new Error(`no ${track} SUBSCRIBE to accept`);
    const largest = largestOf(track);
    const legacy = largest && server.draftVersion === 16 ? new Uint8Array(locationEncodingLength(largest)) : null;
    if (legacy && largest) writeLocation({ group: varint(largest.group), object: varint(largest.object) }, legacy, 0);
    await server.acceptSubscribe(req.id, ALIAS[track], largest ? { parameters: new Map([[MessageParam.LARGEST_OBJECT, [legacy ?? largest]]]) } : undefined);
    subscribed.add(track); await settle(); return req;
  }
  return { cache, fetches, served, resolved, largestOf, publish, publishGroup, answerFill, requestOf, accept,
    setMode(next: HistoryMode) { mode = next; },
    /** The subscriber dropped this track: stop sending it. */
    stop(track: Track) { subscribed.delete(track); },
    joiningFor(track: Track) { const id = requestOf(track)?.id; return fetches.filter(({ fetch }) => fetch.fetch.fetchType === 3 && fetch.fetch.joiningRequestId === id); },
    fillOf(track: Track) { const raw = requestOf(track)?.parameters?.get(0x23n)?.[0]; return raw instanceof Uint8Array ? decodeFillParameters(raw) : null; } };
}

interface Submission { track: string; group: bigint; object: bigint; bmdt: number; groupArg: bigint | undefined; trackArg: string; token: object | undefined; index: number }
interface Terminal { track: string; group: bigint; object: bigint; bmdt: number; state: MediaAppendObservation['state']; reason: MediaAppendObservation['reason'] }
/** Modeled browser API terminal: one appendBuffer call on a MockSourceBuffer. 'appended' requires the double's `update` witness
 *  before `updateend`; `error`+`updateend` is 'failed'; `updateend` alone (abort) is 'unproven'. */
interface Modeled { track: string; group: bigint; object: bigint; bmdt: number; state: 'appended' | 'failed' | 'unproven' }

async function fixture(draft: Draft, options: { targetCodec?: string; upperRung?: boolean; warmDownshift?: boolean; groupMs?: number; transform?: MoqtPlayerConfig['objectTransform']; controlledClock?: boolean; subscriptionFilter?: MoqtPlayerConfig['subscriptionFilter']; finiteTarget?: boolean; noSwitchRecovery?: boolean;
  /** Runs inside the media source's reserveSwitchRecovery, after the real reservation was made. */
  duringReserve?: () => void; observe?: (engine: MoqtPlayer) => Promise<void> } = {}) {
  // Boundary arms need the player's own clock to cross the head's finite-prefix deadline; performance.now is not faked by vitest's
  // fake timers, so those arms inject the existing `clock` config and advance it together with the timers.
  let nowUs = 0; const clock = { now: () => nowUs };
  const advance = async (ms: number) => { nowUs += ms * 1000; await vi.advanceTimersByTimeAsync(ms); await settle(); };
  // Preparation class: target Objects whose objectTransform has COMPLETED (after any held promise resolves), in completion order.
  const prepared: string[] = [];
  const recordPrepared = (obj: MoqtObject) => { if (obj.kind === 'data' && obj.payload[obj.payload.length - 4] === TRACK_ID.nextVideo) prepared.push(loc(obj.groupId, obj.objectId)); };
  const transform: NonNullable<MoqtPlayerConfig['objectTransform']> = obj => {
    const out = options.transform ? options.transform(obj) : obj;
    if (out instanceof Promise) return out.then(result => { if (result) recordPrepared(result); return result; });
    if (out) recordPrepared(out);
    return out;
  };
  const { a, b } = createLoopback();
  const client = new MoqtConnection(draft), server = new MoqtConnection(draft, { role: 'server' });
  const wireErrors: Error[] = [];
  client.onError = server.onError = error => { wireErrors.push(error); };
  await Promise.all([client.connect(a, { maxRequestId: varint(1000) }), server.connect(b, { maxRequestId: varint(1000) })]);
  const requests: Array<{ id: bigint; name: string; parameters?: ReadonlyMap<bigint, readonly unknown[]> }> = [];
  server.onSubscribe = (id, _ns, name, parameters) => { requests.push({ id, name: dec.decode(name), ...(parameters ? { parameters } : {}) }); };
  const pub = publisherOn(server, b as unknown as Parameters<typeof publisherOn>[1], requests, options.groupMs);
  const video = new MockVideoElement(), adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { maxAheadSec: Infinity });
  // Submission class: what the player handed the adapter, identified from the bytes it handed over.
  const submissions: Submission[] = [];
  const tokens = new Map<object, Submission>();
  const append = adapter.appendChunk.bind(adapter);
  vi.spyOn(adapter, 'appendChunk').mockImplementation((mediaType, data, trackName, groupId, token, sourceKey) => {
    const id = identify(data);
    if (id) { const s: Submission = { ...id, groupArg: groupId, trackArg: trackName, token, index: submissions.length }; submissions.push(s); if (token) tokens.set(token, s); }
    return append(mediaType, data, trackName, groupId, token, sourceKey);
  });
  // Adapter terminal class: the adapter's own observeAppends outcome per token (tokens exist only with the diagnostics runtime installed).
  const terminals: Terminal[] = [];
  adapter.observeAppends(event => { const s = tokens.get(event.token); if (s) terminals.push({ track: s.track, group: s.group, object: s.object, bmdt: s.bmdt, state: event.state, reason: event.reason }); });
  // Modeled browser API class: each appendBuffer on each MockSourceBuffer, completed by the double's update / error+updateend events.
  const modeled: Modeled[] = [];
  const addSourceBuffer = native.addSourceBuffer.bind(native);
  vi.spyOn(native, 'addSourceBuffer').mockImplementation(mime => {
    const buffer = addSourceBuffer(mime);
    const pending: Array<Omit<Modeled, 'state'> | null> = []; let failed = false, updated = false, lastOp: 'append' | 'remove' | null = null;
    const appendBuffer = buffer.appendBuffer.bind(buffer), remove = buffer.remove.bind(buffer);
    buffer.appendBuffer = data => {
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      pending.push(identify(bytes)); lastOp = 'append'; appendBuffer(data);
    };
    buffer.remove = (start, end) => { lastOp = 'remove'; remove(start, end); };
    buffer.addEventListener('error', () => { failed = true; });
    buffer.addEventListener('update', () => { if (lastOp === 'append') updated = true; });
    buffer.addEventListener('updateend', () => {
      if (lastOp !== 'append') return;
      const id = pending.shift(); const state = updated ? 'appended' : failed ? 'failed' : 'unproven'; failed = false; updated = false;
      if (id) modeled.push({ ...id, state });
      rebuffer();
    });
    return buffer;
  });
  // Buffered ranges follow from accepted bytes only: each modeled-appended fragment covers [bmdt, bmdt + duration).
  const rangesOf = (kind: 'video' | 'audio'): Array<[number, number]> => {
    const spans = modeled.filter(t => t.state === 'appended' && (kind === 'audio') === (t.track === 'audio'))
      .map(t => [t.bmdt / 1000, (t.bmdt + SAMPLE_MS) / 1000] as [number, number]).sort((x, y) => x[0] - y[0]);
    const merged: Array<[number, number]> = [];
    for (const s of spans) { const last = merged.at(-1); if (last && s[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], s[1]); else merged.push([...s]); }
    return merged;
  };
  const intersect = (x: Array<[number, number]>, y: Array<[number, number]>) => x.flatMap(([a0, a1]) => y
    .map(([b0, b1]) => [Math.max(a0, b0), Math.min(a1, b1)] as [number, number]).filter(([s, e]) => e > s));
  const elementRanges = () => intersect(rangesOf('video'), rangesOf('audio'));
  function rebuffer(): void {
    native.videoBuffer.buffered = makeTimeRanges(rangesOf('video'));
    native.audioBuffer.buffered = makeTimeRanges(rangesOf('audio'));
    video.buffered = makeTimeRanges(elementRanges());
  }
  // A media source written before the recovery existed: the method is absent.
  if (options.noSwitchRecovery) (adapter as { reserveSwitchRecovery?: unknown }).reserveSwitchRecovery = undefined;
  // Every handle the media source returned, with the calls the player made on it.
  const handles: Array<{ activated: number; revoked: number }> = [];
  if (!options.noSwitchRecovery) {
    const reserve = adapter.reserveSwitchRecovery.bind(adapter);
    adapter.reserveSwitchRecovery = target => {
      const real = reserve(target); if (!real) return null;
      const seen = { activated: 0, revoked: 0 }; handles.push(seen);
      options.duringReserve?.();
      return { activate: () => { seen.activated++; real.activate(); }, revoke: () => { seen.revoked++; real.revoke(); } };
    };
  }
  native.open();
  const cmaf = (name: string, bitrate: number): CatalogTrack => ({ name, namespace: 'review/picture', role: 'video', packaging: 'cmaf', codec: name === 'nextVideo' ? options.targetCodec ?? 'avc1.640028' : 'avc1.640028', isLive: !(options.finiteTarget === true && name === 'nextVideo'),
    initData: Buffer.from(INIT).toString('base64'), altGroup: 1, renderGroup: 1, bitrate });
  const player = new MoqtPlayer({ url: 'https://review.invalid/live', namespace: ['review', 'picture'], draftVersion: draft,
    objectTransform: transform, ...(options.controlledClock ? { clock } : {}),
    ...(options.subscriptionFilter ? { subscriptionFilter: options.subscriptionFilter } : {}),
    connection: client, createTransport: async () => a, cmafBootstrapTimeoutMs: 0, reconnectAttempts: 0, autoQuality: false, startLevel: options.upperRung ? 1 : options.warmDownshift ? 0 : 'lowest',
    ...(options.warmDownshift ? { livenessTimeoutMs: 0 } : {}),
    catalog: { tracks: [...(options.upperRung ? [cmaf('upperVideo', 600)] : []), cmaf('video', options.warmDownshift ? 300 : 100), cmaf('nextVideo', 200), { name: 'audio', namespace: 'review/picture', role: 'audio', packaging: 'cmaf',
      codec: 'mp4a.40.2', isLive: true, renderGroup: 1, samplerate: 48000, channelConfig: '2', initData: Buffer.from(AUDIO_INIT).toString('base64') } satisfies CatalogTrack] },
    createMediaSource: () => adapter, createCmafAssembler: options => new CmafAssembler(options) });
  const errors: string[] = []; player.on('error', event => { errors.push(event.error.message); });
  player.observeMediaStages(() => {}, { createTracker: createMediaDiagnostics }); // enables append tokens for the adapter terminal class
  const events: string[] = [];
  let committedWith: { prepared: string[]; submissions: number } | null = null;
  for (const type of ['quality_switching', 'quality_switched', 'quality_switch_failed'] as const) player.on(type, () => {
    events.push(`${type}@${submissions.length}`);
    if (type === 'quality_switched') committedWith ??= { prepared: prepared.slice(), submissions: submissions.length };
  });
  // Control class: the old request's retirement as the player issues it (draft 18 resets the request stream; nothing else is observable
  // server-side), with a snapshot of which target Objects had completed preparation at that instant.
  const unsubscribed: Array<{ id: bigint; atSubmission: number; prepared: string[] }> = [];
  const unsubscribe = client.unsubscribe.bind(client);
  vi.spyOn(client, 'unsubscribe').mockImplementation(async id => { unsubscribed.push({ id, atSubmission: submissions.length, prepared: prepared.slice() }); return unsubscribe(id); });
  await options.observe?.(player);
  await player.load(); await settle();
  expect(requests.map(r => r.name).sort()).toEqual(['audio', 'video']);
  const oldRequest = await pub.accept('video');
  await pub.accept('audio');
  const fatal: string[] = []; player.on('error', event => { if (event.error.severity === 'fatal') fatal.push(event.error.message); });
  const jumps: unknown[] = []; player.on('gap_jump' as never, (event: unknown) => { jumps.push(event); });
  /** The element runs out of media at `sec`: the playhead rests there with no future data, as at the end of a buffered range. */
  const stallAt = (sec: number) => { video.advancePlayback(sec); video.readyState = 2; video.seekCount = 0; };
  const floor = (track: Track) => adapter.getCommittedGroupFloor('video', track, SOURCE_KEY[track]);
  const of = (track: Track, list: Array<{ track: string; group: bigint; object: bigint }>) => list.filter(e => e.track === track).map(e => loc(e.group, e.object));
  const appended = (track: Track) => modeled.filter(t => t.track === track && t.state === 'appended').map(t => loc(t.group, t.object));
  const adapterAppended = (track: Track) => terminals.filter(t => t.track === track && t.state === 'appended').map(t => loc(t.group, t.object));
  /** Output epoch: the assembler rebases bmdt. Measured from the first submission's (source, output) pair; every submission's offset is listed
   *  so a common offset across both renditions can be asserted rather than assumed. */
  const epoch = () => {
    const offsets = submissions.map(s => ({ track: s.track, loc: loc(s.group, s.object), offset: s.bmdt - bmdtOf(s.group, s.object) }));
    return { first: offsets[0]?.offset, distinct: [...new Set(offsets.map(o => o.offset))], offsets };
  };
  /** Modeled-appended byte-timeline coverage (output bmdt of the bytes the double accepted) as merged [start, end) ms; not browser buffer or presentation. */
  const coverage = () => {
    const spans = modeled.filter(t => t.state === 'appended').map(t => [t.bmdt, t.bmdt + SAMPLE_MS] as [number, number]).sort((x, y) => x[0] - y[0]);
    const merged: Array<[number, number]> = [];
    for (const s of spans) { const last = merged.at(-1); if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push([...s]); }
    return merged;
  };
  /** Every remove() issued on any SourceBuffer of the modeled MediaSource: a revocation witness. */
  const removes = () => native.sourceBuffers.flatMap(b => b.removeCalls.map(([start, end]) => [start, end] as [number, number]));
  const destroy = async () => { await player.destroy(); await client.close(); await server.close(); };
  return { draft, client, server, player, adapter, native, pub, requests, oldRequest, submissions, terminals, modeled, prepared, events, unsubscribed, errors, wireErrors, floor, of, appended, adapterAppended, epoch, coverage, removes, advance, destroy,
    committed: () => committedWith, now: () => nowUs, video, fatal, jumps, stallAt, rangesOf, elementRanges, handles };
}
type F = Awaited<ReturnType<typeof fixture>>;


/** Old rendition: Groups 1 and 2 complete, then only the first fragment of Group 3 (tail pending); audio complete through Group 3. */
async function playOldPartial(f: F) {
  f.player.play();
  for (const g of [1n, 2n]) { await f.pub.publishGroup('video', g); await f.pub.publishGroup('audio', g); }
  await f.pub.publish('video', 3n, 0n); await f.pub.publishGroup('audio', 3n);
  await vi.advanceTimersByTimeAsync(50); await settle();
  expect(f.floor('video'), 'adapter floor on a partly appended group').toBe(3n);
  expect(f.rangesOf('video'), 'old video accepted through 3/0').toEqual([[0, 3.5]]);
  expect(f.rangesOf('audio')).toEqual([[0, 4.5]]);
  return 3n;
}

async function enterSharedHole(f: F) {
  Object.assign(f.video, { duration: Infinity, ended: false });
  const fatal: number[] = [];
  f.player.on('error', event => { if (event.error.severity === 'fatal') fatal.push(event.error.code); });
  const n = await playOldPartial(f);
  await f.pub.publishGroup('video', n + 2n);
  await f.pub.publishGroup('audio', n + 2n);
  await f.advance(3_000);
  expect(f.rangesOf('video')).toEqual([[0, 3.5], [6, 7.5]]);
  expect(f.rangesOf('audio')).toEqual([[0, 4.5], [6, 7.5]]);
  expect(f.elementRanges()).toEqual([[0, 3.5], [6, 7.5]]);
  f.stallAt(4.2);
  return fatal;
}

const OLD_END = 3.5, TARGET_START = 6, FATAL_AFTER_MS = 10_000;

/** Let the element sit at the end of the old range for `ms`, one watchdog second at a time. */
async function sit(f: F, ms: number) { for (let t = 0; t < ms; t += 1000) { await f.advance(1000); } }
/** As `sit`, but once the adapter has moved the playhead into buffered media the element is modeled as playing it:
 *  one second per second up to the end of that range. The mock does not play by itself; this is not autonomous playback. */
async function sitPlayingAfterSeek(f: F, ms: number) {
  for (let t = 0; t < ms; t += 1000) {
    await f.advance(1000);
    const at = f.video.currentTime, range = f.video.seekCount > 0 ? f.elementRanges().find(([a, b]) => a <= at && at < b) : undefined;
    if (range) { f.video.advancePlayback(Math.min(range[1], at + 1)); f.video.readyState = at + 1 < range[1] ? 4 : 2; }
  }
}
const outcome = (f: F) => ({ currentTime: f.video.currentTime, seeks: f.video.seekCount, fatal: f.fatal.slice(), errors: f.errors.slice(),
  state: String(f.player.state), element: f.elementRanges(), jumps: f.jumps.length });

describe.each([18, 22] as const)('wide hole after a failed MSE switch history retrieval, draft %s', draft => {
  /** Old partial, target history cached, switch issued; history refused or left unanswered; target restarts on live Group 5. */
  async function fallback(mode: 'refuse' | 'none', options: { noSwitchRecovery?: boolean; duringReserve?: () => void } = {}) {
    const f = await fixture(draft, { controlledClock: true, ...options }); f.pub.setMode(mode);
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(20);
      if (mode === 'none') {
        expect(f.events.some(e => e.startsWith('quality_switched')), 'unanswered history: no commit before the prefix deadline').toBe(false);
        await f.advance(1_100); // the head's finite-prefix deadline
      }
      for (const g of [n + 2n, n + 3n]) { await f.pub.publishGroup('nextVideo', g); await f.pub.publishGroup('audio', g - 1n); await f.advance(100); }
      await f.pub.publishGroup('audio', n + 2n); await f.pub.publishGroup('audio', n + 3n); await f.advance(100);
      return { f, n };
    } catch (error) { await f.destroy(); throw error; }
  }

  it.each(['refuse', 'none'] as const)('history %s: the fallback is adopted, with exact buffered ranges and a playable target', async mode => {
    const { f, n } = await fallback(mode);
    try {
      const target = f.of('nextVideo', f.submissions);
      expect(f.events.some(e => e.startsWith('quality_switched')), 'fallback committed').toBe(true);
      expect(target[0], 'restart on the first independent live Object').toBe(loc(n + 2n, 0n));
      expect(target.some(l => l.startsWith(`${n}/`) || l.startsWith(`${n + 1n}/`)), 'no unretrieved history submitted').toBe(false);
      expect(f.epoch().distinct, 'one source-to-output offset across video renditions and audio').toHaveLength(1);
      expect(f.rangesOf('video'), 'old range, then the target from Group 5').toEqual([[0, OLD_END], [TARGET_START, 9]]);
      expect(f.rangesOf('audio'), 'audio continuous across the switch').toEqual([[0, 9]]);
      expect(f.elementRanges(), 'element ranges are the audio/video intersection').toEqual([[0, OLD_END], [TARGET_START, 9]]);
      expect(TARGET_START - OLD_END, 'wider than the adapter gap-jump bound').toBeGreaterThan(2);
      expect(f.removes()).toEqual([]); expect(f.fatal).toEqual([]); expect(f.wireErrors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each(['refuse', 'none'] as const)('history %s: when the playhead reaches the end of the old range, the owned fallback does not end in a fatal or a permanent freeze', async mode => {
    const { f } = await fallback(mode);
    try {
      f.stallAt(OLD_END);
      await sitPlayingAfterSeek(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      const committed = f.events.some(e => e.startsWith('quality_switched'));
      expect(seen.fatal, 'the player\'s own fallback must not escalate to MediaSource rebuild').toEqual([]);
      expect(seen.state).not.toBe('error');
      if (committed) {
        // The target is authoritative and the old request is retired: only one owned crossing into the adopted target resumes output.
        expect(seen.seeks, 'exactly one crossing').toBe(1);
        const landing = (f.jumps as Array<{ from: number; to: number }>)[0];
        expect(f.jumps, 'reported as one gap jump').toHaveLength(1);
        expect(landing?.from).toBe(OLD_END);
        expect(landing!.to, 'landed at the start of the adopted target range').toBeGreaterThanOrEqual(TARGET_START);
        expect(landing!.to).toBeLessThan(TARGET_START + SAMPLE_MS / 1000);
        expect(f.elementRanges().some(([a, b]) => a <= landing!.to && landing!.to < b), 'landing is buffered in audio and video').toBe(true);
        expect(seen.currentTime, 'modeled playback continued through the target range').toBe(9);
        // Resting at the live end of the target: neither a late fatal nor a second crossing follows.
        await sit(f, FATAL_AFTER_MS + 2_000);
        expect(f.fatal).toEqual([]); expect(f.video.seekCount, 'the permission is one-use').toBe(1);
      } else {
        // Declined instead: suppressing the fatal is not enough. The old rendition must really remain the output and keep playing.
        expect(f.unsubscribed.some(u => u.id === f.oldRequest.id), 'old request retained').toBe(false);
        expect(f.of('nextVideo', f.submissions), 'no target media under a declined switch').toEqual([]);
        await f.pub.publish('video', 3n, 1n); await f.pub.publish('video', 3n, 2n); await f.pub.publishGroup('video', 4n); await f.advance(100);
        expect(f.appended('video'), 'the old tail is accepted').toEqual(expect.arrayContaining([loc(3n, 1n), loc(3n, 2n), loc(4n, 0n)]));
        expect(f.rangesOf('video')[0], 'old output continuous past the former end').toEqual([0, TARGET_START]);
        f.video.advancePlayback(OLD_END + 1); f.video.readyState = 4;
        await sit(f, FATAL_AFTER_MS + 2_000);
        expect(f.fatal).toEqual([]); expect(f.video.seekCount).toBe(0); expect(String(f.player.state)).not.toBe('error');
      }
    } finally { await f.destroy(); }
  });

  it.each(['refuse', 'none'] as const)('history %s: a media source without the recovery declines the restart before the old rendition is retired', async mode => {
    const f = await fixture(draft, { controlledClock: true, noSwitchRecovery: true }); f.pub.setMode(mode);
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(mode === 'none' ? 1_120 : 20);
      await f.pub.publish('nextVideo', n + 2n, 0n); await f.advance(100); f.pub.stop('nextVideo');
      expect(f.events.some(e => e.startsWith('quality_switched')), 'not committed').toBe(false);
      expect(f.events.some(e => e.startsWith('quality_switch_failed')), 'reported through the existing switch failure').toBe(true);
      expect(f.unsubscribed.some(u => u.id === f.oldRequest.id), 'old request retained').toBe(false);
      expect(f.of('nextVideo', f.submissions), 'no target media submitted').toEqual([]);
      expect(f.fatal).toEqual([]);
      await f.pub.publish('video', 3n, 1n); await f.pub.publish('video', 3n, 2n); await f.pub.publishGroup('video', 4n); await f.advance(100);
      expect(f.appended('video'), 'the old route keeps delivering').toEqual(expect.arrayContaining([loc(3n, 1n), loc(3n, 2n), loc(4n, 0n)]));
      expect(f.rangesOf('video')).toEqual([[0, TARGET_START]]);
      expect(f.removes()).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('the handle is activated once on adoption and released when the player is destroyed before any crossing', async () => {
    const { f } = await fallback('refuse');
    try {
      expect(f.handles).toEqual([{ activated: 1, revoked: 0 }]);
      await f.player.destroy();
      expect(f.handles, 'released by the player, not left to the media source').toEqual([{ activated: 1, revoked: 1 }]);
    } finally { await f.destroy(); }
  });

  it('a reservation whose call destroys the player is revoked and never installed, activated or followed by a retype', async () => {
    let f: F | undefined; let ran = 0;
    const made = await fixture(draft, { controlledClock: true, duringReserve: () => { ran++; void f!.player.destroy(); } }); f = made; f.pub.setMode('refuse');
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(20);
      const buffers = [...f.native.sourceBuffers];
      const before = buffers.map(b => [b.changeTypeCalls.length, b.appendedPayloads.length]);
      await f.pub.publish('nextVideo', n + 2n, 0n).catch(() => {}); await f.advance(100); f.pub.stop('nextVideo');
      expect(ran, 'the reservation was requested').toBe(1);
      expect(f.handles, 'returned stale: revoked, never activated').toEqual([{ activated: 0, revoked: 1 }]);
      expect((f.player as unknown as { videoSwitchRecovery: unknown }).videoSwitchRecovery, 'not installed').toBeNull();
      expect(f.events.some(e => e.startsWith('quality_switched')), 'not adopted').toBe(false);
      expect(f.of('nextVideo', f.submissions), 'no target media submitted').toEqual([]);
      expect(buffers.map(b => [b.changeTypeCalls.length, b.appendedPayloads.length]), 'no retype, init or media after the stale return').toEqual(before);
    } finally { await f.destroy(); }
  });

  it('a player destroyed while the timestamp offset is read after the reservation releases the installed handle', async () => {
    const f = await fixture(draft, { controlledClock: true }); f.pub.setMode('refuse');
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(20);
      const read = f.adapter.getTimestampOffset.bind(f.adapter); let reads = 0;
      f.adapter.getTimestampOffset = mediaType => { if (f.handles.length === 1 && reads++ === 0) void f.player.destroy(); return read(mediaType); };
      await f.pub.publish('nextVideo', n + 2n, 0n).catch(() => {}); await f.advance(100); f.pub.stop('nextVideo');
      expect(reads, 'the offset was read after the reservation').toBeGreaterThan(0);
      expect(f.handles).toEqual([{ activated: 0, revoked: 1 }]);
      expect(f.of('nextVideo', f.submissions)).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('a newer video selection ends the permission of the adopted restart', async () => {
    const { f } = await fallback('refuse');
    try {
      f.video.advancePlayback(2);
      const back = f.player.selectVideoTrack('video'); back.catch(() => {}); await settle(); // left unanswered
      f.stallAt(OLD_END);
      await sit(f, 5_000);
      expect(f.video.seekCount, 'the superseded restart may no longer cross').toBe(0);
      expect(f.video.currentTime).toBe(OLD_END); expect(f.jumps).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('revisit: with video already buffered ahead of the output, a restart back to the earlier rendition is declined and the current route continues', async () => {
    const { f, n } = await fallback('refuse');
    try {
      // nextVideo is now the output with [[0, 3.5], [6, 9]] buffered; the playhead is still inside the first range.
      expect(f.rangesOf('video')).toEqual([[0, OLD_END], [TARGET_START, 9]]);
      f.video.advancePlayback(2);
      const current = f.requests.filter(r => r.name === 'nextVideo').at(-1)!;
      const before = { events: f.events.length, unsubscribed: f.unsubscribed.length, old: f.of('video', f.submissions).length };
      // The earlier rendition has history the subscriber never received, and its retrieval is refused again.
      f.pub.stop('video'); await f.pub.publishGroup('video', n + 2n); await f.pub.publishGroup('video', n + 3n);
      const back = f.player.selectVideoTrack('video'); back.catch(() => {}); await settle();
      await f.pub.accept('video');
      if (draft === 22) await f.pub.answerFill('video');
      await f.advance(20);
      await f.pub.publish('video', n + 5n, 0n); await f.advance(100); f.pub.stop('video');
      const later = f.events.slice(before.events);
      expect(later.some(e => e.startsWith('quality_switched')), 'the restart is not adopted').toBe(false);
      expect(later.some(e => e.startsWith('quality_switch_failed'))).toBe(true);
      expect(f.unsubscribed.slice(before.unsubscribed).some(u => u.id === current.id), 'the current rendition is not retired').toBe(false);
      expect(f.of('video', f.submissions).length, 'no media of the declined rendition submitted').toBe(before.old);
      await f.pub.publishGroup('nextVideo', n + 4n); await f.pub.publishGroup('audio', n + 4n); await f.advance(100);
      expect(f.appended('nextVideo'), 'the current route keeps delivering').toEqual(expect.arrayContaining([loc(n + 4n, 0n)]));
      expect(f.rangesOf('video')).toEqual([[0, OLD_END], [TARGET_START, 10.5]]);
      expect(f.fatal).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('control: while history is still pending, nothing is crossed and nothing of the target is appended', async () => {
    const f = await fixture(draft, { controlledClock: true }); f.pub.setMode('none');
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      await f.advance(20);
      await f.pub.publishGroup('nextVideo', n + 2n);
      f.stallAt(OLD_END);
      await f.advance(500); // inside the one-second prefix window
      expect(f.events.some(e => e.startsWith('quality_switched')), 'not committed while pending').toBe(false);
      expect(f.of('nextVideo', f.submissions), 'no target media appended while pending').toEqual([]);
      expect(f.video.seekCount, 'no crossing while pending').toBe(0);
      expect(f.video.currentTime).toBe(OLD_END);
      expect(f.fatal).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each([true, false])('an entered hole crosses only with recovery capability (%s)', async recovery => {
    const f = await fixture(draft, { controlledClock: true });
    if (!recovery) Object.defineProperty(f.adapter, 'tryRecoverBufferedGap', { value: undefined });
    try {
      const fatal = await enterSharedHole(f);
      await sit(f, FATAL_AFTER_MS + 4_000);
      expect(f.video.seekCount).toBe(recovery ? 1 : 0);
      expect(f.video.currentTime).toBeCloseTo(recovery ? 6.01 : 4.2, 5);
      expect(fatal).toEqual(recovery ? [] : [4356]);
    } finally { await f.destroy(); }
  });

  it.each([true, false])('control: an unexplained wide hole crosses only with recovery capability (%s)', async recovery => {
    const f = await fixture(draft, { controlledClock: true });
    if (!recovery) Object.defineProperty(f.adapter, 'tryRecoverBufferedGap', { value: undefined });
    try {
      const n = await playOldPartial(f);
      // The publisher itself skips: the old rendition continues at Group 5 with Groups 3-tail and 4 never published.
      await f.pub.publishGroup('video', n + 2n); for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000); // the existing old-group tail wait releases the successor
      expect(f.rangesOf('video'), 'same shape of hole, no switch').toEqual([[0, OLD_END], [TARGET_START, 7.5]]);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      expect(seen.seeks, 'cross the unexplained hole at the escalation bound').toBe(recovery ? 1 : 0);
      expect(seen.currentTime).toBeCloseTo(recovery ? TARGET_START + 0.01 : OLD_END, 5);
      expect(seen.fatal).toHaveLength(recovery ? 0 : 1);
      expect(f.player.stats.decodeErrorCount).toBe(recovery ? 0 : 1);
    } finally { await f.destroy(); }
  });

  it('control: an explicit caller subscription filter issues no history retrieval and gains no permission to cross the resulting hole', async () => {
    const f = await fixture(draft, { controlledClock: true, subscriptionFilter: { type: 'LargestObject' } }); f.pub.setMode('serve');
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      await f.advance(20);
      for (const g of [n + 2n, n + 3n]) { await f.pub.publishGroup('nextVideo', g); await f.pub.publishGroup('audio', g - 1n); await f.advance(100); }
      await f.pub.publishGroup('audio', n + 2n); await f.pub.publishGroup('audio', n + 3n); await f.advance(100);
      expect(f.pub.joiningFor('nextVideo'), 'no automatic history request under an explicit filter').toHaveLength(0);
      expect(f.pub.fillOf('nextVideo')).toBeNull();
      expect(f.pub.served).toEqual([]);
      expect(f.rangesOf('video')).toEqual([[0, OLD_END], [TARGET_START, 9]]);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      expect(seen.seeks, 'an explicit range intent is not a live-jump permission').toBe(0);
      expect(seen.currentTime).toBe(OLD_END);
    } finally { await f.destroy(); }
  });
  it('control: a finite target gets no history retrieval, no live fallback and no permission to cross the resulting hole', async () => {
    const f = await fixture(draft, { controlledClock: true, finiteTarget: true }); f.pub.setMode('serve');
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('nextVideo', n); await f.pub.publishGroup('nextVideo', n + 1n);
      const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {}); await settle();
      await f.pub.accept('nextVideo');
      await f.advance(20);
      for (const g of [n + 2n, n + 3n]) { await f.pub.publishGroup('nextVideo', g); await f.pub.publishGroup('audio', g - 1n); await f.advance(100); }
      await f.pub.publishGroup('audio', n + 2n); await f.pub.publishGroup('audio', n + 3n); await f.advance(1_300);
      expect(f.pub.joiningFor('nextVideo'), 'no automatic history request for a finite target').toHaveLength(0);
      expect(f.pub.fillOf('nextVideo')).toBeNull();
      expect(f.pub.served).toEqual([]);
      expect(f.rangesOf('video')).toEqual([[0, OLD_END], [TARGET_START, 9]]);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      expect(seen.seeks, 'finite media is not skipped under a live recovery policy').toBe(0);
      expect(seen.currentTime).toBe(OLD_END);
      expect(seen.jumps).toBe(0);
    } finally { await f.destroy(); }
  });
});

describe.each([18, 22] as const)('live delivery continues behind a frozen playhead, draft %s', draft => {
  it.each([0, 250, 500, 750, 1000, 1250])('phase %i ms', async phaseMs => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('video', n + 2n); for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000);
      expect(f.rangesOf('video')).toEqual([[0, OLD_END], [TARGET_START, 7.5]]);
      f.stallAt(OLD_END);
      if (phaseMs) await f.advance(phaseMs);
      let g = n + 3n, elapsed = phaseMs;
      while (elapsed < FATAL_AFTER_MS + 4_000) {
        for (let o = 0n; o < OBJECTS_PER_GROUP; o++) {
          const last = o === OBJECTS_PER_GROUP - 1n;
          await f.pub.publish('audio', g, o, { closeGroup: last });
          await f.pub.publish('video', g, o, { closeGroup: last });
          await f.advance(500); elapsed += 500;
        }
        g++;
      }
      const seen = outcome(f);
      expect(seen.seeks).toBe(1);
      expect(seen.jumps).toBe(1);
      expect(seen.fatal).toEqual([]);
    } finally { await f.destroy(); }
  });
});

describe.each([18, 22] as const)('audio receiving during a hole, draft %s', draft => {
  it('retains audio delivery evidence through escalation', async () => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('video', n + 2n);
      await f.pub.publishGroup('audio', n + 1n);
      await f.pub.publish('audio', n + 2n, 0n); // Keep the landing group's stream open.
      await f.advance(3_000);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      expect(f.video.seekCount).toBe(0);
      expect(f.fatal).toHaveLength(1);
    } finally { await f.destroy(); }
  });
});

describe.each([18, 22] as const)('throwing recovery d%s', draft => {
  it('a throwing recovery adapter keeps fatal escalation', async () => {
    const f = await fixture(draft, { controlledClock: true });
    Object.defineProperty(f.adapter, 'tryRecoverBufferedGap', { value: () => { throw new Error('native seek failed'); } });
    try {
      const n = await playOldPartial(f);
      // The publisher itself skips: the old rendition continues at Group 5 with Groups 3-tail and 4 never published.
      await f.pub.publishGroup('video', n + 2n); for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000); // the existing old-group tail wait releases the successor
      expect(f.rangesOf('video'), 'same shape of hole, no switch').toEqual([[0, OLD_END], [TARGET_START, 7.5]]);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      expect(seen.seeks, 'cross the unexplained hole at the escalation bound').toBe(0);
      expect(seen.currentTime).toBeCloseTo(OLD_END, 5);
      expect(seen.fatal).toHaveLength(1);
    } finally { await f.destroy(); }
  });
});

describe.each([18, 22] as const)('throwing recovery d%s', draft => {
  it('a native seek failure keeps immediate fatal escalation', async () => {
    const f = await fixture(draft, { controlledClock: true });
    f.video.throwOnSeek = new Error('native seek failed');
    try {
      const n = await playOldPartial(f);
      // The publisher itself skips: the old rendition continues at Group 5 with Groups 3-tail and 4 never published.
      await f.pub.publishGroup('video', n + 2n); for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000); // the existing old-group tail wait releases the successor
      expect(f.rangesOf('video'), 'same shape of hole, no switch').toEqual([[0, OLD_END], [TARGET_START, 7.5]]);
      f.stallAt(OLD_END);
      await sit(f, FATAL_AFTER_MS + 4_000);
      const seen = outcome(f);
      expect(seen.seeks, 'cross the unexplained hole at the escalation bound').toBe(0);
      expect(seen.currentTime).toBeCloseTo(OLD_END, 5);
      expect(seen.fatal).toHaveLength(1);
    } finally { await f.destroy(); }
  });
});

describe.each([18, 22] as const)('gap recovery ownership, draft %s', draft => {
  it('refuses recovery inside a hole while a video switch is pending at the bound', async () => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      const fatal = await enterSharedHole(f);
      await sit(f, 9_000);
      expect(fatal).toEqual([]);
      void f.player.selectVideoTrack('nextVideo').catch(() => {});
      await settle();
      expect(f.requests.at(-1)?.name).toBe('nextVideo');
      const report = f.adapter.onError!;
      let atBound: string[] | undefined;
      f.adapter.onError = error => {
        atBound = f.events.slice();
        report(error);
      };
      await sit(f, 2_000);
      expect(atBound ?? f.events).toEqual([expect.stringMatching(/^quality_switching@/)]);
      expect(f.video.seekCount).toBe(0);
      expect(fatal).toEqual([4356]);
    } finally { await f.destroy(); }
  });

  it('does not cross while a video switch is pending at the bound', async () => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      const n = await playOldPartial(f);
      await f.pub.publishGroup('video', n + 2n);
      for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000); f.stallAt(OLD_END);
      await sit(f, 9_000);
      void f.player.selectVideoTrack('nextVideo').catch(() => {});
      await settle();
      expect(f.requests.at(-1)?.name).toBe('nextVideo');
      await sit(f, 2_000);
      expect(f.events.some(e => e.startsWith('quality_switched'))).toBe(false);
      expect(f.video.seekCount).toBe(0); expect(f.fatal).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it.each(['switch reservation', 'owned adapter seek'] as const)('does not cross with a %s', async owner => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      const n = await playOldPartial(f);
      if (owner === 'switch reservation') {
        expect(f.adapter.reserveSwitchRecovery({ mediaType: 'video', trackName: 'nextVideo' })).not.toBeNull();
      }
      await f.pub.publishGroup('video', n + 2n);
      for (const g of [n + 1n, n + 2n]) await f.pub.publishGroup('audio', g);
      await f.advance(3_000); f.stallAt(OLD_END);
      if (owner === 'owned adapter seek') {
        f.video.removeAttribute = name => { if (name === 'src') f.video.src = ''; };
        const resource = f.adapter.beginSeek({});
        resource.initialize({ video: { codec: 'avc1.640028', initData: INIT }, audio: { codec: 'mp4a.40.2', initData: AUDIO_INIT } });
        f.native.open(); await settle(); f.stallAt(OLD_END);
        f.video.modelSeekLifecycle = true;
        await resource.position(OLD_END);
        resource.setPlaybackIntent(true); await settle();
        resource.setPlaybackIntent(false); // Seek owner takes positioning back.
        f.adapter.setPlaybackIntent(true);
        await f.video.play(); // Native play alone must not release the owned seek.
        f.stallAt(OLD_END);
      }
      await sit(f, FATAL_AFTER_MS + 4_000);
      expect(f.video.seekCount).toBe(0); expect(f.fatal).toHaveLength(1);
    } finally { await f.destroy(); }
  });
});

// Ordinary audio delivery: receiving evidence may veto recovery, but does not
// extend the append reorder window when an older group's tail is still open.
describe.each([18, 22] as const)('audio append hold behind an open older group, draft %s', draft => {
  it('appends the successor after the ordinary 250 ms reorder window', async () => {
    const f = await fixture(draft, { controlledClock: true });
    try {
      f.player.play();
      for (const g of [1n, 2n, 3n]) { await f.pub.publishGroup('video', g); await f.pub.publishGroup('audio', g); }
      await f.pub.publish('audio', 4n, 0n); // Keep group 4's stream open.
      await f.pub.publishGroup('audio', 5n);
      await f.advance(200);
      expect(f.appended('audio')).not.toContain('5/0');
      await f.advance(100);
      expect(f.appended('audio')).toEqual(expect.arrayContaining(['5/0', '5/1', '5/2']));
      expect(f.video.seekCount).toBe(0);
      expect(f.fatal).toEqual([]);
    } finally { await f.destroy(); }
  });
});


describe.each([18, 22] as const)('accepted automatic live target across timeout, draft %s', draft => {
  it('keeps facade failures quiet across a warm yield and reports the final deadline', async () => {
    vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
    const facade = new Player(null, { url: 'https://unused.invalid', namespace: 'review/picture', audioActivation: 'gesture' });
    const failures: QualitychangefailedEvent[] = [];
    facade.on('qualitychangefailed', e => failures.push(e));
    const f = await fixture(draft, { controlledClock: true, warmDownshift: true, observe: async engine => {
      // Connect the facade to the real engine before load; modeled output remains owned by the fixture.
      const internal = facade as unknown as { engine: MoqtPlayer; wireEngineEvents(): void };
      await internal.engine.destroy(); internal.engine = engine; internal.wireEngineEvents();
    } });
    vi.spyOn(performance, 'now').mockImplementation(() => f.now() / 1000);
    try {
      await playOldPartial(f);
      f.pub.setMode('refuse');
      await f.pub.publishGroup('nextVideo', 3n); await f.pub.publishGroup('nextVideo', 4n);
      f.player.setAutoQuality(true); vi.spyOn(f.adapter, 'getBufferAheadUs').mockReturnValue(0);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift'); await settle();
      const target = await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(3001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(failures).toEqual([]);
      // Final abandonment of the retained attempt must still reach the facade.
      await f.advance(3001); await f.advance(3001); await f.advance(1001);
      expect(failures).toEqual([{ level: facade.levels.find(level => level.trackName === 'nextVideo'),
        auto: true, message: expect.stringContaining('deadline') }]);
    } finally { await facade.destroy(); await f.destroy(); }
  });

  it('keeps the accepted subscription without reporting an intermediate failure', async () => {
    const f = await fixture(draft, { controlledClock: true, warmDownshift: true });
    try {
      await playOldPartial(f);
      f.pub.setMode('refuse');
      await f.pub.publishGroup('nextVideo', 3n);
      await f.pub.publishGroup('nextVideo', 4n);
      f.player.setAutoQuality(true);
      // Empty coverage makes the ordinary evaluation select the same target again.
      vi.spyOn(f.adapter, 'getBufferAheadUs').mockReturnValue(0);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      await settle();
      const target = await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  // A slow path: the target is accepted, but its history answer (Joining FETCH
  // or fill) is still in flight at the first staging deadline. The refused-history
  // case above keeps the subscription warm; this one has made more progress and
  // must not do worse by being abandoned and requested again from scratch.
  // A playhead stalled a few milliseconds before the end of its video (Firefox
  // stops about one frame short; Chrome plays to the end) reads as thin, not
  // empty, coverage. The yielded target must still be kept warm, as it is when
  // the buffer reads exactly empty. CONTROL: healthy coverage retires it.
  it.each([
    ['exactly empty', 0, true],
    ['a few milliseconds ahead', 8_000, true],
    ['two seconds ahead (CONTROL)', 2_000_000, false],
  ] as const)('across the first deadline with video %s, the accepted subscription is kept: %s', async (_label, aheadUs, kept) => {
    const f = await fixture(draft, { controlledClock: true, warmDownshift: true });
    try {
      await playOldPartial(f);
      f.pub.setMode('refuse');
      await f.pub.publishGroup('nextVideo', 3n);
      await f.pub.publishGroup('nextVideo', 4n);
      f.player.setAutoQuality(true);
      const ahead = vi.spyOn(f.adapter, 'getBufferAheadUs').mockReturnValue(0);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      await settle();
      const target = await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      ahead.mockReturnValue(aheadUs);
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id), 'target retirements at the first deadline').toHaveLength(kept ? 0 : 1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  // A live publisher may send a new catalog object with every group. One that
  // arrives between the switch request and the deadline and repeats the
  // target's declaration must not cost the target; one that changes it does.
  it.each([
    ['repeats the target declaration', false, true],
    ['changes the target declaration (CONTROL)', true, false],
  ] as const)('across the first deadline with thin video, a catalog refresh that %s', async (_label, change, kept) => {
    const f = await fixture(draft, { controlledClock: true, warmDownshift: true });
    try {
      await playOldPartial(f);
      f.pub.setMode('refuse');
      await f.pub.publishGroup('nextVideo', 3n);
      await f.pub.publishGroup('nextVideo', 4n);
      f.player.setAutoQuality(true);
      const ahead = vi.spyOn(f.adapter, 'getBufferAheadUs').mockReturnValue(0);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      await settle();
      const target = await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      const state = f.player as unknown as { _catalogState: CatalogState; adoptUpdatedCatalog(state: CatalogState): void };
      const refreshed = structuredClone(state._catalogState);
      if (change) (refreshed.tracks.find(track => track.name === 'nextVideo') as { keyframeSpacing?: number }).keyframeSpacing = 4_000;
      state.adoptUpdatedCatalog(refreshed);
      await settle();
      expect(state._catalogState).toBe(refreshed);
      ahead.mockReturnValue(8_000);
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id), 'target retirements at the first deadline').toHaveLength(kept ? 0 : 1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
    } finally { await f.destroy(); }
  });
});


describe.each([16, 18, 22] as const)('live downshift adoption, draft %s', draft => {
  async function waiting(reason = 'bandwidth', accept = true, upperRung = false, targetCodec?: string) {
    const f = await fixture(draft, { controlledClock: true, warmDownshift: true, groupMs: 6_000, upperRung, ...(targetCodec ? { targetCodec } : {}) });
    vi.spyOn(performance, 'now').mockImplementation(() => f.now() / 1000);
    f.player.play();
    // Drive deadlines explicitly; a yielded turn evaluates synchronously.
    (f.player as unknown as { stopTicking(): void }).stopTicking();
    await f.pub.publish('video', 1n, 0n);
    await f.pub.publish('audio', 1n, 0n);
    await f.pub.publish('nextVideo', 1n, 0n);
    await f.pub.publish('nextVideo', 1n, 1n);
    await f.pub.publish('nextVideo', 1n, 2n);
    f.pub.setMode('refuse');
    vi.spyOn(f.adapter, 'getBufferAheadUs').mockReturnValue(0);
    // The modeled element has started; the test controls only its later buffer depth.
    vi.spyOn(f.adapter, 'isStartupPending').mockReturnValue(false);
    f.player.setAutoQuality(true);
    await f.player.selectVideoTrack('nextVideo', reason, 'downshift');
    await settle();
    const target = accept ? await f.pub.accept('nextVideo') : f.pub.requestOf('nextVideo')!;
    if (accept && draft === 22) await f.pub.answerFill('nextVideo');
    await f.advance(20);
    return { f, target };
  }

  it.each(['automatic', 'manual'] as const)('lands through %s selection with one subscription and one commit', async adoption => {
    const { f, target } = await waiting();
    try {
      const reasons: string[] = [];
      f.player.on('quality_switched', event => reasons.push(event.reason));
      const count = f.player.stats.qualitySwitchCount;
      const history = f.pub.fetches.length;
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      if (adoption === 'manual') await f.player.selectVideoTrack('nextVideo');
      // The original Group lasts six seconds; its dependent tail cannot land a switch.
      await f.pub.publish('nextVideo', 1n, 7n);
      expect(f.events.filter(event => event.startsWith('quality_switched'))).toHaveLength(0);
      await f.advance(2_000);
      await f.pub.publish('nextVideo', 2n, 0n);
      await settle();
      expect(f.events.filter(event => event.startsWith('quality_switched'))).toHaveLength(1);
      expect(f.player.stats.qualitySwitchCount).toBe(count + 1);
      expect(reasons).toEqual([adoption === 'manual' ? 'manual' : 'bandwidth']);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
      expect(f.pub.fetches).toHaveLength(history);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each(['pause', 'destroy', 'other track', 'cap', 'seek', 'select media', 'publish done', 'request error', 'gap', 'goaway', 'starvation', 'migration'] as const)('retires the reused target on %s', async ending => {
    const { f, target } = await waiting();
    try {
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      if (ending === 'pause') f.player.pause();
      if (ending === 'destroy') await f.player.destroy();
      if (ending === 'other track') await f.player.selectVideoTrack('video');
      if (ending === 'cap') { await f.advance(3_001); await f.advance(3_001); await f.advance(1_001); }
      if (['seek', 'select media', 'gap', 'migration'].includes(ending)) {
        vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(2_000_000);
        await f.advance(3_001);
      }
      if (ending === 'migration') {
        const next = new MoqtConnection(draft);
        vi.spyOn(next, 'connect').mockRejectedValue(new Error('replacement unavailable'));
        await expect(f.player.migrate(next)).rejects.toThrow('replacement unavailable');
      }
      if (ending === 'seek') await expect(f.player.seek(0)).rejects.toThrow('no media timeline loaded');
      if (ending === 'select media') await f.player.selectMedia({ videoTrack: { name: 'video' } });
      // Terminal controls below enter at the decoded callback; this does not model transport drain ordering.
      if (ending === 'publish done') {
        f.client.onMessage?.({ type: 'PUBLISH_DONE', requestId: varint(target.id), statusCode: varint(0), streamCount: varint(0), errorReason: 'ended' });
        await settle();
      }
      if (ending === 'request error') {
        // Inject an accepted request's terminal at the decoded control boundary.
        f.client.onMessage?.({ type: 'REQUEST_ERROR', requestId: varint(target.id), errorCode: varint(0), retryInterval: varint(0), errorReason: 'ended' });
        await settle();
        await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
        expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
      }
      if (ending === 'gap') {
        vi.spyOn(f.adapter, 'tryRecoverBufferedGap').mockReturnValue(true);
        f.adapter.onError?.(Object.assign(new Error('missing media'), { name: 'MediaGapUnrecoverableError' }));
      }
      if (ending === 'goaway') { await f.server.sendGoaway({ newSessionUri: '', requestId: 100n, timeout: 0n }); await settle(); await f.advance(3_001); }
      if (ending === 'starvation') {
        const refresh = vi.spyOn(f.client, 'requestUpdate');
        // Inject the monitor's incident while retaining the real recovery subscription machinery.
        const monitor = f.player as unknown as { handleTrackStarvation(track: { requestId: bigint; trackAlias: bigint; trackName: string; mediaType: 'video' }, starved: number, healthy: number): Promise<void> };
        void monitor.handleTrackStarvation({ requestId: f.oldRequest.id, trackAlias: ALIAS.video, trackName: 'video', mediaType: 'video' }, 3_000, 0);
        await settle();
        await f.advance(3_001);
        expect(refresh).toHaveBeenCalled();
      }
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(ending === 'request error' || ending === 'publish done' ? 0 : 1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(ending === 'cap' ? 1 : 0);
      expect(f.errors).toHaveLength(ending === 'cap' ? 1 : 0);
      if (ending === 'cap') {
        vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(0);
        await f.advance(17);
        f.player.tick();
        await settle();
        expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
        await f.advance(1_001);
        f.player.tick();
        await settle();
        expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(2);
      }
    } finally { await f.destroy(); }
  });
  it('lands inside the first deadline', async () => {
    const { f } = await waiting();
    try {
      await f.advance(1_500);
      await expect(f.player.selectMedia({ videoTrack: { name: 'video' } })).rejects.toThrow('busy');
      await f.pub.publish('nextVideo', 2n, 0n);
      expect(f.events.filter(event => event.startsWith('quality_switched'))).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('releases deferred outgoing starvation at the first deadline', async () => {
    const { f, target } = await waiting();
    const refresh = vi.spyOn(f.client, 'requestUpdate');
    try {
      const monitor = f.player as unknown as { handleTrackStarvation(track: { requestId: bigint; trackAlias: bigint; trackName: string; mediaType: 'video' }, starved: number, healthy: number): Promise<void> };
      await monitor.handleTrackStarvation({ requestId: f.oldRequest.id, trackAlias: ALIAS.video, trackName: 'video', mediaType: 'video' }, 1_000, 0);
      expect(f.requests.filter(request => request.name === 'video')).toHaveLength(1);
      await f.advance(3_001);
      expect(refresh).toHaveBeenCalled();
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('retires the lower target when an automatic upshift chooses another rung', async () => {
    const { f, target } = await waiting('bandwidth', true, true);
    try {
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      await f.player.selectVideoTrack('upperVideo', 'bandwidth', 'upshift');
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.requests.filter(request => request.name === 'upperVideo')).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each(['manual', 'unanswered'] as const)('%s attempts retain the ordinary timeout', async mode => {
    const { f, target } = await waiting(mode === 'manual' ? 'manual' : 'bandwidth', mode !== 'unanswered');
    try {
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(1);
      expect(f.errors).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it('keeps the original cap across repeated adoptions', async () => {
    const { f, target } = await waiting();
    try {
      for (let turn = 0; turn < 3; turn++) {
        await f.advance(3_001);
        expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
        await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      }
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(0);
      await f.advance(1_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(1);
      expect(f.errors).toHaveLength(1);
      expect(f.requests.filter(request => request.name === 'nextVideo')).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it('retires an adopted target when playback pauses', async () => {
    const { f, target } = await waiting();
    try {
      await f.advance(3_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      f.player.pause();
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it('makes a first-turn manual join an ordinary manual switch', async () => {
    const { f } = await waiting();
    try {
      const reasons: string[] = [];
      f.player.on('quality_switched', event => reasons.push(event.reason));
      await f.player.selectVideoTrack('nextVideo');
      await f.advance(1_500);
      await f.pub.publish('nextVideo', 2n, 0n);
      expect(reasons).toEqual(['manual']);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  // Narrow setup access for catalog publication and otherwise inaccessible busy states.
  type AdmissionState = {
    _catalogState: CatalogState; adoptUpdatedCatalog(state: CatalogState): void;
    switchInProgress: boolean; pendingRetypes: Map<string, unknown>;
    lastAbrSwitchFailureUs: number; lastAbrDownshiftUs: number;
    bufferAbrController: { evaluate(input: unknown): { action: 'hold' | 'upshift' | 'downshift' } };
  };

  it('falls through to a fresh request when the catalog prevents re-adoption', async () => {
    const { f, target } = await waiting();
    const state = f.player as unknown as AdmissionState;
    const select = f.player.selectVideoTrack.bind(f.player);
    const subscribe = vi.spyOn(f.client, 'subscribe');
    let replaced = false;
    vi.spyOn(f.player, 'selectVideoTrack').mockImplementation((...args) => {
      if (!replaced) {
        replaced = true;
        // A declaration change for the held target: a refresh that only
        // repeats the catalog keeps it (below).
        const next = structuredClone(state._catalogState);
        const declared = next.tracks.find(track => track.name === 'nextVideo')!;
        (declared as { keyframeSpacing?: number }).keyframeSpacing = 4_000;
        state.adoptUpdatedCatalog(next);
      }
      return select(...args);
    });
    try {
      await f.advance(3_001);
      expect(replaced).toBe(true);
      expect(subscribe.mock.calls.filter(([, name]) => dec.decode(name) === 'nextVideo')).toHaveLength(1);
      expect(f.events.filter(e => e.startsWith('quality_switching'))).toHaveLength(2);
      expect(f.unsubscribed.filter(e => e.id === target.id)).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it.each(['healthy', 'gap', 'starvation', 'selection', 'migration', 'unavailable', 'upshift hold', 'recovery'] as const)(
    'does not resurrect a held decision after %s', async ending => {
      const { f, target } = await waiting(ending === 'recovery' ? 'recovery' : 'bandwidth', true, false, 'avc1.42001e');
      let release!: () => void;
      const retype = vi.spyOn(f.adapter, 'changeType').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
      try {
        vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(2_000_000);
        await f.advance(3_001);
        if (ending === 'unavailable') vi.mocked(f.adapter.isStartupPending).mockReturnValue(true);
        if (ending === 'upshift hold') {
          vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(30_000_000);
          const state = f.player as unknown as AdmissionState;
          state.lastAbrDownshiftUs = f.now();
          vi.spyOn(state.bufferAbrController, 'evaluate').mockReturnValue({ action: 'upshift' });
        }
        f.player.tick();
        if (ending === 'upshift hold') expect((f.player as unknown as AdmissionState).bufferAbrController.evaluate).toHaveBeenCalledTimes(1);
        // Model an already-in-flight Group start after local cancellation.
        f.pub.stop('nextVideo');
        await f.pub.publish('nextVideo', 2n, 0n);
        f.client.onObject?.(9900n, { kind: 'data', trackAlias: varint(ALIAS.nextVideo), groupId: varint(2),
          subgroupId: varint(0), objectId: varint(0), publisherPriority: 128, payload: f.pub.cache.nextVideo.at(-1)!.payload });
        await settle();
        if (ending === 'gap') {
          const recover = vi.spyOn(f.adapter, 'tryRecoverBufferedGap').mockReturnValue(true);
          f.adapter.onError?.(Object.assign(new Error('missing media'), { name: 'MediaGapUnrecoverableError' }));
          expect(recover).toHaveBeenCalledTimes(1);
          expect(f.fatal).toEqual([]);
        } else if (ending === 'starvation') {
          const refresh = vi.spyOn(f.client, 'requestUpdate');
          const monitor = f.player as unknown as { handleTrackStarvation(track: { requestId: bigint; trackAlias: bigint; trackName: string; mediaType: 'video' }, starved: number, healthy: number): Promise<void> };
          void monitor.handleTrackStarvation({ requestId: f.oldRequest.id, trackAlias: ALIAS.video, trackName: 'video', mediaType: 'video' }, 3_000, 0);
          await settle();
          expect(refresh.mock.calls.filter(([id]) => id === f.oldRequest.id)).toHaveLength(1);
        } else if (ending === 'selection') {
          await f.player.selectMedia({ videoTrack: { name: 'video' } });
        } else if (ending === 'migration') {
          const next = new MoqtConnection(draft);
          vi.spyOn(next, 'connect').mockRejectedValue(new Error('replacement unavailable'));
          await expect(f.player.migrate(next)).rejects.toThrow('replacement unavailable');
        }
        expect(retype).not.toHaveBeenCalled();
        expect(f.events.filter(event => event.startsWith('quality_switched'))).toHaveLength(0);
        expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      } finally { release?.(); await settle(); await f.destroy(); }
    });

  it('gives a late automatic retype its ordinary committing deadline', async () => {
    const { f } = await waiting('bandwidth', true, false, 'avc1.42001e');
    let release!: () => void;
    const retype = vi.spyOn(f.adapter, 'changeType').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    try {
      await f.advance(3_001);
      await f.advance(3_001);
      await f.advance(3_001);
      await f.advance(850);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      await f.pub.publish('nextVideo', 2n, 0n);
      expect(retype).toHaveBeenCalledTimes(1);
      await f.advance(300);
      expect(f.fatal).toEqual([]);
      release(); await settle();
      expect(f.events.filter(event => event.startsWith('quality_switched'))).toHaveLength(1);
    } finally { release?.(); await settle(); await f.destroy(); }
  });

  it('a manual join keeps ordinary timeout and pause behavior', async () => {
    const { f, target } = await waiting();
    const state = f.player as unknown as AdmissionState;
    try {
      await f.advance(3_001);
      await f.advance(3_001);
      await f.advance(3_001);
      await f.advance(850);
      await f.player.selectVideoTrack('nextVideo');
      const hold = state.lastAbrSwitchFailureUs;
      f.player.pause();
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      await f.advance(500);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      await f.advance(2_501);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(1);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(1);
      expect(f.errors).toHaveLength(1);
      expect(state.lastAbrSwitchFailureUs).toBe(hold);
    } finally { await f.destroy(); }
  });

  it.each(['REQUEST_ERROR', 'PUBLISH_DONE'] as const)('sends no unsubscribe after an adopted target ends with %s', async terminal => {
    const { f, target } = await waiting();
    try {
      await f.advance(3_001);
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      f.client.onMessage?.(terminal === 'REQUEST_ERROR'
        ? { type: 'REQUEST_ERROR', requestId: varint(target.id), errorCode: varint(0), retryInterval: varint(0), errorReason: 'ended' }
        : { type: 'PUBLISH_DONE', requestId: varint(target.id), statusCode: varint(0), streamCount: varint(0), errorReason: 'ended' });
      await f.advance(10_001);
      expect(f.unsubscribed.filter(entry => entry.id === target.id)).toHaveLength(0);
      expect(f.events.filter(event => event.startsWith('quality_switch_failed'))).toHaveLength(0);
      expect(f.errors).toEqual([]);
      await f.player.selectMedia({ videoTrack: { name: 'video' } });
    } finally { await f.destroy(); }
  });

  it.each(['stall', 'later stall', 'manual', 'custom'] as const)('admits %s after an unanswered automatic timeout', async action => {
    const { f, target } = await waiting('bandwidth', false);
    try {
      await f.advance(3_001);
      expect(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      if (action === 'later stall') await f.advance(1_001);
      if (action === 'manual' || action === 'custom') await f.player.selectVideoTrack('nextVideo', action);
      else f.adapter.onStall?.(1_000);
      await settle();
      expect(f.requests.filter(r => r.name === 'nextVideo')).toHaveLength(2);
      const replacement = await f.pub.accept('nextVideo');
      if (draft === 22) await f.pub.answerFill('nextVideo');
      await f.pub.publish('nextVideo', 2n, 0n);
      await settle();
      expect(f.events.filter(e => e.startsWith('quality_switched'))).toHaveLength(1);
      expect(f.unsubscribed.filter(r => r.id === replacement.id)).toHaveLength(0);
      expect(f.fatal).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each([false, true])('keeps the running deadline on a late manual join near cap=%s', async nearCap => {
    const { f, target } = await waiting();
    try {
      await f.advance(3_001);
      if (nearCap) { await f.advance(3_001); await f.advance(3_001); }
      await f.player.selectVideoTrack('nextVideo', 'bandwidth', 'downshift');
      await f.advance(nearCap ? 800 : 2_500);
      await f.player.selectVideoTrack('nextVideo');
      expect.soft(f.requests.filter(r => r.name === 'nextVideo')).toHaveLength(1);
      expect.soft(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(0);
      await f.advance(350);
      expect.soft(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(0);
      await f.advance(nearCap ? 2_000 : 300);
      expect.soft(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      const recover = vi.spyOn(f.adapter, 'tryRecoverBufferedGap').mockReturnValue(true);
      f.adapter.onError?.(Object.assign(new Error('missing media'), { name: 'MediaGapUnrecoverableError' }));
      expect(f.fatal).toEqual([]);
      expect(recover).toHaveBeenCalledOnce();
    } finally { await f.destroy(); }
  });

  it.each(['buffer', 'lag'] as const)('caps a %s re-adoption without phantom attempt accounting', async trigger => {
    const { f, target } = await waiting();
    try {
      if (trigger === 'lag') await f.advance(3_001);
      // Isolate the boundary from lag sampling; the paired case exercises the real detector.
      const state = f.player as unknown as {
        lastAbrDownshiftUs: number;
        risingVideoDeliveryLag(): { state: { lastAttemptUs: number }; nowUs: number; excessUs: number } | null;
        log: { warn(...args: unknown[]): void };
      };
      const lag = { lastAttemptUs: 100 };
      if (trigger === 'lag') vi.spyOn(state, 'risingVideoDeliveryLag').mockReturnValue({ state: lag, nowUs: f.now(), excessUs: 500_000 });
      const downshiftUs = state.lastAbrDownshiftUs;
      const warn = vi.spyOn(state.log, 'warn');
      const subscribe = vi.spyOn(f.client, 'subscribe');
      vi.mocked(f.adapter.getBufferAheadUs).mockImplementation(() => {
        vi.mocked(performance.now).mockReturnValue(10_001);
        return 0;
      });
      await f.advance(3_001);
      expect(state.lastAbrDownshiftUs).toBe(downshiftUs);
      expect(lag.lastAttemptUs).toBe(100);
      expect(warn.mock.calls.filter(([message]) => /Video delivery trend|Buffer %.1fs/.test(String(message)))).toHaveLength(0);
      expect(subscribe).not.toHaveBeenCalled();
      expect(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      expect(f.events.filter(e => e.startsWith('quality_switch_failed'))).toHaveLength(1);
      await f.advance(999);
      f.player.tick();
      expect(subscribe).not.toHaveBeenCalled();
    } finally { await f.destroy(); }
  });

  it('does not revive a withdrawn target when its end of track arrives', async () => {
    const { f, target } = await waiting();
    try {
      vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(2_000_000);
      await f.advance(3_001);
      expect(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      f.client.onObject?.(9900n, { kind: 'gap', trackAlias: varint(ALIAS.nextVideo), groupId: varint(2),
        subgroupId: varint(0), objectId: varint(0), status: ObjectStatus.END_OF_TRACK });
      await settle();
      expect(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      await f.advance(10_001);
      expect(f.events.filter(e => e.startsWith('quality_switch_failed'))).toHaveLength(0);
      expect(f.unsubscribed.filter(r => r.id === target.id)).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each(['bandwidth', 'recovery'] as const)('a %s target arrival after a hold decision cannot start a turn', async reason => {
    const { f, target } = await waiting(reason);
    try {
      vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(2_000_000);
      await f.advance(3_001);
      if (f.unsubscribed.some(e => e.id === target.id)) f.pub.stop('nextVideo');
      await f.pub.publish('nextVideo', 2n, 0n);
      expect(f.events.filter(e => e.startsWith('quality_switched'))).toHaveLength(0);
      expect(f.unsubscribed.filter(e => e.id === target.id)).toHaveLength(1);
      expect(f.requests.filter(e => e.name === 'nextVideo')).toHaveLength(1);
    } finally { await f.destroy(); }
  });

  it('same-target adoption charges the ordinary lag attempt cooldown', async () => {
    const { f } = await waiting();
    try {
      vi.mocked(f.adapter.getBufferAheadUs).mockReturnValue(2_000_000);
      await f.pub.publish('video', 1n, 1n);
      for (let object = 2n; object <= 6n; object++) {
        await f.advance(600);
        await f.pub.publish('video', 1n, object);
      }
      f.player.tick();
      await settle();
      if (f.requests.filter(r => r.name === 'nextVideo').length === 2) {
        await f.pub.accept('nextVideo');
        if (draft === 22) await f.pub.answerFill('nextVideo');
      }
      // Observe accounting without replacing the real lag detector or its decision.
      const state = f.player as unknown as {
        pendingVideoSwitch: unknown; lastAbrDownshiftUs: number;
        videoDeliveryLag: { lastAttemptUs: number | null } | null;
      };
      const attempt = state.videoDeliveryLag?.lastAttemptUs;
      expect.soft(attempt).toBeGreaterThan(0);
      expect.soft(state.lastAbrDownshiftUs).toBeGreaterThan(0);
      for (let object = 7n; object <= 11n; object++) {
        await f.advance(600);
        await f.pub.publish('video', 1n, object);
      }
      f.player.tick();
      await settle();
      expect(state.videoDeliveryLag?.lastAttemptUs).toBe(attempt);
      await expect(f.player.selectMedia({ videoTrack: { name: 'video' } })).resolves.toBeUndefined();
      expect(state.pendingVideoSwitch).toBeNull();
    } finally { await f.destroy(); }
  });

});

it('resumes across common buffered media while a video switch is still pending', async () => {
  const f = await fixture(18, { controlledClock: true });
  try {
    await playOldPartial(f);
    await f.pub.publish('video', 3n, 1n); await f.pub.publish('video', 3n, 2n, { closeGroup: true });
    f.stallAt(4.5);
    const arm = vi.spyOn(f.adapter, 'setLiveResumePending');
    const switching = f.player.selectVideoTrack('nextVideo'); switching.catch(() => {});
    await settle();
    expect(f.pub.requestOf('nextVideo')).toBeDefined();
    f.player.pause(); f.player.play();
    expect.soft(arm).toHaveBeenCalledWith(true); await settle();
    await f.pub.publishGroup('video', 7n); await f.advance(300);
    expect(f.video.seekCount).toBe(0); // Audio still ends before the resumed video.
    await f.pub.publishGroup('audio', 7n); await f.advance(300);
    expect(f.elementRanges()).toContainEqual([9, 10.5]);
    expect(f.video.currentTime).toBe(9); expect(f.video.seekCount).toBe(1);
    expect(f.events.some(event => event.startsWith('quality_switched'))).toBe(false);
    expect(f.jumps).toEqual([]); expect(f.fatal).toEqual([]);
  } finally { await f.destroy(); }
});
