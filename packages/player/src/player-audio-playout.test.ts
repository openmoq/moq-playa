import { expect, it, vi } from 'vitest';
import { DeferredAudioOutput } from '../../browser/src/deferred-audio-output.js';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';
import { WebAudioOutput } from '../../browser/src/webaudio-output.js';
import { audioSelectionFixture, refs } from '../test-support/audio-selection.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import type { AudioDecoderLike, AudioOutputLike } from './interfaces.js';

// Modeled context and PCM; the output, player and loopback are real.
function nativeOutput() {
  const starts: number[] = [], stops: number[] = [];
  const context = { currentTime: 0, state: 'running', destination: {},
    createBuffer: () => ({ duration: 0.02, getChannelData: () => new Float32Array(960) }),
    createBufferSource: () => ({ buffer: null, playbackRate: { value: 1 }, onended: null,
      connect() {}, disconnect() {}, stop() { stops.push(1); }, start(time: number) { starts.push(time); } }),
  };
  const output = new WebAudioOutput(context as unknown as AudioContext, undefined, 0, { now: () => 10_000_000 });
  const schedule = output.schedule.bind(output);
  output.schedule = (_data, time, token, timing) => schedule({ timestamp: 0, numberOfChannels: 1, numberOfFrames: 960,
    sampleRate: 48_000, copyTo() {}, close() {} }, time, token, timing);
  return { output, context, starts, stops, schedule: () => output.schedule(null, 0) };
}

