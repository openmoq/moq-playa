import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createControlCodec, ProtocolViolationError, SessionState, varint } from '@openmoq/transport';
import type { DraftVersion } from '@openmoq/transport';
import type { PlaybackEvent, RecoveryController } from '@openmoq/playback';
import { MoqtConnection } from '@openmoq/webtransport';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { flush } from '../../webtransport/src/testkit/loopback.js';
import { MoqtPlayer } from './player.js';
import { createStatsSource } from './stats-report.js';
import { CanvasRenderer } from '../../browser/src/canvas-renderer.js';
import { Player } from '../../playa/src/player.js';
import { type PlayerError } from './errors.js';
import type { VideoRendererLike } from './interfaces.js';

type Lifecycle = 'established' | 'draining' | 'peer close' | 'protocol violation' | 'transport lost';
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function fixture(draft: DraftVersion, lifecycle: Lifecycle, output?: VideoRendererLike, errorFilter?: (error: PlayerError) => PlayerError | null) {
  const pair = await connectedPair(draft, { serverSetup: { maxRequestUpdates: 100n } });
  pair.server.setLargestLocationProvider(() => ({ group: 0n, object: 0n }));
  const requests = new Map<string, bigint>();
  pair.server.onSubscribe = (id, _ns, name) => { requests.set(new TextDecoder().decode(name), id); };
  // Modeled renderer; transport, session, pipeline and recovery controller are real.
  const renderer: VideoRendererLike = output ?? { enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn(),
    onFirstFrame: null, onFrameRendered: null, onStall: null, freezeCount: 2, pauseCount: 1 };
  let now = 1_000_000;
  let failReplacement!: (error: Error) => void;
  const player = new MoqtPlayer({
    url: 'https://unused.example/moq', namespace: 'live', draftVersion: draft,
    // Source and built declarations have distinct private class members.
    connection: pair.client as unknown as MoqtConnection,
    catalogBootstrap: 'subscribe', disableAudio: true, livenessTimeoutMs: 0,
    ...(errorFilter ? { errorFilter } : {}),
    reconnectAttempts: 0, clock: { now: () => now }, createRenderer: () => renderer,
    createVideoDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: async () => {},
      reset: vi.fn(), queueDepth: 0, onFrame: null, onError: null, destroy: vi.fn() }),
    // Keep the draining connection current while replacement setup is pending.
    createConnection: () => new MoqtConnection(draft),
    createTransport: () => new Promise((_resolve, reject) => { failReplacement = reject; }),
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  });
  const errors = vi.fn(), closed = vi.fn(), stalls = vi.fn(), recoveries = vi.fn();
  player.on('error', errors); player.on('session_closed', closed);
  player.on('stall', stalls); player.on('recovery_action', recoveries);
  await player.load(); await flush(256);
  await pair.server.acceptSubscribe(requests.get('catalog')!, 100n);
  const stream = await pair.server.openSubgroup(100n, 0n, 0n, { publisherPriority: 128 });
  await pair.server.sendObject(stream, 0n, new TextEncoder().encode(JSON.stringify({ version: 1, tracks: [
    { name: 'video', role: 'video', packaging: 'loc', isLive: true, codec: 'avc1.640029',
      width: 640, height: 360, bitrate: 100000 },
  ] })));
  await pair.server.closeSubgroup(stream); await flush(256);
  expect(requests.get('video')).toBeDefined();
  await pair.server.acceptSubscribe(requests.get('video')!, 101n); await flush(256);
  expect(renderer.onStall).toBeTypeOf('function');
  expect(errors).not.toHaveBeenCalled();
  async function closeSession(lifecycle: Lifecycle) {
  if (lifecycle === 'transport lost') pair.a.failClosed(new Error('network lost'));
  if (lifecycle === 'peer close') {
    await pair.server.close(varint(0n), 'finished');
    // The loopback exposes each endpoint's transport closure independently.
    pair.a.close({ closeCode: 0, reason: 'finished' });
  }
  if (lifecycle === 'protocol violation') {
    // SUBSCRIBE_OK belongs on a request stream, never the session control stream.
    pair.b.uniOut[0]!.injectRead(createControlCodec(draft).encode({ type: 'SUBSCRIBE_OK',
      requestId: varint(requests.get('video')!), trackAlias: varint(101n), parameters: new Map() }));
  }
  if (lifecycle === 'draining') await pair.server.sendGoaway({ newSessionUri: '', requestId: 4n, timeout: 0n });
  await flush(256);
  const isClosed = lifecycle === 'peer close' || lifecycle === 'protocol violation' || lifecycle === 'transport lost';
  expect(pair.client.session.state).toBe(isClosed ? SessionState.CLOSED
    : lifecycle === 'draining' ? SessionState.DRAINING : SessionState.ESTABLISHED);
  if (lifecycle === 'protocol violation') expect(closed).toHaveBeenCalledWith(expect.objectContaining({ error: draft === 23 ? 0x303 : 3 }));
  }
  await closeSession(lifecycle);
  errors.mockClear();
  // Observe reset/escalation without replacing them; inject a pipeline recovery event
  // at its callback boundary to isolate the gap ladder from gap-detection policy.
  const internal = player as unknown as {
    videoPipeline: { reset(group?: bigint): void; onEvent(event: PlaybackEvent): void };
    recoveryController: RecoveryController; resetMediaClock(): void; consecutiveStallCount: number;
  };
  const reset = vi.spyOn(internal.videoPipeline, 'reset');
  const resetClock = vi.spyOn(internal, 'resetMediaClock');
  const evaluate = vi.spyOn(internal.recoveryController, 'evaluate');
  const update = vi.spyOn(pair.client, 'requestUpdate');
  const select = vi.spyOn(player, 'selectVideoTrack');
  return { player, pair, renderer, closed, closeSession, failReplacement: () => failReplacement(new Error('replacement refused')), internal, errors, stalls, recoveries, reset, resetClock, evaluate, update, select,
    async stall() { now += 600_000; renderer.onStall!(600); await flush(256); },
    async destroy() { await player.destroy(); await pair.client.close(); await pair.server.close(); },
  };
}

