import { createStatsSource } from './media-diagnostics.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncController } from '@openmoq/playback';
import { MoqtPlayer } from './player.js';
import type { MediaSourceLike, VideoDecoderLike } from './interfaces.js';
import type { StatsAccumulator } from './stats.js';
import { createPipelines } from './player-pipeline.js';
import type { CommandDispatcher } from './command-dispatcher.js';
import type { MoqtPlayerConfig } from './config.js';

const players: MoqtPlayer[] = [];
afterEach(async () => { for (const player of players.splice(0)) await player.destroy(); });
function makePlayer(config: Partial<MoqtPlayerConfig> = {}) {
  const player = new MoqtPlayer({ url: 'https://relay.example.com/moq', namespace: 'stats', createTransport: vi.fn(), ...config });
  players.push(player);
  const state = player as unknown as { syncController: SyncController | null; mediaSource: MediaSourceLike | null; _stats: StatsAccumulator;
    // Narrow reach into the selection and the live LOC graph the stats getter reads.
    _selection: { video: object | null; audio: object | null }; videoPipeline: { bufferedGroupCount: number } | null;
    audioPipeline: object | null; commandDispatcher: CommandDispatcher | null };
  return { player, state };
}
function source() {
  return { initialize: vi.fn(), appendChunk: vi.fn(), endOfStream: vi.fn(), reset: vi.fn(), destroy: vi.fn(),
    mediaElement: null, onFirstFrame: null, onError: null, onStall: null } satisfies MediaSourceLike;
}

describe('player stats measurement semantics', () => {
  it('reports latest capture age independently of catch-up events, including zero and negative age', () => {
    const { player, state } = makePlayer();
    const now = 1_000_000_000;
    state.syncController = new SyncController({ clock: { now: () => 0 }, wallClock: { now: () => now }, driftThresholdUs: 1000 });
    state._stats.recordLatency(999); // Old event receipt must not override current measurement state.
    expect(player.stats.captureTimestampAgeMs).toBeNull();
    expect(player.stats.currentLatencyMs).toBe(0);
    for (const age of [250, 0, -5]) {
      state.syncController.observeCaptureTimestamp(BigInt(now - age * 1000));
      expect(player.stats.captureTimestampAgeMs).toBe(age);
      expect(player.stats.currentLatencyMs).toBe(age);
    }
    state.syncController.reset();
    expect(player.stats.captureTimestampAgeMs).toBeNull();
    expect(player.stats.currentLatencyMs).toBe(0);
    state.syncController.observeCaptureTimestamp(BigInt(now - 100_000));
    state.syncController.observeCaptureTimestamp(500n, false);
    expect(player.stats.captureTimestampAgeMs).toBeNull();
  });

  it('adds media-element counters without replacing engine lifetime frame fields', () => {
    const { player, state } = makePlayer();
    state._stats.recordFrameDecoded(); state._stats.recordFrameDecoded(); state._stats.recordFrameRendered();
    const before = player.stats;
    const quality = { totalVideoFrames: 300, droppedVideoFrames: 3, displayedVideoFrames: 297, creationTimeMs: 12.5 };
    state.mediaSource = { ...source(), getVideoPlaybackQuality: () => quality };
    const stats = player.stats;
    expect(stats.videoPlaybackQuality).toEqual(quality);
    expect(stats).toMatchObject({ framesDecoded: before.framesDecoded, framesRendered: before.framesRendered,
      framesDropped: before.framesDropped, dropRatio: before.dropRatio });
    expect(Object.isFrozen(stats)).toBe(true);
    quality.totalVideoFrames = 2; quality.droppedVideoFrames = 0; quality.displayedVideoFrames = 2;
    expect(player.stats.videoPlaybackQuality?.totalVideoFrames).toBe(2); // Element load can reset its counters.
    expect(player.stats.framesDecoded).toBe(2);
  });

  it('reports unavailable as null for old adapters and getter failures', () => {
    const { player, state } = makePlayer();
    expect(player.stats.videoPlaybackQuality).toBeNull();
    state.mediaSource = source();
    expect(player.stats.videoPlaybackQuality).toBeNull();
    state.mediaSource = { ...source(), getVideoPlaybackQuality: () => { throw new Error('detached'); } };
    expect(() => player.stats).not.toThrow();
    expect(player.stats.videoPlaybackQuality).toBeNull();
  });
});


