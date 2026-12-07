import { afterEach, expect, it, vi } from 'vitest';
import type { MoqtConnection } from '@openmoq/webtransport';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { Player, PlayerErrorCode } from '@openmoq/playa';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('exports the catalog failure value from the facade', () => {
  expect(PlayerErrorCode.CATALOG_LOAD_FAILED).toBe(0x1205);
});

it('forwards a catalog send failure through the facade error event', async () => {
  const pair = await connectedPair(18);
  vi.spyOn(pair.client, 'subscribe').mockRejectedValueOnce(new Error('send failed'));
  // Real facade and engine; browser output and the subscription send failure are modeled.
  vi.stubGlobal('document', { hidden: true, removeEventListener: vi.fn() });
  vi.stubGlobal('MediaSource', class {});
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const facade = new Player(null, { url: 'https://stream.invalid/moq', namespace: 'live',
    audioActivation: 'gesture', canvas: {} as HTMLCanvasElement,
    video: { volume: 1, muted: false, hidden: true } as HTMLVideoElement,
    moqtPlayerConfig: { logLevel: 'none', catalogBootstrap: 'subscribe',
      connection: pair.client as unknown as MoqtConnection },
  });
  const errors: unknown[] = [];
  facade.on('error', error => errors.push(error));
  try {
    await expect(facade.load()).rejects.toThrow('send failed');
    expect(errors).toEqual([{ severity: 'fatal', code: 0x1205,
      message: 'Catalog subscription failed to send: send failed' }]);
  } finally {
    await facade.destroy();
    await pair.client.close();
    await pair.server.close();
  }
});
