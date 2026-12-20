// Real SDK loopback; native outputs use the LOC seek harness doubles.
import { expect, it, vi } from 'vitest';
import { locSeekFixture } from '../test-support/loc-seek.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';

const now = 1800000000000;
const windowCatalog = { version: 'draft-02', tracks: [
  { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028', bitrate: 100, framerate: 30, renderGroup: 1, accessibleWindowTime: 600000 },
  { name: 'audio', packaging: 'loc', role: 'audio', isLive: true, codec: 'opus', bitrate: 10, samplerate: 48000, channelConfig: '2', renderGroup: 1, accessibleWindowTime: 300000 },
  { name: 'timeline', packaging: 'mediatimeline', isLive: true, mimeType: 'application/json', depends: [1] },
] };
const windowTimeline = (zero: boolean) =>
  [0, 50000, 100000, 100001, 400000].map((pts, i) => [pts, [i + 3, 0], zero ? 0 : now - 400000 + pts] as const);

it.each([false, true])('refuses the floor outside the most restrictive MSF-02 window; zero wallclock=%s', async zero => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const f = await locSeekFixture(22, true, true, { catalogDocument: windowCatalog, timeline: windowTimeline(zero) });
    try {
      for (const target of [50000, 99999, 100000]) await expect(f.player.seek(target)).rejects.toThrow(RangeError);
      expect(f.fetches).toEqual([]); expect(f.update).not.toHaveBeenCalled();
      expect(f.player.seekableStart).toBe(100001);
      await f.player.seek(f.player.seekableStart!); await flush(128);
      expect(f.fetches.map(t => [t.name, t.group, t.object])).toEqual([['video', 6n, 0n], ['audio', 6n, 0n]]);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  } finally { clock.mockRestore(); }
});

it('has no seekable start once every wallclock entry has left the MSF-02 window', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const f = await locSeekFixture(22, true, true, { catalogDocument: windowCatalog, timeline: windowTimeline(false) });
    try {
      expect(f.player.seekableStart).toBe(100001);
      clock.mockReturnValue(now + 300000);
      expect(f.player.seekable).toBe(true);
      expect(f.player.seekableStart).toBeUndefined();
      await expect(f.player.seek(400000)).rejects.toThrow(RangeError);
    } finally { await f.destroy(); }
  } finally { clock.mockRestore(); }
});

it.each([false, true])('uses timeline time with descending group identifiers; zero wallclock=%s', async zero => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const catalogDocument = { version: 'draft-02', tracks: [
    { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028', bitrate: 100,
      framerate: 30, accessibleWindowTime: 300000 },
    { name: 'timeline', packaging: 'mediatimeline', isLive: true, depends: ['video'] },
  ] };
  const timeline = [[0, [100, 0], zero ? 0 : now - 400000],
    [200000, [3, 0], zero ? 0 : now - 200000], [400000, [1, 0], zero ? 0 : now]] as const;
  try {
    const f = await locSeekFixture(22, false, true, { catalogDocument, timeline });
    try {
      await expect(f.player.seek(0)).rejects.toThrow(RangeError);
      expect(f.fetches).toEqual([]);
      await f.player.seek(400000); await flush(128);
      expect(f.fetches.map(t => [t.name, t.group])).toEqual([['video', 1n]]);
    } finally { await f.destroy(); }
  } finally { clock.mockRestore(); }
});

it.each([
  { reason: 'expired group head', timeline: [[100000, [5, 0], now - 300000], [101000, [5, 1], now - 299000]] },
  { reason: 'expired last floor at a tied PTS', timeline: [[101000, [4, 0], now], [101000, [5, 0], now - 300000]] },
] as const)('skips an otherwise fresh entry with an $reason', async ({ timeline }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const f = await locSeekFixture(22, true, true, { catalogDocument: windowCatalog, timeline: [...timeline, [400000, [6, 0], now]] });
    try {
      clock.mockClear();
      const start = f.player.seekableStart;
      expect(start).toBe(400000);
      expect(clock).toHaveBeenCalledOnce();
      await f.player.seek(start!); await flush(128);
      expect(f.fetches.map(t => [t.name, t.group, t.object])).toEqual([['video', 6n, 0n], ['audio', 6n, 0n]]);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  } finally { clock.mockRestore(); }
});

it.each([true, false])('checks both floors at each mixed-clock boundary (common boundary: %s)', async common => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const index = { packaging: 'mediatimeline', isLive: true, mimeType: 'application/json' };
  try {
    const f = await locSeekFixture(22, true, true, {
      catalogDocument: { version: 'draft-02', tracks: [
        ...windowCatalog.tracks.slice(0, 2),
        { ...index, name: 'timeline', depends: ['video'] }, { ...index, name: 'audio-timeline', depends: ['audio'] },
      ] },
      timeline: [[0, [3, 0], now - 200000], [100000, [4, 0], 0], [400000, [5, 0], now]],
      audioTimeline: [[150000, [3, 0], now - 100000], [400000, [4, 0], common ? now : now - 300000]],
    });
    try {
      await expect(f.player.seek(150000)).rejects.toThrow(RangeError);
      expect(f.fetches).toEqual([]);
      expect(f.player.seekable).toBe(true);
      expect(f.player.seekableStart).toBe(common ? 400000 : undefined);
      if (common) {
        await f.player.seek(400000); await flush(128);
        expect(f.fetches.map(t => [t.name, t.group])).toEqual([['video', 5n], ['audio', 4n]]);
      }
    } finally { await f.destroy(); }
  } finally { clock.mockRestore(); }
});