it('copies named playback-quality properties from a valid accessor adapter', () => {
  const { player, state } = makePlayer(); let total = 300;
  class Quality {
    get totalVideoFrames() { return total; }
    get droppedVideoFrames() { return 3; }
    get displayedVideoFrames() { return total - 3; }
    get creationTimeMs() { return 12.5; }
  }
  state.mediaSource = { ...source(), getVideoPlaybackQuality: () => new Quality() };
  const snapshot = player.stats.videoPlaybackQuality;
  expect(snapshot).toEqual({ totalVideoFrames: 300, droppedVideoFrames: 3, displayedVideoFrames: 297, creationTimeMs: 12.5 });
  expect(Object.isFrozen(snapshot)).toBe(true);
  total = 400;
  expect(snapshot?.totalVideoFrames).toBe(300);
  expect(player.stats.videoPlaybackQuality?.totalVideoFrames).toBe(400);
});


it.each(['absent', 'null', 'negative', 'infinite', 'nan', 'throws', 'zero', 'positive'] as const)(
  'reports media element buffer depth only when measured: %s', async (measurement) => {
    const { player, state } = makePlayer({ knownTracks: { video: { name: 'v', codec: 'avc1.64001e' } } });
    state._selection = { ...state._selection, video: { name: 'v' } };
    const values = { null: null, negative: -1, infinite: Infinity, nan: NaN, zero: 0, positive: 1_500_000 };
    state.mediaSource = measurement === 'absent' ? source() : { ...source(), getBufferAheadUs: () => {
      if (measurement === 'throws') throw new Error('detached');
      return values[measurement];
    } };
    const measured = measurement === 'zero' || measurement === 'positive';
    expect(player.stats.videoBufferDepth).toBe(measurement === 'positive' ? 1.5 : 0);
    const playback = (await createStatsSource(player).getStats()).get('playback');
    if (measured) expect(playback).toHaveProperty('videoBufferDepth', measurement === 'positive' ? 1.5 : 0);
    else expect(playback).not.toHaveProperty('videoBufferDepth');
  },
);

describe('player stats buffer depths', () => {
  it('reports the media element buffer ahead for media it owns', () => {
    const { player, state } = makePlayer();
    let aheadUs: number | null = 1_500_000;
    state.mediaSource = { ...source(), getBufferAheadUs: () => aheadUs };
    expect(player.stats).toMatchObject({ videoBufferDepth: 0, audioBufferDepth: 0 });
    state._selection = { ...state._selection, video: {}, audio: {} };
    expect(player.stats).toMatchObject({ videoBufferDepth: 1.5, audioBufferDepth: 1.5, videoDecoderQueueDepth: 0 });
    aheadUs = null;
    expect(player.stats).toMatchObject({ videoBufferDepth: 0, audioBufferDepth: 0 });
    state.mediaSource = { ...source(), getBufferAheadUs: () => { throw new Error('detached'); } };
    expect(player.stats).toMatchObject({ videoBufferDepth: 0, audioBufferDepth: 0 });
  });

  it('reports the WebCodecs group estimate and the live decoder queue', () => {
    const { player, state } = makePlayer();
    state._selection = { ...state._selection, video: {}, audio: {} };
    state.mediaSource = { ...source(), getBufferAheadUs: () => 9_000_000 };
    state.videoPipeline = { bufferedGroupCount: 3 };
    state.audioPipeline = {};
    // Buffered groups have no depth measurement until their duration is known.
    expect(player.stats).toMatchObject({ videoBufferDepth: 0, audioBufferDepth: 0 });
    const decoder = { configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(),
      queueDepth: 4, onFrame: null, onError: null } satisfies VideoDecoderLike;
    const pipelines = createPipelines({ url: 'https://relay.example.com/moq', namespace: 'stats', createTransport: vi.fn(),
      gapTimeoutMs: 500, driftThresholdMs: 30, maxBufferDepth: 60, lateFrameThresholdMs: 100, maxConsecutiveGaps: 5, maxDecodeErrors: 10,
      createVideoDecoder: () => decoder, createRenderer: () => ({ onFirstFrame: null, onFrameRendered: null, onStall: null, enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn() }),
    } as MoqtPlayerConfig, { now: () => 0 }, { video: { codec: 'avc1.64001e', packaging: 'loc' }, audio: undefined },
    { onFirstFrame: vi.fn(), onStall: vi.fn(), onDecodeError: vi.fn(), onFrameRendered: vi.fn(), onFeedback: vi.fn(), onCommand: vi.fn(), onEvent: vi.fn() });
    try {
      state.commandDispatcher = pipelines.commandDispatcher;
      expect(player.stats.videoDecoderQueueDepth).toBe(4);
      decoder.queueDepth = 7;
      expect(player.stats.videoDecoderQueueDepth).toBe(7);
    } finally {
      state.commandDispatcher = null;
      pipelines.commandDispatcher?.destroy();
    }
  });
});