for (const draft of [18, 22, 23] as const) describe(`draft ${draft} session recovery`, () => {
  for (const lifecycle of ['peer close', 'protocol violation'] as const) {
    it.each([1, 3])(`ignores %i stalls after ${lifecycle}`, async count => {
      const f = await fixture(draft, lifecycle);
      try {
        for (let i = 0; i < count; i++) await f.stall();
        expect(f.stalls).not.toHaveBeenCalled();
        expect(f.player.stats.stallCount).toBe(0);
        expect.soft(f.recoveries).not.toHaveBeenCalled();
        expect.soft(f.update).not.toHaveBeenCalled();
        expect.soft(f.errors).not.toHaveBeenCalled();
        expect.soft(f.reset).not.toHaveBeenCalled();
        expect.soft(f.resetClock).not.toHaveBeenCalled();
        expect.soft(f.evaluate).not.toHaveBeenCalled();
        expect(f.select).not.toHaveBeenCalled();
        expect(f.internal.consecutiveStallCount).toBe(0);
      } finally { await f.destroy(); }
    });
    it(`does not resubscribe from the gap ladder after ${lifecycle}`, async () => {
      const f = await fixture(draft, lifecycle);
      try {
        f.internal.videoPipeline.onEvent({ type: 'recovery', action: { type: 'resubscribe', startGroup: 7n } });
        await flush(256);
        expect(f.recoveries).not.toHaveBeenCalled();
        expect.soft(f.update).not.toHaveBeenCalled();
        expect.soft(f.errors).not.toHaveBeenCalled();
      } finally { await f.destroy(); }
    });
  }
  for (const lifecycle of ['established', 'draining'] as const) {
    it(`resets and updates on three stalls while ${lifecycle}`, async () => {
      const f = await fixture(draft, lifecycle);
      try {
        for (let i = 0; i < 3; i++) await f.stall();
        expect(f.stalls).toHaveBeenCalledTimes(3);
        expect(f.player.stats.stallCount).toBe(3);
        expect(f.reset).toHaveBeenCalledTimes(3); expect(f.resetClock).toHaveBeenCalledTimes(3);
        expect(f.evaluate).toHaveBeenCalledTimes(2);
        expect(f.recoveries.mock.calls.map(([event]) => event.action)).toEqual([
          { type: 'skip_forward' }, { type: 'skip_forward' }, { type: 'jump_to_live', trigger: 'stalls' },
        ]);
        expect(f.update).toHaveBeenCalledTimes(3);
        expect(f.errors).not.toHaveBeenCalled();
      } finally { await f.destroy(); }
    });
  }
});

