// Sample the centres of paired cells on the 64x36 probe. Reject blank,
// transitional or missing pictures instead of interpreting them as frame 0.
export function readFrameCode(pixels) {
  let frame = 0;
  for (let bit = 0; bit < 10; bit++) {
    const x = 6 * bit + 3;
    const contrast = pixels[4 * (12 * 64 + x)] - pixels[4 * (17 * 64 + x)];
    if (!(Math.abs(contrast) >= 150)) return null;
    if (contrast > 0) frame += 2 ** bit;
  }
  return frame;
}

// Independently compare both decoded clocks with the requested time and
// elapsed wall time. The FFT spans ~90 ms and AAC adds one packet of delay.
export function assessSeekWindow(samples, startMs, targetMs, fps = 24) {
  const failures = new Set();
  const pictures = new Set();
  let previous = startMs;
  for (const s of samples) {
    const elapsed = s.wallMs - startMs;
    if (!(s.wallMs > previous && s.wallMs - previous <= 350) || s.paused || s.seeking) failures.add('seek-interrupted');
    previous = s.wallMs;
    if (!Number.isInteger(s.frameCode) || s.frameCode < 0 || s.frameCode >= Math.ceil(30 * fps)) failures.add('unreadable-picture');
    else {
      pictures.add(s.frameCode);
      if (Math.abs(s.frameCode * 1000 / fps - targetMs - elapsed) > 300) failures.add('wrong-picture');
    }
    const audioMs = (s.audioPeakHz - 400) * 1000 / 160;
    if (!(s.audioRms > 0.015 && Math.abs(audioMs - targetMs - elapsed) <= 350)) failures.add('wrong-audio');
  }
  if (samples.length < 8 || previous - startMs < 1100 || pictures.size < 8) failures.add('insufficient-playback');
  return [...failures];
}

// The picture counter wraps every 1024 frames. Pick the turn nearest the
// publisher clock. The swept tone is absolute and disambiguates old pictures.
export function assessLiveRecovery(samples, epochMs, fps) {
  const failures = new Set(), frames = new Set();
  let first, previous;
  for (const s of samples) {
    const live = s.wallEpochMs - epochMs;
    if (s.paused || s.seeking || (previous && s.wallMs - previous.wallMs > 350)) failures.add('interrupted');
    previous = s;
    if (!Number.isInteger(s.frameCode)) { failures.add('unreadable-picture'); continue; }
    const frame = s.frameCode + 1024 * Math.round((live * fps / 1000 - s.frameCode) / 1024);
    const picture = frame * 1000 / fps;
    const sound = (s.audioPeakHz - 400) * 1000 / 160;
    frames.add(frame);
    first ??= { picture, wall: s.wallMs };
    if (!(live - picture >= -550 && live - picture < 2500)) failures.add('behind-live');
    if (Math.abs(picture - first.picture - (s.wallMs - first.wall)) > 300) failures.add('picture-clock');
    if (!(s.audioRms > 0.015 && Math.abs(sound - picture) <= 350)) failures.add('wrong-audio');
  }
  if (frames.size < 8 || previous.wallMs - first.wall < 1100) failures.add('insufficient-playback');
  return [...failures];
}
