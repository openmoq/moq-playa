import { afterEach, expect, it, vi } from 'vitest';
import { varint } from '@openmoq/transport';
import type { PlaybackPipeline } from '@openmoq/playback';
import { locSeekFixture } from '../test-support/playing-frame-quality.js';
import { MoqtPlayer } from './player.js';
import type { TrackInfo } from './player-pipeline.js';

const players: MoqtPlayer[] = [];
afterEach(async () => { for (const player of players.splice(0)) await player.destroy(); });
function fixture(onDecode = () => {}) {
  let now = 1_000_000;
  // Native output is modeled; player admission, pipeline and stats are real.
  const player = new MoqtPlayer({ url: 'https://drops.example/moq', namespace: 'drops', createTransport: vi.fn(),
    clock: { now: () => now }, gapTimeoutMs: 200,
    createVideoDecoder: () => ({ configure() {}, decode: onDecode, reset() {}, destroy() {}, flush: async () => {},
      queueDepth: 0, onFrame: null, onError: null }),
    createRenderer: () => ({ enqueue() {}, flush() {}, destroy() {}, onFirstFrame: null, onFrameRendered: null, onStall: null }) });
  players.push(player);
  // Install the real live graph without a transport/catalog handshake.
  const state = player as unknown as { createPipelinesFromTrackInfo(info: TrackInfo): void; videoPipeline: PlaybackPipeline };
  state.createPipelinesFromTrackInfo({ video: { codec: 'avc1.64001e', packaging: 'loc' }, audio: undefined });
  const pipeline = state.videoPipeline;
  const push = (group: number, id = 0) => pipeline.pushObject({ kind: 'data', trackAlias: varint(1), groupId: varint(group),
    subgroupId: varint(0), objectId: varint(id), publisherPriority: 128, extensions: undefined, payload: Uint8Array.of(group) },
    { videoConfig: Uint8Array.of(1), captureTimestamp: BigInt(now), videoFrameMarking: { independent: id === 0,
      startOfFrame: true, endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } });
  const advance = () => { now += 300_000; pipeline.tick(); };
  const skip = (group: number, id = 1) => { push(group, id); pipeline.tick(); advance(); };
  const play = (group: number) => { push(group); pipeline.tick(); pipeline.endGroup(BigInt(group)); };
  return { player, pipeline, push, play, skip, advance };
}
it('reports zero viewer drops for one decoded frame and its replay', () => {
  const f = fixture(); f.play(0); f.push(0);
  expect(f.player.stats).toMatchObject({ framesDecoded: 1, framesDropped: 0, dropRatio: 0 });
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['treated as a replay']).toBe(1);
});
it.each([true, false])('counts a converged-history stale arrival only when its Group was skipped, played=%s', played => {
  const f = fixture();
  for (let group = 0; group < 6; group++) {
    if (group >= 3 || (group === 0 ? played : group === 1 && !played)) f.play(group); else f.skip(group);
    f.advance();
  }
  f.push(7); f.pipeline.tick(); f.advance(); f.pipeline.endGroup(7n); f.play(8);
  const before = f.player.stats.framesDropped; f.push(0);
  expect(f.player.stats.framesDropped - before).toBe(played ? 0 : 1);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['stale group']).toBe(1);
});
it('excludes a decoded prefix but includes a late unplayed Object of a partly skipped Group', () => {
  const f = fixture(); f.push(0); f.pipeline.tick(); f.skip(0, 2);
  expect(f.player.stats.framesDropped).toBe(1);
  f.push(0); expect(f.player.stats.framesDropped).toBe(1);
  f.push(0, 1); expect(f.player.stats.framesDropped).toBe(2);
  expect(f.player.stats.dropRatio).toBe(2 / 3);
});
it('leaves an evicted Group arrival out of viewer loss while retaining its reason count', () => {
  const f = fixture(); for (let group = 0; group < 33; group++) f.skip(group);
  const before = f.player.stats.framesDropped;
  f.push(0); expect(f.player.stats.framesDropped).toBe(before);
  f.push(1); expect(f.player.stats.framesDropped).toBe(before + 1);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['stale group']).toBe(2);
});
it('leaves superseded-track Objects out of viewer loss', () => {
  const f = fixture(); f.push(0); f.pipeline.resetForTrackSwitch(1n);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['track superseded']).toBe(1);
  expect(f.player.stats).toMatchObject({ framesDropped: 0, dropRatio: 0 });
});
it.each(['buffer full', 'buffer eviction', 'backlog shed', 'skipped', 'awaiting keyframe', 'late frame', 'decoder policy'] as const)(
  'includes %s in viewer loss', reason => {
    const f = fixture(), counts = { ...f.pipeline.objectsDiscardedBeforeDecodeByReason, [reason]: 1 };
    vi.spyOn(f.pipeline, 'objectsDiscardedBeforeDecodeByReason', 'get').mockReturnValue(counts);
    expect(f.player.stats).toMatchObject({ framesDropped: 1, dropRatio: 1 });
  });

it('excludes decoder reset from viewer loss', () => {
  const f = fixture(); f.push(0); f.pipeline.reset();
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['decoder reset']).toBe(1);
  expect(f.player.stats).toMatchObject({ framesDropped: 0, dropRatio: 0 });
});
it('reports zero viewer drops when pause and play reset three buffered live Groups', async () => {
  const f = await locSeekFixture(18, false, true, { isLive: true });
  try {
    // Observe the real live graph created through the catalog handshake.
    const pipeline = (f.player as unknown as { videoPipeline: PlaybackPipeline }).videoPipeline;
    for (let group = 0; group < 3; group++) pipeline.pushObject({ kind: 'data', trackAlias: varint(1),
      groupId: varint(group), subgroupId: varint(0), objectId: varint(0), publisherPriority: 128,
      payload: Uint8Array.of(group) }, { captureTimestamp: 1_000_000n });
    expect(pipeline.bufferedGroupCount).toBe(3);
    f.player.pause(); f.player.play();
    expect(pipeline.objectsDiscardedBeforeDecodeByReason['decoder reset']).toBe(3);
    expect(pipeline.bufferedGroupCount).toBe(0);
    expect(f.player.stats).toMatchObject({ framesDropped: 0, dropRatio: 0 });
  } finally { await f.destroy(); }
});

it('does not discard a completed one-sample Object when its decoder resets the pipeline', () => {
  const f = fixture(() => f.pipeline.reset());
  f.pipeline.pushSampleObject({ kind: 'data', trackAlias: varint(1), groupId: varint(0),
    subgroupId: varint(0), objectId: varint(0), publisherPriority: 128, payload: Uint8Array.of(1) },
  [{ sampleIndex: 0, headers: { videoConfig: Uint8Array.of(1), captureTimestamp: 1_000_000n,
    videoFrameMarking: { independent: true, startOfFrame: true, endOfFrame: true,
      discardable: false, baseLayerSync: false, temporalId: 0 } },
    chunk: { type: 'key', timestamp: 1_000_000, data: Uint8Array.of(1) } }]);
  f.pipeline.tick();
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['decoder reset']).toBe(0);
  expect(f.player.stats).toMatchObject({ framesDecoded: 1, framesDropped: 0, dropRatio: 0 });
});
