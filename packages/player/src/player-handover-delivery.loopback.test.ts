/** Real transport and player pipelines with modeled decoder/source outputs. */
import { describe, expect, it, vi } from 'vitest';
import { MessageParam, type Fetch, type Parameters } from '@openmoq/transport';
import { encodeLocHeaders, locWireProfileForDraft } from '@openmoq/loc';
import { inspectChunk } from '../../locmaf/test-support/inspect.js';
import { LocmafEncoder, LocmafGroupState, parseLocmafTrackContext, serializeLocmafObject } from '@openmoq/locmaf';
import { buildChunk, SYNC_FLAGS } from '../../locmaf/test-support/cmaf.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { audioSelectionFixture, refs } from '../test-support/audio-selection.js';

for (const path of ['cmaf', 'loc', 'locmaf-mse', 'locmaf-frame'] as const) {
  describe(`handover playback watermark: ${path}`, () => {
    it('backfills an old transform still pending after initial playback', async () => {
      const f = await audioSelectionFixture(18, { path });
      const next = f.peers[1]!;
      const fetches: Array<{ id: bigint; message: Fetch }> = [];
      next.server.onFetch = (id, message) => { fetches.push({ id, message }); };
      const count = () => path === 'cmaf' || path === 'locmaf-mse'
        ? f.sourceAppends.filter(item => item.media === 'audio').length : f.decodedAudio.length;
      const initial = count();
      expect(initial).toBeGreaterThan(0);
      const release = f.holdTransform(201n);
      const packet = (object: bigint) => {
        const pts = 10_000_000n + object * 20_000n;
        if (path === 'loc') return { payload: Uint8Array.of(0x48, 21, Number(object)),
          extensions: encodeLocHeaders({ captureTimestamp: pts }, { wireProfile: locWireProfileForDraft(18) }) };
        const context = parseLocmafTrackContext(f.headers.english);
        const bytes = buildChunk({ trackId: context.trackId, bmdt: pts * BigInt(context.timescale) / 1_000_000n,
          samples: [{ duration: context.timescale / 50, size: 4, flags: SYNC_FLAGS }],
          mdat: Uint8Array.of(21, Number(object), 3, 4) });
        return { payload: path === 'cmaf' ? bytes : serializeLocmafObject({ kind: 'rawBoxes', boxes: bytes }) };
      };
      try {
        await f.sendAudio('english', 70n, 1n, 10_020_000n);
        expect(count()).toBe(initial);
        const migrating = f.player.migrate(next.client);
        void migrating.catch(() => {});
        await flush(256);
        await next.accept(refs.catalog, 500n);
        await next.send(refs.catalog, f.catalog, 1n);
        await next.accept(refs.video, 300n);
        await next.server.acceptSubscribe(next.request(refs.english).id, 301n, {
          parameters: new Map([[MessageParam.LARGEST_OBJECT, [{ group: 70n, object: 1n }]]]) as Parameters,
        });
        await migrating;
        release(); await flush(256);
        expect(fetches).toHaveLength(1);
        expect(fetches[0]!.message.fetch).toMatchObject({ fetchType: 3, joiningStart: 70n });
        await next.server.acceptFetch(fetches[0]!.id, { endLocation: { group: 70n, object: 2n } });
        const history = await next.server.openFetchStream(fetches[0]!.id);
        await next.server.sendFetchObject(history, { groupId: 70n, subgroupId: 0n, objectId: 1n,
          publisherPriority: 128, ...packet(1n) });
        await next.server.closeFetchStream(history); await flush(256);
        const live = packet(2n);
        const stream = await next.server.openSubgroup(301n, 70n, 0n, { publisherPriority: 128, hasExtensions: 'extensions' in live });
        await next.server.sendObject(stream, 2n, live.payload, live.extensions);
        await next.server.closeSubgroup(stream); await flush(256); f.tick(2);
        expect(f.mediaObjects.filter(item => item.name === refs.english.name).map(item => item.object)).toEqual([0n, 1n, 2n]);
        expect(count()).toBe(initial + 2);
        expect(f.errors).toEqual([]);
      } finally { release(); await f.destroy(); }
    });
  });
}

type AudioFixture = Awaited<ReturnType<typeof audioSelectionFixture>>;

function audioPacket(init: Uint8Array, version: '0.3' | '0.4', withStep = false) {
  const context = parseLocmafTrackContext(init);
  const chunk = buildChunk({ trackId: context.trackId, bmdt: 480960, sequenceNumber: 77,
    samples: [{ duration: 960, size: 4, flags: SYNC_FLAGS }], mdat: Uint8Array.of(21, 1, 3, 4) });
  const bytes = serializeLocmafObject(new LocmafEncoder({ version }).encode(chunk, new LocmafGroupState(), context, true, 0n));
  if (!withStep) return bytes;
  const end = 2 + bytes[1]!;
  return Uint8Array.of(2, end, ...bytes.subarray(2, end), 20, 2, ...bytes.subarray(end));
}

