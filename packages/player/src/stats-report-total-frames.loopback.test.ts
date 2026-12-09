/** Native frame totals in the stats report, through a real session and the public output factories. */
import { afterEach, expect, it } from 'vitest';
import type { MoqtConnection as PlayerConnection } from '@openmoq/webtransport';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';
import type { MediaSourceLike } from './interfaces.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function boot(packaging: 'loc' | 'cmaf', native?: { dropped: number | undefined; total: number | undefined }) {
  const { client, server } = await connectedPair(18);
  const source: MediaSourceLike = {
    initialize() {}, appendChunk() {}, endOfStream() {}, reset() {}, destroy() {},
    mediaElement: null, onFirstFrame: null, onError: null, onStall: null,
    get cumulativeDroppedVideoFrames() { return native?.dropped; },
    get cumulativeTotalVideoFrames() { return native?.total; },
  };
  const player = new MoqtPlayer({
    url: 'https://unused.example/moq', namespace: ['catalog'], connection: client as unknown as PlayerConnection,
    createTransport: async () => ({}) as never, draftVersion: 18,
    ...(packaging === 'cmaf' ? { createMediaSource: () => source,
      createCmafAssembler: () => ({ push() {}, getEpoch: () => null, reset() {}, destroy() {} }) } : {}),
    catalog: { tracks: [{ name: 'video', packaging, isLive: true, role: 'video', renderGroup: 1,
      codec: 'avc1.640028', width: 640, height: 360, bitrate: 500000 }] },
  });
  cleanup.push(async () => { await player.destroy(); await client.close(); await server.close(); });
  await player.load(); await flush(256);
  return createStatsSource(player);
}

it('offers the native frame total beside dropped frames on the media-element path', async () => {
  const native = { dropped: 3 as number | undefined, total: 100 as number | undefined };
  const report = await boot('cmaf', native);
  const first = (await report.getStats()).get('video-playout');
  expect(first).toMatchObject({ framesDropped: 3, totalVideoFrames: 100 });
  expect(first).not.toHaveProperty('framesDecoded');
  expect(first).not.toHaveProperty('dropRatio');
  // The media source accumulates across element loads, so both counters only grow.
  native.dropped = 5; native.total = 250;
  expect((await report.getStats()).get('video-playout')).toMatchObject({ id: first!.id, framesDropped: 5, totalVideoFrames: 250 });
  // A read that fails later keeps the last totals.
  native.dropped = undefined; native.total = undefined;
  expect((await report.getStats()).get('video-playout')).toMatchObject({ framesDropped: 5, totalVideoFrames: 250 });
});

it('omits the native frame total until the media element has measured it', async () => {
  const native = { dropped: undefined as number | undefined, total: undefined as number | undefined };
  const report = await boot('cmaf', native);
  expect((await report.getStats()).get('video-playout')).toBeUndefined();
  native.dropped = 0; native.total = 0;
  expect((await report.getStats()).get('video-playout')).toMatchObject({ framesDropped: 0, totalVideoFrames: 0 });
});

it('does not offer a native frame total on the frame path', async () => {
  const playout = (await (await boot('loc')).getStats()).get('video-playout');
  expect(playout).toMatchObject({ framesDecoded: 0, framesRendered: 0, framesDropped: 0 });
  expect(playout).not.toHaveProperty('totalVideoFrames');
});
