import { expect, it, vi } from 'vitest';
import { SessionState, varint } from '@openmoq/transport';
import { connectedPair, ns, nm } from './testkit/pair.js';
import { flush } from './testkit/loopback.js';

function gate() {
  let release!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { release = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, release, reject };
}

// Real endpoints with independently controlled write, FIN and reset completion.
async function serving(draft: 16 | 22 | 23, timed = false) {
  const f = await connectedPair(draft);
  f.server.setLargestLocationProvider(() => null);
  f.server.onSubscribe = id => { void f.server.acceptSubscribe(id, 41n,
    timed ? { trackProperties: new Map([[6n, [varint(10n)]]]) } : undefined); };
  Object.assign(f.b, { createStreamError: (code: number) => Object.assign(new Error('reset'), { streamErrorCode: code }) });
  const request = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
  const write = gate(), fin = gate(), abort = gate(), reset = gate();
  const control = { holdWrite: false, holdFin: false, holdAbort: false, holdReset: false, rejectHeader: false, rejectAbort: false };
  const create = f.b.createUnidirectionalStream.bind(f.b);
  const peers = new WeakMap<WritableStreamDefaultWriter<Uint8Array>, WritableStreamDefaultWriter<Uint8Array>>();
  f.b.createUnidirectionalStream = async () => {
    const peer = (await create()).getWriter();
    const stream = new WritableStream<Uint8Array>({
      start(controller) { controller.signal.addEventListener('abort', () => fin.reject(controller.signal.reason)); },
      async write(bytes) {
        if (control.rejectHeader) throw new Error('header failed');
        if (control.holdWrite) await write.promise;
        await peer.write(bytes);
      },
      async close() { if (control.holdFin) await fin.promise; await peer.close(); },
      async abort(reason) {
        if (control.holdAbort) await abort.promise;
        if (control.rejectAbort) throw new Error('abort failed');
        await peer.abort(reason);
      },
    });
    const getWriter = stream.getWriter.bind(stream);
    stream.getWriter = () => { const writer = getWriter(); peers.set(writer, peer); return writer; };
    return stream;
  };
  f.b.resetSendStream = async (writer, reason) => {
    if (control.holdReset) await reset.promise;
    await peers.get(writer)!.abort(reason);
    // An interrupted FIN can reject with the abort reason after the sink reset.
    try { await writer.abort(reason); } catch (error) { if (error !== reason) throw error; }
  };
  const counts = () => f.server.getStats!().sendGauges!;
  const cleanup = async () => {
    write.release(); fin.release(); abort.release(); reset.release();
    await f.server.close(); await f.client.close(); await flush(128); vi.useRealTimers();
  };
  return { ...f, request, control, write, fin, abort, reset, counts, cleanup };
}

