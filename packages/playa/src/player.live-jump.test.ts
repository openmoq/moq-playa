import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Player } from './player.js';

const players: Player[] = [];
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false, removeEventListener: vi.fn() });
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('MediaSource', class {});
});
afterEach(async () => {
  for (const player of players.splice(0)) await player.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(jumps = true) {
  const seekedListeners: Array<() => void> = [];
  const video = { volume: 1, muted: false, hidden: false, currentTime: 10, seeking: false,
    addEventListener: vi.fn((type: string, listener: () => void) => { if (type === 'seeked') seekedListeners.push(listener); }),
    removeEventListener: vi.fn() };
  const player = new Player(null, { url: 'https://relay.example/moq', namespace: 'test', audioActivation: 'gesture',
    video: video as unknown as HTMLVideoElement, moqtPlayerConfig: { logLevel: 'none' } });
  players.push(player);
  const engine = player.diagnosticSource;
  vi.spyOn(engine, 'play').mockImplementation(() => {});
  vi.spyOn(engine, 'pause').mockImplementation(() => {});
  vi.spyOn(engine, 'playbackPositionMs', 'get').mockReturnValue(null);
  const jump = vi.spyOn(engine, 'jumpToLive').mockReturnValue(jumps);
  const events: unknown[] = [];
  player.on('seeking', event => events.push(['seeking', event]));
  player.on('seeked', event => events.push(['seeked', event]));
  const land = () => { video.seeking = false; for (const listener of seekedListeners.splice(0)) listener(); };
  return { player, video, jump, events, land };
}

it.each(['idle', 'paused', 'destroying'] as const)('declines without asking the engine when %s', state => {
  const f = fixture();
  let release = () => {};
  if (state === 'paused') { f.player.play(); f.player.pause(); }
  if (state === 'destroying') {
    // Hold destruction on audio shutdown, while the facade still reports playing.
    (f.player as unknown as { audioCtx: unknown }).audioCtx = { state: 'running', close: () => new Promise<void>(done => { release = done; }) };
    f.player.play(); void f.player.destroy();
  }
  try {
    expect(f.player.jumpToLive()).toBe(false);
    expect(f.jump).not.toHaveBeenCalled(); expect(f.events).toEqual([]);
  } finally { release(); }
});

it('forwards a declined jump without events', () => {
  const f = fixture(false);
  f.player.play();
  expect(f.player.jumpToLive()).toBe(false);
  expect(f.jump).toHaveBeenCalledOnce(); expect(f.events).toEqual([]);
});

it('reports a jump that leaves the element in place as seeking then seeked', () => {
  const f = fixture();
  f.player.play();
  expect(f.player.jumpToLive()).toBe(true);
  expect(f.events).toEqual([['seeking', { targetTime: 10_000 }], ['seeked', { currentTime: 10_000 }]]);
});

it('reports seeked when the video element lands', () => {
  const f = fixture();
  f.jump.mockImplementation(() => { f.video.currentTime = 28; f.video.seeking = true; return true; });
  f.player.play();
  expect(f.player.jumpToLive()).toBe(true);
  expect(f.events).toEqual([['seeking', { targetTime: 28_000 }]]);
  f.land();
  expect(f.events).toEqual([['seeking', { targetTime: 28_000 }], ['seeked', { currentTime: 28_000 }]]);
});
