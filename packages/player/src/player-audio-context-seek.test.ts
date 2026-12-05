import { expect, it } from 'vitest';
import { WebAudioOutput } from '../../browser/src/webaudio-output.js';
import { createStatsSource } from './media-diagnostics.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import type { AudioOutputLike, AudioDecoderLike } from './interfaces.js';

// Modeled context and PCM; the seek uses the real player and loopback.
function nativeOutput(underrunEvents: number) {
  const starts: number[] = [], stops: number[] = [];
  const playbackStats = { underrunDuration: 0.1, underrunEvents, totalDuration: 5, averageLatency: 0.02, minimumLatency: 0.01, maximumLatency: 0.03 };
  const context = { currentTime: 0, state: 'running', destination: {}, playbackStats,
    createBuffer: () => ({ duration: 0.02, getChannelData: () => new Float32Array(960) }),
    createBufferSource: () => ({ buffer: null, playbackRate: { value: 1 }, onended: null,
      connect() {}, disconnect() {}, stop() { stops.push(1); }, start(time: number) { starts.push(time); } }),
  };
  const output = new WebAudioOutput(context as unknown as AudioContext, undefined, 0, { now: () => 10_000_000 });
  const schedule = output.schedule.bind(output);
  output.schedule = (_data, time, token, timing) => schedule({ timestamp: (_data as { timestamp?: number } | null)?.timestamp ?? 0, numberOfChannels: 1, numberOfFrames: 960,
    sampleRate: 48_000, copyTo() {}, close() {} }, time, token, timing);
  return { output, context, starts, stops, playbackStats, schedule: () => output.schedule(null, 0) };
}