for (const draft of [16, 23] as const) {
  it(`counts an open stream until public reset settles on draft ${draft}`, async () => {
    const f = await serving(draft);
    try {
      const id = await f.server.openSubgroup(41n, 0n, 0n);
      f.control.holdReset = true;
      const resetting = f.server.resetSubgroup(id); await flush(128);
      expect(f.counts().openSubgroupStreams).toBe(1);
      expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(1);
      f.reset.release(); await resetting;
      expect(f.counts().openSubgroupStreams).toBe(0);
      expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(0);
    } finally { await f.cleanup(); }
  });

  for (const end of ['unsubscribe', 'close'] as const) {
    it(`counts held writes and aborts through ${end} on draft ${draft}`, async () => {
      const f = await serving(draft);
      try {
        const id = await f.server.openSubgroup(41n, 0n, 0n);
        f.control.holdWrite = f.control.holdAbort = true;
        const writing = f.server.sendObject(id, 0n, new Uint8Array(3)).catch(error => error);
        await flush(128);
        if (end === 'close') await f.server.close(); else await f.client.unsubscribe(f.request);
        await flush(128);
        expect(f.counts()).toEqual({ openSubgroupStreams: 1, objectsInFlight: 1 });
        expect(f.server.getStats!().publications).toEqual([]);
        expect(f.server.getStats!().endedPublications).toHaveLength(1);
        for (const publication of f.server.getStats!().endedPublications) {
          expect(publication).not.toHaveProperty('openSubgroupStreams');
          expect(publication).not.toHaveProperty('objectsInFlight');
        }
        f.write.release(); await writing; await flush(128);
        expect(f.counts()).toEqual({ openSubgroupStreams: 1, objectsInFlight: 0 });
        f.abort.release(); await flush(128);
        expect(f.counts()).toEqual({ openSubgroupStreams: 0, objectsInFlight: 0 });
        expect(f.server.getStats!().publications).toEqual([]);
        expect(f.counts()).toEqual({ openSubgroupStreams: 0, objectsInFlight: 0 });
      } finally { await f.cleanup(); }
    });
  }

  for (const winner of ['FIN', 'reset'] as const) {
    it(`counts a stream once when ${winner} wins a FIN/reset race on draft ${draft}`, async () => {
      const f = await serving(draft);
      try {
        const id = await f.server.openSubgroup(41n, 0n, 0n);
        f.control.holdFin = f.control.holdReset = true;
        const closing = f.server.closeSubgroup(id).catch(error => error); await flush(128);
        const resetting = f.server.resetSubgroup(id); await flush(128);
        expect(f.counts().openSubgroupStreams).toBe(1);
        if (winner === 'FIN') { f.fin.release(); await closing; }
        else { f.reset.release(); await resetting; }
        expect(f.counts().openSubgroupStreams).toBe(0);
        f.fin.release(); f.reset.release(); await closing; await resetting;
        expect(f.counts().openSubgroupStreams).toBe(0);
        const totals = f.server.getStats!().sendTotals;
        expect(totals.subgroupStreamsClosed).toBe(winner === 'FIN' ? 1 : 0);
        expect(totals.subgroupStreamResetsSentByCode).toEqual(winner === 'FIN' ? {} : { 1: 1 });
      } finally { await f.cleanup(); }
    });
  }

  for (const failure of ['header', 'encoding', 'paused'] as const) {
    it(`does not add in-flight Objects for ${failure} failure on draft ${draft}`, async () => {
      const f = await serving(draft);
      try {
        f.control.rejectHeader = failure === 'header';
        if (failure === 'header') {
          await expect(f.server.openSubgroup(41n, 0n, 0n)).rejects.toThrow('header failed');
          expect(f.counts().openSubgroupStreams).toBe(0);
        } else {
          const id = await f.server.openSubgroup(41n, 0n, 0n);
          if (failure === 'paused') {
            await f.client.requestUpdate(f.request, { forward: 0 }); await flush(128);
          }
          await expect(f.server.sendObject(id, failure === 'encoding' ? -1n : 0n, new Uint8Array(1))).rejects.toThrow();
          if (draft === 23) await expect(f.server.sendDatagram(41n, 0n,
            failure === 'encoding' ? -1n : 0n, new Uint8Array(1))).rejects.toThrow();
        }
        expect(f.counts().objectsInFlight).toBe(0);
        expect(f.server.getStats!().publications[0]!.objectsInFlight).toBe(0);
      } finally { await f.cleanup(); }
    });
  }
}

it('counts an open stream through a held delivery-timeout reset on draft 23', async () => {
  const f = await serving(23, true);
  try {
    const id = await f.server.openSubgroup(41n, 0n, 0n);
    f.control.holdFin = f.control.holdReset = true;
    vi.useFakeTimers();
    const closing = f.server.closeSubgroup(id).catch(error => error);
    await vi.advanceTimersByTimeAsync(10); await flush(128);
    expect(f.counts().openSubgroupStreams).toBe(1);
    expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(1);
    f.reset.release();
    expect(await closing).toMatchObject({ protocolCode: 2 });
    expect(f.counts().openSubgroupStreams).toBe(0);
    expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(0);
  } finally { await f.cleanup(); }
});

it('attributes shared-alias streams to their own publication on draft 22', async () => {
  const f = await serving(22);
  try {
    const second = await f.client.subscribe(ns('live'), nm('video')); await flush(128);
    const a = await f.server.openSubgroup(41n, 0n, 0n, { requestId: f.request });
    const b = await f.server.openSubgroup(41n, 1n, 0n, { requestId: second });
    expect(f.server.getStats!().publications.map(p => [p.requestId, p.openSubgroupStreams])).toEqual([[f.request, 1], [second, 1]]);
    await f.server.resetSubgroup(b);
    expect(f.server.getStats!().publications.map(p => p.openSubgroupStreams)).toEqual([1, 0]);
    expect(f.counts().openSubgroupStreams).toBe(1);
    await f.server.closeSubgroup(a);
    expect(f.counts().openSubgroupStreams).toBe(0);
  } finally { await f.cleanup(); }
});

