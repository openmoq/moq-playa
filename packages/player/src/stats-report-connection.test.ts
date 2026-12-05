import type { PlayerConnectionObservation } from './diagnostics.js';
import { afterEach, expect, it, vi } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { createWebTransport } from '../../browser/src/webtransport-factory.js';
import { createLoopback, flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './media-diagnostics.js';

const values = { smoothedRtt: 12.5, minRtt: 8, rttVariation: 2.25,
  datagrams: { droppedIncoming: 1, expiredIncoming: 2, expiredOutgoing: 3, lostOutgoing: 4 } };

// Model the browser API over real protocol endpoints.
async function fixture(read?: () => Promise<typeof values>, observe?: (player: MoqtPlayer) => void) {
  const { a, b } = createLoopback();
  vi.stubGlobal('WebTransport', class {
    constructor() { return Object.assign(a, { ready: Promise.resolve() }, read ? { getStats: read } : {}); }
  });
  const client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
  const factory = createWebTransport({ draftVersion: 18 });
  const player = new MoqtPlayer({ url: 'https://relay.example/moq', namespace: 'live', draftVersion: 18,
    createConnection: () => client, createTransport: async url => { void server.connect(b); return factory(url); },
    catalog: { tracks: [{ name: 'video', role: 'video', packaging: 'loc', codec: 'av01.0.08M.08' }] }, disableAudio: true });
  await player.load(); await flush(100);
  observe?.(player);
  return { player, client, source: createStatsSource(player), async close() { await player.destroy(); await server.close(); } };
}
afterEach(() => vi.unstubAllGlobals());


function deferred() {
  let resolve!: (value: typeof values) => void;
  const promise = new Promise<typeof values>(r => { resolve = r; });
  return { promise, resolve };
}
async function immediate(source: ReturnType<typeof createStatsSource>) {
  let settled = false;
  const pending = source.getStats();
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await flush(100);
  expect(settled).toBe(true);
  return pending;
}
function transports(report: Awaited<ReturnType<ReturnType<typeof createStatsSource>['getStats']>>) {
  return [...report.values()].filter(s => s.type === 'moq-transport');
}

it.each(['available', 'unsupported', 'invalid-state', 'rejected', 'unimplemented'] as const)(
  'gathers the most recently completed connection statistics when %s', async mode => {
    const read = vi.fn(async () => {
      if (mode === 'invalid-state') throw new DOMException('failed', 'InvalidStateError');
      if (mode === 'rejected') throw new Error('failed');
      if (mode === 'unimplemented') throw { name: 'NS_ERROR_NOT_IMPLEMENTED', message: 'Method not implemented' };
      return values;
    });
    const h = await fixture(mode === 'unsupported' ? undefined : read);
    try {
      expect(read).not.toHaveBeenCalled();
      const first = transports(await immediate(h.source))[0];
      expect(first).toMatchObject({ connectionStatsStatus: mode === 'unsupported' ? 'unavailable-in-browser' : 'not-read' });
      const transport = transports(await immediate(h.source))[0];
      expect(transport).toMatchObject({ connectionStatsStatus: mode === 'available' ? 'available'
        : mode === 'unsupported' || mode === 'unimplemented' ? 'unavailable-in-browser' : 'unavailable' });
      if (mode === 'available') expect(transport).toMatchObject(values);
      else expect(transport).not.toHaveProperty('smoothedRtt');
      await h.player.destroy();
      const calls = read.mock.calls.length;
      expect(transports(await immediate(h.source))[0]).toMatchObject({ ...transport, timestamp: expect.any(Number),
        ...(mode === 'unsupported' ? {} : { connectionStatsReadMs: expect.any(Number) }) });
      expect(read).toHaveBeenCalledTimes(calls);
    } finally { await h.close(); }
  });

it.each([1, 2])('settles reports with %s connections when one browser read never settles', async count => {
  const read = vi.fn(() => new Promise<typeof values>(() => {}));
  const h = await fixture(read), other = count === 2 ? await fixture(async () => values) : undefined;
  try {
    if (other) {
      const snapshot = h.player.diagnosticSnapshot();
      vi.spyOn(h.player, 'diagnosticSnapshot').mockReturnValue({ ...snapshot,
        connections: [...snapshot.connections, ...other.player.diagnosticSnapshot().connections] });
    }
    expect(transports(await immediate(h.source))).toHaveLength(count);
    const second = transports(await immediate(h.source));
    expect(second[0]).toMatchObject({ connectionStatsStatus: 'not-read' });
    if (other) expect(second[1]).toMatchObject(values);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await h.close(); await other?.close(); }
});

it('shares an in-flight refresh across overlapping report reads', async () => {
  const older = deferred(), newer = deferred();
  const read = vi.fn().mockReturnValueOnce(older.promise).mockReturnValue(newer.promise);
  const h = await fixture(read);
  try {
    const first = h.source.getStats(), overlapping = h.source.getStats();
    await flush(100);
    newer.resolve({ ...values, smoothedRtt: 99 });
    await flush(100);
    expect(read).toHaveBeenCalledTimes(1);
    older.resolve(values);
    await Promise.all([first, overlapping]); await flush(100);
    expect(transports(await immediate(h.source))[0]).toMatchObject(values);
    expect(transports(await immediate(h.source))[0]).toMatchObject({ smoothedRtt: 99 });
  } finally { older.resolve(values); newer.resolve(values); await h.close(); }
});

it('settles a live report before destruction and freezes completed values during a refresh', async () => {
  const next = deferred();
  const read = vi.fn().mockResolvedValueOnce(values).mockReturnValue(next.promise);
  const h = await fixture(read);
  try {
    await immediate(h.source);
    const live = await immediate(h.source);
    expect(transports(live)[0]).toMatchObject(values);
    await h.player.destroy();
    const frozen = await immediate(h.source);
    next.resolve({ ...values, smoothedRtt: 999 }); await flush(100);
    expect(await immediate(h.source)).toEqual(frozen);
    expect(transports(frozen)[0]).toMatchObject(values);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { next.resolve(values); await h.close(); }
});

it('treats a synchronous custom reader failure as unavailable', async () => {
  const h = await fixture();
  Object.defineProperty(h.client, 'getConnectionStats', { value: () => { throw new Error('failed'); } });
  try {
    await immediate(h.source);
    expect(transports(await immediate(h.source))[0]).toMatchObject({ connectionStatsStatus: 'unavailable' });
  } finally { await h.close(); }
});

it('returns the same bound reader on every access', async () => {
  const h = await fixture(async () => values);
  try {
    expect(typeof h.client.getConnectionStats).toBe('function');
    expect(h.client.getConnectionStats).toBe(h.client.getConnectionStats);
  }
  finally { await h.close(); }
});

it('does not start a queued refresh after synchronous destruction', async () => {
  const read = vi.fn(async () => values), h = await fixture(read);
  try {
    const report = h.source.getStats();
    const destroying = h.player.destroy();
    await report; await destroying; await flush(100);
    expect(read).not.toHaveBeenCalled();
    expect(transports(await immediate(h.source))[0]).toMatchObject({ connectionStatsStatus: 'not-read' });
  } finally { await h.close(); }
});

it.each(['before', 'after'] as const)('replaces a stale refresh and ignores its completion %s the replacement', async order => {
  const stale = deferred(), replacement = deferred();
  const read = vi.fn().mockResolvedValueOnce(values).mockReturnValueOnce(stale.promise).mockReturnValue(replacement.promise);
  const h = await fixture(read);
  let now = 100;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    await immediate(h.source);
    now = 200;
    const cached = transports(await immediate(h.source))[0];
    expect(cached).toMatchObject(values);
    now = 5_199;
    await immediate(h.source);
    expect(read).toHaveBeenCalledTimes(2);
    now = 5_200;
    const refreshing = transports(await immediate(h.source))[0];
    expect(read).toHaveBeenCalledTimes(3);
    expect(refreshing).toMatchObject({ ...values, connectionStatsReadMs: performance.timeOrigin + 100 });
    if (order === 'before') { stale.resolve({ ...values, smoothedRtt: 77 }); await flush(100); }
    replacement.resolve({ ...values, smoothedRtt: 99 }); await flush(100);
    if (order === 'after') { stale.resolve({ ...values, smoothedRtt: 77 }); await flush(100); }
    now = 5_300;
    expect(transports(await immediate(h.source))[0]).toMatchObject({ smoothedRtt: 99,
      connectionStatsReadMs: performance.timeOrigin + 5_200 });
  } finally { clock.mockRestore(); stale.resolve(values); replacement.resolve(values); await h.close(); }
});

it.each(['rejected', 'null'] as const)('retains completed connection values and their read time after a %s result', async result => {
  const read = vi.fn().mockResolvedValueOnce(values);
  if (result === 'null') read.mockResolvedValue(null);
  else read.mockRejectedValue(new DOMException('closed', 'InvalidStateError'));
  const h = await fixture(read);
  // A custom provider can return null without the browser adapter normalizing it.
  if (result === 'null') Object.defineProperty(h.client, 'getConnectionStats', { value: read });
  let now = 100;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    await immediate(h.source);
    now = 200;
    await immediate(h.source);
    now = 300;
    expect(transports(await immediate(h.source))[0]).toMatchObject({ ...values, connectionStatsStatus: 'unavailable',
      connectionStatsReadMs: performance.timeOrigin + 100 });
    now = 400;
    expect(transports(await immediate(h.source))[0]).toMatchObject({ ...values, connectionStatsStatus: 'unavailable',
      connectionStatsReadMs: performance.timeOrigin + 100 });
  } finally { clock.mockRestore(); await h.close(); }
});

