import type { PlaybackSample } from './assessment.mjs';
import type { MseProgramReadiness, MseProgramSegment } from './mse-program-switch-observer.mjs';

export function placement(segment: MseProgramSegment): {
  raw: bigint; rebased: bigint; scale: bigint; startS: number; endS: number;
} | null;
export function coversFrame(segment: MseProgramSegment, sample: PlaybackSample): boolean;
export function mseProgramReady(sample: PlaybackSample | undefined, segments: readonly MseProgramSegment[],
  request: MseProgramReadiness): boolean;
