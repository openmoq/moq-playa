import type { SourceTimestamp } from '@openmoq/loc';
import type { MediaTimelineEntry } from '@openmoq/msf';
import type { CmafAssemblerLike, CmafSourceReceipt, MediaSourceLike } from './interfaces.js';
import { locIndexedPositionMs } from './loc-seek-input.js';

interface FramePoint {
  readonly timestampUs: bigint;
  readonly indexed: boolean;
  readonly group: bigint;
  readonly object: bigint;
  readonly source: SourceTimestamp;
  readonly owner: object;
  readonly track: string;
}

/** Reporting metadata only. Neither scheduling nor recovery consumes this state. */
export class LivePosition {
  private readonly anchors: FramePoint[] = [];
  private readonly placements: Array<{ source: MediaSourceLike; token: object; start: number; shift: number }> = [];
  private last: number | null = null;
  private mappedAnchor: FramePoint | null = null;

  resetElement(): void { this.placements.length = 0; }

  get position(): number | null { return this.last; }

  frame(owner: object, track: string, group: bigint, object: bigint, timestampUs: bigint, source: SourceTimestamp, indexed: boolean): void {
    this.anchors.push({ owner, track, group, object, timestampUs, source, indexed });
    if (this.anchors.length > 512) this.anchors.shift();
  }

  presented(timestampUs: bigint | null, entries: readonly MediaTimelineEntry[], rounding: 'floor' | 'nearest'): number | null {
    if (timestampUs === null) return this.last;
    let point: FramePoint | undefined;
    for (const candidate of this.anchors) {
      if (candidate.timestampUs !== timestampUs) continue;
      // Equal timestamps from different inputs do not identify one presented frame.
      if (point && (candidate.owner !== point.owner || candidate.track !== point.track
          || candidate.group !== point.group || candidate.object !== point.object)) return this.last;
      point = candidate;
    }
    if (!point) return this.last;
    let anchor: FramePoint | undefined, entry: MediaTimelineEntry | undefined;
    for (const candidate of entries) {
      if (BigInt(candidate.location[0]) !== point.group || BigInt(candidate.location[1]) > point.object) continue;
      const matches = (item: FramePoint) => item.indexed && item.owner === point!.owner && item.track === point!.track
        && item.group === point!.group && item.object === BigInt(candidate.location[1]) && item.timestampUs <= timestampUs;
      const retained = this.mappedAnchor && matches(this.mappedAnchor) ? this.mappedAnchor : this.anchors.find(matches);
      if (retained && (!anchor || retained.timestampUs > anchor.timestampUs
          || retained.timestampUs === anchor.timestampUs && retained.object > anchor.object)) { anchor = retained; entry = candidate; }
    }
    if (!entry || !anchor) return this.last;
    this.mappedAnchor = anchor;
    return this.retain(locIndexedPositionMs({ sourceAnchor: anchor.source, mediaPts: entry.mediaPts,
      timestampRounding: rounding }, point.source));
  }

  appended(assembler: CmafAssemblerLike, source: MediaSourceLike, receipt: CmafSourceReceipt | void): void {
    if (receipt?.state !== 'emitted') return;
    let placement: ReturnType<NonNullable<CmafAssemblerLike['capturePresentationPlacement']>>;
    try { placement = assembler.capturePresentationPlacement?.('video') ?? null; } catch { return; }
    const shift = placement?.toRebasedTimeUs(0n);
    if (!placement || !shift || shift.denominator <= 0n || receipt.sourceDecodeTime?.placementToken !== placement.token) return;
    // Ordinary output has zero native offset. Invert the actual retained
    // affine map, which includes per-track fallback and restart output offsets.
    const offset = milliseconds(shift.numerator, shift.denominator), sourceStart = milliseconds(receipt.sourcePresentationTimeUs, 1n);
    if (offset === null || sourceStart === null) return;
    const start = sourceStart + offset;
    const prior = this.placements.find(item => item.source === source && item.token === placement.token);
    if (prior) { prior.start = Math.min(prior.start, start); return; }
    if (this.placements.at(-1)?.source !== source) this.placements.length = 0;
    this.placements.push({ source, token: placement.token, start, shift: offset });
    if (this.placements.length > 64) this.placements.shift();
  }

  element(source: MediaSourceLike): number | null {
    const element = source.mediaElement as { readonly currentTime?: number } | null;
    let time: number | undefined;
    try { time = element?.currentTime; } catch { return this.last; }
    if (typeof time !== 'number' || !Number.isFinite(time)) return this.last;
    // A replacement may already be appended while older media is playing.
    let placement: (typeof this.placements)[number] | undefined, earliest: typeof placement;
    for (const item of this.placements) {
      if (item.source === source && (!earliest || item.start < earliest.start)) earliest = item;
      if (item.source === source && item.start <= time * 1000 + 0.001
          && (!placement || item.start >= placement.start)) placement = item;
    }
    placement ??= earliest;
    return placement ? this.retain(time * 1000 - placement.shift) : this.last;
  }

  private retain(value: number | null): number | null {
    if (value !== null && Number.isFinite(value) && value >= 0) this.last = value;
    return this.last;
  }
}

/** Divide before conversion so large tick-scale products cannot overflow Number. */
function milliseconds(numerator: bigint, denominator: bigint): number | null {
  const divisor = denominator * 1000n, whole = numerator / divisor;
  if (whole > BigInt(Number.MAX_SAFE_INTEGER) || whole < -BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(whole) + Number(((numerator % divisor) << 53n) / divisor) / 2 ** 53;
}
