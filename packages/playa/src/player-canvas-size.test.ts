import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasRenderer } from '@openmoq/browser';
import type { FrameOutput, FrameOutputContext, MoqtPlayerConfig } from '@openmoq/player';
import { Player } from './player.js';

function element() {
  const el = { style: {}, hidden: false, width: 300, height: 150, volume: 1, muted: false, parentNode: null,
    appendChild: vi.fn(), removeChild: vi.fn(), addEventListener() {}, removeEventListener() {},
    getContext: () => ({ canvas: el, drawImage: vi.fn() }) };
  return el;
}
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false, createElement: element, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('VideoDecoder', class {}); vi.stubGlobal('AudioDecoder', class {});
});
afterEach(() => { vi.unstubAllGlobals(); });

const options = { url: 'https://relay.example/moq', namespace: 'test', moqtPlayerConfig: { logLevel: 'none' as const } };
const internals = (player: Player) => player as unknown as { canvas: { width: number; height: number };
  engine: { config: MoqtPlayerConfig } };
const renderers: readonly [string, (config: MoqtPlayerConfig) => CanvasRenderer][] = [
  ['first', config => config.createRenderer!() as CanvasRenderer],
  ['replacement', config => (config.createFrameOutput!({ video: true, audio: false, clock: { now: () => 0 } } as unknown as FrameOutputContext) as FrameOutput).renderer as CanvasRenderer],
];

describe.each(renderers)('canvas size, %s renderer', (_name, create) => {
  const draw = (player: Player) => {
    const renderer = create(internals(player).engine.config);
    renderer.enqueue({ timestamp: 0, displayWidth: 1280, displayHeight: 720, close() {} }, 0);
    renderer.renderTick(0);
    return renderer;
  };

  it('a canvas the Player created takes the video size', async () => {
    const player = new Player(element() as unknown as HTMLElement, options);
    draw(player).destroy();
    expect(internals(player).canvas).toMatchObject({ width: 1280, height: 720 });
    await player.destroy();
  });

  it('a caller\'s canvas keeps its own size', async () => {
    const canvas = element();
    const player = new Player(null, { ...options, canvas: canvas as unknown as HTMLCanvasElement, video: element() as unknown as HTMLVideoElement });
    draw(player).destroy();
    expect(canvas).toMatchObject({ width: 300, height: 150 });
    await player.destroy();
  });
});
