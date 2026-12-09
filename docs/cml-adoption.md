# SVTA Common Media Library adoption: ISO BMFF parsing

This note records how Playa replaced hand-rolled ISO BMFF parsing with
`@svta/cml-iso-bmff` from the SVTA Common Media Library: what was replaced,
the line and size delta, what stayed local and why, the behaviour changes, and
the issues worth raising upstream.

`@svta/cml-iso-bmff` and its peer `@svta/cml-utils` are regular dependencies
of `@openmoq/browser` and `@openmoq/locmaf`. The tsup configs mark every
dependency `noExternal`, so CML is bundled into `dist/browser` in those two
packages and in `@openmoq/player` and `@openmoq/playa`. Each package's
`prepack` hook copies the root `NOTICE`, and its `files` list includes it
in the tarball alongside the workspace license that pnpm supplies. Both
release paths use `pnpm pack`. The same hook ships `NOTICE` in `@openmoq/msf`
for fast-json-patch (MIT), also bundled by player and playa.

Versions adopted: `cml-iso-bmff` 2.1.0 and `cml-utils` 1.8.0, both from the
npm registry.

---

## `@svta/cml-iso-bmff` — box parsing

Written against version 2.0.0, which replaces the `IsoBoxReadView` class of
version 1 with a plain read cursor and field functions. Version 2.1.0 adds the
`truncated` read option, which the two validators use (see below).

**Replaced in `packages/browser/src/mp4-box.ts`.** Box structure and field
parsing go through CML's read cursor. `seekIsoBox`, `seekIsoBoxes` and
`iterateChildBoxes` locate boxes, and `readTfhd`, `readTfdt`, `readTrun`,
`readTrunTotals`, `readTrex` and `readMdhd` read their fields: trex defaults,
mdhd timescale, tfdt lookup for read and in-place patch, segment time ranges,
tfhd defaults, trun sample iteration, the rewriter's traf/tfhd/trun locator,
and the first-sample presentation time. Init-segment filtering by handler and
track_ID (`filterInitSegment`, mvex/trex filtering) locates its boxes with the
cursor and reads three fields at fixed offsets (see below).
The hand-written `boundedBoxes` walker is gone. Every nested box is found
with CML's cursor, and only the tolerant top-level framing walk stays local
(see below). A cursor bounded to one box has the box's byte range (`start`, `end`),
which the filter, the tfdt patch and the rewriter need; CML's
`iterateChildBoxes` yields one bounded cursor per child. Each function reads only
the boxes it needs, so an unrelated malformed box cannot fail an otherwise
valid lookup. Each parse is wrapped, and a `RangeError` from CML gives null,
so malformed input never throws. Any other error is rethrown, so a defect in
CML or in Playa does not read as malformed input. The cursor is created with the `readInt64AsBigInt`
option, so `tfdt.baseMediaDecodeTime` is an exact `bigint` from CML's own
`readTfdt` (unit test case 9 and corpus vector `bmff/frag-tfdt-v1-large`,
9007199254740993, need the exact value).

**The exact-layout validator.** `readFirstSamplePresentationTime` rejects
more than ISO/IEC 14496-12 requires: more than one moof or traf, unknown
versions and flags, a box whose size differs from the size its version and
flags imply, child boxes that do not end exactly at their parent, and the
`size == 0` and `size == 1` header forms. CML checks containment through its
`truncated` option; cardinality is checked locally. The function applies the remaining rules as checks on
what CML returns:
- *Exact containment.* The cursor is created with `truncated: 'throw'`, so
  `iterateChildBoxes` throws a `RangeError` before a box that overruns its
  parent, a size below the header size, or 1 to 7 bytes after the last
  child. With version 2.0.0 the walk stopped there with no error, and the
  function compared the end of the last child with the end of the parent.
- *Header form.* The first four bytes of a box equal its size only for the
  32-bit form. They are 0 for `size == 0` and 1 for largesize.
