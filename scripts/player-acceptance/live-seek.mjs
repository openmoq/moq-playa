import assert from 'node:assert/strict';
import { assessLiveRecovery, assessSeekWindow } from './seek-oracle.mjs';

const locOutput = { seek: 'loc', version: 4, mode: 'media', expected: { outputKind: 'canvas' } };
export const seekCases = [
  { name: 'loc-after-seek-move', ...locOutput, afterSeek: 'move', handover: 'accept', durationS: 45 },
  // 720 packets retain about 30 s of video at 24 fps and 14.4 s of Opus.
  { name: 'loc-after-seek-expiry', ...locOutput, afterSeek: 'expire-live', historyObjects: '720', durationS: 90 },
  // The half-second CMAF groups retain about 32 seconds per track.
  { name: 'cmaf-history-pause-expiry', seek: 'cmaf', afterSeek: 'expire-history', historyGroups: '64', durationS: 100 },
  { name: 'cmaf-live-seek', seek: 'cmaf' },
  { name: 'cmaf-live-seek-boundary', seek: 'boundary' },
  { name: 'cmaf-live-seek-fractional', seek: 'fractional' },
  { name: 'cmaf-live-seek-long', seek: 'long' },
  { name: 'loc-live-seek', seek: 'loc', version: 4, mode: 'media', expected: { outputKind: 'canvas' } },
  { name: 'cmaf-live-seek-paused', seek: 'paused' },
  { name: 'cmaf-live-seek-wrong-picture', seek: 'wrong-picture', expectedFailure: 'wrong-picture' },
];

export async function checkLiveSeek(page, evidence, mode, fixture, afterSeek, control) {
  const fps = fixture.expected.videoFps;
  const long = mode === 'long';
  // Match the publisher's integer timeline entry, preserving the fractional
  // sample start in the media. Group 4 begins at frame 64 (64064/30000 s).
  const backMs = afterSeek === 'expire-history' ? 3750 : mode === 'fractional' ? Math.floor(fixture.timing['video-360'].offsetsMs[4])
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
  if (afterSeek === 'expire-history') {
    evidence.beforeHistory = await wait(() => {
      const { timeline } = window.playerAcceptance;
      return timeline.tip >= 23500 && timeline;
    }, null, 23000);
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

  if (afterSeek) {
    assert.deepEqual(evidence.history.failures, [], 'Backward seek picture and sound');
    if (afterSeek === 'expire-history') return checkRecovery(page, evidence, fps, afterSeek);
  }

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
  if (afterSeek) return checkRecovery(page, evidence, fps, afterSeek, control);
  const observed = await page.evaluate(() => window.playerAcceptance.finish());
  assert.deepEqual(observed.events.filter(e => e.type === 'seeking').map(e => e.data.targetTime), [backMs, target]);
  assert.equal(observed.events.filter(e => e.type === 'seeked').length, 2);
  assert.equal(observed.nativeError, null);
  return observed;
}

async function checkRecovery(page, evidence, fps, action, control) {
  const relay = async path => {
    const response = await fetch(`${control}/${path}`, {
      method: path === 'status' ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    assert.ok(response.ok, JSON.stringify(body));
    assert.deepEqual(body.errors, []);
    return body;
  };
  const before = await page.evaluate(() => window.playerAcceptance.snapshot());
  assert.deepEqual(before.events.filter(e => e.type === 'error'), [], 'Unexpected setup error');
  assert.equal(before.events.filter(e => e.type === 'seeked').length, action === 'expire-history' ? 1 : 2);
  if (action === 'move') {
    evidence.redirect = await relay('goaway');
    await relay('release');
    // Close even if no replacement arrives. A refusal must not hide the
    // viewer outcome once the draining connection actually disappears.
    await page.waitForTimeout(2000);
    evidence.closed = await relay('close-source');
    await page.waitForTimeout(5000);
    evidence.relay = await relay('status');
  } else {
    evidence.pause = await page.evaluate(() => {
      const state = window.playerAcceptance;
      return { tip: state.timeline.tip, ...state.pausePlayback() };
    });
    assert.equal(evidence.pause.state, 'paused');
    await page.waitForTimeout(36000);
    evidence.resume = await page.evaluate(() => {
      const state = window.playerAcceptance;
      const video = document.querySelector('#video');
      const transitions = [];
      for (const type of ['waiting', 'playing', 'stalled']) {
        video.addEventListener(type, () => transitions.push({ type, timeMs: performance.now() }));
      }
      const tip = state.timeline.tip;
      const point = state.resumePlayback();
      return new Promise(resolve => setTimeout(() => resolve({ tip, point, transitions }), 22000));
    });
  }
  const observed = await page.evaluate(() => window.playerAcceptance.finish());
  evidence.after = observed;
  if (evidence.resume) assert.ok(evidence.resume.tip - evidence.pause.tip > 32000, 'Pause did not outlast history');
  const end = await page.evaluate(() => performance.now());
  assert.ok(end - observed.samples.at(-1)?.wallMs < 350, 'Missing post-action samples');
  const samples = observed.samples.filter(s => s.wallMs >= end - 1500);
  evidence.recovery = { samples, failures: assessLiveRecovery(samples, evidence.publisherEpochMs, fps) };
  evidence.resumeErrors = observed.events.filter(e => e.type === 'error');
  assert.deepEqual(evidence.recovery.failures, [], 'No sustained live picture and sound after ' + action);
  assert.equal(observed.nativeError, null);
  if (action === 'move') {
    assert.deepEqual(evidence.resumeErrors, []);
    assert.equal(observed.transportState.length, 2);
    assert.notEqual(observed.transportState[0].closedAtMs, null);
    assert.equal(observed.transportState[1].closedAtMs, null);
    assert.ok(evidence.relay.objects.target > 0, 'No replacement media');
  } else {
    assert.ok(evidence.resumeErrors.length <= 1);
    for (const { data } of evidence.resumeErrors) {
      assert.equal(data.severity, 'recoverable');
      assert.equal(data.code, 4864);
    }
  }
  return observed;
}
