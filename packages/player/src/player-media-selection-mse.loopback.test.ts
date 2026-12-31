/** Real request streams and CMAF assembly; observable append calls are not native MSE playback. */
import { expect, it, vi } from 'vitest';
import { AuthorizationError } from '@openmoq/webtransport';
import { MessageParam } from '@openmoq/transport';
import { LocmafEncoder, LocmafGroupState, parseLocmafTrackContext, serializeLocmafObject } from '@openmoq/locmaf';
import { inspectChunk } from '../../locmaf/test-support/inspect.js';
import { buildInit } from '../../locmaf/test-support/cmaf.js';
import { gate } from '../test-support/audio-selection.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { boxSize } from '../../browser/src/mp4-box.js';
import type { MediaSelectionOptions } from './index.js';
import { mediaSelectionMseFixture, mseMediaRefs, mseMediaTracks } from '../test-support/media-selection-mse.js';

type Fixture = Awaited<ReturnType<typeof mediaSelectionMseFixture>>;
const identity = (ref: { name: string; namespace: readonly string[] }) => ({ name: ref.name, namespaceFields: [...ref.namespace] });
const sourceKey = (ref: { name: string; namespace: readonly string[] }) => JSON.stringify([ref.namespace, ref.name]);
function oldIsOwned(f: Fixture) {
  expect(f.player.selection.video).toEqual(identity(mseMediaRefs.oldVideo));
  expect(f.player.selection.audio).toEqual(identity(mseMediaRefs.oldAudio));
  for (const ref of [mseMediaRefs.oldVideo, mseMediaRefs.oldAudio]) expect(f.wire.stopped).not.toContain(f.wire.request(ref).id);
  expect(f.transportCalls).toHaveLength(1); expect(f.wire.transport.closeInfo).toBeUndefined();
}
async function reference(f: Fixture) {
  expect(f.player.mediaTimelineReference).toBeNull(); // arms real source receipt collection
  await f.sendOld(1_000_040_000n, 1n);
  const value = f.player.mediaTimelineReference;
  expect(value).toMatchObject({ track: identity(mseMediaRefs.oldAudio), observedSourceTimeUs: 1_000_040_000n, domain: 'media-time' });
  if (!value) throw new Error('Accepted old media did not produce a reference');
  return value;
}
const nextProgram = { renderGroup: 2, videoTrack: mseMediaRefs.nextVideo, audioTrack: mseMediaRefs.nextAudio } as const;
function maps(referenceToken: object): MediaSelectionOptions {
  return { timeline: { kind: 'reference-map', referenceToken,
    video: { sourceTimeUs: 90_000_000n, referenceTimeUs: 1_000_000_000n },
    audio: { sourceTimeUs: 900_000_000n, referenceTimeUs: 1_000_000_000n } } };
}
function watch(promise: Promise<void>) {
  const state: { status: 'pending' | 'fulfilled' | 'rejected'; error?: unknown } = { status: 'pending' };
  void promise.then(() => { state.status = 'fulfilled'; }, error => { state.status = 'rejected'; state.error = error; });
  return state;
}
async function beginProgram(f: Fixture, holdAudio = false) {
  const current = await reference(f), before = f.player.selection, events = f.selections.length;
  const release = holdAudio ? f.hold('nextAudio') : () => {};
  const selecting = f.player.selectMedia(nextProgram, maps(current.token)), state = watch(selecting);
  await flush(512);
  // An early unsupported-capability refusal must fail here as an assertion,
  // before any attempt to accept a request which was never issued.
  expect(state.status, String(state.error)).toBe('pending');
  return { current, before, events, release, selecting, state };
}
async function beginView(f: Fixture, signal?: AbortSignal) {
  const current = await reference(f);
  const selecting = f.player.selectMedia({ videoTrack: mseMediaRefs.viewVideo }, { ...(signal ? { signal } : {}), timeline: {
    kind: 'reference-map', referenceToken: current.token, video: { sourceTimeUs: 700_000_000n, referenceTimeUs: 1_000_000_000n } } });
  const state = watch(selecting);
  await flush(512);
  expect(state.status, String(state.error)).toBe('pending');
  return { selecting, state };
}
function noTargetAppend(f: Fixture) {
  expect(f.appendCalls.filter(append => [31, 41, 51].includes(append.marker))).toEqual([]);
}
async function oldStillSubmits(f: Fixture, ptsUs = 1_000_060_000n, object = 2n) {
  const count = f.appendCalls.length;
  await f.sendOld(ptsUs, object);
  expect(f.appendCalls).toHaveLength(count + 2);
  expect(f.appendCalls.slice(-2).map(append => [append.media, append.marker, append.presentationTimeUs]))
    .toEqual([['video', 11, ptsUs - 1_000_000_000n], ['audio', 21, ptsUs - 1_000_000_000n]]);
  expect(f.appendCalls.slice(-2).map(append => [append.trackName, append.sourceKey])).toEqual([
    [mseMediaRefs.oldVideo.name, sourceKey(mseMediaRefs.oldVideo)], [mseMediaRefs.oldAudio.name, sourceKey(mseMediaRefs.oldAudio)],
  ]);
  oldIsOwned(f);
}
function oldPhysicalStateRetained(f: Fixture) {
  expect(f.installed.get('video')).toEqual(f.headers.video); expect(f.installed.get('audio')).toEqual(f.headers.audio);
  expect(f.sourceMutations.filter(event => ['reset', 'destroy', 'changeType'].includes(event.kind))).toEqual([]);
}