it('uses cumulative native drops and totals across reloads and adapter replacement while retaining raw quality', () => {
  const { player, state } = makePlayer();
  let drops = 3, total = 100;
  const raw = { totalVideoFrames: 100, droppedVideoFrames: 3, displayedVideoFrames: 97, creationTimeMs: 1 };
  const read = vi.fn(() => drops);
  state.mediaSource = { ...source(), get cumulativeDroppedVideoFrames() { return read(); },
    get cumulativeTotalVideoFrames() { return total; }, getVideoPlaybackQuality: () => raw };
  expect(player.stats).toMatchObject({ framesDropped: 3, dropRatio: 0.03, videoPlaybackQuality: raw });
  raw.totalVideoFrames = 0; raw.droppedVideoFrames = 0; raw.displayedVideoFrames = 0;
  expect(player.stats).toMatchObject({ framesDropped: 3, dropRatio: 0.03, videoPlaybackQuality: raw });
  drops = 5; total = 200; read.mockClear();
  state.mediaSource = { ...source(), cumulativeDroppedVideoFrames: 0, cumulativeTotalVideoFrames: 0 };
  expect(read).toHaveBeenCalledTimes(1);
  expect(player.stats).toMatchObject({ framesDropped: 5, dropRatio: 0.025 });
  expect(read).toHaveBeenCalledTimes(1);
  state.mediaSource = null;
  expect(player.stats).toMatchObject({ framesDropped: 5, dropRatio: 0.025 });
});

it('keeps the reported native frame total across media source replacement without counting a restored source twice', async () => {
  const { player, state } = makePlayer({ knownTracks: { video: { name: 'v', codec: 'avc1.64001e' } } });
  const first = { ...source(), cumulativeDroppedVideoFrames: 3, cumulativeTotalVideoFrames: 100 };
  const reports = createStatsSource(player), playout = async () => (await reports.getStats()).get('video-playout');
  expect(player.diagnosticSnapshot()).not.toHaveProperty('totalVideoFrames');
  state.mediaSource = first;
  expect(await playout()).toMatchObject({ framesDropped: 3, totalVideoFrames: 100 });
  first.cumulativeDroppedVideoFrames = 4; first.cumulativeTotalVideoFrames = 130;
  state.mediaSource = { ...source(), cumulativeDroppedVideoFrames: 1, cumulativeTotalVideoFrames: 40 };
  expect(await playout()).toMatchObject({ framesDropped: 5, totalVideoFrames: 170 });
  state.mediaSource = first;
  expect(await playout()).toMatchObject({ framesDropped: 5, totalVideoFrames: 170 });
  // A source that offers no native total adds nothing, and retirement keeps the total.
  state.mediaSource = source();
  expect(await playout()).toMatchObject({ framesDropped: 5, totalVideoFrames: 170 });
  state.mediaSource = null;
  expect(await playout()).toMatchObject({ framesDropped: 5, totalVideoFrames: 170 });
  expect(player.diagnosticSnapshot().totalVideoFrames).toBe(170);
  expect(player.stats).not.toHaveProperty('totalVideoFrames');
});

it('counts decoded frames once when the renderer discards late output', () => {
  const { player, state } = makePlayer();
  const counts = player as unknown as { statsRenderer: { lateFramesDiscarded: number } };
  counts.statsRenderer = { lateFramesDiscarded: 10 };
  for (let i = 0; i < 100; i++) state._stats.recordFrameDecoded();
  expect(player.stats).toMatchObject({ framesDropped: 10, dropRatio: 0.1 });
});

it('keeps report drop counters across a modeled media reload that overtakes the previous total', async () => {
  const { player, state } = makePlayer({ knownTracks: { video: { name: 'v', codec: 'avc1.64001e' } } });
  let drops = 50, total = 100;
  const quality = { totalVideoFrames: 100, droppedVideoFrames: 50, displayedVideoFrames: 50, creationTimeMs: 1 };
  state.mediaSource = { ...source(), get cumulativeDroppedVideoFrames() { return drops; },
    get cumulativeTotalVideoFrames() { return total; }, getVideoPlaybackQuality: () => quality };
  const reports = createStatsSource(player), before = (await reports.getStats()).get('video-playout');
  // The native owner accumulates the new load; its raw quality counters restart.
  quality.totalVideoFrames = 200; quality.droppedVideoFrames = 1; quality.displayedVideoFrames = 199;
  drops = 51; total = 300;
  const after = (await reports.getStats()).get('video-playout');
  expect(before).toMatchObject({ framesDropped: 50 });
  expect(after).toMatchObject({ id: before!.id, framesDropped: 51 });
  expect(player.stats.videoPlaybackQuality?.droppedVideoFrames).toBe(1);
});