- *Exact box size.* `readTfhd` and `readTfdt` leave the cursor after the last
  field they read, so `pos === end` holds only for a box of exactly the size
  its version and flags imply.
- *Versions and flags.* The function compares the `version` and `flags` that
  the readers return with the values it accepts.

The trun is read with CML's field functions (`readUint8`, `readUint24`,
`readUint32`) on the bounded cursor. Only sample zero is needed, and `readTrun`
creates one object per sample. The function still bounds the whole declared
sample table. `mp4-source-timing.test.ts` is unchanged, and
`mp4-source-timing-layout.test.ts` adds the header forms.

**Replaced in `packages/locmaf`.** `track-context.ts` reads the mdhd, hdlr,
trex, frma, schm and tenc fields of the CMAF Header with CML readers through a
small `readFields` adapter. LOCMAF's own walker still finds every box and
charges the read budget for it. The budget is also charged before the copy of
the tenc key ID and of the constant IV, because CML returns views of the
Header. The adapter converts a CML `RangeError` into the
LOCMAF error of the right section (6, or 13 for the protection boxes) at the
box offset.

**The segment time ranges.** `readSegmentTimeRanges` gives null when it
cannot score a fragment. The MSE adapter appends that fragment anyway,
without replay or ordering analysis: null is fail-open for playback.
It reads the trafs, the tfhd, the tfdt and the truns with `truncated:
'throw'`. A truncated box in the moof or in a traf is then `malformed-moof`,
as a child with a size below 8 was in upstream's walk. With version 2.0.0
the walk stopped at such a box with no error, and the function scored only
the truns before it. The diagnostic detail is the message of the
`RangeError`, so it names the cause (a truncated box, a short tfdt, an
unsupported tfdt version). Duplicate tfhd and tfdt boxes use the last
one, and a short tfhd keeps the default fields that fit, as before.

**Lines at adoption.** mp4-box.ts 1423 → 1416 lines against upstream main; track-context.ts 198 → 232.

**Per-fragment cost.** Four functions run on every fragment:
`readSegmentTimeRanges`, `peekSegmentMetadata`, `readBaseMediaDecodeTime` and
`patchBaseMediaDecodeTime`. They are written to read only what they need. The
tfdt lookup seeks straight to the first tfdt (`seekIsoBox` with the path
`traf`, `tfdt` moves on to a later traf when a traf has none) and reads no
other box. `readSegmentTimeRanges` reads each trun's count and summed per-sample
durations with CML's `readTrunTotals`, which creates no object per sample.
If its number total exceeds the safe integer range, Playa sums the validated
duration fields again as `bigint`, preserving exact totals. A
micro-benchmark on Node 24 (1-sample and 30-sample fragments) puts all four
at or below the cost of the hand-written code they replaced.

`readFirstSamplePresentationTime` also runs on every fragment, and it is
slower than upstream's hand-written function: about 0.8 µs per call against
0.55 µs on Node 24, for fragments of 1 to 600 samples. The difference does not
grow with the number of samples. It is the cost of `iterateChildBoxes`, which
creates one cursor per box.

**Bundle size.** Against upstream main, `dist/browser/index.js` of
`@openmoq/browser` grows from 365.4 kB to 371.3 kB (87.8 kB to 90.2 kB
gzipped). The CML writers are 1.8 kB of that growth.
`@openmoq/locmaf` grows from 97.9 kB to 104.1 kB (23.5 kB to
25.2 kB gzipped).

**Stayed local, and why.**
- *The rules of `readFirstSamplePresentationTime`*: cardinality, the known
  flag masks, the accepted versions, a nonzero track_ID, and the layout of a
  trun sample record. They are Playa policy on top of CML's cursor (see
  above).
- *Top-level segment framing* in `readSegmentTimeRanges`,
  `peekSegmentMetadata` and `locateMoofMdat`. `readSegmentTimeRanges` clamps
  an overrunning top-level moof to the buffer (corpus vector
  `bmff/box-overrun` pins it), while CML stops before any box that overruns
  its container.