const deliveryTimeouts = { deliveryTimeoutMs: 3000, subgroupDeliveryTimeoutMs: 2500 };
it.each(['view', 'program'] as const)('requests both delivery timeouts on every prepared %s output', async mode => {
  const f = await mediaSelectionMseFixture({ timeoutMs: 10_000, config: deliveryTimeouts });
  try {
    if (mode === 'program') await beginProgram(f);
    else await beginView(f);
    const targets = mode === 'program' ? [mseMediaRefs.nextVideo, mseMediaRefs.nextAudio] : [mseMediaRefs.viewVideo];
    for (const target of targets) {
      const params = f.wire.request(target).parameters;
      expect(params.get(MessageParam.DELIVERY_TIMEOUT)).toEqual([3000n]);
      expect(params.get(MessageParam.SUBGROUP_DELIVERY_TIMEOUT)).toEqual([2500n]);
    }
  } finally { await f.destroy(); }
});

it.each([
  { label: 'view', program: false, config: {} },
  { label: 'program', program: true, config: {} },
  { label: 'explicit NextGroupStart', program: false, config: { subscriptionFilter: { type: 'NextGroupStart' as const }, subscriberPriority: 100 } },
  { label: 'view with delivery timeouts', program: false, config: deliveryTimeouts },
  { label: 'program with delivery timeouts', program: true, config: deliveryTimeouts },
])('waits for a delayed live Group for $label', async ({ program, config }) => {
  const f = await mediaSelectionMseFixture({ timeoutMs: 10_000, config });
  vi.useFakeTimers();
  try {
    const target = program ? 'nextVideo' : 'viewVideo';
    const operation = program ? await beginProgram(f) : await beginView(f);
    await f.accept(target);
    if (program) await f.accept('nextAudio');
    expect(f.wire.server.session.getIncomingSubscription(f.wire.request(mseMediaRefs[target]).id)?.remoteFilterType).toBe('NextGroupStart');
    await vi.advanceTimersByTimeAsync(5_500);
    expect(operation.state.status).toBe('pending');
    await oldStillSubmits(f);
    await f.send(target, program ? 90_080_000n : 700_080_000n, 0n, 40_000n);
    if (program) {
      noTargetAppend(f);
      await f.send('nextAudio', 900_080_000n);
    }
    await operation.selecting;
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs[target]));
    expect(f.player.selection.audio).toEqual(identity(program ? mseMediaRefs.nextAudio : mseMediaRefs.oldAudio));
    expect(f.appendCalls.filter(a => a.marker === (program ? 31 : 51))).toHaveLength(1);
  } finally { await f.destroy(); vi.useRealTimers(); }
});

