# @moqt/example-node-publisher (example)

A **Node media-origin publisher demo** for MoQT draft-18: FFmpeg packages a normal
MP4 into a prepared per-track CMAF fixture (offline), and this publisher loads it
and publishes an MSF catalog (init segments inline as base64 `initData`) plus the
media tracks into the [`examples/node-relay`](../node-relay/README.md) relay — where
a Node smoke or the browser Playa player can watch.

**Example-only, not a production packager/encoder.** No fixture, cert, or media
bytes are committed — generated fixtures are gitignored (`fixtures/*/`).

## 1. Generate a prepared CMAF fixture

Requires `ffmpeg` + `ffprobe` on PATH. Output: 3 H.264 video renditions + up to 2
AAC audio tracks, CMAF-chunked (`init.mp4` + `chunk-NNN.m4s` per track, each chunk a
complete `moof`+`mdat` = one MoQT object). Non-16:9 sources are letterboxed, never
stretched. Re-running **overwrites** the output directory. See
[`fixtures/README.md`](fixtures/README.md) for the layout/manifest contract.

```bash
# <input.mp4> <outdir> [durationSec=2] [chunkMs=500]
pnpm --filter @moqt/example-node-publisher prepare-fixture input.mp4 fixtures/my-video 10 500

# layout + box-level checks (init=ftyp+moov, chunks contain moof+mdat):
pnpm --filter @moqt/example-node-publisher validate-fixture fixtures/my-video
```

## 2. Publish one-shot

```bash
PORT=4433 pnpm --filter @moqt/example-node-relay relay-server                        # terminal 1
PACE_MS=500 pnpm --filter @moqt/example-node-publisher publish-fixture https://127.0.0.1:4433/moq fixtures/my-video
```

`PACE_MS` paces chunk sends like a live origin (default = the manifest's
`chunkDurationMs`; `PACE_MS=0` sends as fast as possible). The whole fixture is sent
as group 0; the relay caches it for late joiners. One-time prerequisite: generate
the relay's cert (`pnpm --filter @moqt/example-node-relay gen-cert`) — the publisher
pins its hash to connect (`RELAY_CERT` env to override the cert path).

`--pace-media` uses each track's parsed CMAF decode timestamps and final chunk
duration instead of `PACE_MS`. It rejects fixtures without usable single-track,
self-contained timing before publishing. Audio and video may have different
fragment durations; looping tracks are scheduled independently from one monotonic
start time. The browser acceptance harness uses this mode.

Each CMAF object uses its own subgroup stream, followed by FIN, as required by
MSF-00/01 section 6 (and inherited by CMSF-01 section 2). Within a group, subgroup
and object IDs both run from zero upward; only the final stream has END_OF_GROUP.
Catalog versions, payloads, and group/object numbering are unchanged.

## 3. Publish in loop mode (endless live demo)

`--loop` publishes the catalog once, establishes each media track once, then keeps
re-sending the chunks as **new groups** (groupId 0, 1, 2, …; object IDs 0..N-1 within
each group), so a tiny fixture plays indefinitely with a sane timeline.
`--loop-count N` sends exactly N groups (finite smoke/debug).

```bash
pnpm --filter @moqt/example-node-publisher prepare-fixture /path/to/source.mp4 fixtures/test-pattern 4 500
pnpm --filter @moqt/example-node-publisher validate-fixture fixtures/test-pattern
PORT=4433 pnpm --filter @moqt/example-node-relay relay-server                        # terminal 1
pnpm --filter @moqt/example-node-publisher publish-fixture --loop https://127.0.0.1:4433/moq fixtures/test-pattern
```

(`fixtures/test-pattern` is generated locally and gitignored — do not commit it.)

## 3b. Modern CMSF-01 / MSF-01 catalog (init-by-reference) + live delta

By default CMAF publication emits an **MSF-00** catalog (numeric `version: 1`, each
init segment inline as base64 `initData`). `--catalog-format cmsf-01` (alias
`--msf01`) instead emits the modern standards shape Playa now consumes end-to-end:

- string `version: "1"`
- a root `initDataList: [{ id, type: "inline", data }]`
- per-track `initRef` (**no** per-track inline `initData`)
- `packaging: "cmaf"`

```bash
pnpm --filter @moqt/example-node-publisher publish-fixture --loop --catalog-format cmsf-01 \
  https://127.0.0.1:4433/moq fixtures/test-pattern
```

