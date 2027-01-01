/**
 * Decode strategy detection — WebCodecs vs MSE.
 *
 * WebCodecs preferred (lower latency, GPU memory control, LOC direct path).
 * MSE fallback (broader browser support, required for CMAF packaging).
 *
 * @module
 */

/** Decode strategy. */
export type DecoderStrategy = 'webcodecs' | 'mse';

/**
 * Detect the best available decode strategy for the current browser.
 *
 * Prefer a complete WebCodecs pair. On iPhone the only available
 * MSE implementation may be ManagedMediaSource.
 */
export function detectStrategy(): DecoderStrategy {
  if (
    typeof globalThis.VideoDecoder === 'function' &&
    typeof globalThis.AudioDecoder === 'function'
  ) {
    return 'webcodecs';
  }
  const { ManagedMediaSource } = globalThis as { ManagedMediaSource?: typeof MediaSource };
  if (typeof globalThis.MediaSource === 'function' || typeof ManagedMediaSource === 'function') {
    return 'mse';
  }
  // Default to WebCodecs — will fail gracefully at decode time.
  return 'webcodecs';
}