it('accumulates displaced and restored outputs only in diagnostic snapshots', async () => {
  const player = new MoqtPlayer({ url: 'https://relay.invalid', namespace: 'live', createTransport: vi.fn() });
  // Count-only owners exercise the same replacement boundary as frame totals.
  const state = player as unknown as { audioOutput: AudioOutputLike | null };
  const first = { schedule() {}, flush() {}, destroy() {}, currentPlayoutTimeUs: 0,
    runDryCount: 2, runDrySilenceMs: 40, scheduledDurationMs: 100 };
  try {
    expect(player.diagnosticSnapshot()).not.toHaveProperty('audioPlayout');
    state.audioOutput = first;
    state.audioOutput = { ...first, runDryCount: 3, runDrySilenceMs: 60, scheduledDurationMs: 200 };
    const snapshot = player.diagnosticSnapshot();
    expect(snapshot.audioPlayout).toEqual({ runDryCount: 5, runDrySilenceMs: 100, scheduledDurationMs: 300 });
    state.audioOutput = first; first.runDryCount++;
    expect(player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(6);
    expect(snapshot.audioPlayout?.runDryCount).toBe(5);
    expect(player.stats).not.toHaveProperty('runDryCount'); expect(player.stats).not.toHaveProperty('audioPlayout');
    state.audioOutput = null;
    await player.destroy(); expect(player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(6);
  } finally { state.audioOutput = null; await player.destroy(); }
});

it('excludes the intentional pause gap through the player', async () => {
  const n = nativeOutput();
  const f = await locSeekFixture(18, true, true, { playerConfig: { createAudioOutput: () => n.output } });
  try {
    n.schedule(); n.context.currentTime = 0.05; n.schedule();
    expect(n.output.runDryCount).toBe(1);
    f.player.pause(); n.context.currentTime = 1; f.player.play();
    n.schedule(); expect(n.output.runDryCount).toBe(1); expect(n.stops.length).toBeGreaterThan(0);
    expect(f.player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(1);
  } finally { await f.destroy(); }
});

it('excludes an audio track switch with the existing output flush', async () => {
  const n = nativeOutput();
  const f = await audioSelectionFixture(18, { path: 'loc', config: { createAudioOutput: () => n.output } });
  try {
    expect(n.starts).toHaveLength(1);
    const stopCount = n.stops.length;
    n.context.currentTime = 0.1;
    const selecting = f.player.selectAudioTrack(refs.spanish);
    await flush(512); await f.wire.accept(refs.spanish, 301n);
    await f.sendAudio('spanish', 70n, 2n, 10_040_000n); f.tick(1); await flush(512); await selecting;
    expect(f.player.selection.audio?.name).toBe(refs.spanish.name);
    expect(n.starts).toHaveLength(2); expect(n.stops).toHaveLength(stopCount + 1);
    expect(n.output.runDryCount).toBe(0);
    expect(f.player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(0);
    n.context.currentTime = 1; n.schedule(); expect(n.output.runDryCount).toBe(1);
  } finally { await f.destroy(); }
});

it('gathers audio totals and links audio subscriptions only when offered', async () => {
  const n = nativeOutput();
  const f = await audioSelectionFixture(18, { path: 'loc', config: { createAudioOutput: () => n.output } });
  try {
    n.context.currentTime = 1; n.schedule();
    const source = createStatsSource(f.player), report = await source.getStats();
    expect(report.get('audio-playout')).toMatchObject({ type: 'audio-playout',
      runDryCount: 1, scheduledDurationMs: 40 });
    expect([...report.values()].find(s => s.type === 'moq-subscription' && s.name === refs.english.name))
      .toHaveProperty('playoutId', 'audio-playout');
    await f.destroy(); expect({ ...(await source.getStats()).get('audio-playout'), timestamp: 0 })
      .toEqual({ ...report.get('audio-playout'), timestamp: 0 });
  } finally { await f.destroy(); }
  const absent = await audioSelectionFixture(18, { path: 'loc' });
  try {
    const report = await createStatsSource(absent.player).getStats();
    expect(report.has('audio-playout')).toBe(false);
    expect([...report.values()].find(s => s.type === 'moq-subscription' && s.name === refs.english.name))
      .not.toHaveProperty('playoutId');
  } finally { await absent.destroy(); }
});

it('keeps totals across a seek that adopts a fresh output', async () => {
  const old = nativeOutput(), next = nativeOutput();
  const decoder: AudioDecoderLike = { supportsOutputTiming: true, configure() {}, reset() {}, destroy() {},
    flush: async () => {}, queueDepth: 0, onData: null, onError: null,
    decode(chunk, time, input, context) {
      decoder.onData?.({ timestamp: chunk.timestamp, numberOfChannels: 1, numberOfFrames: 960, sampleRate: 48_000, close() {} }, time, input,
        context ? { context, sourceOffsetUs: 0 } : undefined);
    },
  };
  const f = await locSeekFixture(18, true, true, { audioOnly: true, playerConfig: {
    createAudioOutput: () => old.output,
    createFrameOutput: () => ({ audioDecoder: decoder, audioOutput: next.output }),
  } });
  try {
    old.schedule(); old.context.currentTime = 0.05; old.schedule();
    await f.player.seek(2000); await flush(256);
    const id = f.fetchIds[0]!;
    await f.server.acceptFetch(id, { endOfTrack: 1, endLocation: { group: 3n, object: 2n } });
    const stream = await f.server.openFetchStream(id);
    for (const [index, pts] of [1_000_000n, 2_100_000n].entries()) {
      await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128,
        extensions: encodeLocHeaders({ captureTimestamp: pts }, { wireProfile: locWireProfileForDraft(18) }), payload: Uint8Array.of(0xf8, 0xff, 0xfe) });
    }
    await f.server.closeFetchStream(stream); await flush(512);
    expect(next.starts).toHaveLength(1);
    next.context.currentTime = next.starts[0]!; f.player.tick(); await flush(64);
    expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
    expect(next.starts.length).toBeGreaterThan(0); expect(old.stops.length).toBeGreaterThan(0);
    expect(next.output.runDryCount).toBe(0);
    expect(f.player.diagnosticSnapshot().audioPlayout).toEqual({ runDryCount: 1,
      runDrySilenceMs: old.output.runDrySilenceMs,
      scheduledDurationMs: old.output.scheduledDurationMs + next.output.scheduledDurationMs });
  } finally { await f.destroy(); }
});

it('excludes a deferred mute gap in player-delivered audio', async () => {
  const n = nativeOutput(), deferred = new DeferredAudioOutput();
  deferred.activate(n.output);
  const f = await audioSelectionFixture(18, { path: 'loc', config: { createAudioOutput: () => deferred } });
  try {
    const before = n.starts.length;
    expect(before).toBe(1);
    deferred.enabled = false; n.context.currentTime = n.starts[0]! + 0.02 + 0.2;
    await f.sendAudio('english', 70n, 1n, 10_020_000n); f.tick(1); await flush(256);
    expect(n.starts).toHaveLength(before);
    deferred.enabled = true;
    await f.sendAudio('english', 70n, 2n, 10_040_000n); f.tick(1); await flush(256);
    expect(n.starts).toHaveLength(before + 1); expect(n.stops).toHaveLength(0);
    expect(f.player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(0);
    n.context.currentTime = 1; n.schedule();
    expect(f.player.diagnosticSnapshot().audioPlayout?.runDryCount).toBe(1);
  } finally { await f.destroy(); }
});
