/**
 * Media-liveness integration tests — starvation detection + restart ladder.
 *
 * The gap detector handles gaps BETWEEN arrivals; these tests prove the
 * player handles NO arrivals: REQUEST_UPDATE refresh, escalation to full
 * resubscribe, fatal MEDIA_STARVED after the ladder is exhausted, the
 * stream-reset shortened fuse, and the quiet paths (benign resets,
 * pause/resume, destroy mid-incident).
 *
 * Refusal deadlines use fake timers including performance.now. Other cases
 * use millisecond-scale liveness settings.
 *
 * @module
 */

import { describe, it, expect, vi } from 'vitest';
import { MoqtPlayer } from './player.js';
import { PlayerErrorCode } from './errors.js';
import { PlayerState } from './state.js';
import type { MoqtPlayerConfig } from './config.js';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { ControlMessage, DataStreamHeader, MoqtObject } from '@openmoq/transport';
import { varint } from '@openmoq/transport';
import type { DataStreamTerminal } from '@openmoq/webtransport';

// ─── Mock adapter (thin copy of the player.test.ts harness) ──────────

function createMockAdapter() {
  let nextRequestId = 1n;
  const adapter: any = {
    session: { state: 'established', close: vi.fn(() => []), getSubscription: vi.fn(() => ({ state: 'established' })) },
    onMessage: null,
    onClose: null,
    onError: null,
    onDataStream: null,
    onObject: null,
    onStreamClosed: null,
    onDatagram: null,
    onNamespaceMessage: null,
    onQlogEvent: null,
    _connectResolve: null as (() => void) | null,
    connect: vi.fn(() => new Promise<void>((resolve) => { adapter._connectResolve = resolve; })),
    subscribe: vi.fn(async () => varint(nextRequestId++)),
    requestUpdate: vi.fn(async () => varint(nextRequestId++)),
    unsubscribe: vi.fn(async () => {}),
    fetch: vi.fn(async () => varint(nextRequestId++)),
    fetchCancel: vi.fn(async () => {}),
    // Mirrors the real contract: the pre-send ownership hook fires between
    // request-ID allocation and wire emission, so a caller can register before
    // any response (or a request-stream GOAWAY) can be handled.
    trackStatus: vi.fn(async (_ns: unknown, _n: unknown, opts?: { onRequestId?: (id: bigint) => void }) => {
      const requestId = varint(nextRequestId++);
      opts?.onRequestId?.(BigInt(requestId));
      return requestId;
    }),
    subscribeNamespace: vi.fn(async () => varint(nextRequestId++)),
    cancelNamespace: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    _triggerMessage: (msg: ControlMessage) => adapter.onMessage?.(msg),
    _triggerObject: (streamId: bigint, obj: MoqtObject) => adapter.onObject?.(streamId, obj),
    _triggerDataStream: (streamId: bigint, header: DataStreamHeader) => adapter.onDataStream?.(streamId, header),
    /**
     * Ordinary calls default to the terminal their error code implies: no error
     * means a peer FIN, a numeric error means a peer reset. Ambiguity tests pass
     * the kind explicitly — the player accepts only 'fin' as completion evidence,
     * so an unclassified call would silently stop being a clean FIN.
     */
    _triggerStreamClosed: (streamId: bigint, error?: number, terminal?: DataStreamTerminal) =>
      adapter.onStreamClosed?.(streamId, error, terminal ?? (error === undefined ? 'fin' : 'reset')),
  };
  return adapter;
}

const CATALOG_JSON = JSON.stringify({
  version: 1,
  tracks: [
    {
      name: 'video', packaging: 'loc', isLive: true, role: 'video',
      renderGroup: 1, codec: 'av01.0.08M.10', width: 1920, height: 1080, bitrate: 1_500_000,
    },
    {
      name: 'audio', packaging: 'loc', isLive: true, role: 'audio',
      renderGroup: 1, codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32000,
    },
  ],
});

