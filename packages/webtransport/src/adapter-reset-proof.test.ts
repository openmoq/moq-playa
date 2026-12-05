import { expect, it } from 'vitest';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints with a modeled sink that records attempted and completed resets.
for (const kind of ['failed-abort', 'rejected-proof', 'held-proof', 'encode-failure', 'failed-cleanup'] as const) {
  it(`counts only the original reset proof with ${kind}`, async () => {
    const f = await connectedPair(23);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    f.b.createStreamError = code => Object.assign(new Error('reset'), { streamErrorCode: code });
    const attempted: number[] = [], sent: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const id = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const owner = f.server.session.getIncomingSubscription(id)!;
      const create = f.b.createUnidirectionalStream.bind(f.b);
      f.b.createUnidirectionalStream = async () => {
        const writer = (await create()).getWriter();
        return new WritableStream<Uint8Array>({
          write: bytes => writer.write(bytes),
          close: () => writer.close(),
          async abort(reason) {
            const code = reason?.streamErrorCode ?? 0;
            attempted.push(code);
            if (kind === 'failed-abort' || kind === 'failed-cleanup') throw new Error('reset failed');
            await writer.abort(reason); sent.push(code);
          },
        });
      };
      const cleanup = kind === 'encode-failure' || kind === 'failed-cleanup';
      if (cleanup) {
        await expect(f.server.openSubgroup(41n, -1n, 0n)).rejects.toThrow();
        expect(owner.streamCount).toBe(1n);
        expect(f.server.getStats!().sendTotals.subgroupStreamsOpened).toBe(0);
      } else {
        if (kind !== 'failed-abort') f.b.resetSendStream = async (writer, reason) => {
          await writer.abort(reason);
          if (kind === 'rejected-proof') throw new Error('backend proof unavailable');
          await gate;
        };
        const stream = await f.server.openSubgroup(41n, 0n, 0n);
        const resetting = f.server.resetSubgroup(stream);
        if (kind === 'held-proof') {
          await flush(128);
          await f.server.close(); await flush(128);
          expect(sent).toEqual([1]);
          expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({});
          release(); await resetting;
        } else await expect(resetting).rejects.toThrow('Could not prove subgroup reset');
      }
      await f.server.close(); await flush(256);
      const proven = kind === 'encode-failure' || kind === 'held-proof';
      const code = cleanup ? 0 : 1;
      expect(attempted).toEqual([code]);
      expect(sent).toEqual(kind === 'failed-abort' || kind === 'failed-cleanup' ? [] : [code]);
      const stats = f.server.getStats!();
      expect(stats.sendTotals.subgroupStreamResetsSentByCode).toEqual(proven ? { [code]: 1 } : {});
      expect(stats.endedPublications[0]!.subgroupStreamResetsSentByCode).toEqual(stats.sendTotals.subgroupStreamResetsSentByCode);
    } finally { release(); await f.client.close(); await f.server.close(); }
  });
}