it('timestamps each failed read when no connection values have completed', async () => {
  const read = vi.fn().mockRejectedValue(new Error('unavailable'));
  const h = await fixture(read);
  let now = 100;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    await immediate(h.source);
    now = 200;
    expect(transports(await immediate(h.source))[0]).toMatchObject({ connectionStatsStatus: 'unavailable',
      connectionStatsReadMs: performance.timeOrigin + 100 });
    now = 300;
    expect(transports(await immediate(h.source))[0]).toMatchObject({ connectionStatsStatus: 'unavailable',
      connectionStatsReadMs: performance.timeOrigin + 200 });
  } finally { clock.mockRestore(); await h.close(); }
});

it.each(['available', 'failed'] as const)('finishes one final refresh for a retired connection when %s', async result => {
  let notify!: (event: PlayerConnectionObservation) => void | Promise<void>;
  const pending = deferred();
  const read = vi.fn().mockReturnValueOnce(pending.promise);
  if (result === 'available') read.mockResolvedValue(values);
  else read.mockRejectedValue(new Error('closed'));
  const h = await fixture(read, player => {
    vi.spyOn(player, 'observeConnections').mockImplementation(listener => { notify = listener; return () => {}; });
  });
  try {
    await immediate(h.source);
    await notify({ kind: 'retired', connection: h.client });
    const snapshot = h.player.diagnosticSnapshot();
    vi.spyOn(h.player, 'diagnosticSnapshot').mockReturnValue({ ...snapshot, connections: [], subscriptions: [] });
    await immediate(h.source); expect(read).toHaveBeenCalledTimes(1);
    pending.resolve(values); await flush(100);
    await immediate(h.source); expect(read).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 3; i++) {
      expect(transports(await immediate(h.source))[0]).toMatchObject(values);
    }
    expect(read).toHaveBeenCalledTimes(2);
  } finally { vi.restoreAllMocks(); pending.resolve(values); await h.close(); }
});

