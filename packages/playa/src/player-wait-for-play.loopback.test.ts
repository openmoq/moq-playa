import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MoqtPlayer, type MoqtPlayerConfig } from '@openmoq/player';
import { MoqtConnection } from '@openmoq/webtransport';
import { serializeLocmafObject } from '../../locmaf/src/index.js';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { buildChunk, buildInit, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { MockMediaSource, MockVideoElement, makeTimeRanges } from '../../browser/test-support/mse-native.js';
import { CmafAssembler, MseMediaSource } from '@openmoq/browser';
import { Player } from './player.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL() {} });
  vi.stubGlobal('VideoDecoder', class {});
  vi.stubGlobal('AudioDecoder', class {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Real transport, assembler and MSE adapter. Model native ranges and gesture policy.
async function load(facade: boolean, packaging: 'cmaf' | 'locmaf', options: {
  live?: boolean; blocked?: boolean; autoplay?: boolean; earlyPlay?: boolean;
} = {}) {
  const { a, b } = createLoopback();
  const client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
  const requests = new Map<string, bigint>();
  server.onSubscribe = (id, _, name) => { requests.set(new TextDecoder().decode(name), id); };
  const connected = server.connect(b, {});
  const source = new MockMediaSource();
  vi.stubGlobal('MediaSource', class { constructor() { return source; } });
  const video = new MockVideoElement();
  video.paused = true;
  video.modelSeekLifecycle = true;
  const attempts: boolean[] = [];
  let clicked = false;
  video.deferPlay = async () => {
    attempts.push(video.muted);
    if (options.blocked && !clicked && !video.muted) throw new DOMException('Blocked', 'NotAllowedError');
  };
  const element = video as unknown as HTMLVideoElement;
  const config: MoqtPlayerConfig = {
    url: 'https://test.invalid/live', namespace: 'live', draftVersion: 18, logLevel: 'none',
    createConnection: () => client, createTransport: async () => a, catalogBootstrap: 'subscribe',
    disableAudio: true, locmafDecoding: 'mse',
    createMediaSource: () => new MseMediaSource(element),
    createCmafAssembler: callbacks => new CmafAssembler(callbacks),
  };
  const player = facade ? new Player(null, { url: config.url, namespace: 'live', autoplay: options.autoplay ?? false,
    audioActivation: 'gesture', video: element, canvas: {} as HTMLCanvasElement, moqtPlayerConfig: config }) : new MoqtPlayer(config);
  const engine = player instanceof Player ? player.diagnosticSource : player;
  const errors: string[] = [];
  engine.on('error', event => { errors.push(event.error.message); });
  const destroy = async () => { await player.destroy(); await server.close(); await connected; };
  await player.load();
  if (options.earlyPlay) player.play();
  await flush(128);
  await server.acceptSubscribe(requests.get('catalog')!, 100n);
  const catalog = await server.openSubgroup(100n, 0n, 0n, { publisherPriority: 128 });
  const init = buildInit({ trackId: 1, timescale: 1000, handler: 'vide' });
  const track = { name: 'video', role: 'video', packaging, isLive: options.live ?? true,
    ...(packaging === 'locmaf' ? { locmafVersion: '0.3' } : {}),
    codec: 'avc1.640028', initData: Buffer.from(init).toString('base64') };
  await server.sendObject(catalog, 0n, new TextEncoder().encode(JSON.stringify({ version: '1', tracks: [track] })));
  await flush(256);
  source.open();
  await server.acceptSubscribe(requests.get('video')!, 200n);
  await flush(128);
  const buffer = source.videoBuffer;
  Object.defineProperty(video, 'buffered', { get: () => buffer.buffered });
  let end = 0;
  const send = async () => {
    const group = BigInt(end / 2);
    const stream = await server.openSubgroup(200n, group, 0n, { publisherPriority: 128, endOfGroup: true });
    const boxes = buildChunk({ trackId: 1, bmdt: BigInt(end * 1000),
      samples: [{ duration: 2000, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(1, 2, 3, 4) });
    end += 2;
    buffer.buffered = makeTimeRanges([[buffer.buffered.length ? buffer.buffered.start(0) : 0, end]]);
    await server.sendObject(stream, 0n, packaging === 'cmaf' ? boxes : serializeLocmafObject({ kind: 'rawBoxes', boxes }));
    await server.closeSubgroup(stream);
    await flush(256);
    expect(buffer.appendedPayloads).toHaveLength(1 + end / 2);
  };
  const click = async () => { clicked = true; player.play(); await flush(256); };
  return { player, video, attempts, errors, send, click, destroy };
}

for (const packaging of ['cmaf', 'locmaf'] as const) {
  describe.each(['Player', 'MoqtPlayer'])('%s with ' + packaging + ' through MSE', name => {
    const facade = name === 'Player';
    it.each([false, true])('waits for an unmuted click (sound blocked before click: %s)', async blocked => {
      const f = await load(facade, packaging, { blocked });
      try {
        await f.send(); await f.send();
        expect.soft(f.attempts).toEqual([]);
        expect.soft(f.video.paused).toBe(true);
        expect.soft(f.video.muted).toBe(false);
        await f.click();
        expect(f.attempts).toEqual([false]);
        expect(f.video.paused).toBe(false);
        expect(f.errors).toEqual([]);
      } finally { await f.destroy(); }
    });

    it.each([true, false])('starts correctly after a minute of buffering (live: %s)', async live => {
      const f = await load(facade, packaging, { live });
      try {
        for (let i = 0; i < 30; i++) {
          await f.send();
          if (!f.video.paused) f.video.advancePlayback(f.video.currentTime + 2);
          await vi.advanceTimersByTimeAsync(2000);
        }
        expect.soft(f.attempts).toEqual([]);
        expect(f.video.buffered.end(0)).toBe(60);
        if (live) expect(f.video.buffered.start(0)).toBeGreaterThanOrEqual(46);
        await f.click();
        expect(f.video.currentTime).toBe(live ? 57.5 : 0);
        if (!live) {
          f.video.advancePlayback(0.25);
          await f.send();
          expect(f.video.currentTime).toBe(0.25);
        }
        expect(f.attempts).toEqual([false]);
        expect(f.errors).toEqual([]);
      } finally { await f.destroy(); }
    });

    for (const mode of facade ? ['early', 'autoplay'] : ['early']) {
      it('plays once after ' + (mode === 'early' ? 'play immediately after load before catalog' : 'autoplay'), async () => {
        const f = await load(facade, packaging, { earlyPlay: mode === 'early', autoplay: mode === 'autoplay' });
        try {
          await f.send(); await f.send();
          expect(f.attempts).toEqual([false]);
          expect(f.errors).toEqual([]);
        } finally { await f.destroy(); }
      });
    }
  });
}

it.each([false, true])('defers the first-frame timeout while waiting (paused: %s)', async paused => {
  const f = await load(false, 'cmaf');
  try {
    if (paused) { await f.click(); f.player.pause(); }
    await vi.advanceTimersByTimeAsync(76000);
    expect(f.errors).toEqual([]);
    await f.click();
    await vi.advanceTimersByTimeAsync(11000);
    expect(f.errors).toEqual([expect.stringMatching(/no frame rendered/i)]);
  } finally { await f.destroy(); }
});