it.each([
  { label: 'delayed next Group', config: {}, deadline: null },
  { label: 'silent NextGroupStart', config: {}, deadline: 10_000 },
  { label: 'LargestObject', config: { subscriptionFilter: { type: 'LargestObject' as const } }, deadline: 3_000 },
])('bounds selectMedia changing only audio with $label', async ({ config, deadline }) => {
  const f = await mediaSelectionMseFixture({ timeoutMs: 60_000, config, tracks: { nextAudio: { renderGroup: 1, altGroup: 21 } } });
  vi.useFakeTimers();
  try {
    const current = await reference(f);
    const selecting = f.player.selectMedia({ audioTrack: mseMediaRefs.nextAudio }, { timeline: {
      kind: 'reference-map', referenceToken: current.token, audio: { sourceTimeUs: 900_000_000n, referenceTimeUs: 1_000_000_000n } } });
    const state = watch(selecting);
    await flush(512);
    expect(state.status, String(state.error)).toBe('pending');
    await f.accept('nextAudio');
    if (deadline === null) {
      await vi.advanceTimersByTimeAsync(5_500);
      expect(state.status, String(state.error)).toBe('pending');
      oldIsOwned(f);
      await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
      await selecting;
      expect(f.player.selection.audio).toEqual(identity(mseMediaRefs.nextAudio));
      expect(f.player.selection.video).toEqual(identity(mseMediaRefs.oldVideo));
      return;
    }
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(state.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await expect(selecting).rejects.toThrow('Media selection timed out');
    expect(f.wire.stopped).toContain(f.wire.request(mseMediaRefs.nextAudio).id);
    oldIsOwned(f);
  } finally { await f.destroy(); vi.useRealTimers(); }
});

it.each([
  { label: 'live ceiling', options: {}, deadline: 10_000 },
  { label: 'short connection timeout', options: { timeoutMs: 100 }, deadline: 100 },
  { label: 'finite video', options: { finiteView: true }, deadline: 3_000 },
  { label: 'explicit LargestObject', options: { config: { subscriptionFilter: { type: 'LargestObject' as const } } }, deadline: 3_000 },
  { label: 'priority without filter', options: { config: { subscriberPriority: 100 } }, deadline: 10_000 },
])('bounds a silent view by $label', async ({ label, options, deadline }) => {
  const f = await mediaSelectionMseFixture({ timeoutMs: 60_000, ...options });
  vi.useFakeTimers();
  try {
    const operation = await beginView(f);
    await f.accept('viewVideo');
    if (label === 'priority without filter') {
      const id = f.wire.request(mseMediaRefs.viewVideo).id;
      expect(f.wire.server.session.getIncomingSubscription(id)?.remoteFilterType).toBe('NextGroupStart');
    }
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(operation.state.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await expect(operation.selecting).rejects.toThrow('Media selection timed out');
    expect(f.wire.stopped).toContain(f.wire.request(mseMediaRefs.viewVideo).id);
    noTargetAppend(f); await oldStillSubmits(f);
  } finally { await f.destroy(); vi.useRealTimers(); }
});

it('starts exact-tuple old A/V through real same-config CMAF assembly and recorded source offsets', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    oldIsOwned(f);
    expect(f.wire.requests.map(({ name, namespace }) => ({ name, namespace }))).toEqual([
      mseMediaRefs.catalog, mseMediaRefs.oldVideo, mseMediaRefs.oldAudio,
    ]);
    expect(f.assemblers).toHaveLength(1);
    expect(f.sourceAppends.map(append => [append.media, append.marker, append.presentationTimeUs, append.timestampOffset]))
      .toEqual([['video', mseMediaTracks.oldVideo.marker, 0n, 0], ['audio', mseMediaTracks.oldAudio.marker, 0n, 0]]);
    expect(f.segments.map(segment => segment.bytes)).toEqual(f.sourceAppends.map(append => append.bytes));
    expect(f.timestampOffsets).toEqual(new Map([['video', 0], ['audio', 0]]));
    expect(f.sourceMutations.filter(event => event.kind === 'setTimestampOffset')).toEqual([
      { kind: 'setTimestampOffset', media: 'video', value: 0 }, { kind: 'setTimestampOffset', media: 'audio', value: 0 },
    ]);
    expect(f.runningAssembler.capturePresentationPlacement('audio')?.toRebasedTimeUs(1_000_000_000n))
      .toEqual({ numerator: 0n, denominator: 1n });
    expect(f.errors).toEqual([]); expect(f.wire.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('captures the canonical raw reference only from accepted old media while later old appends continue', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const current = await reference(f), placement = f.runningAssembler.capturePresentationPlacement('audio');
    expect(placement?.toRebasedTimeUs(current.observedSourceTimeUs)).toEqual({ numerator: 40000n, denominator: 1n });
    await f.sendOld(1_000_060_000n, 2n);
    expect(f.player.mediaTimelineReference?.token).toBe(current.token);
    expect(f.sourceAppends.slice(-2).map(append => [append.media, append.marker, append.presentationTimeUs]))
      .toEqual([['video', mseMediaTracks.oldVideo.marker, 60000n], ['audio', mseMediaTracks.oldAudio.marker, 60000n]]);
    oldIsOwned(f); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('passes the runtime source identity to old media assembly and appends without changing human track names', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    expect(f.source.supportsTrackIdentity).toBe(true); expect(f.runningAssembler.supportsTrackIdentity).toBe(true);
    for (const [marker, ref] of [[11, mseMediaRefs.oldVideo], [21, mseMediaRefs.oldAudio]] as const) {
      const append = f.appendCalls.find(append => append.marker === marker);
      expect(append?.trackName).toBe(ref.name);
      expect.soft(append?.sourceKey).toBe(sourceKey(ref));
      const segment = f.segments.find(segment => segment.media === (marker === 11 ? 'video' : 'audio'));
      expect(segment?.trackName).toBe(ref.name);
      expect.soft(segment?.sourceKey).toBe(sourceKey(ref));
    }
    oldIsOwned(f); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('adopts same-init MSE A/V namespace tuples together with distinct raw PTS placed on the continuing element timeline', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f, true);
    await f.accept('nextVideo'); await f.accept('nextAudio');
    expect(f.wire.request(mseMediaRefs.nextVideo)).toMatchObject(mseMediaRefs.nextVideo);
    expect(f.wire.request(mseMediaRefs.nextAudio)).toMatchObject(mseMediaRefs.nextAudio);
    await f.send('nextVideo', 90_080_000n, 0n, 40_000n); await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f);
    operation.release(); await flush(512);
    expect(operation.state.status, String(operation.state.error)).toBe('fulfilled'); await operation.selecting;
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.nextVideo));
    expect(f.player.selection.audio).toEqual(identity(mseMediaRefs.nextAudio));
    expect(f.player.selection.revision).toBe(operation.before.revision + 1);
    expect(f.selections.slice(operation.events)).toEqual([f.player.selection]);
    const video = f.sourceAppends.find(append => append.marker === 31), audio = f.sourceAppends.find(append => append.marker === 41);
    expect(video).toMatchObject({ media: 'video', trackName: mseMediaRefs.nextVideo.name, sourceKey: sourceKey(mseMediaRefs.nextVideo),
      presentationTimeUs: 80000n, decodeTimeUs: 40000n, ctoTicks: 3600, timestampOffset: 0 });
    expect(audio).toMatchObject({ media: 'audio', trackName: mseMediaRefs.nextAudio.name, sourceKey: sourceKey(mseMediaRefs.nextAudio),
      presentationTimeUs: 80000n, decodeTimeUs: 70000n, ctoTicks: 480, timestampOffset: 0 });
    expect(f.sent.filter(input => input.key === 'nextVideo' || input.key === 'nextAudio').map(input => input.rawPresentationTimeUs))
      .toEqual([90_080_000n, 900_080_000n]);
    expect(f.segments.some(segment => segment.bytes.every((value, index) => value === video?.bytes[index]) && segment.bytes.length === video?.bytes.length)).toBe(true);
    for (const ref of [mseMediaRefs.oldVideo, mseMediaRefs.oldAudio]) expect(f.wire.stopped).toContain(f.wire.request(ref).id);
    expect(f.transportCalls).toHaveLength(1); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('maps an MSE view using the adopted reference while retaining the exact audio owner and its request', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const before = f.player.selection, events = f.selections.length;
    const { selecting, state } = await beginView(f);
    await f.accept('viewVideo'); await f.send('oldAudio', 1_000_080_000n, 2n); await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    await flush(512); expect(state.status, String(state.error)).toBe('fulfilled'); await selecting;
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo));
    expect(f.player.selection.audio).toEqual(before.audio);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, trackName: mseMediaRefs.viewVideo.name,
      sourceKey: sourceKey(mseMediaRefs.viewVideo), presentationTimeUs: 80000n, decodeTimeUs: 40000n, timestampOffset: 0 });
    expect(f.sourceAppends.filter(append => append.media === 'audio').at(-1)).toMatchObject({ marker: 21,
      trackName: mseMediaRefs.oldAudio.name, sourceKey: sourceKey(mseMediaRefs.oldAudio), presentationTimeUs: 80000n });
    expect(f.wire.requests.filter(request => request.name === mseMediaRefs.oldAudio.name
      && JSON.stringify(request.namespace) === JSON.stringify(mseMediaRefs.oldAudio.namespace))).toHaveLength(1);
    expect(f.wire.requests).toHaveLength(4); expect(f.wire.stopped).not.toContain(f.wire.request(mseMediaRefs.oldAudio).id);
    expect(f.selections.slice(events)).toEqual([f.player.selection]); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([
  ['refuse', 'Target video request was refused before adoption'],
  ['abort', 'Media selection cancelled'],
  ['destroy', 'Player destroyed during media selection'],
] as const)('reports a view failure for the correct request or transaction on %s', async (action, message) => {
  const f = await mediaSelectionMseFixture({ timeoutMs: 10_000 });
  const controller = new AbortController();
  try {
    const operation = await beginView(f, controller.signal);
    if (action === 'refuse') await f.wire.reject(mseMediaRefs.viewVideo);
    else {
      await f.accept('viewVideo');
      if (action === 'abort') controller.abort();
      else await f.player.destroy();
    }
    await expect(operation.selecting).rejects.toThrow(message);
    noTargetAppend(f);
    if (action !== 'destroy') await oldStillSubmits(f);
  } finally { await f.destroy(); }
});

