/** Cross-check the public observation against the independent native draw sensor. */
export function assessVideoPresentation(samples) {
  const failures = new Set();
  if (!samples.length) failures.add('no-samples');
  const draws = samples.filter(sample => sample.outputKind !== 'video');
  const audioBacked = draws.length > 0 && draws.every(sample => Number.isFinite(sample.nativeDrawAudioTimeUs));
  let minOffsetUs = Infinity, maxOffsetUs = -Infinity;
  let domainChecked = false;
  for (const sample of samples) {
    const observation = sample.videoPresentation;
    if (sample.outputKind === 'video') {
      if (observation !== null) failures.add('unexpected-mse-observation');
      continue;
    }
    if (!observation) {
      failures.add('missing-canvas-observation');
      continue;
    }
    if (!Number.isFinite(sample.nativeDrawTimestampUs) || !Number.isInteger(sample.nativeDrawTimestampUs)) {
      failures.add('missing-native-draw-timestamp');
      continue;
    }
    const expected = Number.isSafeInteger(sample.nativeDrawTimestampUs)
      ? BigInt(sample.nativeDrawTimestampUs).toString() : null;
    if (observation.frameTimestampUs !== expected) failures.add('draw-timestamp-mismatch');
    if (observation.timestampDomain !== 'unknown') failures.add('inferred-timestamp-origin');
    if (!Number.isFinite(observation.renderedAtUs)) failures.add('invalid-render-clock');
    if (!Number.isFinite(sample.nativeDrawTimeMs)) failures.add('missing-native-draw-clock');
    else if (!Number.isFinite(observation.renderedAtUs)) continue;
    else if (audioBacked) {
      const offsetUs = observation.renderedAtUs - sample.nativeDrawAudioTimeUs;
      minOffsetUs = Math.min(minOffsetUs, offsetUs);
      maxOffsetUs = Math.max(maxOffsetUs, offsetUs);
      // Allow 20 ms for adjacent reads and a monotonic hold of one audio
      // buffer. A stale 24 fps frame exceeds this spread; a 60 fps frame
      // (16.7 ms) passes, as it does under the performance-clock fallback.
      // The first draw checks the clock domain: within 250 ms of
      // performance.now(), far below epoch or media-origin differences.
      // Checked once, so accumulated audio slips have no later limit.
      if (!domainChecked) {
        domainChecked = true;
        if (Math.abs(observation.renderedAtUs / 1000 - sample.nativeDrawTimeMs) > 250) failures.add('draw-clock-mismatch');
      }
      if (maxOffsetUs - minOffsetUs > 20_000) {
        failures.add('draw-clock-mismatch');
      }
    } else if (Math.abs(observation.renderedAtUs / 1000 - sample.nativeDrawTimeMs) > 20) {
      failures.add('draw-clock-mismatch');
    }
  }
  return [...failures].sort();
}
