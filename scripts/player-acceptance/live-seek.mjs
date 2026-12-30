import assert from 'node:assert/strict';
import { assessSeekWindow } from './seek-oracle.mjs';

export const seekCases = [
  { name: 'cmaf-live-seek', seek: 'cmaf' },
  { name: 'cmaf-live-seek-boundary', seek: 'boundary' },
  { name: 'cmaf-live-seek-fractional', seek: 'fractional' },
  { name: 'cmaf-live-seek-long', seek: 'long' },
  { name: 'loc-live-seek', seek: 'loc', version: 4, mode: 'media', expected: { outputKind: 'canvas' } },
  { name: 'cmaf-live-seek-paused', seek: 'paused' },
  { name: 'cmaf-live-seek-wrong-picture', seek: 'wrong-picture', expectedFailure: 'wrong-picture' },
];

export async function checkLiveSeek(page, evidence, mode, fixture) {
  const fps = fixture.expected.videoFps;
  const long = mode === 'long';
  // Match the publisher's integer timeline entry, preserving the fractional
  // sample start in the media. Group 4 begins at frame 64 (64064/30000 s).
  const backMs = mode === 'fractional' ? Math.floor(fixture.timing['video-360'].offsetsMs[4])
    : long ? 6000 : mode === 'loc' || mode === 'boundary' ? 1500 : 1750;
  const paused = mode === 'paused';
  const wait = async (condition, arg, timeout = 8500) => {
    const handle = await page.waitForFunction(condition, arg, { timeout });
    try { return await handle.jsonValue(); } finally { await handle.dispose(); }
  };
  const land = async (targetMs, count) => {
    await page.evaluate(target => window.playerAcceptance.seek(target), targetMs);
    const landed = await wait(n => {
      const state = window.playerAcceptance;
      if (state.errors.length) throw new Error(JSON.stringify(state.errors));
      return state.snapshot().events.filter(e => e.type === 'seeked')[n - 1];
    }, count);
    assert.ok(Math.abs(landed.data.currentTime - targetMs) < 150, 'Unexpected seeked position');
    return landed.timeMs;
  };
  const observe = async (startMs, targetMs) => {
    await wait(start => window.playerAcceptance.latestSample?.wallMs >= start + 1400, startMs);
    // Let the analyser replace its pre-seek FFT window before judging sound.
    const samples = await page.evaluate(start => window.playerAcceptance.snapshot().samples
      .filter(s => s.wallMs >= start + 150), startMs);
    return { startMs, targetMs, samples, failures: assessSeekWindow(samples, startMs, targetMs, fps) };
  };
  const nearLive = sample => {
    const lag = sample.wallEpochMs - evidence.publisherEpochMs - sample.frameCode * 1000 / fps;
    assert.ok(lag >= -550 && lag < (long ? 8500 : 2500), `Picture is ${lag} ms behind publisher`);
  };

  await page.evaluate(() => window.playerAcceptance.begin(false));
  evidence.before = await wait(({ back, minTip, minFrame }) => {
    const state = window.playerAcceptance, s = state.latestSample, timeline = state.timeline;
    if (state.errors.length) throw new Error(JSON.stringify(state.errors));
    return timeline.live && timeline.seekable && timeline.start <= back && timeline.tip >= minTip
      && s?.frameCode >= minFrame && { sample: s, timeline };
  }, { back: backMs, minTip: long ? 12000 : 6500, minFrame: (long ? 9 : 5) * fps }, long ? 14500 : 8500);
  const first = evidence.before.sample;
  nearLive(first);
  evidence.baseline = await observe(first.wallMs, first.frameCode * 1000 / fps);
  assert.deepEqual(evidence.baseline.failures, [], 'Initial live picture and sound');
  nearLive(evidence.baseline.samples.at(-1));

  if (paused) {
    evidence.pause = await page.evaluate(() => window.playerAcceptance.pausePlayback());
    assert.equal(evidence.pause.state, 'paused');
  }
  evidence.landedMs = await land(backMs, 1);
  if (paused) {
    const tip = await page.evaluate(() => window.playerAcceptance.timeline.tip);
    evidence.hold = await wait(({ tip, landed }) => {
      const state = window.playerAcceptance;
      const samples = state.snapshot().samples.filter(s => s.wallMs >= landed + 150);
      return samples.length >= 4 && state.timeline.tip > tip && { samples, state: state.playback.state };
    }, { tip, landed: evidence.landedMs });
    assert.equal(evidence.hold.state, 'paused');
    const frame = evidence.hold.samples[0].frameCode;
    assert.ok(Math.abs(frame - backMs * fps / 1000) <= 1 && evidence.hold.samples.every(s =>
      s.frameCode === frame && s.paused && s.audioRms < 0.001), 'Expected silent, stationary preview at the seek target');
    evidence.resume = await page.evaluate(() => window.playerAcceptance.resumePlayback());
  }
  evidence.history = await observe(evidence.resume?.actionAtMs ?? evidence.landedMs, backMs);

  // jumpToLive operates on ordinary live playback. Seek the moving index
  // and require playback past the old head. Keep the CMAF return midway
  // through a chunk so a boundary failure identifies the backward seek.
  evidence.edge = await wait(previous => {
    const timeline = window.playerAcceptance.timeline;
    return timeline.tip > previous && timeline;
  }, evidence.before.timeline.tip);
  const target = evidence.edge.tip - (mode === 'loc' ? 500 : 750);
  const returned = await land(target, 2);
  evidence.live = await observe(returned, target);
  assert.deepEqual(evidence.live.failures, [], 'Return to live picture and sound');
  const last = evidence.live.samples.at(-1);
  assert.ok(last.frameCode * 1000 / fps > evidence.edge.tip, 'Did not cross the original live edge');
  nearLive(last);
  const observed = await page.evaluate(() => window.playerAcceptance.finish());
  assert.deepEqual(observed.events.filter(e => e.type === 'seeking').map(e => e.data.targetTime), [backMs, target]);
  assert.equal(observed.events.filter(e => e.type === 'seeked').length, 2);
  assert.equal(observed.nativeError, null);
  return observed;
}
