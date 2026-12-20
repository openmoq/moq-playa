/**
 * CLI: publish a fixture into an ALREADY-RUNNING relay (start one with
 * `pnpm --filter @moqt/example-node-relay relay-server`).
 *
 *   pnpm --filter @moqt/example-node-publisher publish-fixture [--loop | --loop-count N] [url] [fixtureDir]
 *
 * With no fixtureDir the SYNTHETIC fixture is published (protocol smoke bytes, not
 * playable). With a fixtureDir (produced by `prepare-fixture` + checked by
 * `validate-fixture`), the REAL fixture is loaded from disk — same publish flow.
 *
 * Loop mode: `--loop` repeats the media chunks indefinitely as new groups
 * (groupId 0, 1, 2, …) on the SAME established tracks — a tiny fixture becomes an
 * endless live demo. `--loop-count N` sends exactly N groups (finite smoke/debug).
 * Default (no flag) is the one-shot behavior.
 *
 * Packaging: `--packaging locmaf` (alias `--locmaf`) sends every media chunk as a
 * LOCMAF Object and signals `packaging: "locmaf"` in the catalog; `cmaf` is the
 * default.
 *
 * Default url https://127.0.0.1:4433/moq. PACE_MS env (default = the manifest's
 * chunkDurationMs) paces chunk sends like a live origin; PACE_MS=0 sends as fast
 * as possible. --pace-media instead uses each track's parsed CMAF timestamps.
 */
import { withPublicationStats } from './publication-stats.js';
import { createConnectionStatsSource } from '@openmoq/webtransport/stats';
import { resolve } from 'node:path';
import { connectClient } from './client.js';
import { fixtureTiming, publishFixture, type CatalogFormat, type MediaPackaging } from './publisher.js';
import { loadSyntheticFixture } from './synthetic-fixture.js';
import { loadFixtureFromDisk, validateFixtureLayout, validateFixtureBoxes } from './fixture.js';

// Flags first, then [url] [fixtureDir] in either order:
// anything starting with https:// is the url, anything else is a fixture dir.
//   --loop | --loop-count N   repeat media as new groups (endless / N groups)
//   --start-loop N            begin at loop iteration N (default 0), so the media
//                             timeline starts at N x loopSpan instead of zero;
//                             pacing still starts immediately
//   --pace-media             pace each track from its actual CMAF decode timeline
//   --catalog-format <fmt>    msf-00 (CMAF default) | cmsf-01 (LOCMAF default, root
//                             initDataList, per-track initRef)
//   --msf01                   alias for --catalog-format cmsf-01
//   --emit-delta              publish an op-array catalog delta after the catalog
//   --delta-after-ms N        emit-delta with an explicit delay (default 2000ms)
//   --packaging <p>           cmaf (default) | locmaf (LOCMAF Objects, catalog packaging "locmaf")
//   --locmaf                  alias for --packaging locmaf
//   --timeline                publish a media timeline track over the first video track
//                             (needs --pace-media and cmaf)
//   --timeline-window-ms N    timeline with an explicit window (default 60000ms)
//   --group-per-chunk         send each chunk as its own group (needs --pace-media and cmaf)
//   --stats                   print session/publication reports each second and at exit
const rawArgs = process.argv.slice(2);
let loops = 1;
let statsEnabled = false;
let startLoop = 0;
let catalogFormat: CatalogFormat | undefined;
let deltaAfterMs: number | undefined;
let packaging: MediaPackaging = 'cmaf';
let paceByMediaTime = false;
let timelineWindowMs: number | undefined;
let groupPerChunk = false;
const positionals: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i]!;
  if (a === '--loop') loops = Infinity;
  else if (a === '--stats') statsEnabled = true;
  else if (a === '--pace-media') paceByMediaTime = true;
  else if (a === '--loop-count') {
    const n = Number(rawArgs[++i]);
    if (!Number.isInteger(n) || n < 1) { console.error('--loop-count requires a positive integer'); process.exit(2); }
    loops = n;
  } else if (a === '--start-loop') {
    const n = Number(rawArgs[++i]);
    if (!Number.isSafeInteger(n) || n < 0) { console.error('--start-loop requires a nonnegative safe integer'); process.exit(2); }
    startLoop = n;
  } else if (a === '--catalog-format') {
    const fmt = rawArgs[++i];
    if (fmt !== 'msf-00' && fmt !== 'cmsf-01') { console.error('--catalog-format must be msf-00 or cmsf-01'); process.exit(2); }
    catalogFormat = fmt;
  } else if (a === '--msf01' || a === '--cmsf01') {
    catalogFormat = 'cmsf-01';
  } else if (a === '--emit-delta') {
    deltaAfterMs = deltaAfterMs ?? 2000;
  } else if (a === '--delta-after-ms') {
    const n = Number(rawArgs[++i]);
    if (!Number.isInteger(n) || n < 0) { console.error('--delta-after-ms requires a non-negative integer'); process.exit(2); }
    deltaAfterMs = n;
  } else if (a === '--packaging') {
    const p = rawArgs[++i];
    if (p !== 'cmaf' && p !== 'locmaf') { console.error('--packaging must be cmaf or locmaf'); process.exit(2); }
    packaging = p;
  } else if (a === '--locmaf') {
    packaging = 'locmaf';
  } else if (a === '--timeline') {
    timelineWindowMs = timelineWindowMs ?? 60_000;
  } else if (a === '--timeline-window-ms') {
    const n = Number(rawArgs[++i]);
    if (!Number.isSafeInteger(n) || n < 1) { console.error('--timeline-window-ms requires a positive integer'); process.exit(2); }
    timelineWindowMs = n;
  } else if (a === '--group-per-chunk') {
    groupPerChunk = true;
  } else positionals.push(a);
}
const url = positionals.find((a) => a.startsWith('https://')) ?? process.env.URL ?? 'https://127.0.0.1:4433/moq';
const fixtureDir = positionals.find((a) => !a.startsWith('https://'));
catalogFormat ??= packaging === 'locmaf' ? 'cmsf-01' : 'msf-00';
if (packaging === 'locmaf' && catalogFormat !== 'cmsf-01') {
  console.error('LOCMAF publication requires a CMSF-01 catalog with initDataList/initRef');
  process.exit(2);
}
if ((timelineWindowMs !== undefined || groupPerChunk) && (!paceByMediaTime || packaging !== 'cmaf')) {
  console.error('--timeline and --group-per-chunk require --pace-media and cmaf packaging');
  process.exit(2);
}