for (const lifecycle of ['peer close', 'transport lost', 'protocol violation'] as const) {
  it(`terminates before notifying observers after ${lifecycle}`, async () => {
    const f = await fixture(22, 'established');
    try {
      f.player.play();
      const tick = vi.spyOn(f.player, 'tick');
      const unsubscribe = vi.spyOn(f.pair.client, 'unsubscribe');
      const subscribe = vi.spyOn(f.pair.client, 'subscribe');
      const observed: string[] = [];
      f.player.on('session_closed', () => { observed.push(f.player.state); });
      await f.closeSession(lifecycle);
      expect.soft(f.player.state).toBe('error');
      expect.soft(observed).toEqual(['error']);
      expect.soft(f.closed).toHaveBeenCalledOnce();
      expect.soft(f.errors.mock.calls.map(([e]) => [e.error.severity, e.error.source])).toEqual([['fatal', 'connection']]);
      expect.soft(() => f.player.pause()).toThrow();
      expect.soft(() => f.player.play()).toThrow();
      await expect.soft(f.player.selectVideoTrack('video')).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(2000);
      expect.soft(tick).not.toHaveBeenCalled();
      expect.soft(f.update).not.toHaveBeenCalled();
      expect.soft(subscribe).not.toHaveBeenCalled();
      expect.soft(unsubscribe).not.toHaveBeenCalled();
      expect.soft(f.errors).toHaveBeenCalledOnce();
    } finally { await f.destroy(); }
  });
}

it('retains numbers and close details across every stats surface', async () => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  const canvas = { width: 1, height: 1, getContext: () => ({ canvas, drawImage() {} }) };
  const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement);
  const f = await fixture(22, 'established', renderer);
  try {
    f.player.play();
    for (let i = 0; i < 32; i++) {
      await vi.advanceTimersByTimeAsync(33);
      renderer.enqueue({ timestamp: 0, close() {} }, 0); renderer.renderTick(0);
    }
    const source = createStatsSource(f.player);
    await source.getStats();
    await f.closeSession('peer close');
    const stats = f.player.stats, diagnostics = f.player.diagnosticSnapshot(), report = await source.getStats();
    expect([...report.values()].find(value => value.type === 'moq-session')).toMatchObject({ close: { code: 0, reason: 'finished' } });
    expect(report.get('video-playout')).toMatchObject({ freezeCount: 0, pauseCount: 0 });
    await vi.advanceTimersByTimeAsync(5000);
    await f.stall();
    expect.soft(f.player.stats).toEqual(stats);
    expect.soft(f.player.diagnosticSnapshot()).toEqual(diagnostics);
    expect.soft(await source.getStats()).toEqual(report);
    expect.soft(await createStatsSource(f.player).getStats()).toEqual(report);
  } finally { await f.destroy(); }
});

