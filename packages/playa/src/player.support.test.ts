import { afterEach, describe, expect, it, vi } from 'vitest';
import { MoqtPlayer, checkSupport } from '@openmoq/player';
import { detectStrategy as browserStrategy } from '@openmoq/browser';
import { detectStrategy, Player } from './index.js';

afterEach(() => { vi.unstubAllGlobals(); });

function browser({ webTransport = true, secure = true, decoder = true } = {}) {
  vi.stubGlobal('WebTransport', webTransport ? class {} : undefined);
  vi.stubGlobal('WebSocket', class {});
  vi.stubGlobal('isSecureContext', secure);
  vi.stubGlobal('VideoDecoder', decoder ? class {} : undefined);
  vi.stubGlobal('MediaSource', decoder ? class {} : undefined);
  vi.stubGlobal('ManagedMediaSource', undefined);
}

describe('Player.checkSupport', () => {
  it('uses the video element when only ManagedMediaSource can decode', () => {
    browser({ decoder: false });
    vi.stubGlobal('AudioDecoder', undefined);
    vi.stubGlobal('ManagedMediaSource', class {});
    expect(Player.checkSupport()).toMatchObject({ supported: true, mediaSource: true, decoder: 'mse' });
    expect(detectStrategy()).toBe('mse');
    expect(browserStrategy()).toBe('mse');
  });

  it('still prefers WebCodecs when both decoders and managed MSE are available', () => {
    browser();
    vi.stubGlobal('AudioDecoder', class {});
    vi.stubGlobal('MediaSource', undefined);
    vi.stubGlobal('ManagedMediaSource', class {});
    expect(detectStrategy()).toBe('webcodecs');
    expect(browserStrategy()).toBe('webcodecs');
  });

  it("reports the engine's report with WebTransport in a secure context and a decoder", () => {
    browser();
    expect(Player.checkSupport()).toEqual(checkSupport());
    expect(Player.checkSupport()).toMatchObject({ supported: true, transport: 'webtransport' });
  });

  it('reports unsupported with only WebSocket and a decoder, and says WebTransport is required', () => {
    browser({ webTransport: false });
    expect(Player.checkSupport()).toMatchObject({
      supported: false, transport: 'websocket', reason: 'WebTransport in a secure context is required',
    });
  });

  it('reports unsupported with WebTransport outside a secure context', () => {
    browser({ secure: false });
    expect(Player.checkSupport()).toMatchObject({
      supported: false, webTransport: true, isSecureContext: false, reason: 'WebTransport in a secure context is required',
    });
  });

  it("keeps the engine's decoder reason when WebTransport is available but no decoder is", () => {
    browser({ decoder: false });
    expect(Player.checkSupport()).toEqual(checkSupport());
    expect(Player.checkSupport()).toMatchObject({
      supported: false, reason: 'Neither WebCodecs nor MediaSource Extensions are available',
    });
  });

  it('Player.isSupported() follows checkSupport().supported', () => {
    browser();
    expect(Player.isSupported()).toBe(true);
    browser({ webTransport: false });
    expect(Player.isSupported()).toBe(false);
    browser({ secure: false });
    expect(Player.isSupported()).toBe(false);
  });

  it("leaves the engine's check unchanged", () => {
    browser({ webTransport: false });
    expect(MoqtPlayer.isSupported()).toBe(true);
    expect(checkSupport()).toMatchObject({ supported: true, transport: 'websocket' });
  });
});