it('keeps both old outputs when ready target video is followed by an unaccepted audio request refusal', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f);
    await f.accept('nextVideo'); await f.send('nextVideo', 90_080_000n, 0n, 40_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f);
    await f.wire.reject(mseMediaRefs.nextAudio); await flush(512);
    await expect(operation.selecting).rejects.toThrow('Target audio request was refused before adoption');
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); expect(f.acceptedQueue).toEqual([]);
    await oldStillSubmits(f, 1_000_080_000n, 3n); expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

it('does not adopt accepted but incomplete target audio and retains both old outputs at the preparation deadline', async () => {
  vi.useFakeTimers(); let f: Fixture | undefined;
  try {
    f = await mediaSelectionMseFixture({ timeoutMs: 100 });
    const operation = await beginProgram(f);
    await f.accept('nextVideo'); await f.accept('nextAudio'); await f.send('nextVideo', 90_080_000n, 0n, 40_000n);
    const audio = f.chunk('nextAudio', 900_080_000n, 0n, 10_000n);
    await f.sendBytes('nextAudio', audio.subarray(0, boxSize(audio, 0)), 900_080_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f); oldPhysicalStateRetained(f);
    await oldStillSubmits(f); await vi.advanceTimersByTimeAsync(99); expect(operation.state.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1); await expect(operation.selecting).rejects.toThrow('Media selection timed out');
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); expect(f.acceptedQueue).toEqual([]);
    await oldStillSubmits(f, 1_000_080_000n, 3n);
  } finally { await f?.destroy(); vi.useRealTimers(); }
});

