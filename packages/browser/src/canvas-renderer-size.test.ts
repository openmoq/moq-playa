import { describe, expect, it } from 'vitest';
import { CanvasRenderer } from './canvas-renderer.js';

/** A canvas at the browser's default size; records resizes and draws in order. */
function canvasFake() {
  const log: string[] = [], size = { width: 300, height: 150 };
  const canvas = {
    get width() { return size.width; }, set width(v: number) { size.width = v; log.push(`width ${v}`); },
    get height() { return size.height; }, set height(v: number) { size.height = v; log.push(`height ${v}`); },
    getContext: () => ctx,
  };
  const ctx = { canvas, drawImage: (_f: unknown, _x: number, _y: number, w: number, h: number) => { log.push(`draw ${w}x${h}`); } };
  return { canvas: canvas as unknown as HTMLCanvasElement, log };
}
const frame = (timestamp: number, displayWidth?: number, displayHeight?: number) => ({ timestamp, displayWidth, displayHeight, close() {} });
const show = (renderer: CanvasRenderer, f: unknown) => { renderer.enqueue(f, 0); renderer.renderTick(0); };

describe('CanvasRenderer canvas size', () => {
  it('leaves the canvas size alone by default', () => {
    const { canvas, log } = canvasFake();
    show(new CanvasRenderer(canvas), frame(0, 1280, 720));
    expect(log).toEqual(['draw 300x150']);
  });

  it('with sizeToFrame, resizes just before the draw, and only when the size changes', () => {
    const { canvas, log } = canvasFake(), renderer = new CanvasRenderer(canvas, { sizeToFrame: true });
    show(renderer, frame(0, 1280, 720));
    show(renderer, frame(1, 1280, 720));
    show(renderer, frame(2, 854, 480));
    expect(log).toEqual(['width 1280', 'height 720', 'draw 1280x720', 'draw 1280x720', 'width 854', 'height 480', 'draw 854x480']);
  });

  it('with sizeToFrame, does not resize for a frame it drops as late', () => {
    const { canvas, log } = canvasFake(), renderer = new CanvasRenderer(canvas, { sizeToFrame: true });
    renderer.enqueue(frame(0, 640, 360), 0); renderer.enqueue(frame(1, 1280, 720), 1_000_000);
    renderer.renderTick(1_000_000);
    expect(log).toEqual(['width 1280', 'height 720', 'draw 1280x720']);
  });

  it('with sizeToFrame, keeps the size for a frame without a display size', () => {
    const { canvas, log } = canvasFake(), renderer = new CanvasRenderer(canvas, { sizeToFrame: true });
    show(renderer, frame(0)); show(renderer, frame(1, 0, 0));
    expect(log).toEqual(['draw 300x150', 'draw 300x150']);
  });

  it('with sizeToFrame, leaves a canvas the application has resized', () => {
    const { canvas, log } = canvasFake(), renderer = new CanvasRenderer(canvas, { sizeToFrame: true });
    canvas.width = 640; canvas.height = 360;
    show(renderer, frame(0, 1280, 720));
    expect(log).toEqual(['width 640', 'height 360', 'draw 640x360']);
  });

  it('with sizeToFrame, stops following once the application resizes the canvas, in a later renderer too', () => {
    const { canvas, log } = canvasFake(), renderer = new CanvasRenderer(canvas, { sizeToFrame: true });
    show(renderer, frame(0, 1280, 720));
    const next = new CanvasRenderer(canvas, { sizeToFrame: true });
    show(next, frame(1, 854, 480));
    canvas.width = 1920; log.length = 0;
    show(next, frame(2, 1280, 720)); show(new CanvasRenderer(canvas, { sizeToFrame: true }), frame(3, 1280, 720));
    expect(log).toEqual(['draw 1920x480', 'draw 1920x480']);
  });
});
