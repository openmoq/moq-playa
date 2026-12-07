/** Bounded display-interval accounting; milliseconds in, lifetime seconds out. */
export class VideoFrameIntervals {
  freezeCount = 0;
  totalFreezesDuration = 0;
  pauseCount = 0;
  totalPausesDuration = 0;
  private previous: number | undefined;
  private readonly intervals = new Float64Array(30);
  private count = 0;
  private cursor = 0;
  private sum = 0;

  breakContinuity(): void {
    this.previous = undefined;
    this.count = this.cursor = this.sum = 0;
    this.intervals.fill(0);
  }

  observe(timeMs: number, frames = 1): void {
    const previous = this.previous;
    this.previous = timeMs;
    if (previous === undefined) return;
    const gap = timeMs - previous;
    if (gap < 0 || frames < 1) { this.breakContinuity(); this.previous = timeMs; return; }
    if (frames > 1) {
      // Only exact adjacent observations enter history or duration totals.
      // A long span counts as a pause only with a long mean interval or before warm-up.
      if (gap > 5000 && (this.count < 5 || gap / frames >= this.threshold())) this.pauseCount++;
      else if (this.count >= 5 && gap / frames >= this.threshold()) this.freezeCount++;
      return;
    }
    if (gap > 5000) {
      this.pauseCount++;
      this.totalPausesDuration += gap / 1000;
      return;
    }
    this.sum += gap - this.intervals[this.cursor]!;
    this.intervals[this.cursor] = gap;
    this.cursor = (this.cursor + 1) % 30;
    this.count = Math.min(30, this.count + 1);
    if (this.count >= 5 && gap >= this.threshold()) {
      this.freezeCount++;
      this.totalFreezesDuration += gap / 1000;
    }
  }

  private threshold(): number {
    const average = this.sum / this.count;
    return Math.max(3 * average, average + 150);
  }
}
