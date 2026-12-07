/** Resume policy over the real transport with an observable media source. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture, landHistory, locations } from '../test-support/seek-live-mse.js';
import { locSeekFixture } from '../test-support/loc-seek.js';
import type { MediaSourceLike } from './interfaces.js';

beforeEach(() => vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());
it.each(['live', 'not live', 'history', 'seek'] as const)('resumes %s at its intended position', async kind => {
  const f = await fixture(18, kind !== 'not live', locations, { receiptClock: true, startPaused: false });
  const resume = vi.fn(), recovery = vi.fn();
  (f.source as MediaSourceLike & { setLiveResumePending?(pending: boolean): void }).setLiveResumePending = resume;
  f.player.on('recovery_action', recovery); f.source.onFirstFrame?.();
  try {
    if (kind === 'history') await landHistory(f);
    if (kind === 'seek') void f.player.seek(5000).catch(() => {});
    if (f.player.state !== 'paused') f.player.pause();
    const count = f.player.stats.recoveryActionCount;
    resume.mockClear();
    f.player.play();
    expect(resume).toHaveBeenCalledTimes(kind === 'live' ? 1 : 0);
    if (kind === 'live') expect(resume).toHaveBeenCalledWith(true);
    expect(f.player.stats.recoveryActionCount).toBe(count); expect(recovery).not.toHaveBeenCalled();
  } finally { await f.destroy(); }
});
it('resumes live decoded output without a media source crossing', async () => {
  const f = await locSeekFixture(18, true, true, { isLive: true, audioOnly: true });
  try {
    f.player.pause(); f.player.play();
    expect(f.player.state).toBe('playing'); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('cancels a pending live resume when a historical seek is admitted', async () => {
  const f = await fixture(18, true, locations, { receiptClock: true, startPaused: false });
  const pending: boolean[] = [];
  (f.source as MediaSourceLike & { setLiveResumePending?(pending: boolean): void }).setLiveResumePending = value => { pending.push(value); };
  f.source.onFirstFrame?.();
  try {
    f.player.pause(); f.player.play();
    await f.player.seek(5000);
    expect(pending).toEqual([true, false]);
  } finally { await f.destroy(); }
});