- *Three fields of the init segment filter*: hdlr.handler_type,
  tkhd.track_ID and trex.track_ID are read at their fixed offsets through the
  cursor. CML's `readHdlr`, `readTkhd` and `readTrex` need the whole box, and
  a short box in a trak must not stop the filter: with the readers, one short
  tkhd or hdlr sent the muxed moov to MSE.
- *A tfdt version check*: CML's `readTfdt` reads every version other than 1
  as a 32-bit value; Playa rejects versions other than 0 and 1.
- *A new trun guard* that caps `sample_count` at 100 000 for the sample iterator
  and the rewriter. CML's `readTrun` now rejects a count whose sample records
  do not fit the box, and it allocates nothing for a trun with no per-sample
  fields (it returns `sampleCount` only). Playa still resolves one sample
  object per declared sample, so the new cap limits that allocation, and the
  guard adds empty records for the count-only form. The cap runs after
  `readTrun`; it does not bound CML's allocation for explicit sample records
  and can reject otherwise valid large runs. `readSegmentTimeRanges` reads
  the truns with `readTrunTotals`, which creates no per-sample objects, so
  it has no cap, as upstream had none.
- *Sample resolution policy*: the resolution itself goes through CML's
  `resolveTrunSamples` (per-sample value, tfhd default, trex default). Playa
  keeps three rules on top, because CML follows the spec literally and tests
  pin Playa's behaviour. A trex default of 0 is not a duration source for the
  overlap check (a trex always carries the field, and encoders that use tfhd
  or trun leave it 0), so such a trun is unscored. An unresolved field is 0.
  `first_sample_flags` wins for sample 0 even next to per-sample flags, a
  combination the spec forbids. Each sample also carries its mdat offset.
- *The in-place tfdt patch*: one `DataView` write at the position the read
  cursor gives. CML has no in-place operation, and this write needs none.
- *The policy of the sample-dropping rewriter* (`rewriteFragmentDropSamples`):
  which samples to drop, the extension of the last kept duration, and the
  `data_offset` rebase. The boxes themselves are written by CML (see below).
- *HEVC NAL helpers*: codec layer, not ISO BMFF.
- *LOCMAF's box walker* (`iso-box.ts`) and its section-numbered error
  reporting (`cmaf-chunk.ts`, `chunk-samples.ts`, `emsg.ts`): the unit tests
  and the corpus pin section and byte offset on malformation. CML ends a walk
  before a truncated or undersized box with no error, and the position it
  leaves does not tell the two cases apart. Its `readEmsg` returns an empty
  box for an unknown version where LOCMAF reports an error.
- *LOCMAF's canonical chunk writer* (`buildCanonicalChunk` in
  `reconstruct.ts`): it writes the moof, the CENC boxes and the mdat with
  `ByteWriter` and box sizes computed up front. A trial wrote the same bytes
  with CML's write cursor and field functions (`beginIsoFullBox`,
  `writeUint32`, `endIsoBox`), so that CML computes the sizes. The trial has
  28 fewer lines of code. It adds 1950 bytes to the minified LOCMAF bundle
  (677 after gzip), because `ByteWriter` stays for the LOCMAF wire format. It
  is 5 to 25 percent slower for an object of one sample and within 10 percent
  for a chunk of 30 samples. It returns a view of a larger buffer unless the
  sizes are computed anyway. A second trial with box objects and CML's box
  writers was larger and slower, and CML has no writer for saiz, saio or senc.
  The function also charges the read budget with the exact output size before
  it allocates, so it needs the computed sizes in any case. The trials ran on
  the function before the read budget was added.
- *tkhd track_ID* in `track-context.ts`: CML's `readTkhd` needs the whole
  92-byte or 104-byte box; LOCMAF needs one leading field, and two synthetic fixtures
  in the repo (and plausibly minimal real headers) stop 4 bytes short.