async function replaceAudio(f: AudioFixture, version: '0.3' | '0.4', init?: Uint8Array, decline = false) {
  const next = f.peers[1]!;
  const catalog = JSON.parse(new TextDecoder().decode(f.catalog));
  catalog.tracks[1].packagingMetadata = `version=${version}`;
  const migrating = f.player.migrate(next.client);
  void migrating.catch(() => {});
  await flush(256);
  await next.accept(refs.catalog, 500n);
  await next.send(refs.catalog, new TextEncoder().encode(JSON.stringify(catalog)), 1n);
  await next.accept(refs.video, 300n);
  if (decline) await next.reject(refs.english);
  else await next.accept(refs.english, 301n);
  if (init) {
    const ref = { ...refs.english, name: 'init-en' };
    await next.accept(ref, 302n);
    await next.send(ref, init, 1n);
  }
  await migrating;
}

describe.each(['locmaf-mse', 'locmaf-frame'] as const)('%s LOCMAF handover', path => {
  const count = (f: AudioFixture) => path === 'locmaf-mse'
    ? f.sourceAppends.filter(item => item.media === 'audio').length : f.decodedAudio.length;

  it.each(['0.3', '0.4'] as const)('applies the incoming %s placement rule on the same header', async version => {
    const f = await audioSelectionFixture(18, { path, locmafVersion: version === '0.3' ? '0.4' : '0.3' });
    try {
      expect(count(f)).toBe(1);
      await replaceAudio(f, version);
      await f.peers[1]!.send(refs.english, audioPacket(f.headers.english, version, true), 71n);
      f.tick(2);
      expect(f.player.stats.locmafObjectsRejected).toBe(version === '0.3' ? 0 : 1);
      expect(count(f)).toBe(version === '0.3' ? 2 : 1);
    } finally { await f.destroy(); }
  });

  it.each([false, true])('preserves the dependent delta on an unchanged or declined route, declined=%s', async declined => {
    const f = await audioSelectionFixture(18, { path, locmafVersion: '0.3' });
    try {
      if (declined) await expect(replaceAudio(f, '0.4', undefined, true)).rejects.toThrow();
      else await replaceAudio(f, '0.3');
      const peer = declined ? f.wire : f.peers[1]!;
      await peer.send(refs.english, Uint8Array.of(3, 0, 21, 1, 3, 4), 70n, 1n);
      f.tick(2);
      expect(f.player.stats.locmafObjectsRejected).toBe(0);
      expect(count(f)).toBe(2);
    } finally { await f.destroy(); }
  });

  it('discards held and overlapping old deliveries after a version change', async () => {
    const f = await audioSelectionFixture(18, { path, locmafVersion: '0.3' });
    const release = f.holdTransform(201n);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const close = vi.spyOn(f.wire.client, 'close').mockImplementationOnce(() => gate);
    try {
      const packet = audioPacket(f.headers.english, '0.3', true);
      await f.wire.send(refs.english, packet, 71n);
      const migration = replaceAudio(f, '0.4');
      await flush(2048);
      expect(close).toHaveBeenCalledOnce();
      release(); await flush(256);
      await f.wire.send(refs.english, packet, 72n);
      finish(); await migration;
      f.tick(2);
      expect(f.player.stats.locmafObjectsRejected).toBe(0);
      expect(count(f)).toBe(1);
    } finally { release(); finish(); close.mockRestore(); await f.destroy(); }
  });
});

it.each([false, true])('appends sequence 77 with the incoming initialization, changed init=%s', async changed => {
  const f = await audioSelectionFixture(18, { path: 'locmaf-mse', locmafVersion: changed ? '0.4' : '0.3', separateInit: changed });
  try {
    const header = changed ? f.headers.french : f.headers.english;
    await replaceAudio(f, '0.4', changed ? header : undefined);
    await f.peers[1]!.send(refs.english, audioPacket(header, '0.4'), 71n);
    f.tick(2);
    expect(f.sourceAppends).toHaveLength(2);
    expect(inspectChunk(f.sourceAppends[1]!.bytes)).toMatchObject({ mfhdSequence: 77, tfhd: { trackId: changed ? 41 : 21 } });
  } finally { await f.destroy(); }
});

it('drops the frame reference when the same init track delivers a different header', async () => {
  const f = await audioSelectionFixture(18, { path: 'locmaf-frame', locmafVersion: '0.3', separateInit: true });
  try {
    await replaceAudio(f, '0.3', f.headers.french);
    const next = f.peers[1]!;
    await next.send(refs.english, Uint8Array.of(3, 0, 21, 1, 3, 4), 70n, 1n);
    expect(f.player.stats.locmafObjectsRejected).toBe(1);
    await next.send(refs.english, audioPacket(f.headers.french, '0.3'), 71n);
    f.tick(2);
    expect(f.decodedAudio.map(frame => frame.timestamp)).toEqual([10_000_000, 10_020_000]);
  } finally { await f.destroy(); }
});