it('stops facade periodic work and refuses play after a clean close', async () => {
  const f = await fixture(22, 'established');
  // Browser presentation is modeled; engine and transport are real.
  vi.stubGlobal('document', { hidden: true, removeEventListener: vi.fn() });
  vi.stubGlobal('MediaSource', class {});
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const facade = new Player(null, { url: 'https://unused.example/moq', namespace: 'live',
    audioActivation: 'gesture', canvas: {} as HTMLCanvasElement,
    video: { volume: 1, muted: false, hidden: true } as HTMLVideoElement, moqtPlayerConfig: { logLevel: 'none' } });
  // Install the loopback engine and exercise the real facade listeners and methods.
  const internal = facade as unknown as { engine: MoqtPlayer; wireEngineEvents(): void;
    renderer: { start(): void; stop(): void }; timeCtrl: { start(): void; stop(): void }; statsTimer: unknown };
  await internal.engine.destroy();
  internal.engine = f.player;
  internal.renderer = { start: vi.fn(), stop: vi.fn() };
  internal.wireEngineEvents();
  const stopTime = vi.spyOn(internal.timeCtrl, 'stop');
  try {
    facade.play();
    await f.closeSession('peer close');
    const stats = facade.stats;
    expect.soft(facade.state).toBe('error');
    expect.soft(() => facade.play()).toThrow();
    expect.soft(facade.state).toBe('error');
    expect.soft(internal.renderer.stop).toHaveBeenCalledOnce();
    expect.soft(stopTime).toHaveBeenCalledOnce();
    const updates = vi.fn(); facade.on('stats', updates); facade.on('timeupdate', updates);
    await vi.advanceTimersByTimeAsync(5000);
    expect.soft(updates).not.toHaveBeenCalled();
    expect.soft(facade.stats).toEqual(stats);
  } finally { internal.renderer = null as unknown as typeof internal.renderer; await facade.destroy(); await f.destroy(); }
});

for (const lifecycle of ['peer close', 'transport lost'] as const) {
  it(`holds ${lifecycle} during replacement and reports both facts if replacement fails`, async () => {
    const f = await fixture(22, 'established');
    try {
      f.player.play();
      await f.closeSession('draining');
      await f.closeSession(lifecycle);
      expect(f.player.state).toBe('playing');
      expect(f.closed).not.toHaveBeenCalled();
      expect(f.errors).not.toHaveBeenCalled();
      const observed: string[] = [];
      f.player.on('error', e => { if (e.error.severity === 'fatal') observed.push(f.player.state); });
      f.player.on('session_closed', () => { observed.push(f.player.state); });
      f.failReplacement(); await flush(512);
      expect.soft(f.player.state).toBe('error');
      expect.soft(f.closed).toHaveBeenCalledOnce();
      expect.soft(f.errors.mock.calls.filter(([e]) => e.error.severity === 'fatal')).toHaveLength(1);
      expect.soft(observed).toEqual(['error', 'error']);
    } finally { await f.destroy(); }
  });
}

for (const path of ['transport', 'control', 'request'] as const) {
  it(`commits terminal work before the ${path} fatal listener`, async () => {
    const f = await fixture(path === 'control' ? 16 : 22, 'established');
    // Inspect scheduling ownership at the public notification boundary.
    const p = f.player as unknown as { tickInterval: unknown; watchdog: { activeExpectations: unknown[] }; activeSubscriptions: Map<bigint, unknown> };
    const unsubscribe = vi.spyOn(f.pair.client, 'unsubscribe');
    const seen: unknown[] = [];
    f.player.play();
    f.player.on('error', e => {
      if (e.error.severity === 'fatal') seen.push([f.player.state, p.tickInterval, p.watchdog.activeExpectations.length, p.activeSubscriptions.size]);
    });
    try {
      if (path === 'transport') f.pair.a.failClosed(new Error('network lost'));
      else if (path === 'control') f.pair.a.bidiOut[0]!.in.reset(7);
      // Exercise the real outbound request-error owner with a protocol violation.
      else (f.pair.client as unknown as { reportStreamError(error: Error): void }).reportStreamError(new ProtocolViolationError('message after terminal response'));
      await flush(256);
      expect.soft(seen).toEqual([['error', null, 0, 0]]);
      const stats = f.player.stats;
      expect.soft(() => f.player.pause()).toThrow(); expect.soft(() => f.player.play()).toThrow();
      await vi.advanceTimersByTimeAsync(2500);
      expect.soft(f.player.stats).toEqual(stats);
      expect.soft(f.update).not.toHaveBeenCalled(); expect.soft(unsubscribe).not.toHaveBeenCalled();
      expect.soft(f.errors).toHaveBeenCalledOnce(); expect.soft(f.closed).toHaveBeenCalledOnce();
    } finally { await f.destroy(); }
  });
}