for (const draft of [16, 23] as const) {
  for (const path of ['public', 'unsubscribe', 'close'] as const) {
    it(`fails closed after a rejected ${path} reset on draft ${draft}`, async () => {
      const f = await serving(draft);
      try {
        const id = await f.server.openSubgroup(41n, 0n, 0n);
        f.control.rejectAbort = true;
        if (path === 'public') await expect(f.server.resetSubgroup(id)).rejects.toThrow('Could not prove subgroup reset');
        else if (path === 'unsubscribe') await f.client.unsubscribe(f.request);
        else await f.server.close();
        await flush(128);
        expect(f.server.session.state).toBe(SessionState.CLOSED);
        expect(f.counts()).toEqual({ openSubgroupStreams: 0, objectsInFlight: 0 });
      } finally { await f.cleanup(); }
    });
  }

  for (const attempts of [1, 3]) {
    it(`releases ${attempts} paused-header cleanups after abort rejection on draft ${draft}`, async () => {
      const f = await serving(draft);
      try {
        f.control.holdWrite = f.control.holdAbort = f.control.rejectAbort = true;
        for (let group = 0; group < attempts; group++) {
          Object.assign(f.write, gate()); Object.assign(f.abort, gate());
          const opening = f.server.openSubgroup(41n, BigInt(group), 0n).catch(error => error); await flush(128);
          await f.client.requestUpdate(f.request, { forward: 0 }); await flush(128);
          f.write.release(); await flush(128);
          expect(f.counts().openSubgroupStreams).toBe(1);
          expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(1);
          f.abort.release();
          expect(await opening).toBeInstanceOf(Error);
          expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
          expect(f.counts().openSubgroupStreams).toBe(0);
          expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(0);
          if (group + 1 < attempts) {
            await f.client.requestUpdate(f.request, { forward: 1 }); await flush(128);
          }
        }
        await f.server.close(); await f.client.close(); await f.b.closed; await flush(128);
        // These are the only subgroup states created: all have written headers,
        // owners and no fulfilled FIN. Any retained set entry would count here.
        expect(f.counts()).toEqual({ openSubgroupStreams: 0, objectsInFlight: 0 });
      } finally { await f.cleanup(); }
    });
  }

}

it('fails closed after a rejected delivery-timeout reset on draft 23', async () => {
  const f = await serving(23, true);
  try {
    const id = await f.server.openSubgroup(41n, 0n, 0n);
    f.control.holdFin = true;
    f.b.resetSendStream = async () => { throw new Error('reset failed'); };
    vi.useFakeTimers();
    const closing = f.server.closeSubgroup(id).catch(error => error);
    await vi.advanceTimersByTimeAsync(10); await closing; await flush(128);
    expect(f.server.session.state).toBe(SessionState.CLOSED);
    expect(f.counts().openSubgroupStreams).toBe(0);
  } finally { await f.cleanup(); }
});

for (const draft of [16, 23] as const) {
  it(`settles an Object write held across publication teardown on draft ${draft}`, async () => {
    const f = await serving(draft);
    try {
      const id = await f.server.openSubgroup(41n, 0n, 0n);
      f.control.holdWrite = true;
      const writing = f.server.sendObject(id, 0n, new Uint8Array(1)).catch(error => error);
      await flush(128); await f.client.unsubscribe(f.request); await flush(128);
      expect(f.counts().objectsInFlight).toBe(1);
      f.write.release(); await writing; await flush(128);
      expect(f.counts().objectsInFlight).toBe(0);
    } finally { await f.cleanup(); }
  });

  it(`keeps a stream open when reset construction throws on draft ${draft}`, async () => {
    const f = await serving(draft);
    try {
      const id = await f.server.openSubgroup(41n, 0n, 0n);
      f.b.createStreamError = () => { throw new Error('cannot construct reset'); };
      await expect(f.server.resetSubgroup(id)).rejects.toThrow('cannot construct reset');
      expect(f.server.session.state).toBe(SessionState.ESTABLISHED);
      expect(f.counts().openSubgroupStreams).toBe(1);
    } finally { await f.cleanup(); }
  });
}

for (const draft of [16, 23] as const) {
  it(`keeps a requested reset counted when its Object write fails first on draft ${draft}`, async () => {
    const f = await serving(draft);
    let id = 0n, armed = false, resetStarted = false;
    let resetting: Promise<void> | undefined;
    const create = f.b.createUnidirectionalStream.bind(f.b);
    f.b.createUnidirectionalStream = async () => {
      const stream = await create(), getWriter = stream.getWriter.bind(stream);
      stream.getWriter = () => {
        const writer = getWriter(), write = writer.write.bind(writer);
        writer.write = bytes => {
          const result = write(bytes);
          // Register before sendObject awaits this promise: request the reset
          // before its failure continuation, without starting the backend reset.
          if (armed) void result.catch(() => { resetting = f.server.resetSubgroup(id); });
          return result;
        };
        return writer;
      };
      return stream;
    };
    const reset = f.b.resetSendStream!;
    f.b.resetSendStream = (...args) => { resetStarted = true; return reset(...args); };
    try {
      id = await f.server.openSubgroup(41n, 0n, 0n);
      armed = f.control.holdWrite = f.control.holdReset = true;
      const failure = new Error('write failed');
      const writing = f.server.sendObject(id, 0n, new Uint8Array(1)).catch(error => {
        expect(resetting).toBeDefined();
        expect(resetStarted).toBe(false);
        return error;
      });
      await flush(128); f.write.reject(failure);
      expect(await writing).toBe(failure); await flush(128);
      expect(resetStarted).toBe(true);
      expect(f.counts()).toEqual({ openSubgroupStreams: 1, objectsInFlight: 0 });
      expect(f.server.getStats!().publications[0]!.openSubgroupStreams).toBe(1);
      f.reset.release(); await resetting;
      expect(f.counts()).toEqual({ openSubgroupStreams: 0, objectsInFlight: 0 });
    } finally { await f.cleanup(); }
  });
}