- *`codecDescriptionFromInit`* (`frame.ts`): CML's `readAudioSampleEntry`
  does not handle the QuickTime v1/v2 sound description extensions (44/64
  fixed bytes).

**Behaviour.** The documented contracts hold (the mp4-box tests, the BMFF
corpus, the fuzz and regression suites pass unchanged). On valid input, `filterInitSegment` reads the track_ID of a version 1 tkhd at
byte 28 of the box, where upstream read byte 32, so a muxed init with a
version 1 tkhd now keeps the right trex. In `readSegmentTimeRanges`, 1 to 7
bytes after the last child of a moof or a traf are now `malformed-moof`.
Upstream ignored them. CML also reads `size == 1` (largesize), a valid
ISO BMFF form where Playa's walker stopped. Reading nested `size == 0`
as extending to the parent end is a leniency: ISO/IEC 14496-12 section 4.2
allows size 0 only for the last box in a file. A nested tfdt or trun too
short for its fields produces `malformed-moof` and null; short tfhd defaults
retain the tolerant read. `readMdhdTimescale` still rejects versions other
than 0/1 through an explicit check. `readFirstSamplePresentationTime`
returns null for a fragment that has a `uuid` box below 24 bytes, because
CML counts the 16 bytes of `usertype` as header and treats a shorter `uuid`
box as truncated. Upstream's walker skipped such a box. A differential fuzz of
400 000 mutated fragments against upstream's function found no other
difference. In `track-context.ts`, a frma or
schm too short for CML's reader is now a section 13 error. Before, a frma
under 4 content bytes or a schm under 8 was ignored, and a schm of 8 to 11
content bytes (no `scheme_version`) was accepted. An hdlr under 20 content
bytes and an mdhd under 24 (version 0) or 36 (version 1) content bytes are
also section 6 errors now, because CML's `readHdlr` and `readMdhd` read every
field. Upstream needed 12 bytes for the hdlr and 16 or 24 for the mdhd.
`@openmoq/locmaf` now has two runtime dependencies, `@svta/cml-iso-bmff` and
`@svta/cml-utils` (its index.ts note was updated).

**Rebuilds go through CML's writers.** `filterInitSegment` and
`rewriteFragmentDropSamples` do not splice bytes by hand. Each builds a
container object whose edited child is a box object (the trun, through
`writeTrun`) and whose other children are raw boxes (`{ type, bytes }`), which
`writeChildBoxes` copies unchanged. CML computes every box size. The rewriter
writes into one cursor of the exact output size (`createIsoBoxWriteCursor`
with `capacity`) and returns the cursor's buffer. `writeIsoBoxes` grows its
buffer from 1024 bytes and returns a copy, and with both the rewrite of a
523 KB fragment took 3.4 times as long. The final copy is most of that cost.
The output is identical to a hand-written splice for well-formed input, and
the rewrite of a 55 KB fragment takes 17.5 µs where the splice took 26 µs.
Bytes of the moof or the traf that are not a complete box are copied too, as
before.

The rewriter keeps the rules of the hand-written rewriter where CML differs.
A null after `shouldDrop` leaves the RASL samples in the fragment, so each
rule below keeps a fragment that upstream rewrote from failing, or keeps a
fragment that upstream did not rewrite from being rewritten:
- A box of the moof or the traf with a size field below 8 gives null before
  `shouldDrop`, as upstream's walk did. CML reads `size == 0` and largesize,
  and a largesize traf then failed the size check after `shouldDrop`.
- The rebased `data_offset` and the extended duration of the last kept
  sample are written modulo 2^32. CML's writer throws for a value outside the
  field.
- The tfhd defaults that fit the box are used. CML's `readTfhd` throws for a
  tfhd that stops inside a default. `parseTfhdDefaults` has the same rule.
- The tfdt is not read. Upstream's rewriter did not read it.