/** Millisecond-scale liveness config so tests run in a few hundred ms. */
const FAST_LIVENESS = {
  livenessTimeoutMs: 60,
  livenessResetProbeMs: 40,
  livenessMaxRestarts: 2,
  livenessRestartBackoffMs: 20,
  livenessHealthyResetMs: 10_000,
} as const;

function createConfig(
  adapter: ReturnType<typeof createMockAdapter>,
  overrides?: Partial<MoqtPlayerConfig>,
): MoqtPlayerConfig {
  return {
    url: 'https://relay.example.com/moq',
    namespace: 'live/broadcast',
    createTransport: vi.fn(async () => ({}) as any),
    createConnection: () => adapter as unknown as MoqtConnection,
    // Liveness suites pin pre-bootstrap catalog behavior (legacy escape hatch).
    catalogBootstrap: 'subscribe',
    ...FAST_LIVENESS,
    ...overrides,
  };
}

const VIDEO_ALIAS = 50n;
const AUDIO_ALIAS = 51n;

/**
 * Boot to PLAYING with media subscriptions established under server-assigned
 * aliases (video reqId=2→alias 50, audio reqId=3→alias 51).
 */
async function startPlaying(
  adapter: ReturnType<typeof createMockAdapter>,
  overrides?: Partial<MoqtPlayerConfig>,
): Promise<{ player: MoqtPlayer; videoReqId: ReturnType<typeof varint> }> {
  const player = new MoqtPlayer(createConfig(adapter, overrides));
  const loadPromise = player.load();
  if (vi.isFakeTimers()) {
    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(adapter.connect).toHaveBeenCalled();
  } else await vi.waitFor(() => expect(adapter.connect).toHaveBeenCalled());
  adapter._connectResolve?.();
  await loadPromise;

  const catalogReqId = await adapter.subscribe.mock.results[0]?.value;
  adapter._triggerMessage({
    type: 'SUBSCRIBE_OK', requestId: catalogReqId, trackAlias: catalogReqId, parameters: new Map(),
  } as unknown as ControlMessage);
  adapter._triggerObject(0n, {
    kind: 'data', trackAlias: catalogReqId, groupId: varint(0), subgroupId: varint(0),
    objectId: varint(0), payload: new TextEncoder().encode(CATALOG_JSON),
  } as MoqtObject);
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((r) => setTimeout(r, 0)); // media subscribes are async

  const videoReqId = await adapter.subscribe.mock.results[1]?.value;
  const audioReqId = await adapter.subscribe.mock.results[2]?.value;
  adapter._triggerMessage({
    type: 'SUBSCRIBE_OK', requestId: videoReqId, trackAlias: varint(VIDEO_ALIAS),
    parameters: new Map(), trackExtensions: [],
  } as unknown as ControlMessage);
  adapter._triggerMessage({
    type: 'SUBSCRIBE_OK', requestId: audioReqId, trackAlias: varint(AUDIO_ALIAS),
    parameters: new Map(), trackExtensions: [],
  } as unknown as ControlMessage);

  player.play();
  expect(player.state).toBe(PlayerState.PLAYING);
  return { player, videoReqId };
}

let nextObjectId = 0n;
/** Deliver one video object (arms/stamps the liveness monitor). */
function feedVideo(adapter: ReturnType<typeof createMockAdapter>, streamId = 0n): void {
  adapter._triggerObject(streamId, {
    kind: 'data', trackAlias: varint(VIDEO_ALIAS), groupId: varint(0), subgroupId: varint(0),
    objectId: varint(nextObjectId++), payload: new Uint8Array([0xaa, 0xbb]),
  } as MoqtObject);
}