let fixture;
if (fixtureDir) {
  const dir = resolve(fixtureDir);
  const issues = [...validateFixtureLayout(dir), ...validateFixtureBoxes(dir)];
  if (issues.length > 0) {
    console.error(`[publish] fixture ${dir} is invalid (${issues.length} issue(s)) — run validate-fixture for details`);
    process.exit(1);
  }
  fixture = loadFixtureFromDisk(dir);
  if (timelineWindowMs !== undefined || groupPerChunk) {
    try { fixtureTiming(fixture, timelineWindowMs !== undefined, catalogFormat, startLoop, loops, groupPerChunk); }
    catch (err) { console.error((err as Error).message); process.exit(2); }
  }
  console.log(`[publish] loaded REAL fixture from ${dir} (${fixture.tracks.length} tracks)`);
} else {
  fixture = loadSyntheticFixture();
  console.log('[publish] using SYNTHETIC fixture (not browser-playable; pass a fixture dir for real media)');
}

const paceMs = process.env.PACE_MS !== undefined ? Number(process.env.PACE_MS) : fixture.manifest.chunkDurationMs;
console.log(`[publish] connecting to ${url} (${paceByMediaTime ? 'pace=media-timestamps' : `paceMs=${paceMs}`}, loops=${loops === Infinity ? '∞' : loops}${startLoop > 0 ? `, startLoop=${startLoop}` : ''}, catalog=${catalogFormat}, packaging=${packaging}${deltaAfterMs !== undefined ? `, delta@${deltaAfterMs}ms` : ''}${timelineWindowMs !== undefined ? `, timeline=${timelineWindowMs}ms` : ''}${groupPerChunk ? ', group-per-chunk' : ''})`);
connectClient(url, 'publisher')
  .then(async (h) => {
    const stats = statsEnabled ? createConnectionStatsSource(h.conn) : undefined;
    await withPublicationStats(stats, async () => {
      await publishFixture(h.conn, fixture, {
        paceMs, paceByMediaTime, loops, startLoop, catalogFormat, packaging, groupPerChunk,
        ...(deltaAfterMs !== undefined ? { deltaAfterMs } : {}),
        ...(timelineWindowMs !== undefined ? { timelineWindowMs } : {}),
      });
      await h.close();
    });
    process.exit(0);
  })
  .catch((err) => { console.error('[publish] failed:', (err as Error).message); process.exit(1); });
