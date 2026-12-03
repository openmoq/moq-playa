import { expect, it } from 'vitest';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over deterministic loopback; the stream error factory models the binding.
for (const draft of [16, 23] as const) for (const malformed of [false, true]) {
  if (malformed && draft === 16) continue;
  it(`counts ${malformed ? 'malformed' : 'default'} terminal resets on draft ${draft}`, async () => {
    const f = await connectedPair(draft);
    f.b.createStreamError = code => Object.assign(new Error('reset'), { streamErrorCode: code });
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      await f.server.openSubgroup(41n, 0n, 0n);
      if (malformed) await f.server.terminateMalformedPublication(id);
      else await f.client.unsubscribe(id);
      await flush(256);
      expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({ [malformed ? 18 : 0]: 1 });
    } finally { await f.client.close(); await f.server.close(); }
  });
}

it('counts a reset before the subgroup header after cancellation during allocation', async () => {
  const f = await connectedPair(23);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  let release!: () => void;
  try {
    const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const create = f.b.createUnidirectionalStream.bind(f.b);
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.b.createUnidirectionalStream = async () => { const stream = await create(); await gate; return stream; };
    const opening = f.server.openSubgroup(41n, 0n, 0n).catch(error => error);
    await flush(128);
    await f.client.unsubscribe(id); await flush(128);
    release(); expect(await opening).toBeInstanceOf(Error);
    expect(f.server.getStats!().sendTotals).toMatchObject({ subgroupStreamsOpened: 0,
      subgroupStreamResetsSentByCode: { 0: 1 } });
  } finally { release?.(); await f.client.close(); await f.server.close(); }
});

it('counts session teardown resets only once', async () => {
  const f = await connectedPair(23);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    await f.server.openSubgroup(41n, 0n, 0n);
    await f.server.close(); await flush(128);
    expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({ 0: 1 });
    await f.server.close(); await flush(128);
    expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({ 0: 1 });
  } finally { await f.client.close(); await f.server.close(); }
});

it('keeps the wire code when teardown overlaps a reset awaiting proof', async () => {
  const f = await connectedPair(23);
  f.b.createStreamError = code => Object.assign(new Error('reset'), { streamErrorCode: code });
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
  let release!: () => void;
  try {
    await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.b.resetSendStream = async (writer, reason) => { await writer.abort(reason); await gate; };
    const stream = await f.server.openSubgroup(41n, 0n, 0n);
    const resetting = f.server.resetSubgroup(stream); await flush(128);
    await f.server.close(); await flush(128);
    release(); await resetting;
    expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({ 1: 1 });
  } finally { release?.(); await f.client.close(); await f.server.close(); }
});