function subgroupHeader(trackAlias: bigint): DataStreamHeader {
  return {
    type: 'subgroup',
    header: {
      typeByte: 0x10, trackAlias, groupId: 0n, subgroupId: 0n,
      publisherPriority: 128, hasExtensions: false, isEndOfGroup: false,
    },
  } as DataStreamHeader;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Tests ───────────────────────────────────────────────────────────

describe('media liveness (starvation detection + restart ladder)', () => {
  it('starved track → REQUEST_UPDATE refresh (NextGroupStart) + track_restart event', async () => {
    const adapter = createMockAdapter();
    const { player, videoReqId } = await startPlaying(adapter);
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter); // arm
    // …then silence. Starvation fires after livenessTimeoutMs.
    await vi.waitFor(() => expect(adapter.requestUpdate).toHaveBeenCalled(), { timeout: 2_000 });

    expect(adapter.requestUpdate).toHaveBeenCalledWith(
      videoReqId,
      expect.objectContaining({ subscriptionFilter: { type: 'NextGroupStart' } }),
    );
    expect(recoveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'track_restart', mediaType: 'video', trackName: 'video', attempt: 1 }),
    ]));

    expect(player.stats.recoveryActionCount).toBe(recoveries.length);
    feedVideo(adapter); // delivery resumes — ladder ends quietly
    await player.destroy();
  });

  it('refresh failure (draft-18 dead request stream) escalates to full resubscribe in the same attempt', async () => {
    const adapter = createMockAdapter();
    adapter.requestUpdate.mockRejectedValue(
      new Error('requestUpdate: no open draft-18 request stream for request 2'));
    const { player, videoReqId } = await startPlaying(adapter);

    feedVideo(adapter);
    // Attempt 1: refresh throws → unsubscribe dead sub + fresh SUBSCRIBE for "video".
    await vi.waitFor(() => expect(adapter.unsubscribe).toHaveBeenCalledWith(videoReqId), { timeout: 2_000 });
    await vi.waitFor(() => {
      const names = adapter.subscribe.mock.calls.map(
        (c: any[]) => new TextDecoder().decode(c[1] as Uint8Array));
      // catalog + video + audio + liveness resubscribe of video
      expect(names.filter((n: string) => n === 'video').length).toBeGreaterThanOrEqual(2);
    }, { timeout: 2_000 });

    // Recover on the NEW subscription (optimistically registered under its reqId).
    const newReqId = await adapter.subscribe.mock.results.at(-1)?.value;
    adapter._triggerObject(0n, {
      kind: 'data', trackAlias: newReqId, groupId: varint(1), subgroupId: varint(0),
      objectId: varint(0), payload: new Uint8Array([0xcc]),
    } as MoqtObject);
    await sleep(50);
    expect(player.state).toBe(PlayerState.PLAYING); // no fatal — recovered
    await player.destroy();
  });

  it('audio liveness resubscribe retains the configured audio priority', async () => {
    const adapter = createMockAdapter();
    adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
    const { player } = await startPlaying(adapter, { subscriberPriority: 64, audioSubscriberPriority: 7 });
    try {
      adapter._triggerObject(0n, {
        kind: 'data', trackAlias: varint(AUDIO_ALIAS), groupId: varint(0), subgroupId: varint(0),
        objectId: varint(0), payload: new Uint8Array([0x48, 1, 2]),
      } as MoqtObject);
      const audioCalls = () => adapter.subscribe.mock.calls.filter(
        (call: unknown[]) => new TextDecoder().decode(call[1] as Uint8Array) === 'audio');
      await vi.waitFor(() => expect(audioCalls().length).toBeGreaterThanOrEqual(2), { timeout: 2_000 });
      expect(audioCalls()[1][2]).toEqual(expect.objectContaining({ subscriberPriority: 7n }));
    } finally { await player.destroy(); }
  });

  it('exhausted ladder → fatal MEDIA_STARVED + ERROR state', async () => {
    const adapter = createMockAdapter();
    adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
    const { player } = await startPlaying(adapter);
    const errors: any[] = [];
    player.on('error', (e) => errors.push(e.error));

    feedVideo(adapter); // arm, then permanent silence — resubscribes never deliver
    await vi.waitFor(() => {
      expect(errors.some((e) => e.code === PlayerErrorCode.MEDIA_STARVED)).toBe(true);
    }, { timeout: 3_000 });

    const starved = errors.find((e) => e.code === PlayerErrorCode.MEDIA_STARVED);
    expect(starved.severity).toBe('fatal');
    expect(starved.source).toBe('connection');
    expect(player.state).toBe(PlayerState.ERROR);
    await player.destroy();
  });

  describe('restarts the peer refuses but permits retrying (e.g. a relay whose upstream is down)', () => {
    /** Refuse every later SUBSCRIBE for `name` until `refusing()` turns false. */
    function refuseResubscribes(adapter: any, name: string, refusing: () => boolean, retryInterval = 1n, sentAt: number[] = []) {
      const original = adapter.subscribe.getMockImplementation();
      adapter.subscribe.mockImplementation(async (ns: unknown, n: Uint8Array, opts: unknown) => {
        const id = await original(ns, n, opts);
        if (new TextDecoder().decode(n) === name) sentAt.push(performance.now());
        if (new TextDecoder().decode(n) === name && refusing()) {
          setTimeout(() => adapter._triggerMessage({ type: 'REQUEST_ERROR', requestId: id, errorCode: varint(0),
            retryInterval: varint(retryInterval), errorReason: 'origin unreachable' } as unknown as ControlMessage), 0);
        }
        return id;
      });
    }
    const videoSubscribes = (adapter: any) => adapter.subscribe.mock.calls.filter(
      (c: any[]) => new TextDecoder().decode(c[1] as Uint8Array) === 'video').length;

    it.each([false, true])('charges retryable refusals by elapsed attempts (recover=%s)', async (recover) => {
      const adapter = createMockAdapter();
      adapter.session.draftVersion = adapter.draftVersion = 18;
      adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
      const { player } = await startPlaying(adapter, {
        livenessTimeoutMs: 1_000, livenessMaxRestarts: 3, livenessRestartBackoffMs: 20,
      });
      const errors: { code: number; message: string }[] = [];
      const attempts: number[] = [];
      player.on('error', e => errors.push(e.error));
      player.on('recovery_action', e => { if (e.action.type === 'track_restart') attempts.push(e.action.attempt); });
      try {
        let refusing = true;
        const sentAt: number[] = [];
        refuseResubscribes(adapter, 'video', () => refusing, 101n, sentAt);
        feedVideo(adapter);
        await vi.advanceTimersByTimeAsync(2_800);
        expect(player.state).toBe(PlayerState.PLAYING);
        expect(attempts).toContain(2);
        expect(videoSubscribes(adapter)).toBeGreaterThan(3);
        if (recover) {
          refusing = false;
          const original = adapter.subscribe.getMockImplementation()!;
          adapter.subscribe.mockImplementation(async (...args: unknown[]) => {
            const id = await original(...args);
            setTimeout(() => {
              adapter._triggerMessage({ type: 'SUBSCRIBE_OK', requestId: id, trackAlias: varint(60n), parameters: new Map(), trackExtensions: [] } as unknown as ControlMessage);
              adapter._triggerObject(0n, { kind: 'data', trackAlias: varint(60n), groupId: varint(5), subgroupId: varint(0),
                objectId: varint(0), payload: new Uint8Array([0xcc]) } as MoqtObject);
            }, 0);
            return id;
          });
        }
        await vi.advanceTimersByTimeAsync(recover ? 700 : 6_000);
        for (let i = 1; i < sentAt.length; i++) expect(sentAt[i]! - sentAt[i - 1]!).toBeGreaterThanOrEqual(100);
        if (recover) {
          expect(errors.some(e => e.code === PlayerErrorCode.MEDIA_STARVED)).toBe(false);
          expect(player.state).toBe(PlayerState.PLAYING);
        } else {
          expect(errors.find(e => e.code === PlayerErrorCode.MEDIA_STARVED)?.message).toMatch(/refused.*code=0x0/);
          expect(player.state).toBe(PlayerState.ERROR);
        }
      } finally { await player.destroy(); vi.useRealTimers(); }
    });

    it.each([
      [16, 0n, 0n, 1],
      [14, 1n, 0n, 2],
      [18, 0x34n, 1n, 2],
      [16, 0n, 60_001n, 1],
    ])('bounds refusal retries on draft %s with code %s and interval %s', async (draft, code, interval, count) => {
      const adapter = createMockAdapter();
      adapter.session.draftVersion = adapter.draftVersion = draft;
      adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
      const { player } = await startPlaying(adapter, { livenessTimeoutMs: 100, livenessMaxRestarts: count });
      const errors: { code: number; message: string }[] = [];
      let firstRestartAt = -1, fatalAt = -1;
      player.on('recovery_action', e => { if (e.action.type === 'track_restart' && firstRestartAt < 0) firstRestartAt = performance.now(); });
      player.on('error', e => { errors.push(e.error); if (e.error.code === PlayerErrorCode.MEDIA_STARVED) fatalAt = performance.now(); });
      try {
        const original = adapter.subscribe.getMockImplementation()!;
        adapter.subscribe.mockImplementation(async (...args: unknown[]) => {
          const id = await original(...args);
          setTimeout(() => adapter._triggerMessage({ type: 'REQUEST_ERROR', requestId: id,
            errorCode: varint(code), retryInterval: varint(interval), errorReason: 'unavailable' } as unknown as ControlMessage), 0);
          return id;
        });
        feedVideo(adapter);
        await vi.advanceTimersByTimeAsync(450);
        expect(errors.some(e => e.code === PlayerErrorCode.MEDIA_STARVED)).toBe(true);
        expect(videoSubscribes(adapter)).toBe(1 + count);
        if (interval === 60_001n) expect(fatalAt - firstRestartAt).toBe(100);
      } finally { await player.destroy(); vi.useRealTimers(); }
    });
  });

  it('a data-stream reset shortens the fuse — starvation fires long before the full timeout', async () => {
    const adapter = createMockAdapter();
    // Full timeout far away (5s): only the reset fuse (40ms) can fire below.
    const { player } = await startPlaying(adapter, { livenessTimeoutMs: 5_000 });
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    adapter._triggerDataStream(7n, subgroupHeader(VIDEO_ALIAS));
    feedVideo(adapter, 7n); // arm
    adapter._triggerStreamClosed(7n, 0x1); // reset, and no successor ever delivers

    await vi.waitFor(() => {
      expect(recoveries.some((a) => a.type === 'track_restart')).toBe(true);
    }, { timeout: 2_000 });
    feedVideo(adapter); // recover
    await player.destroy();
  });

  it('OUR OWN discard does not shorten the fuse — only a peer reset does', async () => {
    // The reset fuse exists because a peer reset means objects were lost. We
    // cancel streams routinely (PUBLISH_DONE teardown, STOP_SENDING, track
    // switches); treating that as evidence of loss restarts a healthy track.
    const adapter = createMockAdapter();
    const { player } = await startPlaying(adapter, { livenessTimeoutMs: 5_000 });
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    adapter._triggerDataStream(7n, subgroupHeader(VIDEO_ALIAS));
    feedVideo(adapter, 7n); // arm
    // A numeric value alongside a local discard: the adapter holds the code
    // back today, so this pins the player at its own callback boundary.
    adapter._triggerStreamClosed(7n, 0x1, 'local-discard');

    // The reset fuse is 40ms and the full timeout is 5s — well clear.
    await sleep(300);
    expect(recoveries.filter((a) => a.type === 'track_restart')).toHaveLength(0);
    await player.destroy();
  });

  it('benign reset with a flowing successor stream triggers nothing', async () => {
    const adapter = createMockAdapter();
    const { player } = await startPlaying(adapter);
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    adapter._triggerDataStream(7n, subgroupHeader(VIDEO_ALIAS));
    const feeder = setInterval(() => feedVideo(adapter), 15);
    await sleep(40);
    adapter._triggerStreamClosed(7n, 0x1); // group-end style reset; objects keep flowing
    await sleep(200);
    clearInterval(feeder);

    expect(recoveries.filter((a) => a.type === 'track_restart')).toHaveLength(0);
    expect(adapter.requestUpdate).not.toHaveBeenCalled();
    await player.destroy();
  });

  it('fetch stream resets never touch track liveness', async () => {
    const adapter = createMockAdapter();
    const { player } = await startPlaying(adapter, { livenessTimeoutMs: 5_000 });
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter); // arm
    adapter._triggerDataStream(9n, {
      type: 'fetch', header: { typeByte: 0x05, requestId: 77n },
    } as unknown as DataStreamHeader);
    adapter._triggerStreamClosed(9n, 0x1);

    await sleep(150); // fuse (40ms) would have fired by now if mis-wired
    expect(recoveries.filter((a) => a.type === 'track_restart')).toHaveLength(0);
    await player.destroy();
  });

  it('a liveness resubscribe is never attributed to peer backpressure', async () => {
    // The liveness ladder and the PUBLISH_DONE path share one replacement
    // helper. A local starvation incident must not publish
    // `track_resubscribe { trigger: 'too_far_behind' }`, which would tell the
    // application the peer signalled backpressure when it did not.
    const adapter = createMockAdapter();
    adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
    const { player } = await startPlaying(adapter);
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter);
    await vi.waitFor(() => {
      expect(recoveries.some((a) => a.type === 'track_restart')).toBe(true);
    }, { timeout: 2_000 });
    // Let the ladder escalate to a full resubscribe.
    await sleep(300);

    expect(recoveries.filter((a) => a.type === 'track_resubscribe')).toHaveLength(0);
    expect(recoveries.some((a) => a.trigger === 'too_far_behind')).toBe(false);
    await player.destroy();
  });

  it('destroy() during a starvation incident stays quiet — no MEDIA_STARVED', async () => {
    const adapter = createMockAdapter();
    adapter.requestUpdate.mockRejectedValue(new Error('request stream gone'));
    const { player } = await startPlaying(adapter);
    const errors: any[] = [];
    player.on('error', (e) => errors.push(e.error));
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter);
    await vi.waitFor(() => {
      expect(recoveries.some((a) => a.type === 'track_restart')).toBe(true);
    }, { timeout: 2_000 });

    await player.destroy(); // intentional teardown mid-ladder
    await sleep(300);       // long enough for the ladder to have exhausted
    expect(errors.some((e) => e.code === PlayerErrorCode.MEDIA_STARVED)).toBe(false);
    expect(player.state).toBe(PlayerState.ENDED);
  });

  it('pause → resume does not read the pause as starvation', async () => {
    const adapter = createMockAdapter();
    const { player } = await startPlaying(adapter);
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter); // arm
    player.pause();
    await sleep(150);   // well past livenessTimeoutMs, but PAUSED
    player.play();
    await sleep(150);   // resumed; stamps were cleared — tracks re-arm on next arrival

    expect(recoveries.filter((a) => a.type === 'track_restart')).toHaveLength(0);
    await player.destroy();
  });

  it('livenessTimeoutMs: 0 disables monitoring entirely', async () => {
    const adapter = createMockAdapter();
    const { player } = await startPlaying(adapter, { livenessTimeoutMs: 0 });
    const recoveries: any[] = [];
    player.on('recovery_action', (e) => recoveries.push(e.action));

    feedVideo(adapter);
    await sleep(250); // many times the (disabled) timeout
    expect(recoveries.filter((a) => a.type === 'track_restart')).toHaveLength(0);
    expect(adapter.requestUpdate).not.toHaveBeenCalled();
    await player.destroy();
  });
});

