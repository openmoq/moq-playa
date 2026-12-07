import { expect, it } from 'vitest';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints with a modeled sink; abort callbacks record actual reset work.
for (const kind of ['object-write', 'fin'] as const) {
  it(`does not count an abort no-op after rejected ${kind}`, async () => {
    const f = await connectedPair(23);
    f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n); };
    Object.assign(f.b, { createStreamError: (code: number) => Object.assign(new Error('reset'), { streamErrorCode: code }) });
    const attempted: number[] = [], sent: number[] = [];
    try {
      await f.client.subscribe(ns('live'), nm('video')); await flush(128);
      const create = f.b.createUnidirectionalStream.bind(f.b);
      let writes = 0;
      f.b.createUnidirectionalStream = async () => {
        const writer = (await create()).getWriter();
        return new WritableStream<Uint8Array>({
          write(bytes) {
            if (++writes > 1 && kind === 'object-write') throw new Error('write failed');
            return writer.write(bytes);
          },
          close() { throw new Error('FIN failed'); },
          async abort(reason) {
            attempted.push(reason?.streamErrorCode ?? 0);
            await writer.abort(reason); sent.push(reason?.streamErrorCode ?? 0);
          },
        });
      };
      const stream = await f.server.openSubgroup(41n, 0n, 0n);
      if (kind === 'object-write') {
        await expect(f.server.sendObject(stream, 0n, new Uint8Array(3))).rejects.toThrow('write failed');
        await f.server.close();
      } else await expect(f.server.closeSubgroup(stream)).rejects.toThrow('FIN failed');
      await flush(256);
      expect(attempted).toEqual([]);
      expect(sent).toEqual([]);
      expect(f.server.getStats!().sendTotals.subgroupStreamResetsSentByCode).toEqual({});
    } finally { await f.client.close(); await f.server.close(); }
  });
}
