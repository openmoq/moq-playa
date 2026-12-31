import { describe, expect, it } from 'vitest';
import { SessionState, varint } from '@openmoq/transport';
import { MoqtConnection } from './adapter.js';
import { createLoopback, flush } from './testkit/loopback.js';

describe('request limits over loopback', () => {
  it.each([
    [14, 4n, [0n, 2n, 4n]],
    [14, 2n, [0n, 2n]],
    [16, 2n, [0n, 2n]],
  ] as const)('draft %i raises a limit of %s before the next client request', async (draft, limit, expected) => {
    const { a, b } = createLoopback();
    const client = new MoqtConnection(draft);
    const server = new MoqtConnection(draft, { role: 'server' });
    const received: bigint[] = [];
    server.onSubscribe = id => received.push(id);
    const enc = new TextEncoder();
    const subscribe = (id: bigint) => client.subscribe([enc.encode('live')], enc.encode(String(id)));
    try {
      await Promise.all([client.connect(a), server.connect(b, { maxRequestId: varint(limit) })]);
      expect(client.session.peerMaxRequestId).toBe(limit);
      for (let id = 0n; id < limit; id += 2n) expect(await subscribe(id)).toBe(id);
      await flush(100);
      expect(server.session.state).toBe(SessionState.ESTABLISHED);
      expect(client.session.peerMaxRequestId).toBe(limit + 1000n);
      expect(await subscribe(limit)).toBe(limit);
      await flush(100);
      expect(received).toEqual(expected);
      expect(client.session.state).toBe(SessionState.ESTABLISHED);
      expect(server.session.state).toBe(SessionState.ESTABLISHED);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