it.each(['transport', 'control', 'request'] as const)('retains the close notification when a %s fatal listener destroys playback', async path => {
  const f = await fixture(path === 'control' ? 16 : 22, 'established'); f.player.play();
  let destruction: Promise<void> | undefined;
  f.player.on('error', e => {
    if (e.error.severity !== 'fatal') return;
    if (path === 'request') {
      expect.soft(f.pair.client.session.state).toBe(SessionState.CLOSED);
      // A closed SDK session still owns a queued close notification.
      const p = f.player as unknown as { pendingConnectionClose: { promise: Promise<void> } | null };
      expect.soft(p.pendingConnectionClose).not.toBeNull();
    }
    destruction = f.player.destroy();
  });
  try {
    if (path === 'transport') f.pair.a.failClosed(new Error('network lost'));
    else if (path === 'control') f.pair.a.bidiOut[0]!.in.reset(7);
    else (f.pair.client as unknown as { reportStreamError(error: Error): void }).reportStreamError(new ProtocolViolationError('message after terminal response'));
    await flush(256); await vi.advanceTimersByTimeAsync(2500); await destruction;
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.errors).toHaveBeenCalledOnce();
  } finally { await f.destroy(); }
});

for (const mode of ['suppress', 'downgrade', 'control', 'request'] as const) {
  it(`stops the facade before filtering a ${mode} fatal and refuses allocation on play`, async () => {
    const filter = vi.fn((error: PlayerError): PlayerError | null => mode === 'suppress' ? null : mode === 'downgrade' ? { ...error, severity: 'degraded' } : error);
    const f = await fixture(mode === 'control' ? 16 : 22, 'established', undefined, filter);
    vi.stubGlobal('document', { hidden: true, removeEventListener: vi.fn() });
    vi.stubGlobal('MediaSource', class {}); vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1)); vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const facade = new Player(null, { url: 'https://unused.example/moq', namespace: 'live', audioActivation: 'gesture',
      canvas: {} as HTMLCanvasElement, video: { volume: 1, muted: false, hidden: true } as HTMLVideoElement, moqtPlayerConfig: { logLevel: 'none' } });
    // Model browser resources, preserving the real facade listeners and engine.
    const p = facade as unknown as { engine: MoqtPlayer; wireEngineEvents(): void; renderer: { start(): void; stop(): void } | null;
      timeCtrl: { stop(): void }; statsTimer: unknown; ensureAudioContext(): void; options: { audioActivation: string } };
    await p.engine.destroy(); p.engine = f.player; p.renderer = { start: vi.fn(), stop: vi.fn() }; p.wireEngineEvents();
    const allocate = vi.spyOn(p, 'ensureAudioContext').mockImplementation(() => {}), stop = vi.spyOn(p.timeCtrl, 'stop');
    try {
      facade.play(); p.options.audioActivation = 'auto';
      if (mode === 'control') f.pair.a.bidiOut[0]!.in.reset(7);
      else if (mode === 'request') (f.pair.client as unknown as { reportStreamError(error: Error): void }).reportStreamError(new ProtocolViolationError('message after terminal response'));
      else f.pair.a.failClosed(new Error('network lost'));
      await flush(256);
      expect.soft(facade.state).toBe('error'); expect.soft(p.renderer.stop).toHaveBeenCalled(); expect.soft(stop).toHaveBeenCalled();
      expect.soft(() => facade.play()).toThrow(); expect.soft(allocate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2500);
      expect.soft(filter).toHaveBeenCalledTimes(1); expect.soft(() => facade.play()).toThrow(); expect.soft(allocate).not.toHaveBeenCalled();
    } finally { p.renderer = null; await facade.destroy(); await f.destroy(); }
  });
}

it('preserves the close fatal after a nonterminal request error', async () => {
  const f = await fixture(22, 'established');
  try {
    f.player.play();
    // Exercise the adapter's request-stream callback without ending its session.
    (f.pair.client as unknown as { reportStreamError(error: Error): void }).reportStreamError(new Error('request reset'));
    expect(f.player.state).toBe('playing'); expect(f.errors).toHaveBeenCalledOnce();
    f.errors.mockClear();
    await f.closeSession('peer close');
    expect(f.errors).toHaveBeenCalledOnce();
    expect(f.closed).toHaveBeenCalledOnce(); expect(f.player.state).toBe('error');
  } finally { await f.destroy(); }
});