it.each([[80, 0, true], [80, 0, false], [0, 80, true], [0, 80, false]] as const)(
  'gives the replacement a full arrival probe (retirement=%s, send=%s, delivery=%s)', async (retirementMs, sendMs, delivery) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const adapter = createMockAdapter();
  adapter.session.draftVersion = adapter.draftVersion = 18;
  const { player } = await startPlaying(adapter, { livenessTimeoutMs: 100, livenessMaxRestarts: 1 });
  let sentAt = -1, fatalAt = -1, arrivedAt = -1;
  player.on('error', e => { if (e.error.code === PlayerErrorCode.MEDIA_STARVED) fatalAt = performance.now(); });
  adapter.requestUpdate.mockRejectedValue(new Error('refresh unavailable'));
  adapter.unsubscribe.mockImplementation(async () => {
    if (retirementMs) await new Promise(resolve => setTimeout(resolve, retirementMs));
  });
  const original = adapter.subscribe.getMockImplementation()!;
  adapter.subscribe.mockImplementation(async (...args: unknown[]) => {
    if (sendMs) await new Promise(resolve => setTimeout(resolve, sendMs));
    const id = await original(...args);
    sentAt = performance.now();
    if (delivery) setTimeout(() => {
      arrivedAt = performance.now();
      adapter._triggerMessage({ type: 'SUBSCRIBE_OK', requestId: id, trackAlias: varint(60n),
        parameters: new Map(), trackExtensions: [] } as unknown as ControlMessage);
      adapter._triggerObject(0n, { kind: 'data', trackAlias: varint(60n), groupId: varint(5),
        subgroupId: varint(0), objectId: varint(0), payload: new Uint8Array([0xcc]) } as MoqtObject);
    }, 40);
    return id;
  });
  try {
    feedVideo(adapter);
    await vi.advanceTimersByTimeAsync(300);
    expect(sentAt).toBe(192);
    if (delivery) {
      expect(arrivedAt - sentAt).toBe(40);
      expect(fatalAt).toBe(-1);
      expect(player.state).toBe(PlayerState.PLAYING);
    } else {
      expect(fatalAt - sentAt).toBe(100);
      expect(player.state).toBe(PlayerState.ERROR);
    }
  } finally { await player.destroy(); vi.useRealTimers(); }
});


