import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageParam, createControlCodec, decodeSubscriptionFilter, decodeFillParameters, encodeFetchHeader, encodeFetchObject, varint, FetchFlags, FetchSubgroupMode } from '@openmoq/transport';
import { fixture } from '../test-support/player-timeline-lifecycle.fixture.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';

const payload = new TextEncoder().encode(JSON.stringify([[1000, [3, 0], 0], [3000, [4, 0], 0]]));
afterEach(() => vi.restoreAllMocks());

async function prefix(f: Awaited<ReturnType<typeof fixture>>, draft: number) {
  const timeline = f.requests.find(request => request.name === 'timeline')!;
  if (draft === 22) return f.server.openFillStream(timeline.id);
  expect(f.joins).toHaveLength(1);
  const join = f.joins[0]!;
  expect(join.message.fetch).toEqual({ fetchType: 2, joiningRequestId: timeline.id, joiningStart: 0n });
  expect(join.message.parameters?.get(MessageParam.GROUP_ORDER)).toEqual([1n]);
  const range = f.server.resolveJoiningFetch(join.id);
  await f.server.acceptFetch(join.id, { endOfTrack: 0, endLocation: range.endLocation });
  if (draft >= 18) return f.server.openFetchStream(join.id);
  // Real legacy control endpoints; literal DATA follows the existing legacy seek fixture.
  const writer = (await f.peerTransport.createUnidirectionalStream()).getWriter();
  await writer.write(encodeFetchHeader({ requestId: join.id }));
  return { writer, draft };

}
async function send(f: Awaited<ReturnType<typeof fixture>>, stream: Awaited<ReturnType<typeof prefix>>) {
  if (typeof stream !== 'bigint') {
    const packet = stream.draft === 14
      ? new Uint8Array([0, 0, 0, 128, 0, payload.length, ...payload])
      : encodeFetchObject({ flags: varint(FetchFlags.GROUP_ID | FetchFlags.OBJECT_ID | FetchFlags.PRIORITY | FetchSubgroupMode.EXPLICIT),
        groupId: 0n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, isDatagram: false, payload });
    await stream.writer.write(packet); await stream.writer.close(); stream.writer.releaseLock(); await flush(128); return;
  }
  await f.server.sendFetchObject(stream, { groupId: 0n, subgroupId: 0n, objectId: 0n, publisherPriority: 128, payload });
  await f.server.closeFetchStream(stream); await flush(128);
}

