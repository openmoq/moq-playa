import { afterEach, expect, it, vi } from 'vitest';
import { MoqtPlayer } from '@openmoq/player';
import { fixture } from '../../player/test-support/player-timeline-lifecycle.fixture.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, PlayerErrorCode } from './index.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the facade playing after a request stream resets', async () => {
  const f = await fixture(22, false, true);
  // Attach real facade listeners to the loopback engine; browser output is modeled.
  const on = f.player.on.bind(f.player), play = f.player.play.bind(f.player);
  vi.spyOn(MoqtPlayer.prototype, 'play').mockImplementation(play);
  vi.spyOn(MoqtPlayer.prototype, 'on').mockImplementation(on);
  vi.stubGlobal('document', { hidden: true, removeEventListener: vi.fn() });
  vi.stubGlobal('MediaSource', class {});
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const facade = new Player(null, { url: 'https://stream.invalid/moq', namespace: 'live',
    audioActivation: 'gesture', canvas: {} as HTMLCanvasElement,
    video: { volume: 1, muted: false, hidden: true } as HTMLVideoElement,
    moqtPlayerConfig: { logLevel: 'none' },
  });
  const errors: unknown[] = [];
  facade.on('error', error => errors.push(error));
  try {
    facade.play(); expect(facade.state).toBe('playing');
    f.transport.bidiOut[0]!.in.reset(7); await flush(128);
    expect(errors).toEqual([expect.objectContaining({ severity: 'recoverable', code: PlayerErrorCode.REQUEST_FAILED })]);
    expect(facade.state).toBe('playing');
  } finally { await facade.destroy(); await f.destroy(); }
});