it('reports a changed video offset so the caller can retry with fresh placement', async () => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginView(f);
    await f.accept('viewVideo');
    f.timestampOffsets.set('video', 0.01);
    await f.send('viewVideo', 700_080_000n, 0n, 40_000n);
    await expect(operation.selecting).rejects.toMatchObject({
      code: 0x1306, message: 'MSE presentation placement changed during preparation',
    });
  } finally { await f.destroy(); }
});

it.each([new Error('hook'), new AuthorizationError('authorization')])('leaves a $message error untouched', async failure => {
  const f = await mediaSelectionMseFixture();
  try {
    const current = await reference(f);
    f.player.hooks.beforeSubscribe.add(() => { throw failure; });
    const rejected = await f.player.selectMedia(nextProgram, maps(current.token)).catch(error => error);
    expect({ original: rejected === failure, coded: 'code' in failure }).toEqual({ original: true, coded: false });
  } finally { await f.destroy(); }
});

it.each(['native offset', 'assembler placement'] as const)('invalidates captured %s before held target media can adopt', async invalidation => {
  const f = await mediaSelectionMseFixture();
  try {
    const operation = await beginProgram(f, true);
    const placement = f.runningAssembler.capturePresentationPlacement('audio');
    expect(placement).not.toBeNull(); expect(f.source.getTimestampOffset?.('audio')).toBe(0);
    await f.accept('nextVideo'); await f.accept('nextAudio');
    await f.send('nextVideo', 90_080_000n, 0n, 40_000n); await f.send('nextAudio', 900_080_000n, 0n, 10_000n);
    expect(operation.state.status).toBe('pending'); noTargetAppend(f);
    if (invalidation === 'native offset') f.timestampOffsets.set('audio', 0.25);
    else {
      f.runningAssembler.setPresentationPlacement('audio', { sourceTimeUs: 1_000_000_000n, rebasedTimeUs: { numerator: 0n, denominator: 1n } });
      expect(f.runningAssembler.capturePresentationPlacement('audio')).toBeNull();
    }
    operation.release(); await flush(512); await expect(operation.selecting).rejects.toThrow();
    expect(f.player.selection).toEqual(operation.before); expect(f.selections).toHaveLength(operation.events);
    noTargetAppend(f); oldPhysicalStateRetained(f); await oldStillSubmits(f);
    if (invalidation === 'native offset') expect(f.source.getTimestampOffset?.('audio')).toBe(0.25);
    else expect(f.runningAssembler.capturePresentationPlacement('audio')?.token).not.toBe(placement?.token);
    expect(f.errors.some(error => error.severity === 'fatal')).toBe(false);
  } finally { await f.destroy(); }
});

