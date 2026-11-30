import { afterEach, expect, it, vi } from 'vitest';
import { CanvasRenderer } from './canvas-renderer.js';

// Modeled drawing times deliberately differ from the scheduling clock.
function fixture() {
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const canvas = { width: 1, height: 1, getContext: () => ({ canvas, drawImage() {} }) };
  const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement);
  const draw = (gap = 1000 / 30, count = 1) => {
    now += gap;
    for (let i = 0; i < count; i++) renderer.enqueue({ timestamp: 0, close() {} }, 0);
    renderer.renderTick(0);
  };
  const warm = (gap = 1000 / 30) => { for (let i = 0; i < 31; i++) draw(gap); };
  return { renderer, draw, warm, document };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it.each([30, 60])('counts one late drawing tick at %i fps with its whole duration', fps => {
  const f = fixture(); f.warm(1000 / fps); f.draw(250, 3);
  expect(f.renderer.freezeCount).toBe(1);
  expect(f.renderer.totalFreezesDuration).toBeCloseTo(.25);
  expect(f.renderer.pauseCount).toBe(0); f.renderer.destroy();
});
it('warms up through the fifth interval including the current interval', () => {
  const f = fixture(); f.draw(); f.draw(); f.draw(); f.draw(); f.draw(1000);
  expect(f.renderer.freezeCount).toBe(0);
  f.draw(4000); expect(f.renderer.freezeCount).toBe(1); f.renderer.destroy();
});
it('includes frozen intervals in the following thirty-interval average', () => {
  const f = fixture(); f.warm(); f.draw(2000); f.draw(250);
  expect(f.renderer.freezeCount).toBe(1);
  expect(f.renderer.totalFreezesDuration).toBeCloseTo(2); f.renderer.destroy();
});
it('counts a gap over five seconds only as a pause and excludes it from the average', () => {
  const f = fixture(); f.warm(); f.draw(5001); f.draw(250);
  expect(f.renderer.pauseCount).toBe(1); expect(f.renderer.totalPausesDuration).toBeCloseTo(5.001);
  expect(f.renderer.freezeCount).toBe(1); f.renderer.destroy();
});
it.each(['pause', 'seek', 'visibility'])('restarts the anchor and warm-up after %s', cause => {
  const f = fixture(); f.warm();
  if (cause === 'visibility') {
    f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange')); f.draw(6000);
    f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange'));
  } else f.renderer.breakVideoContinuity();
  f.draw(6000); f.draw(250);
  expect(f.renderer.freezeCount).toBe(0); expect(f.renderer.pauseCount).toBe(0);
  f.renderer.destroy();
});
it('preserves the gap and totals through flush', () => {
  const f = fixture(); f.warm(); f.renderer.flush(); f.draw(250);
  expect(f.renderer.freezeCount).toBe(1); f.renderer.flush(); f.renderer.destroy();
  expect(f.renderer.totalFreezesDuration).toBeCloseTo(.25);
});

it('counts drawing ticks, even when each tick draws several frames', () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.draw(33, 3);
  f.draw(1000, 3);
  expect(f.renderer.freezeCount).toBe(0);
  f.draw(4000, 3);
  expect(f.renderer.freezeCount).toBe(1);
  expect(f.renderer.totalFreezesDuration).toBe(4);
  f.renderer.destroy();
});
it('does not measure throttled draws while hidden', () => {
  const f = fixture(); f.warm();
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  for (let i = 0; i < 7; i++) f.draw(33);
  f.draw(6000); f.draw(1000);
  expect(f.renderer.freezeCount).toBe(0); expect(f.renderer.pauseCount).toBe(0);
  f.renderer.destroy();
});
