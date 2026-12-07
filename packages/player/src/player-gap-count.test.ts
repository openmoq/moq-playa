import { strongReferences } from '../test-support/strong-references.js';
import { expect, it, vi } from 'vitest';
import type { PlaybackPipeline, SyncController } from '@openmoq/playback';
import { varint } from '@openmoq/transport';
import { MoqtPlayer } from './player.js';
import type { TrackInfo } from './player-pipeline.js';
import type { VideoDecoderLike } from './interfaces.js';

// Recorded outcomes of the existing skip: callbacks may stop it before decoder reset.
const skipEvents = ['partial_group_abandoned', 'skip_forward', 'recovery_action', 'decoder_command', 'decoder_command'];
const skipLogs = ['Partial group abandoned %s group=%s→%s reason=%s', 'Skip forward %s group=%s→%s', 'Recovery: skip forward %s'];
it.each([
  ['none', 5, 3, 1], ['gap_detected', 5, 3, 1], ['partial_group_abandoned', 1, 1, 0],
  ['skip_forward', 2, 2, 0], ['recovery_action', 3, 3, 0], ['decoder_command', 4, 3, 0],
  ['all', 1, 1, 0], ['logger', 0, 1, 0], ['both', 0, 1, 0],
] as const)(
  'counts the decision with unchanged skip behavior for %s observers', async (mode, eventCount, logCount, resets) => {
    let now = 5_000_000, armed = false;
    const trace: string[] = [], logs: string[] = [];
    const failure = new Error('observer failed');
    const log = (message: string) => {
      if (!armed) return;
      logs.push(message);
      if (mode === 'logger' || mode === 'both') throw failure;
    };
    const logger = { warn: log, info: log, debug: log, error: log };
    // Modeled output; the pipeline, dispatcher and event bridge are real.
    const decoder = { configure: vi.fn(), decode: vi.fn(), reset: vi.fn(), destroy: vi.fn(),
      flush: vi.fn(async () => {}), queueDepth: 0, onFrame: null, onError: null } satisfies VideoDecoderLike;
    const player = new MoqtPlayer({
      url: 'https://relay.example.com/moq', namespace: 'gap', createTransport: vi.fn(),
      clock: { now: () => now }, logger, gapTimeoutMs: 200,
      createVideoDecoder: () => decoder,
      createRenderer: () => ({ enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn(),
        onFirstFrame: null, onFrameRendered: null, onStall: null }),
    });
    // Install the real graph without a transport or catalog.
    const state = player as unknown as {
      createPipelinesFromTrackInfo(info: TrackInfo): void;
      videoPipeline: PlaybackPipeline;
      syncController: SyncController;
    };
    try {
      state.createPipelinesFromTrackInfo({ video: { codec: 'avc1.64001e', packaging: 'loc' },
        audio: undefined, isLive: false });
      const pipeline = state.videoPipeline;
      state.syncController.setAudioReference(1_000_000_000n);
      for (const name of ['gap_detected', 'partial_group_abandoned', 'skip_forward', 'recovery_action', 'decoder_command'] as const) {
        player.on(name, () => {
          if (!armed) return;
          trace.push(name);
          if (mode === 'all' || mode === 'both' || mode === name) throw failure;
        });
      }
      const push = (group: number) => pipeline.pushObject({
        kind: 'data', trackAlias: varint(1), groupId: varint(group), subgroupId: varint(0),
        objectId: varint(0), publisherPriority: 128, extensions: undefined, payload: new Uint8Array([1]),
      }, { captureTimestamp: 1_000_000_000n + BigInt(group) * 100_000n, videoConfig: new Uint8Array([1]),
        videoFrameMarking: { startOfFrame: true, endOfFrame: true, independent: true,
          discardable: false, baseLayerSync: false, temporalId: 0 } });
      push(0); pipeline.tick(); decoder.reset.mockClear();
      push(2); pipeline.tick(); now += 250_000; armed = true;
      let error: unknown;
      try { pipeline.tick(); } catch (caught) { error = caught; }
      expect(trace).toEqual(skipEvents.slice(0, eventCount));
      expect(logs).toEqual(skipLogs.slice(0, logCount));
      expect(decoder.reset).toHaveBeenCalledTimes(resets);
      expect(error).toBe(resets ? undefined : failure);
      expect(player.stats.gapCount).toBe(1);
      expect(player.stats.loc.gapDetectedCount).toBe(1);
    } finally { armed = false; await player.destroy(); }
  },
);