describe('media timeline current-group history over real loopback', () => {
  it.each([14, 16, 18, 22] as const)('A1–A4: draft %s loads a previously published timeline', async draft => {
    const f = await fixture(draft, false, true, { skipInitialTimeline: true, holdTimelineOk: true });
    const loaded = vi.fn(); f.player.on('timeline_loaded', loaded);
    try {
      expect(f.player.seekable).toBe(false);
      expect(f.wire.mock.calls.filter(([message]) => message.type === 'FETCH')).toHaveLength(draft === 14 || draft === 22 ? 0 : 1);
      const timeline = f.requests.find(request => request.name === 'timeline')!;
      const subscribe = f.wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === timeline.id)!;
      expect(decodeSubscriptionFilter(subscribe.parameters!.get(0x21n)![0] as Uint8Array, draft)).toEqual({ type: 'LargestObject' });
      if (draft === 22) expect(decodeFillParameters(subscribe.parameters!.get(0x23n)![0] as Uint8Array)).toMatchObject({ filter: { type: 'RelativeStart', groups: 1n } });
      await f.server.acceptSubscribe(timeline.id, 300n, { parameters: new Map([[0x09n, [draft < 18 ? new Uint8Array([0, 0]) : { group: 0n, object: 0n }]]]) }); await flush(128);
      const stream = await prefix(f, draft); await send(f, stream);
      expect(loaded).toHaveBeenCalledOnce(); expect(f.player.seekable).toBe(true);
      expect(f.player.duration).toBe(3000); expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });

  it.each([18, 22] as const)('A8: draft %s merges the head after a live increment', async draft => {
    const f = await fixture(draft, false, true, { skipInitialTimeline: true });
    try {
      await f.sendTimeline(); expect(f.player.duration).toBe(5000);
      await send(f, await prefix(f, draft));
      expect(f.player.duration).toBe(5000);
      const seeking = f.player.seek(2000); void seeking.catch(() => {}); await flush(128);
      expect(f.fetches).toContainEqual({ name: 'video', group: 3n, object: 0n });
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  });
});

it('A6: INVALID_RANGE leaves live timeline delivery available', async () => {
  const f = await fixture(18, false, true, { skipInitialTimeline: true, emptyTimeline: true });
  const loaded = vi.fn(); f.player.on('timeline_loaded', loaded);
  try {
    expect(f.joins).toHaveLength(1);
    await f.server.rejectFetch(f.joins[0]!.id, 0x11n, 'empty current group'); await flush(128);
    expect(f.player.seekable).toBe(false); expect(f.errors).toEqual([]);
    await f.sendTimeline(); expect(loaded).toHaveBeenCalledOnce();
    expect(f.player.seekable).toBe(true); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it('A7: a reset fill leaves live timeline delivery available', async () => {
  const f = await fixture(22, false, true, { skipInitialTimeline: true });
  const loaded = vi.fn(); f.player.on('timeline_loaded', loaded);
  try {
    await prefix(f, 22); await flush(128);
    f.peerTransport.uniOut.at(-1)!.reset(0x9); await flush(128);
    expect(f.player.seekable).toBe(false); expect(f.errors).toEqual([]);
    await f.sendTimeline(); expect(loaded).toHaveBeenCalledOnce();
    expect(f.player.seekable).toBe(true); expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([18, 22] as const)('A9: draft %s parks data that beats registration and delivers once', async draft => {
  // Controlled registration race; requests, data and public notifications use real endpoints.
  const { MoqtPlayer } = await import('./player.js');
  type Register = (id: bigint, info: { mediaType: string }, connection: unknown) => void;
  const prototype = MoqtPlayer.prototype as unknown as { registerMediaFetch: Register };
  const original = prototype.registerMediaFetch;
  let release: (() => void) | undefined;
  const spy = vi.spyOn(prototype, 'registerMediaFetch').mockImplementation(function (this: MoqtPlayer, ...args: Parameters<Register>) {
    if (args[1].mediaType === 'mediatimeline') release = () => original.apply(this, args);
    else original.apply(this, args);
  });
  const f = await fixture(draft, false, true, { skipInitialTimeline: true }); spy.mockRestore();
  const loaded = vi.fn(); f.player.on('timeline_loaded', loaded);
  try {
    await send(f, await prefix(f, draft));
    expect(loaded).not.toHaveBeenCalled(); expect(f.player.seekable).toBe(false);
    expect(release).toBeTypeOf('function'); release!(); await flush(128);
    expect(loaded).toHaveBeenCalledOnce(); expect(f.player.duration).toBe(3000);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([[18, 'destroy'], [22, 'destroy'], [18, 'unsubscribe'], [22, 'unsubscribe'], [18, 'catalog replacement'], [22, 'catalog replacement']] as const)('A10: draft %s drops a held prefix after %s', async (draft, action) => {
  const f = await fixture(draft, false, true, { skipInitialTimeline: true, ...(action === 'catalog replacement' ? { catalogVersion: 'draft-02' as const } : {}) });
  const loaded = vi.fn(), updated = vi.fn(); f.player.on('timeline_loaded', loaded); f.player.on('timeline_updated', updated);
  try {
    const stream = await prefix(f, draft), pipe = f.peerTransport.uniOut.at(-1)!;
    pipe.faults.hold = true;
    await send(f, stream); expect(loaded).not.toHaveBeenCalled();
    if (action === 'destroy') await f.player.destroy();
    else if (action === 'catalog replacement') {
      await f.replaceCatalog();
      expect(f.requests.filter(request => request.name === 'video')).toHaveLength(2);
    }
    else {
      const id = f.requests.find(request => request.name === 'timeline')!.id;
      // Same owner retirement used by subscription cancellation and catalog replacement.
      (f.player as unknown as { retireMediaSubscription(id: bigint, conn: unknown): void }).retireMediaSubscription(id, f.client);
      await f.client.unsubscribe(id);
    }
    expect(f.errors).toEqual([]);
    pipe.releaseHeld(); await flush(128);
    expect(loaded).not.toHaveBeenCalled(); expect(updated).not.toHaveBeenCalled();
    // The map is inspected only for resource reclamation, not delivery correctness.
    expect((f.player as unknown as { activeFetches: Map<bigint, unknown> }).activeFetches.size).toBe(0);
  } finally { await f.destroy(); }
});

it.each(['retired', 'replaced', 'repeated'] as const)('A5: draft 14 join is owned and once only (%s)', async scenario => {
  const f = await fixture(14, false, true, { skipInitialTimeline: true, holdTimelineOk: true });
  // Inject only the lifecycle/hook race; the resulting FETCH is observed on the wire.
  const owner = f.player as unknown as {
    primaryTimeline(): { source: { join(): void } | null };
    retireMediaSubscription(id: bigint, connection: unknown): void;
  };
  const source = owner.primaryTimeline().source!, timeline = f.requests.find(request => request.name === 'timeline')!;
  try {
    expect(f.joins).toHaveLength(0);
    if (scenario === 'retired') owner.retireMediaSubscription(timeline.id, f.client);
    if (scenario === 'replaced') owner.primaryTimeline().source = { join() {} };
    await f.server.acceptSubscribe(timeline.id, 300n, { parameters: new Map([[0x09n, [new Uint8Array([0, 0])]]]) }); await flush(128);
    source.join(); source.join(); await flush(128);
    expect(f.joins).toHaveLength(scenario === 'repeated' ? 1 : 0);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([18, 22] as const)('A12: draft %s overrides only the timeline filter', async draft => {
  const f = await fixture(draft, false, true, { skipInitialTimeline: true,
    playerConfig: { subscriptionFilter: { type: 'AbsoluteStart', startGroup: 0, startObject: 0 }, deliveryTimeoutMs: 4321, subscriberPriority: 123, groupOrder: 'descending' } });
  try {
    for (const name of ['video', 'timeline']) {
      const id = f.requests.find(request => request.name === name)!.id;
      const message = f.wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === id)!;
      expect(decodeSubscriptionFilter(message.parameters!.get(0x21n)![0] as Uint8Array, draft)).toEqual(name === 'timeline'
        ? { type: 'LargestObject' } : { type: 'AbsoluteStart', startGroup: 0n, startObject: 0n });
      expect(message.parameters!.get(MessageParam.DELIVERY_TIMEOUT)).toEqual([4321n]);
      expect(message.parameters!.get(MessageParam.SUBSCRIBER_PRIORITY)).toEqual([123n]);
      expect(message.parameters!.get(MessageParam.GROUP_ORDER)).toEqual([2n]);
    }
  } finally { await f.destroy(); }
});


it.each([14, 16, 18, 22] as const)('A11/A13: draft %s unchanged media, event and init request bytes', async draft => {
  for (const warmStartCurrentGroup of [false, true]) {
    const f = await fixture(draft, false, true, { skipInitialTimeline: true, controls: true, isLive: true,
      playerConfig: { warmStartCurrentGroup } });
    try {
      const codec = createControlCodec(draft);
      for (const name of ['video', 'events', 'init']) {
        const id = f.requests.find(request => request.name === name)!.id;
        const message = f.wire.mock.calls.map(([message]) => message).find(message => message.type === 'SUBSCRIBE' && message.requestId === id)!;
        // Only allocation shifts: normalize Request ID, preserve every other wire byte.
        expect(Buffer.from(codec.encode({ ...message, requestId: 0n })).toString('hex')).toMatchSnapshot(`${draft}/${warmStartCurrentGroup}/${name}`);
      }
      const media = f.requests.find(request => request.name === 'video')!;
      const joins = f.wire.mock.calls.map(([message]) => message).filter(message => message.type === 'FETCH'
        && message.fetch.fetchType === 2 && message.fetch.joiningRequestId === media.id);
      // Accepted draft-14 media now joins once; newer draft request timing is unchanged.
      expect(joins).toHaveLength(warmStartCurrentGroup && draft < 22 ? 1 : 0);
      expect(f.errors).toEqual([]);
    } finally { await f.destroy(); }
  }
});


it.each([14, 16, 18] as const)('draft %s rolls back a FETCH whose pre-send callback fails', async draft => {
  const { MoqtConnection } = await import('@openmoq/webtransport');
  const original = MoqtConnection.prototype.joiningFetch;
  const spy = vi.spyOn(MoqtConnection.prototype, 'joiningFetch').mockImplementation(function (options) {
    return original.call(this, { ...options, onRequestId: id => {
      options.onRequestId?.(id); throw new Error('Injected failure after registration');
    } });
  });
  const f = await fixture(draft, false, true, { skipInitialTimeline: true }); spy.mockRestore();
  try {
    expect(f.joins).toHaveLength(0);
    expect((f.player as unknown as { activeFetches: Map<bigint, unknown> }).activeFetches.size).toBe(0);
    expect(f.errors).toEqual([]); await f.sendTimeline();
    expect(f.player.seekable).toBe(true); expect(f.player.duration).toBe(5000);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});

it.each([14, 16, 18, 22] as const)('A11: draft %s timeline history loads independently of media warm start', async draft => {
  const f = await fixture(draft, false, true, { skipInitialTimeline: true, isLive: true,
    playerConfig: { warmStartCurrentGroup: true } });
  try {
    await send(f, await prefix(f, draft));
    expect(f.player.seekable).toBe(true); expect(f.player.duration).toBe(3000);
    expect(f.errors).toEqual([]);
  } finally { await f.destroy(); }
});