const videoInit = buildInit({ trackId: 12, timescale: 60000, handler: 'vide', trex: { duration: 1200 } });
const audioInit = buildInit({ trackId: 22, timescale: 44100, handler: 'soun', trex: { duration: 882 } });
const ownView = { viewVideo: { init: videoInit } };
const ownProgram = { nextVideo: { init: videoInit }, nextAudio: { init: audioInit } };
const level = 'avc1.64001f', original = 'avc1.640028', audioCodec = 'mp4a.40.2';
const larger = { init: videoInit, codec: level, width: 1280, height: 720 };
const changes = (f: Fixture) => f.sourceMutations.filter(e => e.kind === 'changeType').map(e => [e.media, e.codec, e.init]);
const order = (f: Fixture) => f.sourceMutations.map(e => e.kind);
const view = { videoAltGroup: 12 };
function offsets(f: Fixture) {
  for (const role of ['video', 'audio'] as const) f.source.setTimestampOffset!(role, 0.25);
}
async function startView(f: Fixture, signal?: AbortSignal) {
  offsets(f);
  const current = await reference(f), before = f.player.selection;
  const selecting = f.player.selectMedia(view, { ...(signal && { signal }), timeline: {
    kind: 'reference-map', referenceToken: current.token, video: { sourceTimeUs: 90_000_000n, referenceTimeUs: 1_000_000_000n } } });
  const state = watch(selecting);
  await flush(512); expect(state.status, String(state.error)).toBe('pending');
  await f.accept('viewVideo');
  oldPhysicalStateRetained(f);
  await f.send('viewVideo', 90_080_000n, 0n, 40_000n);
  return { selecting, state, before, current };
}
async function stageProgram(f: Fixture) {
  offsets(f);
  const operation = await beginProgram(f);
  await f.accept('nextVideo'); await f.accept('nextAudio');
  await f.send('nextVideo', 90_080_000n);
  expect(operation.state.status).toBe('pending'); oldPhysicalStateRetained(f); noTargetAppend(f);
  await f.send('nextAudio', 900_080_000n);
  return operation;
}
async function recovered(f: Fixture, before: Fixture['player']['selection'], program = false) {
  expect(f.player.selection).toEqual(before);
  for (const ref of program ? [mseMediaRefs.nextVideo, mseMediaRefs.nextAudio] : [mseMediaRefs.viewVideo]) {
    expect(f.wire.stopped).toContain(f.wire.request(ref).id);
  }
  expect(f.installed.get('video')).toEqual(f.headers.video);
  expect(f.installed.get('audio')).toEqual(f.headers.audio);
  expect(f.timestampOffsets).toEqual(new Map([['video', 0.25], ['audio', 0.25]]));
  await oldStillSubmits(f);
  noTargetAppend(f); expect(f.errors.filter(e => e.severity === 'fatal')).toEqual([]);
}
async function successor(f: Fixture, token: object) {
  const selecting = f.player.selectMedia(nextProgram, maps(token)), state = watch(selecting);
  await flush(512); expect(state.status, String(state.error)).toBe('pending');
  await f.accept('nextVideo'); await f.accept('nextAudio');
  await f.send('nextVideo', 90_120_000n); await f.send('nextAudio', 900_120_000n);
  await selecting;
  expect(f.player.selection.video).toEqual(identity(mseMediaRefs.nextVideo));
  expect(f.sourceAppends.find(a => a.marker === 31)?.init).toEqual(f.headers.video);
}

it('changes the video initialization and LOCMAF version from 0.3 to 0.4 together', async () => {
  const f = await mediaSelectionMseFixture({ packaging: 'locmaf', tracks: {
    oldVideo: { packagingMetadata: 'version=0.3' }, viewVideo: { ...larger, packagingMetadata: 'version=0.4' },
  } });
  try {
    offsets(f);
    const { selecting } = await beginView(f);
    await f.accept('viewVideo');
    // A raw-box passthrough would hide a decoder still using the old version.
    const chunk = f.chunk('viewVideo', 700_080_000n);
    const encoded = new LocmafEncoder({ version: '0.4' }).encode(chunk, new LocmafGroupState(), parseLocmafTrackContext(videoInit), false, 0n);
    expect(encoded.kind).toBe('moof');
    await f.wire.send(mseMediaRefs.viewVideo, serializeLocmafObject(encoded), mseMediaTracks.viewVideo.group, 0n);
    await selecting;
    expect(changes(f)).toEqual([['video', level, videoInit]]);
    const appended = f.sourceAppends.at(-1)!;
    expect(appended).toMatchObject({ marker: 51, init: videoInit, presentationTimeUs: 80000n });
    expect(inspectChunk(appended.bytes).mfhdSequence).toBe(1);
  } finally { await f.destroy(); }
});

