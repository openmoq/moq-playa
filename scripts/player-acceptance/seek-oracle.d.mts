import type { PlaybackSample } from './assessment.mjs';

export function readFrameCode(pixels: Uint8ClampedArray): number | null;
export function assessSeekWindow(samples: readonly Pick<PlaybackSample,
  'wallMs' | 'frameCode' | 'audioPeakHz' | 'audioRms' | 'paused' | 'seeking'>[], startMs: number, targetMs: number, fps?: number): string[];
export function assessLiveRecovery(samples: readonly Pick<PlaybackSample,
  'wallMs' | 'wallEpochMs' | 'frameCode' | 'audioPeakHz' | 'audioRms' | 'paused' | 'seeking'>[],
  epochMs: number, fps: number): string[];