`--emit-delta` (or `--delta-after-ms N`, default 2000) additionally publishes one
**MSF-01 op-array catalog delta** (`deltaUpdate:[{op,tracks}]`) shortly after the
initial catalog — a `clone` of the primary video into an alternate that reuses the
same `initRef`. Playa applies it live (a `catalog_updated` event), exercising the
op-array delta path. It is a catalog-level demo: no media is published for the clone.

```bash
pnpm --filter @moqt/example-node-publisher publish-fixture --loop --catalog-format cmsf-01 --emit-delta \
  https://127.0.0.1:4433/moq fixtures/test-pattern
```

`--packaging locmaf` (alias `--locmaf`) sends every media chunk as a **LOCMAF**
Object (draft-einarsson-moq-locmaf-02) instead of raw CMAF: same groups and object
IDs, a full header on each group's first object, deltas after it, and the catalog
signals `packaging: "locmaf"` with `packagingMetadata: "version=0.4"`. All objects in a
LOCMAF group share subgroup zero and one ordered stream, followed by FIN
(LOCMAF section 3). This differs from CMAF's one-stream-per-object mapping.
LOCMAF defaults to the CMSF-01 catalog with root `initDataList` and per-track
`initRef` required by section 6; an explicit `--catalog-format msf-00` is rejected
before connecting. It needs a real fixture (the synthetic one has no CMAF Header).

```bash
pnpm --filter @moqt/example-node-publisher publish-fixture --loop --catalog-format cmsf-01 --packaging locmaf \
  https://127.0.0.1:4433/moq fixtures/test-pattern
```

Open Playa exactly as in §4 (local relay ⇒ `?v=18`). **No synthetic catalog or
injected init-segment workaround is needed** — Playa loads the real wire catalog and
resolves each track's `initRef` against the root `initDataList`.

### Against a hosted relay (draft-16 moqx)

A public **moqx** relay speaks **draft-16** WebTransport. Playa must be told the
draft explicitly because moqx does not echo an auto-detectable protocol token — open
it with **`?v=16`**:

```text
http://localhost:5173/player/?url=https://test.moqrelay.net:4433/moq-relay&ns=<namespace>&v=16
```

- **Operational note:** without `?v=16` the player negotiates its default draft and
  the session fails against moqx.
- The stream is published by a draft-16-native origin against that relay (e.g. a
  LibMoQ/moqx publisher). This local demo publisher is pinned to the **local**
  node-relay (draft-18 + a pinned self-signed cert), so it is not the origin for the
  hosted flow — that flow demonstrates Playa consuming a real wire catalog +
  `initRef` + live deltas from moqx with no synthetic workaround.
- Optional, non-test diagnostics: `curl http://test.moqrelay.net/api/status` (or
  `/`). **No test or CI lane depends on this public host**, and its availability is
  best-effort.

## 3c. Media timeline and per-chunk groups (live seek)

`--timeline` publishes a media timeline track named `timeline` (MSF section 7), so
Playa can seek back within a live stream. The catalog lists it with
`packaging: "mediatimeline"`, `mimeType: "application/json"` and `depends` on the
video tracks. Each Object of the first video track gets one timeline Object at the
same Location, carrying every entry `[ptsMs, [group, object], wallclockMs]` within the
window of the newest one, so the first Object of any group is independent. `ptsMs`
is the first sample's presentation time, rounded for an MSF-00 catalog and floored
for CMSF-01 (MSF-01 section 7.1.1). The fixture's encoding time is unknown,
so `wallclockMs` is zero.

`--timeline-window-ms N` implies `--timeline` and sets the publisher's snapshot
horizon for late joiners (default 60000 ms). Each snapshot includes entries up
to and including N ms behind the newest PTS. Existing viewers retain entries
they already received, so they may try to seek beyond the relay's cache.

`--group-per-chunk` sends each chunk as its own group (Object 0 with END_OF_GROUP).
Iteration `i`, chunk `k` uses group `(startLoop + i) × chunks + k`. Each chunk
must start with a sync sample. A viewer can then join at the next chunk
instead of waiting for the next fixture loop.

Both modes require `--pace-media` and CMAF packaging. All indexed video tracks
must have identical first-sample presentation times for corresponding chunks
and equal loop spans. The timeline covers video only, so keep just `video-360`
for this seek demo.

**Use a fresh namespace for each run.** Set `manifest.namespace` to a new tuple
such as `["demo","run1"]`, set the relay's `DEMO_NAMESPACE=demo/run1` and use
`ns=demo/run1` in the viewer URL in section 4. Change all three together.
Restarting the relay or setting `--start-loop N` past the last loop with unchanged
chunking is only a local cache workaround. Restarting clears cached duplicates.
Advancing the loop moves media and timeline Group IDs forward, but the catalog
still starts at Group 0. Reusing a Location with different bytes can cause the
relay to retire the track as malformed.

