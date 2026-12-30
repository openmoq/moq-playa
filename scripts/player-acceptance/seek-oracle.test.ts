import { expect, it } from 'vitest';
import { assessLiveRecovery, assessSeekWindow, readFrameCode } from './seek-oracle.mjs';
import { classifyCaseResult, formatCaseResult } from './case-result.mjs';

function picture(frame: number) {
  const pixels = new Uint8ClampedArray(64 * 36 * 4);
  for (let bit = 0; bit < 10; bit++) {
    const row = (frame >> bit) & 1 ? 12 : 17;
    pixels[4 * (row * 64 + 6 * bit + 3)] = 235;
  }
  return readFrameCode(pixels);
}

// Model post-seek samples with a truthful playhead even for the wrong output.
function samples(offsetFrames = 0) {
  return Array.from({ length: 13 }, (_, i) => {
    const wallMs = 200 + i * 100;
    const mediaTimeS = 1.5 + wallMs / 1000;
    return { wallMs, mediaTimeS, frameCode: picture(Math.floor(mediaTimeS * 24) + offsetFrames),
      audioPeakHz: 400 + 160 * (mediaTimeS - 0.06), audioRms: 0.08, paused: false, seeking: false };
  });
}

it('reads both polarities, including frame zero, and rejects blank pictures', () => {
  for (const frame of [0, 1, 36, 255, 512, 719]) expect(picture(frame)).toBe(frame);
  expect(readFrameCode(new Uint8ClampedArray(64 * 36 * 4))).toBeNull();
});

it('requires both decoded clocks to advance from the requested time', () => {
  expect(assessSeekWindow(samples(), 0, 1500)).toEqual([]);
  for (const audioPeakHz of [0, 1800, NaN]) {
    expect(assessSeekWindow(samples().map(s => ({ ...s, audioPeakHz })), 0, 1500)).toEqual(['wrong-audio']);
  }
  expect(assessSeekWindow([], 0, 1500)).toContain('insufficient-playback');
  expect(assessSeekWindow(samples().map(s => ({ ...s, frameCode: 36 })), 0, 1500)).toContain('insufficient-playback');
  expect(assessSeekWindow(samples().slice(5), 0, 1500)).toContain('seek-interrupted');
});

it('rejects pictures two seconds ahead despite matching audio and playhead', () => {
  const failures = assessSeekWindow(samples(48), 0, 1500);
  expect(failures).toEqual(['wrong-picture']);
  const assessment = { passed: failures.length === 0, failures };
  expect(classifyCaseResult(assessment).status).toBe('fail');
  const control = classifyCaseResult(assessment, false, 'wrong-picture');
  expect(formatCaseResult('control', control)).toBe('PASS control: wrong-picture');
  expect(classifyCaseResult({ passed: false, failures: [...failures, 'wrong-audio'] }, false, 'wrong-picture').status).toBe('fail');
});

it('checks fractional-rate pictures against their own media clock', () => {
  const fps = 30000 / 1001;
  const frames = samples().map(s => ({ ...s, frameCode: picture(Math.floor(s.mediaTimeS * fps)) }));
  expect(assessSeekWindow(frames, 0, 1500, fps)).toEqual([]);
  expect(assessSeekWindow(frames, 0, 1500)).toEqual(['wrong-picture']);
});

it('requires live picture and sound across a frame counter wrap', () => {
  const window = samples().map(s => {
    const seconds = 42 + s.wallMs / 1000;
    return { ...s, wallEpochMs: seconds * 1000 + 900, frameCode: picture(Math.floor(seconds * 24)),
      audioPeakHz: 400 + 160 * seconds };
  });
  expect(assessLiveRecovery(window, 0, 24)).toEqual([]);
  expect(assessLiveRecovery([], 0, 24)).toContain('insufficient-playback');
  expect(assessLiveRecovery(window, -8000, 24)).toContain('behind-live');
  expect(assessLiveRecovery(window.map(s => ({ ...s, frameCode: 36 })), 0, 24)).toContain('picture-clock');
  expect(assessLiveRecovery(window.map(s => ({ ...s, audioRms: 0 })), 0, 24)).toContain('wrong-audio');
});
