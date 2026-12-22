/**
 * Draft-18 request streams wait for bidirectional stream credit.
 *
 * Every SUBSCRIBE and FETCH opens its own bidi stream. When the peer's stream
 * limit is used up, Chrome rejects `createBidirectionalStream()` at once with a
 * `NetworkError` instead of waiting for MAX_STREAMS. The request must wait for
 * credit, not fail; a request cancelled while it waits is never sent.
 */
import { describe, it, expect, vi } from 'vitest';
import { flush } from './testkit/loopback.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { SessionState, varint } from '@openmoq/transport';
import type { WebTransportBidirectionalStream } from './types.js';

const range = { startGroup: varint(0n), startObject: varint(0n), endGroup: varint(9n), endObject: varint(0n) };
// Chrome's refusal, and the one the WebTransport spec gives when waitUntilAvailable is false.
const noCredit = (): Error => new DOMException('Failed to create bidirectional stream.', 'NetworkError');
const quotaExceeded = (): Error => new DOMException('No stream available.', 'QuotaExceededError');

/** Gate the client's bidi opens on a stream credit the test hands out. */
async function creditLimitedPair(initialCredit: number, refusal: () => Error = noCredit) {
  const pair = await connectedPair(18);
  const open = pair.a.createBidirectionalStream.bind(pair.a);
  const gate = { credit: initialCredit, attempts: 0 };
  pair.a.createBidirectionalStream = async (): Promise<WebTransportBidirectionalStream> => {
    gate.attempts++;
    if (gate.credit <= 0) throw refusal();
    gate.credit--;
    return open();
  };
  return { ...pair, gate };
}

describe('MoqtConnection(18) — request streams wait for stream credit', () => {
  it.each([
    ['NetworkError', noCredit],
    ['QuotaExceededError', quotaExceeded],
  ])('a FETCH refused with %s waits and is sent once credit comes', async (_name, refusal) => {
    const { client, server, gate, errors } = await creditLimitedPair(0, refusal);
    const seen: bigint[] = [];
    server.onFetch = (rid) => { seen.push(rid); };

    let settled = false;
    const fetching = client.fetch(ns('live'), nm('vid'), range).finally(() => { settled = true; });
    await vi.waitFor(() => expect(gate.attempts).toBeGreaterThanOrEqual(3));
    expect(settled).toBe(false); // still waiting, not failed
    expect(seen).toEqual([]);

    gate.credit = 1;
    await expect(fetching).resolves.toBe(0n);
    await flush();
    expect(seen).toEqual([0n]);
    expect(client.session.getFetch(0n)).toBeDefined();
    expect(errors).toEqual([]);
  });

  it('waiting requests are sent in request order once credit comes', async () => {
    const { client, server, gate } = await creditLimitedPair(0);
    const seen: bigint[] = [];
    server.onFetch = (rid) => { seen.push(rid); };
    const fetches = [0, 1, 2].map(() => client.fetch(ns('live'), nm('vid'), range));
    await vi.waitFor(() => expect(gate.attempts).toBeGreaterThanOrEqual(4));

    gate.credit = 3;
    expect(await Promise.all(fetches)).toEqual([0n, 2n, 4n]);
    await flush();
    expect(seen).toEqual([0n, 2n, 4n]);
  });

  it('a FETCH cancelled while waiting is never sent and does not block the queue', async () => {
    const { client, server, gate } = await creditLimitedPair(0);
    const seen: bigint[] = [];
    server.onFetch = (rid) => { seen.push(rid); };

    let cancelledId = -1n;
    const cancelled = client.fetch(ns('live'), nm('vid'), { ...range, onRequestId: (id) => { cancelledId = id; } });
    const next = client.fetch(ns('live'), nm('vid'), range);
    await vi.waitFor(() => expect(gate.attempts).toBeGreaterThanOrEqual(2));

    await client.fetchCancel(cancelledId);
    await expect(cancelled).rejects.toMatchObject({ name: 'RequestCancelledError' });
    expect(client.session.getFetch(cancelledId)).toBeUndefined();
    // No data stream can come for an unsent FETCH, so no late-stream marker is left behind.
    const markers = (client as unknown as { recentlyCancelledFetches: Set<bigint> }).recentlyCancelledFetches;
    expect(markers.has(cancelledId)).toBe(false);

    gate.credit = 1;
    await expect(next).resolves.toBe(2n);
    await flush();
    expect(seen).toEqual([2n]); // the cancelled FETCH never reached the peer
    expect(gate.credit).toBe(0); // and used no stream
    expect(client.session.state).not.toBe(SessionState.CLOSED);
  });

  it('an unsubscribe while the SUBSCRIBE waits for credit sends nothing', async () => {
    const { client, server, gate } = await creditLimitedPair(0);
    let subscribes = 0;
    server.onSubscribe = () => { subscribes++; };
    let id = -1n;
    const subscribing = client.subscribeTrack(ns('live'), nm('vid'), { onRequestId: (rid) => { id = rid; } });
    await vi.waitFor(() => expect(gate.attempts).toBeGreaterThanOrEqual(2));

    await client.unsubscribe(id);
    await expect(subscribing).rejects.toBeInstanceOf(Error);
    gate.credit = 1;
    await new Promise((r) => setTimeout(r, 150)); // past the longest retry pause
    await flush();
    expect(subscribes).toBe(0);
    expect(gate.credit).toBe(1);
  });

  it('closing the session ends the wait', async () => {
    const { client, gate } = await creditLimitedPair(0);
    const fetching = client.fetch(ns('live'), nm('vid'), range);
    await vi.waitFor(() => expect(gate.attempts).toBeGreaterThanOrEqual(2));
    await client.close();
    await expect(fetching).rejects.toBeInstanceOf(Error);
  });

  it('a failure other than missing credit still fails the request at once', async () => {
    const { client, a } = await connectedPair(18);
    let attempts = 0;
    a.createBidirectionalStream = async () => { attempts++; throw new DOMException('gone', 'InvalidStateError'); };
    await expect(client.fetch(ns('live'), nm('vid'), range)).rejects.toThrow(/gone/);
    expect(attempts).toBe(1);
    expect(client.session.getFetch(0n)).toBeUndefined();
  });
});
