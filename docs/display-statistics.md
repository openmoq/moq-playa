# Display interruptions

The diagnostic report's `video-playout` entry optionally includes four
player-lifetime counters. Their names and units follow WebRTC:

| Member | Unit | Meaning |
| --- | --- | --- |
| `freezeCount` | count | Completed display intervals meeting the freeze rule |
| `totalFreezesDuration` | s | Whole duration of those exact intervals |
| `pauseCount` | count | Completed intervals exceeding five seconds |
| `totalPausesDuration` | s | Whole duration of those exact pause intervals |

An interval is a freeze when it is at least
`max(3 × average, average + 150 ms)`. The average is the linear mean of the
last 30 observed adjacent display intervals, including the current interval
and frozen intervals. Detection begins with the fifth interval, counting the
current one. Pauses are excluded from the average and are not also freezes.
Counters update when the next frame is displayed, not during an ongoing gap.

`pauseCount` means more than five seconds without a displayed frame. It does
**not** count the viewer pressing pause. This follows the WebRTC specification's
display rule; Chrome triggers its pause classification after five seconds
without packets. The two measurements can therefore differ.
Time frozen is `totalFreezesDuration + totalPausesDuration`.

The canvas renderer measures once per tick that draws at least one frame,
using `performance.now()`, independently of the audio-aligned scheduling
clock. Multiple draws in one tick are one display observation. The media
source uses `requestVideoFrameCallback` and its `presentationTime`, while
playing and visible. Unsupported browsers leave these members unmeasured.

A media-element callback can cover multiple presented frames. Only exact
adjacent observations enter the average and duration totals. When a coalesced
span exceeds five seconds and its span divided by the presented-frame count
meets the freeze threshold (or warm-up is incomplete), one pause is counted
with nothing added to `totalPausesDuration`. Otherwise, when the span divided
by its presented-frame count meets the warmed-up freeze threshold, one freeze
is counted with nothing
added to `totalFreezesDuration`. Intermediate timestamps are never invented;
no estimated duration is added. Duration totals can therefore be incomplete
for coalesced callbacks. A falling presented-frame count re-anchors history.

Viewer pause and seek, page visibility changes, and destruction break display
history and restart warm-up. The optional `breakVideoContinuity()` method on
renderer and media-source contracts explicitly signals viewer interruptions.
Implementers that omit it and the counters offer no display measurement.
A shared flush, live catch-up, late-audio slip, quality switch, decoder recovery,
or the media source's own recovery pause, play or seek does not break history
within the same output. A quality switch that adopts a new renderer for a
frame-quality change is not judged across that replacement.

Counters survive flushes and media loads. The player retains totals across
replaced outputs; a gap spanning two renderer or media-source instances is
not judged. Unmeasured members are absent rather than reported as zero, and
`video-playout` appears whenever any of its members is measured.

These counters complement the player's `stallCount` and `totalStallDurationMs`:
stalls are waiting episodes detected by the player's own thresholds and events.
`totalStallDurationMs` sums only stalls that have ended; `currentStallDurationMs`
reads how long a counted stall still in progress has lasted, and is 0 otherwise.
Short freezes can occur without a stall. The duration units also differ.
Some browsers suspend callbacks for off-screen elements, which cannot always
be distinguished from starvation. Other browsers' `presentationTime` behavior
has not been verified; modeled tests do not establish browser equivalence.