A differential test compared the two rewriters on 120,000 generated
fragments. A third of them have random byte mutations, and in a third each
box can have a `size == 0` or largesize header. The two rewriters return the same bytes and
call `shouldDrop` for the same samples, with three exceptions:
- A box between the moof and the mdat is kept. Upstream dropped it, and
  `data_offset` then pointed at the wrong bytes.
- Mdat bytes after the last declared sample are kept. Upstream replaced
  them with zeros.
- A trun that overruns its traf, or a traf that overruns its moof, gives
  null before `shouldDrop`. Upstream read the trun past the end of its traf,
  or threw.

Upstream's rewriter also threw for some mutated fragments where this
rewriter returns null, and it ran out of memory on a trun with no
per-sample fields and a `sample_count` in the billions. This rewriter caps
the count at 100,000.

The test is not in the repository, because it needs upstream's
`mp4-box.ts`.

**What version 2 resolved.** Version 1 lacked these, and each was a reason to
keep code local: a `bigint` option for 64-bit fields (`int64:
readInt64AsBigInt`); `readTenc` with `defaultIsProtected`, the version-1
pattern fields and `defaultConstantIv`; `frma.dataFormat` and
`schm.schemeType` as fourcc strings; a box walk that treats 1..7 trailing
bytes and a declared size of 2..7 as truncation instead of throwing or moving
backwards; reader results that need no cast.

**Resolved upstream during this adoption** (common-media-library pull
requests 767 to 772, merged into `feat/iso-bmff-v2`): `iterateChildBoxes`
and `seekIsoBoxes` replaced the local child-box helpers; `readTrun` checks `sample_count`
against the box before it allocates; `resolveTrunSamples` resolves tfhd and
trex defaults and accepts the bare default fields, so mp4-box.ts passes its
`TfhdDefaults` and `TrexDefaults` straight through; `readTrunTotals` replaced
the local reader that summed a trun's durations. Version 2.1.0 added the
`truncated` read option (common-media-library pull request 782), which
replaced the end-position checks of `readFirstSamplePresentationTime` and
gave `readSegmentTimeRanges` its `malformed-moof` report back.

**Upstream candidates.**
- `readTfdt` reads an unknown version as version 0, and `readEmsg` returns an
  empty box for one. An error for an unknown version would let callers drop
  their own version checks. A strict mode for exact sizes and unknown flags
  was explored and not proposed: hls.js, dash.js and Shaka Player have no
  validator of this kind, and the checks above need no new export. CML
  documents them in its guide ("Checking the exact layout of a box") and
  tests the cursor position after `readTfhd`, `readTfdt`, `readTrun` and
  `readTrunTotals`. That change is on a branch of `common-media-library` and
  is not merged yet.
- `readAudioSampleEntry`: honour the QuickTime v1/v2 extension sizes before
  reading child boxes.
- `readTkhd` (and the other header readers) cannot read only the leading
  fields of a box that is cut short.

---

## Third-party dependencies and the repository tooling

`@openmoq/msf` already had a third-party runtime dependency, fast-json-patch.
One piece of tooling nevertheless left third-party imports external.
`scripts/player-acceptance/group-tail-cli.mjs` links the package sources in an archived tree that has no `node_modules`, and it
left every import outside `@openmoq/` external. With `@svta/cml-iso-bmff`
imported by `@openmoq/browser` and `@openmoq/locmaf`, the helper modules it
loads could not resolve that import. The checker now links a third-party
import from the copy installed beside the script when a workspace package declares it as a dependency. Any
other import stays external.

## Verification

The gate mirrors the `ci` job of `.github/workflows/ci.yml` on Node 24:
`pnpm install --frozen-lockfile`, `pnpm -r build`,
`pnpm test --project standard`, the `native-correctness` project,
`tsc --noEmit` for each package in the CI list (and `locmaf`, which CI
omits), `pnpm typecheck:tests`, `pnpm smoke:exports`, the conformance runner
typecheck, `pnpm test:corpus`, the examples build, the node-relay typecheck,
`git diff --check`, and a clean tree after the build.
