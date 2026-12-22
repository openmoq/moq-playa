import { describe, expect, it } from 'vitest';
import { LocmafEncoder, LocmafGroupState, parseLocmafTrackContext, serializeLocmafObject } from '@openmoq/locmaf';
import { readFirstSamplePresentationTime } from '../../browser/src/mp4-box.js';
import { buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { fixture, freshLiveSubscription, init, landHistory, locations, type Fixture } from '../test-support/seek-live-mse.js';

async function appendThrough14(f: Fixture) {
  const third = f.fetches[2]!;
  expect(third).toMatchObject({ name: 'video', end: { group: 4n, object: 0n } });
  await f.server.acceptFetch(third.id, { endOfTrack: 0, endLocation: { group: 4n, object: 0n } });
  const stream = await f.begin(2);
  const chunk = buildChunk({ trackId: 1, bmdt: 12000n, samples: [{ duration: 2000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(81, 82, 83, 84) });
  const data = new LocmafEncoder({ version: '0.3' }).encode(chunk, new LocmafGroupState(), parseLocmafTrackContext(init), false, 0n);
  await f.server.sendFetchObject(stream, { groupId: 4n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, payload: serializeLocmafObject(data) });
  await f.close(stream); await flush(512);
  f.complete(4); await flush(1024);
  expect(readFirstSamplePresentationTime(f.nativeBytes[4]!)).toBe(12000n);
}

describe.each([18, 22] as const)('paused read-ahead (draft %i)', draft => {
  it.each([5.125, 7, 7.001, 7.5])('stops fetching at five seconds ahead with playhead at %s s', async head => {
    const f = await fixture(draft, true);
    try {
      const id = f.subscriptions.find(s => s.name === 'timeline')!.id;
      const forward = () => f.server.session.getIncomingSubscription(id)?.forwardState;
      const sample = () => f.resources[0]!.sample()!;
      await landHistory(f); await freshLiveSubscription(f);
      f.player.play(); await flush(512);
      f.advance(head); f.player.tick(); await flush(512);
      f.player.pause(); await flush(512);
      expect(f.player.state).toBe('paused');
      expect(forward()).toBe(1);
      expect(f.fetches).toHaveLength(1);

      const index: [number, [number, number], number][] = head === 5.125
        ? [[12000, [4, 0], 0], [16000, [5, 0], 0]]
        : [[10000, [3, 3], 0], [12000, [4, 0], 0], [14000, [5, 0], 0]];
      await f.updateIndex(index); await flush(512);
      const last = index.at(-1)![0];
      expect(f.player.duration).toBe(last);
      expect(f.fetches).toHaveLength(2);
      expect(f.fetches[1]).toMatchObject({ name: 'video', start: { group: 3n, object: 2n }, end: { group: 3n, object: 0n } });
      const stream = await f.open(1, draft === 22 ? 4n : 0n, 0);
      await f.object(stream, 2); f.complete(2); await flush(512);
      await f.object(stream, 3); await f.close(stream); await flush(512);
      f.complete(3); await flush(1024);
      expect(f.nativeBytes.map(readFirstSamplePresentationTime)).toEqual([4000n, 6000n, 8000n, 10000n]);

      // MseSeekOutput.LOOKAHEAD_SECONDS holds the last read at exactly five seconds ahead.
      const needsMore = 12 - head < 5;
      const count = needsMore ? 3 : 2;
      const end = needsMore ? 14 : 12;
      expect(f.fetches).toHaveLength(count);
      if (needsMore) await appendThrough14(f);
      expect(sample().buffered.end).toBe(end);
      for (let n = 1; n <= 30; n++) {
        const duration = last + n * 2000;
        index.push([duration, [5 + n, 0], 0]);
        await f.updateIndex([...locations, ...index], BigInt(n + 1));
        expect(f.player.duration).toBe(duration);
        expect(f.fetches).toHaveLength(count);
        expect(sample().currentTime).toBe(head);
        expect(sample().buffered.end).toBe(end);
      }
      await flush(1024);
      expect(f.player.state).toBe('paused');
      expect(forward()).toBe(1);
      expect(f.fetches).toHaveLength(count);
      expect(f.errors).toEqual([]);

      f.player.play(); await flush(512);
      expect(f.fetches).toHaveLength(count);
      f.advance(end - 4.5); f.player.tick(); await flush(1024);
      expect(f.fetches).toHaveLength(count + 1);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });
});