it('samples displaced pipelines once without double counting a restored pipeline', async () => {
  const player = new MoqtPlayer({ url: 'https://relay.example.com/moq', namespace: 'gap', createTransport: vi.fn() });
  // Count-only pipeline doubles expose reads, including retired pipelines that were never polled.
  const state = player as unknown as { videoPipeline: object | null; audioPipeline: object | null };
  let firstCount = 2;
  const read = vi.fn(() => firstCount);
  const first = { get gapCount() { return read(); } };
  try {
    state.videoPipeline = first;
    state.videoPipeline = { gapCount: 3 };
    state.audioPipeline = { gapCount: 1 };
    expect(read).toHaveBeenCalledTimes(1);
    expect(player.stats.gapCount).toBe(6);
    expect(player.stats.loc.gapDetectedCount).toBe(6);
    state.videoPipeline = first;
    firstCount++;
    expect(player.stats.gapCount).toBe(7);
    state.videoPipeline = null; state.audioPipeline = null;
    expect(player.stats.gapCount).toBe(7);
    expect(player.stats.loc.gapDetectedCount).toBe(7);
    read.mockClear();
    expect(player.stats.gapCount).toBe(7);
    expect(read).not.toHaveBeenCalled();
  } finally { await player.destroy(); }
});

it.each([false, true])('releases displaced pipelines without stats polling, destroyed=%s', async destroy => {
  const player = new MoqtPlayer({ url: 'https://relay.example.com/moq', namespace: 'gap', createTransport: vi.fn() });
  // Count-only doubles make retention and the number of counter reads observable.
  const state = player as unknown as { videoPipeline: object | null; audioPipeline: object | null };
  const pipelines = Array.from({ length: 32 }, () => {
    const read = vi.fn(() => 1);
    return { read, pipeline: { get gapCount() { return read(); } } };
  });
  try {
    for (const { pipeline } of pipelines) { state.videoPipeline = pipeline; state.videoPipeline = null; }
    const live = { gapCount: 3 };
    state.audioPipeline = live;
    if (destroy) await player.destroy();
    const reachable = strongReferences(player);
    for (const { pipeline, read } of pipelines) {
      expect(reachable.has(pipeline)).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    }
    expect(reachable.has(live)).toBe(!destroy);
    expect(player.stats.gapCount).toBe(35);
    expect(player.stats.loc.gapDetectedCount).toBe(35);
    await player.destroy();
    expect(strongReferences(player).has(live)).toBe(false);
    expect(player.stats.gapCount).toBe(35);
    for (const { read } of pipelines) expect(read).toHaveBeenCalledTimes(1);
  } finally { await player.destroy(); }
});

it('sums video discards, samples displaced parts once, and releases their strong references', async () => {
  const player = new MoqtPlayer({ url: 'https://relay.example.com/moq', namespace: 'drops', createTransport: vi.fn() });
  // Count-only doubles isolate replacement accounting from playback policy.
  const state = player as unknown as { videoPipeline: object | null; audioPipeline: object | null;
    statsRenderer: object | null; _stats: { recordFrameDecoded(): void } };
  const pipelineRead = vi.fn(() => ({ 'buffer full': 2, 'backlog shed': 3 }));
  const rendererRead = vi.fn(() => 4);
  const pipeline = { get objectsDiscardedBeforeDecodeByReason() { return pipelineRead(); } };
  const renderer = { get lateFramesDiscarded() { return rendererRead(); } };
  try {
    state.videoPipeline = pipeline; state.statsRenderer = renderer;
    state.audioPipeline = { objectsDiscardedBeforeDecodeByReason: { 'stale group': 100 } };
    expect(pipelineRead).not.toHaveBeenCalled(); expect(rendererRead).not.toHaveBeenCalled();
    for (let i = 0; i < 100; i++) state._stats.recordFrameDecoded();
    state.videoPipeline = { objectsDiscardedBeforeDecodeByReason: { 'buffer eviction': 1 } }; state.statsRenderer = null;
    expect(pipelineRead).toHaveBeenCalledTimes(1); expect(rendererRead).toHaveBeenCalledTimes(1);
    expect(player.stats).toMatchObject({ framesDropped: 10, dropRatio: 10 / 106 });
    expect(strongReferences(player).has(pipeline)).toBe(false); expect(strongReferences(player).has(renderer)).toBe(false);
    expect(player.stats.framesDropped).toBe(10);
    expect(pipelineRead).toHaveBeenCalledTimes(1); expect(rendererRead).toHaveBeenCalledTimes(1);
    state.videoPipeline = pipeline; state.statsRenderer = renderer;
    expect(player.stats.framesDropped).toBe(10); // Restoring an owner cannot count its history twice.
    state.videoPipeline = null; state.statsRenderer = null;
    await player.destroy(); expect(player.stats.framesDropped).toBe(10);
  } finally { await player.destroy(); }
});