it('releases a retired seek context and preserves audio selection through a live restart', async () => {
  const old = nativeOutput(1), next = nativeOutput(9), restart = nativeOutput(3);
  let creations = 0;
  const makeDecoder = (): AudioDecoderLike => {
    const decoder: AudioDecoderLike = { supportsOutputTiming: true, configure() {}, reset() {}, destroy() {},
      flush: async () => {}, queueDepth: 0, onData: null, onError: null,
      decode(chunk, time, input, context) {
        decoder.onData?.({ timestamp: chunk.timestamp, numberOfChannels: 1, numberOfFrames: 960, sampleRate: 48_000, close() {} }, time, input,
          context ? { context, sourceOffsetUs: 0 } : undefined);
      },
    };
    return decoder;
  };
  const decoder = makeDecoder();
  const f = await locSeekFixture(18, true, true, { audioOnly: true, isLive: true,
    catalogDocument: { version: 1, tracks: [
      ...['audio', 'alternate-audio'].map(name => ({ name, packaging: 'loc', role: 'audio', isLive: true,
        renderGroup: 1, altGroup: 1, codec: 'opus', samplerate: 48000, channelConfig: '1', bitrate: 32000 })),
      { name: 'timeline', packaging: 'mediatimeline', isLive: true, mimeType: 'application/json', depends: ['audio'] },
    ] }, playerConfig: {
    createAudioOutput: () => creations++ === 0 ? old.output : restart.output,
    createAudioDecoder: makeDecoder,
    createFrameOutput: () => ({ audioDecoder: decoder, audioOutput: next.output }),
  } });
  try {
    old.schedule(); old.context.currentTime = 0.05; old.schedule();
    expect(f.player.diagnosticSnapshot().audioContextPlaybackStats).toEqual(old.playbackStats);
    await f.player.seek(2000); await flush(256);
    const id = f.fetchIds[0]!;
    await f.server.acceptFetch(id, { endOfTrack: 1, endLocation: { group: 3n, object: 2n } });
    const stream = await f.server.openFetchStream(id);
    for (const [index, pts] of [1_000_000n, 2_100_000n].entries()) {
      await f.server.sendFetchObject(stream, { groupId: 3n, subgroupId: 0n, objectId: BigInt(index), publisherPriority: 128,
        extensions: encodeLocHeaders({ captureTimestamp: pts }, { wireProfile: locWireProfileForDraft(18) }), payload: Uint8Array.of(0xf8, 0xff, 0xfe) });
    }
    await f.server.closeFetchStream(stream); await flush(512);
    next.context.currentTime = next.starts[0]!; f.player.tick(); await flush(64);
    expect(f.errors).toEqual([]); expect(f.seeked).toHaveBeenCalledOnce();
    const snap = f.player.diagnosticSnapshot();
    expect(snap.audioContextPlaybackStats).toEqual(next.playbackStats);
    expect((await createStatsSource(f.player).getStats()).get('audio-context')).toMatchObject(next.playbackStats);
    // Exercise the cleanup boundary independently of terminal session handling,
    // then restart ordinary subscriptions through the catalog replacement boundary.
    const state = f.player as unknown as {
      activeLocSeek: object | null; retireLocSeek(attempt: object | null): void;
      liveAudioHead(output: AudioOutputLike): bigint;
      reselectUpdatedCatalog(current: () => boolean, cancelled: Promise<void>): Promise<void>;
    };
    const before = { requests: f.requests.length, fetches: f.fetches.length, selection: f.player.selection,
      playing: f.player.state, starts: next.starts.length };
    state.retireLocSeek(state.activeLocSeek);
    await expect(f.player.selectAudioTrack({ name: 'alternate-audio' })).rejects.toThrow('Current audio output is no longer available');
    expect(() => state.liveAudioHead(next.output)).toThrow();
    expect(f.requests).toHaveLength(before.requests); expect(f.fetches).toHaveLength(before.fetches);
    expect(f.player.selection).toEqual(before.selection); expect(f.player.state).toBe(before.playing);
    expect(next.starts).toHaveLength(before.starts);
    expect(f.player.diagnosticSnapshot()).not.toHaveProperty('audioContextPlaybackStats');
    const restarting = state.reselectUpdatedCatalog(() => true, new Promise<void>(() => {}));
    await flush(512);
    const request = f.requests.filter(row => row.name === 'audio').at(-1)!;
    expect(request.name).toBe('audio');
    expect(f.requests.slice(before.requests).map(row => row.name)).toEqual(['audio', 'timeline']);
    await f.server.acceptSubscribe(request.id, 301n); await flush(256); await restarting;
    expect(f.player.diagnosticSnapshot().audioContextPlaybackStats).toEqual(restart.playbackStats);
    const live = await f.server.openSubgroup(301n, 4n, 0n, { publisherPriority: 128, hasExtensions: true });
    await f.server.sendObject(live, 0n, Uint8Array.of(0xf8, 0xff, 0xfe),
      encodeLocHeaders({ captureTimestamp: 4_000_000n }, { wireProfile: locWireProfileForDraft(18) }));
    await f.server.closeSubgroup(live); await flush(256); f.advance(500_000); await flush(128);
    expect(restart.starts).toHaveLength(1);
    restart.context.currentTime = restart.starts[0]!;
    expect(state.liveAudioHead(restart.output)).toBe(4_000_000n);
    const selecting = f.player.selectAudioTrack({ name: 'alternate-audio' });
    await flush(256);
    const target = f.requests.at(-1)!;
    expect(target.name).toBe('alternate-audio');
    await f.server.acceptSubscribe(target.id, 302n); await flush(128);
    const alternate = await f.server.openSubgroup(302n, 5n, 0n, { publisherPriority: 128, hasExtensions: true });
    await f.server.sendObject(alternate, 0n, Uint8Array.of(0xf8, 0xff, 0xfe),
      encodeLocHeaders({ captureTimestamp: 4_400_000n }, { wireProfile: locWireProfileForDraft(18) }));
    await f.server.closeSubgroup(alternate); await flush(256); f.advance(900_000); await flush(128);
    await selecting;
    expect(f.player.selection.audio?.name).toBe('alternate-audio');
    expect(restart.starts).toHaveLength(2);
    expect(next.starts).toHaveLength(before.starts);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});