it('bounds a replacement send that never settles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const adapter = createMockAdapter();
  adapter.draftVersion = adapter.session.draftVersion = 18;
  const { player } = await startPlaying(adapter, {
    livenessTimeoutMs: 100, livenessMaxRestarts: 1, connectionTimeoutMs: 100,
  });
  adapter.requestUpdate.mockRejectedValue(new Error('refresh unavailable'));
  adapter.subscribe.mockImplementation(() => new Promise(() => {}));
  let fatalAt = -1;
  player.on('error', e => {
    if (e.error.code === PlayerErrorCode.MEDIA_STARVED && e.error.severity === 'fatal') fatalAt = performance.now();
  });
  try {
    feedVideo(adapter);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(player.state).toBe(PlayerState.ERROR);
    expect(fatalAt).toBeGreaterThanOrEqual(212);
    expect(fatalAt).toBeLessThanOrEqual(312);
  } finally { await player.destroy(); vi.useRealTimers(); }
});

it('clears the replacement send timer on the first cancellation check after destroy', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const adapter = createMockAdapter();
  adapter.draftVersion = adapter.session.draftVersion = 18;
  const { player } = await startPlaying(adapter, { livenessTimeoutMs: 1_000, livenessMaxRestarts: 1 });
  adapter.requestUpdate.mockRejectedValue(new Error('refresh unavailable'));
  let sentAt = -1;
  adapter.subscribe.mockImplementation(() => {
    sentAt = performance.now();
    return new Promise(() => {});
  });
  const scheduled = vi.spyOn(globalThis, 'setTimeout');
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  try {
    feedVideo(adapter);
    await vi.advanceTimersByTimeAsync(1_020);
    expect(sentAt).toBe(1_008);
    const sendTimers = scheduled.mock.calls.flatMap((call, i) =>
      call[1] === 250 || call[1] === 1_000 ? [scheduled.mock.results[i]!.value] : [])
      .filter(timer => !cleared.mock.calls.some(([id]) => id === timer));
    expect(sendTimers).toHaveLength(1);
    await player.destroy();
    const callsAfterDestroy = scheduled.mock.calls.length;
    await vi.advanceTimersByTimeAsync(250);
    for (const timer of sendTimers) expect(cleared).toHaveBeenCalledWith(timer);
    expect(scheduled).toHaveBeenCalledTimes(callsAfterDestroy);
    expect(player.state).toBe(PlayerState.ENDED);
  } finally {
    await player.destroy();
    scheduled.mockRestore();
    cleared.mockRestore();
    vi.useRealTimers();
  }
});
