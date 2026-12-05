import { expect, it } from 'vitest';
import { varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

// Real endpoints over loopback; local removal tests invoke the binding's session hooks.
for (const draft of [16, 23] as const) for (const kind of ['subscribe', 'publish'] as const) {
  for (const end of ['publish-done', 'unsubscribed', 'request-error', 'request-closed', 'rollback', 'session-closed'] as const) {
    if (end === 'rollback' && kind === 'subscribe') continue;
    if (end === 'request-closed' && draft === 16) continue;
    if (end === 'unsubscribed' && kind === 'publish') continue;
    it(`retains ${kind} ended by ${end} on draft ${draft}`, async () => {
      const pair = await connectedPair(draft);
      const f = kind === 'subscribe' ? pair : { ...pair, server: pair.client, client: pair.server };
      try {
        const id = kind === 'subscribe'
          ? await f.client.subscribe(ns('live'), nm('video'))
          : await f.server.publish(ns('live'), nm('video'), 41n);
        await flush(128);
        if (end !== 'request-error') {
          if (kind === 'subscribe') await f.server.acceptSubscribe(id, 41n);
          else await f.client.acceptSubscribe(id, 41n);
          await flush(128);
          const stream = await f.server.openSubgroup(41n, 0n, 0n);
          await f.server.sendObject(stream, 0n, new Uint8Array(3));
          await f.server.closeSubgroup(stream); await flush(128);
        }
        if (end === 'publish-done') await f.server.publishDone(id, varint(0), 'finished');
        if (end === 'unsubscribed') await f.client.unsubscribe(id);
        if (end === 'request-error') {
          if (kind === 'subscribe') await f.server.rejectSubscribe(id, 1n, 'refused');
          else await f.client.rejectSubscribe(id, 1n, 'refused');
        }
        if (end === 'request-closed') {
          if (kind === 'subscribe') f.server.session.handleInboundRequestClosed(id);
          else f.server.session.handleOutboundRequestClosed(id);
        }
        if (end === 'rollback') f.server.session.rollbackRequest(id);
        if (end === 'session-closed') await f.server.close();
        await flush(128);
        const stats = f.server.getStats!();
        expect(stats.publications).toEqual([]);
        expect(stats.endedPublications).toHaveLength(1);
        expect(stats.endedPublications[0]).toMatchObject({ requestId: id, initiatedBy: kind, endedBy: end === 'unsubscribed' && draft === 23 ? 'request-closed' : end,
          objectsSent: end === 'request-error' ? 0 : 1, payloadBytesSent: end === 'request-error' ? 0 : 3,
          terminationCode: end === 'publish-done' ? 0n : undefined,
          errorCode: end === 'request-error' ? 1n : undefined,
          errorReason: end === 'publish-done' ? 'finished' : end === 'request-error' ? 'refused' : undefined });
        expect(stats.endedSubscriptions).toEqual([]);
        expect(f.server.getStats!()).toEqual(stats);
        Reflect.set(stats.endedPublications[0]!.trackName!, '0', 0);
        expect(f.server.getStats!().endedPublications[0]!.trackName).toEqual(Array.from(nm('video')));
        if (end === 'session-closed' && draft === 23 && kind === 'subscribe') {
          expect(f.errors).toMatchObject([{ errorSource: 'control', isFatal: false, protocolCode: 0, cause: { streamErrorCode: 0 } }]);
        } else expect(f.errors).toEqual([]);
      } finally { await f.client.close(); await f.server.close(); }
    });
  }
}

it('evicts the oldest of 33 ended publications without evicting receive history', async () => {
  const f = await connectedPair(23);
  try {
    const incoming = await f.client.publish(ns('live'), nm('incoming'), 99n); await flush(128);
    await f.server.acceptSubscribe(incoming, 99n); await flush(128);
    await f.client.publishDone(incoming, varint(0), 'finished'); await flush(128);
    const received = f.server.getStats!().endedSubscriptions;
    expect(received).toHaveLength(1);
    const ids: bigint[] = [];
    for (let i = 0; i < 33; i++) {
      const id = await f.server.publish(ns('live'), nm(`video${i}`), BigInt(i)); await flush(128);
      ids.push(id);
      f.server.session.rollbackRequest(id);
    }
    const stats = f.server.getStats!();
    expect(stats.endedPublications.map(p => p.requestId)).toEqual(ids.slice(1));
    expect(stats.endedSubscriptions).toEqual(received);
    expect(f.server.getStats!()).toEqual(stats);
  } finally { await f.client.close(); await f.server.close(); }
});