it('carries the browser send-rate estimate into the transport report only when supplied', async () => {
  let rate: { estimatedSendRate?: number } = { estimatedSendRate: 1_234_567 };
  const h = await fixture(async () => ({ ...values, ...rate }));
  try {
    await immediate(h.source);
    expect(transports(await immediate(h.source))[0]).toHaveProperty('estimatedSendRate', 1_234_567);
    rate = { estimatedSendRate: 0 };
    await immediate(h.source);
    expect(transports(await immediate(h.source))[0]).toHaveProperty('estimatedSendRate', 0);
    rate = {};
    await immediate(h.source);
    expect(transports(await immediate(h.source))[0]).not.toHaveProperty('estimatedSendRate');
  } finally { await h.close(); }
});

it('removes a send-rate estimate withheld as null while retaining the other connection statistics', async () => {
  let estimatedSendRate: number | null = 1_234_567;
  const h = await fixture(async () => ({ ...values, estimatedSendRate }));
  try {
    await immediate(h.source);
    expect(transports(await immediate(h.source))[0]).toMatchObject({ ...values, estimatedSendRate: 1_234_567 });
    estimatedSendRate = null;
    await immediate(h.source);
    const entry = transports(await immediate(h.source))[0];
    expect(entry).toMatchObject(values);
    expect(entry).not.toHaveProperty('estimatedSendRate');
  } finally { await h.close(); }
});