it.each([
  ['own init', 'cmaf', ownView.viewVideo, original],
  ['changed level and size', 'cmaf', larger, level],
  ['changed level and size', 'locmaf', larger, level],
  ['synthetic codec-only policy', 'cmaf', { codec: level }, level],
  ['synthetic size-only policy', 'cmaf', { width: 1280, height: 720 }, null],
  ['unchanged init and codec', 'cmaf', {}, null],
] as const)('adopts a mapped view with %s on %s', async (_, packaging, track, codec) => {
  const f = await mediaSelectionMseFixture({ packaging, tracks: { viewVideo: track } });
  try {
    const { selecting, before } = await startView(f);
    await selecting;
    const init = 'init' in track ? track.init : f.headers.video;
    expect(changes(f)).toEqual(codec ? [['video', codec, init]] : []);
    expect(order(f).slice(order(f).indexOf(codec ? 'changeType' : 'holdQueuedAppends')).filter(k => k !== 'clearTimeline'))
      .toEqual([...(codec ? ['changeType', 'completed', 'setTimestampOffset'] : []), 'holdQueuedAppends', 'discardQueuedAppends', 'appendChunk']);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, init, presentationTimeUs: 80000n, timestampOffset: 0.25 });
    expect(f.player.selection.video).toEqual(identity(mseMediaRefs.viewVideo)); expect(f.player.selection.audio).toEqual(before.audio);
    expect(f.wire.stopped).toContain(f.wire.request(mseMediaRefs.oldVideo).id);
    expect(f.wire.stopped).not.toContain(f.wire.request(mseMediaRefs.oldAudio).id);
    await f.send('oldAudio', 1_000_100_000n, 2n); await f.send('viewVideo', 90_100_000n, 1n);
    expect(f.sourceAppends.slice(-2).map(a => [a.marker, a.presentationTimeUs])).toEqual([[21, 100000n], [51, 100000n]]);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([false, true])('installs both mapped program headers in order with changed audio metadata %s', async changed => {
  const nextAudio = changed ? { init: audioInit, samplerate: 44100, channelConfig: '1' } : ownProgram.nextAudio;
  const f = await mediaSelectionMseFixture({ tracks: { ...ownProgram, nextAudio } });
  try {
    await (await stageProgram(f)).selecting;
    expect(changes(f)).toEqual([['video', original, videoInit], ['audio', audioCodec, audioInit]]);
    expect(order(f).slice(order(f).indexOf('changeType'), order(f).indexOf('holdQueuedAppends')))
      .toEqual(['changeType', 'completed', 'setTimestampOffset', 'changeType', 'completed', 'setTimestampOffset']);
    expect(f.sourceAppends.slice(-2).map(a => [a.marker, a.presentationTimeUs, a.init, a.timestampOffset]))
      .toEqual([[31, 80000n, videoInit, 0.25], [41, 80000n, audioInit, 0.25]]);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each(['video', 'audio'] as const)('undoes a mutated %s rejection in reverse order', async role => {
  const cause = new Error('rejected after installation');
  let refused = false;
  const f = await mediaSelectionMseFixture({ tracks: role === 'video' ? ownView : ownProgram,
    async afterInstall(media) { if (media === role && !refused) { refused = true; throw cause; } } });
  try {
    const op = role === 'video' ? await startView(f) : await stageProgram(f);
    await expect(op.selecting).rejects.toBe(cause);
    expect(changes(f)).toEqual([['video', original, videoInit],
      ...(role === 'audio' ? [['audio', audioCodec, audioInit], ['audio', audioCodec, f.headers.audio]] : []),
      ['video', original, f.headers.video]]);
    await recovered(f, op.before, role === 'audio');
    if (role === 'video') await successor(f, op.current.token);
  } finally { await f.destroy(); }
});

it('reinstalls the first header on a subsequent program switch', async () => {
  const f = await mediaSelectionMseFixture({ tracks: ownView });
  try {
    await (await startView(f)).selecting;
    expect(f.sourceAppends.at(-1)?.init).toEqual(videoInit);
    await f.send('oldAudio', 1_000_100_000n, 2n);
    await successor(f, f.player.mediaTimelineReference!.token);
    expect(changes(f)).toEqual([['video', original, videoInit], ['video', original, f.headers.video]]);
  } finally { await f.destroy(); }
});

it('restores the chosen start member after a rejected rendition retype in the new view', async () => {
  let calls = 0;
  const f = await mediaSelectionMseFixture({ config: { startLevel: 'lowest' }, tracks: { viewVideo: larger, highVideo: {} },
    async afterInstall() { if (++calls === 2) throw new Error('rendition rejected'); } });
  try {
    await (await startView(f)).selecting;
    const before = f.player.selection;
    expect(before.video).toEqual(identity(mseMediaRefs.viewVideo));
    await f.player.selectVideoTrack(mseMediaRefs.highVideo);
    await f.accept('highVideo'); await f.send('highVideo', 90_100_000n);
    expect(changes(f)).toEqual([['video', level, videoInit], ['video', original, f.headers.video], ['video', level, videoInit]]);
    expect(f.player.selection).toEqual(before);
    expect(f.wire.stopped).toContain(f.wire.request(mseMediaRefs.highVideo).id);
    expect(f.appendCalls.some(a => a.marker === 52)).toBe(false);
    await f.send('viewVideo', 90_120_000n, 1n);
    expect(f.sourceAppends.at(-1)).toMatchObject({ marker: 51, init: videoInit, timestampOffset: 0.25, presentationTimeUs: 120000n });
    expect(f.errors.filter(e => e.severity === 'fatal')).toEqual([]);
  } finally { await f.destroy(); }
});

it.each(['install', 'restore', 'released'] as const)('checks gap recovery ownership during %s after an interrupted view change', async phase => {
  const held = gate(), undo = gate(), controller = new AbortController();
  let calls = 0;
  const f = await mediaSelectionMseFixture({ tracks: ownView, afterInstall: () => ++calls === 1 ? held.promise : undo.promise });
  const recover = vi.fn(() => true);
  f.source.tryRecoverBufferedGap = recover;
  vi.useFakeTimers();
  try {
    const op = await startView(f, controller.signal);
    expect(calls).toBe(1);
    if (phase === 'restore') await vi.advanceTimersByTimeAsync(100);
    else controller.abort();
    await expect(op.selecting).rejects.toThrow(phase === 'restore' ? /timed out/ : /cancel/i);
    if (phase !== 'install') {
      held.resolve(); await flush(512);
      expect(calls).toBe(2);
    }
    if (phase === 'released') {
      undo.resolve(); await flush(512);
      await recovered(f, op.before);
    }
    // An excluded gap is terminal, so probe each phase on a fresh player.
    f.source.onError?.(Object.assign(new Error('gap'), { name: 'MediaGapUnrecoverableError' }));
    expect(recover).toHaveBeenCalledTimes(phase === 'released' ? 1 : 0);
    expect(f.errors.filter(error => error.severity === 'fatal')).toHaveLength(phase === 'released' ? 0 : 1);
  } finally {
    held.resolve(); undo.resolve(); await flush(512); vi.useRealTimers(); await f.destroy();
  }
});

it.each([false, true])('fences old video through a held installation with cancellation %s', async cancel => {
  const held = gate(), controller = new AbortController();
  const f = await mediaSelectionMseFixture({ tracks: ownView, afterInstall: () => held.promise });
  try {
    const op = await startView(f, controller.signal);
    expect(op.state.status, String(op.state.error)).toBe('pending');
    expect(f.installed.get('video')).toEqual(videoInit); expect(order(f).at(-1)).toBe('changeType');
    if (cancel) {
      controller.abort(); await expect(op.selecting).rejects.toThrow(/cancel/i);
      await expect(f.player.selectMedia(nextProgram, maps(op.current.token))).rejects.toThrow(/busy/);
      held.resolve(); await flush(512);
      expect(changes(f)).toEqual([['video', original, videoInit], ['video', original, f.headers.video]]);
      await recovered(f, op.before); await successor(f, op.current.token);
    } else {
      const count = f.appendCalls.length, emitted = f.segments.length;
      await f.sendOld(1_000_060_000n, 2n);
      expect(f.segments.slice(emitted)).toContainEqual(expect.objectContaining({ assembler: 0, sourceKey: sourceKey(mseMediaRefs.oldVideo) }));
      await f.send('viewVideo', 90_100_000n, 1n);
      expect(f.appendCalls.slice(count).map(a => a.marker)).toEqual([21]);
      held.resolve(); await op.selecting;
      expect(f.appendCalls.slice(count + 1).map(a => [a.marker, a.presentationTimeUs])).toEqual([[51, 80000n], [51, 100000n]]);
    }
  } finally { held.resolve(); await f.destroy(); }
});

it('restores the old view on queue refusal after reconfiguration', async () => {
  const f = await mediaSelectionMseFixture({ tracks: ownView });
  try {
    f.source.holdQueuedAppends = () => { throw new Error('queue refused'); };
    const op = await startView(f);
    await expect(op.selecting).rejects.toThrow('queue refused');
    expect(changes(f)).toEqual([['video', original, videoInit], ['video', original, f.headers.video]]);
    await recovered(f, op.before);
  } finally { await f.destroy(); }
});

it.each(['missing audio', 'isolated factory'])('checks every output before mutation on %s failure', async failure => {
  const f = await mediaSelectionMseFixture({ tracks: ownProgram, beforePreflight() {
    if (failure === 'isolated factory') throw new Error('isolated factory refused');
  } });
  try {
    if (failure === 'missing audio') {
      // Hide all sources of running audio evidence without retiring its live subscription.
      const player = f.player as unknown as { runningInitBytes(role: 'video' | 'audio'): Uint8Array | undefined };
      const running = player.runningInitBytes.bind(player);
      vi.spyOn(player, 'runningInitBytes').mockImplementation(role => role === 'audio' ? undefined : running(role));
    }
    const op = await stageProgram(f);
    await expect(op.selecting).rejects.toThrow(failure === 'missing audio'
      ? 'Cannot replace audio without its running initialization' : 'isolated factory refused');
    expect(changes(f)).toEqual([]); await recovered(f, op.before, true);
  } finally { await f.destroy(); }
});

it.each(['changed audio codec', 'unsupported size', 'unsupported init'])('refuses %s without touching live media', async scenario => {
  const f = await mediaSelectionMseFixture({ tracks: { ...ownView, nextAudio: { codec: 'opus' },
    ...(scenario === 'unsupported size' && { viewVideo: larger }) } });
  try {
    if (scenario !== 'changed audio codec') delete f.source.changeType;
    if (scenario === 'unsupported init') {
      const op = await startView(f);
      await expect(op.selecting).rejects.toThrow(/initialization/);
      await recovered(f, op.before);
    } else {
      const current = await reference(f), before = f.player.selection;
      await expect(f.player.selectMedia(scenario === 'unsupported size' ? view : nextProgram, maps(current.token)))
        .rejects.toThrow(/decoder metadata/);
      expect(f.wire.requests).toHaveLength(3); expect(f.player.selection).toEqual(before);
      await oldStillSubmits(f); noTargetAppend(f); expect(f.errors).toEqual([]);
    }
    expect(changes(f)).toEqual([]);
  } finally { await f.destroy(); }
});
