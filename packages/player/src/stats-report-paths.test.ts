import { expect, it, vi } from 'vitest';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';

it.each(['media element', 'video frames', 'audio frames', 'disabled video'] as const)('reports only measurements from %s', async path => {
  const video = path === 'media element' || path === 'video frames';
  const player = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', createTransport: vi.fn(),
    knownTracks: { audio: { name: 'a', codec: 'opus' },
      ...(video || path === 'disabled video' ? { video: { name: 'v', codec: 'av01.0.08M.08' } } : {}) },
    disableVideo: path === 'disabled video' });
  // Model output installation and retirement; counters are fixed to isolate report availability.
  const state = player as unknown as { videoPipeline: object | null; audioPipeline: object | null; mediaSource: object | null };
  const stats = player.stats;
  vi.spyOn(player, 'stats', 'get').mockReturnValue({ ...stats, framesDecoded: 4, framesRendered: 3,
    framesDropped: 1, videoBufferDepth: 2, gapCount: 5, gapJumpCount: 6 });
  const source = createStatsSource(player);
  try {
    expect((await source.getStats()).get('playback')).not.toHaveProperty('videoBufferDepth');
    if (path === 'media element') state.mediaSource = { cumulativeDroppedVideoFrames: 1, cumulativeTotalVideoFrames: 4,
      getBufferAheadUs: () => 2_000_000 };
    else if (video) state.videoPipeline = {};
    else state.audioPipeline = {};
    const report = await source.getStats(), playout = report.get('video-playout'), playback = report.get('playback');
    if (video) {
      expect(playout).toMatchObject({ framesDropped: 1 });
      if (path === 'media element') expect(playback).toHaveProperty('videoBufferDepth', 2);
      else expect(playback).not.toHaveProperty('videoBufferDepth');
      if (path === 'video frames') expect(playout).toMatchObject({ framesDecoded: 4, framesRendered: 3 });
      else {
        expect(playout).not.toHaveProperty('framesDecoded');
        expect(playout).not.toHaveProperty('framesRendered');
      }
    } else {
      expect(playout).toBeUndefined();
      expect(playback).not.toHaveProperty('videoBufferDepth');
    }
    expect(playback).toHaveProperty(path === 'media element' ? 'gapJumpCount' : 'gapCount', path === 'media element' ? 6 : 5);
    expect(playback).not.toHaveProperty(path === 'media element' ? 'gapCount' : 'gapJumpCount');
    // No live subscriptions exist, as during a FETCH seek; a media output still supplies buffer depth.
    expect(player.diagnosticSnapshot().subscriptions).toEqual([]);
    state.videoPipeline = null; state.audioPipeline = null; state.mediaSource = null;
    const retired = (await source.getStats()).get('playback');
    expect(retired).not.toHaveProperty('videoBufferDepth');
    expect(retired).toHaveProperty(path === 'media element' ? 'gapJumpCount' : 'gapCount');
  } finally {
    state.videoPipeline = null; state.audioPipeline = null; state.mediaSource = null;
    await player.destroy();
  }
});

it('omits video playout until native frame counts are measured', async () => {
  const player = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', createTransport: vi.fn(),
    knownTracks: { video: { name: 'v', codec: 'av01.0.08M.08' } } });
  // Model a media output before a quality read, including an unavailable quality API.
  const state = player as unknown as { mediaSource: object | null };
  state.mediaSource = {};
  const source = createStatsSource(player);
  try {
    expect((await source.getStats()).has('video-playout')).toBe(false);
    state.mediaSource = { cumulativeDroppedVideoFrames: 0, cumulativeTotalVideoFrames: 4 };
    expect((await source.getStats()).get('video-playout')).toMatchObject({ framesDropped: 0 });
  } finally {
    state.mediaSource = null;
    await player.destroy();
  }
});

it('retains measured native drops after video selection is removed', async () => {
  const knownTracks = { video: { name: 'v', codec: 'av01.0.08M.08' } };
  const player = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', createTransport: vi.fn(), knownTracks });
  // Model a measured media output and the removal of its configured selection.
  const state = player as unknown as { mediaSource: object | null };
  state.mediaSource = { cumulativeDroppedVideoFrames: 2, cumulativeTotalVideoFrames: 4 };
  const source = createStatsSource(player);
  try {
    expect((await source.getStats()).get('video-playout')).toMatchObject({ framesDropped: 2 });
    Reflect.deleteProperty(knownTracks, 'video');
    expect(player.diagnosticSnapshot().playbackPaths?.video).toBe(false);
    expect((await source.getStats()).get('video-playout')).toMatchObject({ framesDropped: 2 });
  } finally {
    state.mediaSource = null;
    await player.destroy();
  }
});
