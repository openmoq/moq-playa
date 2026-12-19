// @ts-check
/** @param {import('./mse-program-switch-observer.mjs').MseProgramSegment} segment */
export function placement(segment) {
  if (segment.rawPtsTicks === null || segment.rebasedPtsTicks === null || segment.endTicks === null
      || !Number.isSafeInteger(segment.timescale) || /** @type {number} */ (segment.timescale) <= 0
      || !Number.isFinite(segment.offset)) return null;
  try {
    const scale = BigInt(/** @type {number} */ (segment.timescale));
    const raw = BigInt(segment.rawPtsTicks), rebased = BigInt(segment.rebasedPtsTicks), end = BigInt(segment.endTicks);
    if (raw < 0n || rebased < 0n || end <= rebased) return null;
    return { raw, rebased, scale, startS: Number(rebased) / Number(scale) + /** @type {number} */ (segment.offset),
      endS: Number(end) / Number(scale) + /** @type {number} */ (segment.offset) };
  } catch { return null; }
}

/** @param {import('./mse-program-switch-observer.mjs').MseProgramSegment} segment
 * @param {import('./assessment.mjs').PlaybackSample} sample */
export function coversFrame(segment, sample) {
  if (segment.mediaType !== 'video' || segment.state !== 'appended' || segment.completedAtMs === null
      || typeof sample.nativeFrameAtMs !== 'number' || !(segment.completedAtMs <= sample.nativeFrameAtMs)) return false;
  const range = placement(segment);
  return range !== null && range.startS - 1e-6 <= sample.presentedMediaTimeS && sample.presentedMediaTimeS < range.endS + 1e-6;
}

/** @param {import('./assessment.mjs').PlaybackSample | undefined} sample
 * @param {readonly import('./mse-program-switch-observer.mjs').MseProgramSegment[]} segments
 * @param {import('./mse-program-switch-observer.mjs').MseProgramReadiness} request */
export function mseProgramReady(sample, segments, { requestedAtMs, frames, hz, target, width, height }) {
  return sample !== undefined && sample.outputKind === 'video' && sample.presentedFrames >= frames + 8
    && typeof sample.nativeFrameAtMs === 'number' && sample.nativeFrameAtMs > requestedAtMs && sample.wallMs > requestedAtMs && sample.pictureChange > 1
    && sample.nativeFrameWidth === width && sample.nativeFrameHeight === height && sample.audioRms > 0.015
    && Math.abs(sample.audioPeakHz - hz) <= 35
    // Old buffered frames can also satisfy every freshness, dimension and tone check.
    && (target === null || segments.some(segment => segment.sourceKey === target && coversFrame(segment, sample)));
}