With exactly 1 s between entries, the 60000 ms inclusive span holds 61 entries.
The relay below keeps up to 61 groups per track, each with one Object, within
the 64-Object limit. At 800 kbit/s the video needs about 6.1 MB and 61 JSON
snapshots at 4 KB each need about 244 KB on the separate timeline track.
Each has a 16 MiB byte limit. Variable chunk sizes or timing can shorten
coverage. The relay evicts whole groups when any limit is exceeded.

```bash
pnpm --filter @moqt/example-node-publisher prepare-fixture /path/to/source.mp4 fixtures/live-seek 120 1000
node -e 'const fs = require("fs"), f = "examples/node-publisher/fixtures/live-seek/manifest.json", m = JSON.parse(fs.readFileSync(f));
  m.namespace = ["demo", "run1"]; m.tracks = m.tracks.filter((t) => t.name === "video-360"); fs.writeFileSync(f, JSON.stringify(m, null, 2));'
DEMO_NAMESPACE=demo/run1 RELAY_HISTORY_GROUPS=61 RELAY_HISTORY_OBJECTS=64 RELAY_HISTORY_BYTES=16777216 \
  PORT=4433 pnpm --filter @moqt/example-node-relay relay-server                      # terminal 1
pnpm --filter @moqt/example-node-publisher publish-fixture --loop --pace-media --timeline \
  --timeline-window-ms 60000 --group-per-chunk https://127.0.0.1:4433/moq fixtures/live-seek
```

## 4. Browser Playa playback

```bash
pnpm install && pnpm build                                  # one-time
pnpm --filter @moqt/example-node-relay gen-cert             # copy the printed SHA-256 HEX
# prepare + relay-server + publish-fixture as above (loop mode is ideal here)
pnpm --filter @moqt/examples dev                            # browser examples app
```

Open Chrome to:

```text
http://localhost:5173/player/?url=https://127.0.0.1:4433/moq&hash=<SHA256_HEX_FROM_GEN_CERT>&ns=demo&v=18
```

- **`v=18`, not `draft=18`** — the player reads `?v=` for the explicit MoQT draft.
  Explicit 18 is required because the Node backend doesn't echo `moqt-18`.
- **`ns=demo`** — matches the fixture namespace and the relay's registry
  (`catalog`, `video-1080/720/360`, `audio-en/es`).
- If Vite picks a port other than 5173, use that port.
- Click the center play button; audio needs the gesture (autoplay policy).

What to expect: the relay logs `subscriber joined catalog` plus one video + one
audio SUBSCRIBE; the `<video>` element renders; a quality switch (the player's ABR
can trigger one on its own) makes the relay log `subscription requestId=…
unsubscribed` while the connection stays live. The manual quality **dropdown** stays
hidden with this catalog — it does not yet emit `altGroup`, a known follow-up.

Troubleshooting:

- **Handshake fails immediately:** `hash=` is missing/stale — re-run `gen-cert` and
  reload with the new hex.
- **Connects but no catalog:** check `ns=demo` and that you published the real
  fixture (not synthetic bytes).
- **Catalog parses but MSE rejects media:** re-run `validate-fixture`; if valid,
  inspect Chrome's media error and keep the fixture for a focused debug pass.

## 5. Protocol smoke (synthetic bytes)

`pnpm --filter @moqt/example-node-publisher smoke` spawns a relay child process,
publishes a catalog + 5 **synthetic** tracks (fake bytes, same shapes/IDs as a real
fixture — not decodable by MSE), then verifies the parsed catalog and every chunk's
payload + group/object IDs through the relay. Useful as a fast end-to-end protocol
check with no FFmpeg involved. `probe` prints which `@openmoq/*` capabilities the
publisher uses; `typecheck` runs `tsc --noEmit`.

## Limitations / development notes

- Out of scope: arbitrary/progressive MP4 demux or transmuxing, encryption/DRM,
  DVR/seek, full ABR validation, CI integration.
- Audio mapping: `audio-en`/`audio-es` take the source's first two audio streams;
  with one stream both encode it; with none, audio is skipped (reported).
- The script is named `prepare-fixture` (not `prepare` — that's an npm lifecycle
  hook that would auto-run on install).
- The small Node WebTransport adapter/cert helpers are deliberately duplicated from
  node-relay rather than coupling two private examples; the only cross-example
  touchpoint is reading the relay's generated cert to pin its hash.
