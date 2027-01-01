// Real SDK loopback through the public Player; media output is not exercised.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { varint } from '@openmoq/transport';
import { parseMsfCatalog } from '@openmoq/msf';
import type { MoqtPlayer } from '@openmoq/player';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { Player, type EventtimelineEvent } from './index.js';

beforeEach(() => {
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('VideoDecoder', class { state = 'configured'; decodeQueueSize = 0; addEventListener() {} removeEventListener() {} configure() {} decode() {} reset() {} close() {} async flush() {} });
});
afterEach(() => vi.unstubAllGlobals());

const drafts = [14, 16, 18, 22, 23] as const;

async function fixture(draft: (typeof drafts)[number], eventType: string, trackNamespace?: string) {
  const { a, b } = createLoopback();
  const client = new MoqtConnection(draft), server = new MoqtConnection(draft, { role: 'server' });
  const requests: { id: bigint; name: string }[] = [];
  server.onSubscribe = (id, _ns, name) => { requests.push({ id, name: new TextDecoder().decode(name) }); };
  const catalog = parseMsfCatalog(JSON.stringify({ version: 'draft-02', tracks: [
    { name: 'v', packaging: 'loc', isLive: true, role: 'video', codec: 'avc1.42c028', bitrate: 1, framerate: 30 },
    { name: 'scores', packaging: 'eventtimeline', isLive: true, eventType, mimeType: 'application/json', depends: ['v'],
      ...(trackNamespace === undefined ? {} : { namespace: trackNamespace }) },
  ] }), ['live']);
  let serving: Promise<void> | undefined;
  const player = new Player(null, { url: 'https://relay.example/moq', namespace: 'live', draftVersion: draft, audioActivation: 'gesture',
    canvas: { getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement, video: { volume: 1, muted: false } as HTMLVideoElement,
    moqtPlayerConfig: { logLevel: 'none', catalog, autoQuality: false,
      createConnection: () => client, createTransport: async () => { serving = server.connect(b, draft < 18 ? { maxRequestId: varint(100n) } : {}); return a; } } });
  const events: EventtimelineEvent[] = [];
  player.on('eventtimeline', event => events.push(event));
  await player.load(); await flush(128);
  await server.acceptSubscribe(requests.find(r => r.name === 'scores')!.id, 78n); await flush(128);
  const send = async (group: bigint, object: bigint, records: unknown) => {
    const stream = await server.openSubgroup(78n, group, 0n, { publisherPriority: 128 });
    await server.sendObject(stream, object, new TextEncoder().encode(JSON.stringify(records)));
    await server.closeSubgroup(stream); await flush(128);
  };
  return { player, events, send, close: async () => { await player.destroy(); await server.close(); await serving; } };
}

it.each(drafts)('draft %i: reports each object with its location, late ones too', async draft => {
  const h = await fixture(draft, 'com.example.score');
  try {
    await h.send(5n, 0n, [{ M: 5_000, data: { home: 2 } }]);
    await h.send(4n, 0n, [{ M: 4_000, data: { home: 1 } }]);
    await h.send(5n, 1n, [{ M: 5_500, data: { home: 3 } }]);
    const base = { trackName: 'scores', namespace: ['live'], eventType: 'com.example.score' };
    expect(h.events).toEqual([
      { ...base, groupId: 5n, objectId: 0n, records: [{ index: { m: 5_000 }, data: { home: 2 } }] },
      { ...base, groupId: 4n, objectId: 0n, records: [{ index: { m: 4_000 }, data: { home: 1 } }] },
      { ...base, groupId: 5n, objectId: 1n, records: [{ index: { m: 5_500 }, data: { home: 3 } }] },
    ]);
  } finally { await h.close(); }
});

it('reports the namespace the track declares', async () => {
  const h = await fixture(18, 'com.example.score', 'other');
  try {
    await h.send(1n, 0n, [{ M: 0, data: 1 }]);
    expect(h.events[0]?.namespace).toEqual(['other']);
  } finally { await h.close(); }
});

it('does not report a SAP timeline', async () => {
  const h = await fixture(18, 'org.ietf.moq.cmsf.sap');
  try {
    await h.send(1n, 0n, [{ L: [3, 0], data: [1, 25] }]);
    expect(h.events).toEqual([]);
  } finally { await h.close(); }
});

it('reports nothing after destroy', async () => {
  const h = await fixture(18, 'com.example.score');
  await h.close();
  await h.send(1n, 0n, [{ M: 0, data: 1 }]).catch(() => {});
  expect(h.events).toEqual([]);
});

it('reaches every listener when one throws, on the Player or the engine', async () => {
  const h = await fixture(18, 'com.example.score'), reported = vi.fn(), after = vi.fn();
  vi.stubGlobal('reportError', reported);
  const engine = (h.player as unknown as { engine: MoqtPlayer }).engine;
  engine.on('event_timeline', () => { throw new Error('engine listener'); });
  h.player.on('eventtimeline', () => { throw new Error('player listener'); });
  h.player.on('eventtimeline', after);
  try {
    await h.send(1n, 0n, [{ M: 0, data: 1 }]); await h.send(1n, 1n, [{ M: 1, data: 2 }]);
    expect(h.events).toHaveLength(2); expect(after).toHaveBeenCalledTimes(2);
    expect(reported).toHaveBeenCalledTimes(2);
  } finally { await h.close(); }
});
