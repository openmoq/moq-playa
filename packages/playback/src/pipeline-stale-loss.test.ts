import { expect, it } from 'vitest';
import { varint } from '@openmoq/transport';
import { PlaybackPipeline, SyncController } from './index.js';
import type { DecoderCommand } from './types.js';

function fixture() {
  let now = 1_000_000;
  const clock = { now: () => now }, commands: DecoderCommand[] = [];
  const pipeline = new PlaybackPipeline({ mediaType: 'video', clock,
    config: { gapTimeoutUs: 200_000, driftThresholdUs: 500_000, maxBufferDepth: 100 },
    sync: new SyncController({ clock, driftThresholdUs: 500_000 }),
    onCommand: command => commands.push(command), onEvent() {} });
  pipeline.configure(Uint8Array.of(1));
  const push = (group: number, id = 0) => pipeline.pushObject({ kind: 'data', trackAlias: varint(1), groupId: varint(group),
    subgroupId: varint(0), objectId: varint(id), publisherPriority: 128, extensions: undefined, payload: Uint8Array.of(group) },
    { captureTimestamp: BigInt(now), videoFrameMarking: { independent: id === 0, startOfFrame: true,
      endOfFrame: true, discardable: false, baseLayerSync: false, temporalId: 0 } });
  const advance = () => { now += 300_000; pipeline.tick(); };
  const skip = (group: number, id = 1) => { push(group, id); pipeline.tick(); advance(); };
  const play = (group: number) => { push(group); pipeline.tick(); pipeline.endGroup(BigInt(group)); };
  return { pipeline, push, advance, skip, play, commands };
}

it.each([true, false])('distinguishes converged histories where Group zero was played=%s', played => {
  const f = fixture();
  for (let group = 0; group < 6; group++) {
    if (group >= 3 || (group === 0 ? played : group === 1 && !played)) f.play(group); else f.skip(group);
    f.advance();
  }
  f.push(7); f.pipeline.tick(); f.advance(); f.pipeline.endGroup(7n); f.play(8);
  expect(f.pipeline.currentGroupId).toBe(8n); expect(f.pipeline.minimumAcceptedGroupId).toBe(7n);
  expect(f.pipeline.gapCount).toBe(1);
  f.push(0);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['stale group']).toBe(1);
  expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(played ? 0 : 1);
});
it('counts only the unplayed suffix of an abandoned partial Group', () => {
  const f = fixture(); f.push(0); f.pipeline.tick(); f.skip(0, 2);
  f.push(0, 0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(0, 1); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['stale group']).toBe(2);
});
it('forgets the oldest skipped Group after 32 newer skipped Groups', () => {
  const f = fixture(); for (let group = 0; group < 33; group++) f.skip(group);
  f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(1); f.push(32); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(2);
});
it.each(['reset', 'switch'] as const)('clears skipped-Group history on %s while retaining lifetime counts', action => {
  const f = fixture(); f.skip(0); f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
  if (action === 'reset') f.pipeline.reset(1n); else f.pipeline.resetForTrackSwitch(1n);
  f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
  expect(f.pipeline.objectsDiscardedBeforeDecodeByReason['stale group']).toBe(2);
});
it('records the most recent missing Groups across a very large forward gap', () => {
  const f = fixture(); f.play(0); f.push(1_000_000); f.pipeline.tick(); f.advance();
  f.push(999_967); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(999_968); f.push(999_999); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(2);
});
it('records a partial Group abandoned at its end timeout', () => {
  const f = fixture(); f.push(0); f.pipeline.tick(); f.push(1); f.pipeline.tick(); f.advance();
  f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(0, 1); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
});
it('records the consumed prefix when backlog shedding removes a partial Group', () => {
  const f = fixture(); f.push(0); f.pipeline.tick();
  f.push(0, 1); for (let group = 1; group < 4; group++) f.push(group);
  f.pipeline.tick(); f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(0, 1); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
});

it('records an explicitly ended but unplayed Group crossed by a forward skip', () => {
  const f = fixture(); f.play(0); f.pipeline.endGroup(2n); f.push(3);
  f.pipeline.tick(); f.advance();
  expect(f.pipeline.currentGroupId).toBe(3n);
  f.push(0); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(0);
  f.push(2); expect(f.pipeline.staleObjectsDiscardedFromSkippedGroups).toBe(1);
});