it('omits unmeasured native drops from reports and retains a measured zero after retirement', async () => {
  const { player, state } = makePlayer({ knownTracks: { video: { name: 'v', codec: 'avc1.64001e' } } });
  let drops: number | undefined, total: number | undefined;
  const measured = { ...source(), get cumulativeDroppedVideoFrames() { return drops; },
    get cumulativeTotalVideoFrames() { return total; } };
  state.mediaSource = measured;
  const reports = createStatsSource(player);
  expect((await reports.getStats()).has('video-playout')).toBe(false);
  expect(player.stats.framesDropped).toBe(0);
  drops = 0; total = 10;
  expect((await reports.getStats()).get('video-playout')).toMatchObject({ framesDropped: 0 });
  state.mediaSource = source();
  expect((await reports.getStats()).get('video-playout')).toMatchObject({ framesDropped: 0 });
  state.mediaSource = measured;
  drops = 2; total = 20;
  expect((await reports.getStats()).get('video-playout')).toMatchObject({ framesDropped: 2 });
  expect(player.stats.dropRatio).toBe(0.1);
  state.mediaSource = source();
  expect((await reports.getStats()).get('video-playout')).toMatchObject({ framesDropped: 2 });
  expect(player.stats.dropRatio).toBe(0.1);
});

it('retains submitted keyframes across modeled pipeline replacement without counting restored owners twice', () => {
  const { player, state } = makePlayer();
  expect(player.diagnosticSnapshot()).not.toHaveProperty('keyframesSubmitted');
  state.mediaSource = source();
  expect(player.diagnosticSnapshot()).not.toHaveProperty('keyframesSubmitted');
  state.mediaSource = null;
  const first = { bufferedGroupCount: 0, keyframesSubmitted: 2 };
  state.videoPipeline = first;
  expect(player.diagnosticSnapshot().keyframesSubmitted).toBe(2);
  first.keyframesSubmitted = 3;
  state.videoPipeline = { bufferedGroupCount: 0, ...{ keyframesSubmitted: 1 } };
  expect(player.diagnosticSnapshot().keyframesSubmitted).toBe(4);
  state.videoPipeline = first;
  expect(player.diagnosticSnapshot().keyframesSubmitted).toBe(4);
  expect(player.diagnosticSnapshot().keyframesSubmitted).toBe(4);
  expect(player.stats).not.toHaveProperty('keyframesSubmitted');
  state.videoPipeline = null;
  expect(player.diagnosticSnapshot().keyframesSubmitted).toBe(4);
});

it('retains optional display totals across replaced outputs and copied reports', async () => {
  const { player, state } = makePlayer();
  // Exercise the existing output adoption setters without fabricating a transport.
  const outputs = player as unknown as { statsRenderer: object | null };
  const report = createStatsSource(player);
  expect(player.diagnosticSnapshot()).not.toHaveProperty('videoPlayout');
  expect((await report.getStats()).has('video-playout')).toBe(false);
  const first = { freezeCount: 1, totalFreezesDuration: .25, pauseCount: 1, totalPausesDuration: 6 };
  outputs.statsRenderer = first;
  expect(player.diagnosticSnapshot().videoPlayout).toEqual(first);
  const copy = player.diagnosticSnapshot().videoPlayout;
  first.freezeCount = 2; first.totalFreezesDuration = .5;
  outputs.statsRenderer = { freezeCount: 0, totalFreezesDuration: 0, pauseCount: 0, totalPausesDuration: 0 };
  state.mediaSource = { ...source(), freezeCount: 3, totalFreezesDuration: 1, pauseCount: 0, totalPausesDuration: 0 };
  state.mediaSource = { ...source(), freezeCount: 1, totalFreezesDuration: .3, pauseCount: 1, totalPausesDuration: 7 };
  const expected = { freezeCount: 6, totalFreezesDuration: 1.8, pauseCount: 2, totalPausesDuration: 13 };
  expect(player.diagnosticSnapshot().videoPlayout).toEqual(expected);
  expect((await report.getStats()).get('video-playout')).toMatchObject(expected);
  expect(copy).toEqual({ freezeCount: 1, totalFreezesDuration: .25, pauseCount: 1, totalPausesDuration: 6 });
  outputs.statsRenderer = first; // Restoring a sampled owner must not count it twice.
  expect(player.diagnosticSnapshot().videoPlayout).toEqual(expected);
  outputs.statsRenderer = null; state.mediaSource = null;
  expect((await report.getStats()).get('video-playout')).toMatchObject(expected);
});
