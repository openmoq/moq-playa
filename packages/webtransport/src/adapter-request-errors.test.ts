import { describe, expect, it, vi } from 'vitest';
import { SessionState } from '@openmoq/transport';
import { MoqtConnectionError } from './adapter-error.js';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

function expectLocal(errors: Error[]): void {
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBeInstanceOf(MoqtConnectionError);
  expect(errors[0]).toMatchObject({ errorSource: 'control', isFatal: false });
}

describe('request failure scope', () => {
  it.each([16, 18] as const)('namespace reset preserves draft %i session', async draft => {
    const h = await connectedPair(draft);
    try {
      // Hold the opener: the draft-16 peer currently refuses namespace serving.
      if (draft === 16) {
        const open = h.a.createBidirectionalStream.bind(h.a);
        vi.spyOn(h.a, 'createBidirectionalStream').mockImplementationOnce(async () => {
          const stream = await open(); h.a.bidiOut.at(-1)!.out.faults.hold = true; return stream;
        });
      }
      await h.client.subscribeNamespace(ns('live'));
      await flush(128);
      h.a.bidiOut.at(-1)!.in.reset(7);
      await flush(128);
      expectLocal(h.errors);
      expect(h.errors[0]).toMatchObject({ protocolCode: 7 });
      expect(h.client.session.state).toBe(SessionState.ESTABLISHED);
    } finally { await h.client.close(); await h.server.close(); }
  });

  it('tracks reset preserves the session', async () => {
    const h = await connectedPair(18);
    try {
      await h.client.subscribeTracks(ns('live'));
      h.a.bidiOut.at(-1)!.in.reset(7);
      await flush(128);
      expectLocal(h.errors);
      expect(h.errors[0]).toMatchObject({ protocolCode: 7 });
      expect(h.client.session.state).toBe(SessionState.ESTABLISHED);
    } finally { await h.client.close(); await h.server.close(); }
  });

  it('an unbound inbound request reset preserves the session', async () => {
    const h = await connectedPair(18);
    try {
      await h.a.createBidirectionalStream();
      h.a.bidiOut.at(-1)!.out.reset(7);
      await flush(128);
      expectLocal(h.errors);
      expect(h.errors[0]).toMatchObject({ protocolCode: 7 });
      expect(h.server.session.state).toBe(SessionState.ESTABLISHED);
    } finally { await h.client.close(); await h.server.close(); }
  });

  it('namespace open failure preserves the draft 16 session', async () => {
    const h = await connectedPair(16), cause = new Error('cannot open namespace stream');
    try {
      vi.spyOn(h.a, 'createBidirectionalStream').mockRejectedValueOnce(cause);
      await h.client.subscribeNamespace(ns('live'));
      expectLocal(h.errors);
      expect(h.errors[0].cause).toBe(cause);
      expect(h.client.session.state).toBe(SessionState.ESTABLISHED);
    } finally { await h.client.close(); await h.server.close(); }
  });


  it('closing a pending request rejects it without ending the session', async () => {
    const h = await connectedPair(18);
    try {
      const pending = h.client.subscribeTrack(ns('live'), nm('video')).catch(error => error);
      await flush(128);
      // Exercise the defensive cleanup before the response consumer settles.
      const boundary = h.client as unknown as { handleOutboundRequestClosed(id: bigint, disposition: 'fin'): Promise<void> };
      await boundary.handleOutboundRequestClosed(0n, 'fin');
      const error = await pending;
      expect(error).toBeInstanceOf(MoqtConnectionError);
      expect(error.isFatal).toBe(false);
      expect(h.client.session.state).toBe(SessionState.ESTABLISHED);
    } finally { await h.client.close(); await h.server.close(); }
  });
});
