import { setTimeout as delay } from 'node:timers/promises';
import { connectClient } from '../../examples/node-publisher/src/client.js';
import { loadFixtureFromDisk, type LoadedTrack } from '../../examples/node-publisher/src/fixture.js';
import { buildFixtureCatalog, establishTrack, publishObjects } from '../../examples/node-publisher/src/publisher.js';
import { analyzeCmafTimeline } from '../../examples/node-publisher/src/cmaf-loop-rebase.js';
import { prepareLocTrack, locFrameProperties } from '../../examples/node-publisher/src/loc-fixture.js';
import { publicationState } from '../../examples/shared/publication-state.js';

// One non-repeating pass. Audio and video have different group boundaries,
// so each needs its own index, including the actual AAC fragment starts.
const [url, directory] = process.argv.slice(2);
if (!url || !directory) throw new Error('Expected relay URL and seek fixture directory');
const fixture = loadFixtureFromDisk(directory);
const ns = fixture.manifest.namespace;
const loc = fixture.tracks.some(track => track.meta.codec === 'opus');
const catalog = JSON.parse(new TextDecoder().decode(buildFixtureCatalog(fixture, 'cmsf-01')));
if (loc) delete catalog.initDataList;
const indexName = (role: string) => role === 'video' ? 'timeline' : 'audio-timeline';
for (const track of [...catalog.tracks]) {
  if (loc) {
    track.packaging = 'loc';
    delete track.initRef;
  }
  catalog.tracks.push({ name: indexName(track.role), packaging: 'mediatimeline',
    isLive: true, mimeType: 'application/json', depends: [track.name] });
}

function groups(track: LoadedTrack) {
  if (loc) {
    const source = prepareLocTrack(track);
    return source.groups.map(group => group.frames.map(frame => ({
      ms: Number(frame.offsetTicks) * 1000 / source.timescale, payload: frame.payload,
      properties: locFrameProperties(source, frame, 0, 4, 'media', 0n),
    })));
  }
  const timing = analyzeCmafTimeline(track.initData, track.chunks);
  if (!timing?.syncStarts) throw new Error('Seek fixture requires independent chunks');
  return track.chunks.map((payload, i) => [{
    ms: Number(timing.firstPts[i]!) * 1000 / timing.timescale, payload, properties: undefined,
  }]);
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const client = await connectClient(url, 'seek publisher');
const { conn } = client;
async function send(alias: bigint, group: number, object: number, endOfGroup: boolean,
  payload: Uint8Array, properties?: Uint8Array) {
  const stream = await conn.openSubgroup(alias, BigInt(group), BigInt(object), {
    firstObject: true, endOfGroup, hasExtensions: !!properties,
  });
  publicationState(conn).sent(alias, BigInt(group), BigInt(object));
  await conn.sendObject(stream, BigInt(object), payload, properties);
  await conn.closeSubgroup(stream);
}

try {
  const sources = fixture.tracks.map((track, i) => ({
    name: track.meta.name, timeline: indexName(track.meta.role), alias: BigInt(11 + 2 * i), media: groups(track),
  }));
  await publishObjects(conn, ns, 'catalog', 10n, [encode(catalog)], 0);
  for (const { name, timeline, alias } of sources) {
    await establishTrack(conn, ns, name, alias);
    await establishTrack(conn, ns, timeline, alias + 1n);
  }
  const start = performance.now();
  console.log(`seek: ${sources.length} tracks established; epoch_ms=${Date.now()}`);
  await Promise.all(sources.map(async ({ alias, media }) => {
    const entries: [number, [number, number], number][] = [];
    let snapshot = 0;
    for (const [group, frames] of media.entries()) {
      for (const [object, frame] of frames.entries()) {
        const remaining = start + frame.ms - performance.now();
        if (remaining > 0) await delay(remaining);
        await send(alias, group, object, object === frames.length - 1, frame.payload, frame.properties);
        if (object === 0) {
          entries.push([Math.floor(frame.ms), [group, 0], 0]);
          // Batch the 50 Opus groups per second into five full snapshots.
          if (!loc || frames.length > 1 || group % 10 === 0) {
            await send(alias + 1n, snapshot++, 0, true, encode(entries));
          }
        }
      }
    }
  }));
} finally { await client.close(); }
