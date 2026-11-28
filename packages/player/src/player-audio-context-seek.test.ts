import { expect, it } from 'vitest';
import { WebAudioOutput } from '../../browser/src/webaudio-output.js';
import { createStatsSource } from './media-diagnostics.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import type { AudioDecoderLike } from './interfaces.js';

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
  output.schedule = (_data, time, token, timing) => schedule({ timestamp: 0, numberOfChannels: 1, numberOfFrames: 960,
    sampleRate: 48_000, copyTo() {}, close() {} }, time, token, timing);
  return { output, context, starts, stops, playbackStats, schedule: () => output.schedule(null, 0) };
}

it('keeps context statistics across a seek that adopts a fresh frame output', async () => {
  const old = nativeOutput(1), next = nativeOutput(9);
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
  } finally { await f.destroy(); }
});
