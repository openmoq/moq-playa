import { known } from './known-live-differences.js';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublishDoneCode18, varint } from '@openmoq/transport';
import { stream, type Draft, type Format, type Shape } from './live-comparison.js';

type Viewer = ReturnType<ReturnType<typeof stream>['viewer']>;
const actions = ['idle', 'short', 'long', 'expired', 'move', 'drop', 'behind', 'jump', 'manual', 'up', 'auto', 'autoUp',
  'sound', 'program', 'view', 'catalog', 'end', 'finished', 'restart', 'gap', 'stall', 'seek', 'controls', 'destroy'] as const;
type Action = typeof actions[number];

// Request numbers and aliases differ by construction after a seek. Resolve
// them to track names at the peer. Keep ordered message parameters and bytes.
function encode(value: unknown) {
  return JSON.stringify(value, (key, item) => {
    if (['requestId', 'trackAlias', 'joiningRequestId'].includes(key)) return undefined;
    if (typeof item === 'bigint') return item.toString();
    if (item instanceof Map) return [...item.entries()];
    if (item instanceof Uint8Array) return item.length > 512 ? createHash('sha256').update(item).digest('hex') : Buffer.from(item).toString('hex');
    if (item instanceof Error) return item.message;
    return item;
  });
}
function observe(v: Viewer, edge: number) {
  const { player, facade, output } = v;
  const position = player.playbackPositionMs;
  return {
    state: [player.state, player.readyState, facade.state, facade.isLive, player.duration, player.seekable, player.seekableStart],
    selection: [player.selection.video?.name, player.selection.audio?.name, facade.currentLevel, facade.currentAudioTrack],
    latency: player.stats.currentLatencyMs,
    lag: [position === null ? null : Math.round(edge - position), Math.round(edge - facade.currentTime)],
    volume: [facade.muted, facade.volume, v.element.muted, v.element.volume],
    elementRate: v.element.playbackRate,
    references: [!!player.mediaTimelineReference, !!player.audioTimelineReference],
    held: v.held(), errors: v.errors.splice(0), wire: v.wire.splice(0),
    events: v.events.splice(0), media: output.samples.splice(0), rates: output.rates.splice(0),
  };
}

async function compare(draft: Draft, format: Format, shape: Shape, action: Action) {
  const initial = action === 'up' || action === 'autoUp' ? 'low' : 'video';
  const t = stream(draft, format, shape, initial);
  const a = t.viewer(), control = t.viewer(), edge = t.viewer(), continuation = t.viewer();
  const all = [a, control, edge, continuation], history = [edge, continuation];
  const traces = all.map(() => [] as ReturnType<typeof observe>[]);
  const capture = () => all.forEach((v, i) => traces[i]!.push(observe(v, t.edge())));
  const advance = async (steps: number, ms = 500, send: boolean | 'stall' = true) => {
    for (let i = 0; i < steps; i++) {
      await t.advance(all, 1, ms, send);
      capture();
    }
  };
  const apply = async (fn: (v: Viewer) => void | Promise<void>) => {
    for (const v of all) { await fn(v); await v.drain(); }
    capture();
  };
  function request(v: Viewer, label: string, promise: Promise<void>) {
    void promise.then(() => v.events.push({ type: label + ' resolved' }), e => v.errors.push(label + ' ' + String(e)));
  }
  try {
    // Same publisher and clock. Join both controls only after history
    // has actually played. Neither return is inferred from seek admission.
    for (const v of history) await v.join();
    await t.advance(history, 4);
    for (const v of history) await v.seek(1500);
    await t.advance(history, 4);
    for (const v of history) {
      expect(v.events.filter(e => e.type === 'seeked')).toHaveLength(1);
      expect(v.player.playbackPositionMs).toBeGreaterThan(11000);
      expect(v.player.playbackPositionMs).toBeLessThan(t.edge());
    }
    await edge.seek(0);
    await a.join(); await control.join();
    for (const v of all) v.output.samples.length = 0;
    await t.advance(all, 8);
    for (const v of all) {
      expect(v.errors).toEqual([]);
      expect(v.player.state).toBe('playing');
      expect(v.events.filter(e => e.type === 'seeked')).toHaveLength(v === edge ? 2 : v === continuation ? 1 : 0);
      expect(v.held().map(s => s.name)).toEqual([...(shape === 'video' ? [] : ['audio']), 'catalog', 'timeline', ...(shape === 'audio' ? [] : [initial])].sort());
      // Witness fresh content after the old tip, including each enabled role.
      for (const role of ['video', 'audio']) {
        if (shape !== role && shape !== 'both') continue;
        const kind = format === 'cmaf' ? (role === 'video' ? initial : role) : role === 'video' ? 'draw' : 'pcm';
        expect(v.output.samples.some(sample => sample.startsWith(kind + ' ')
          && Number(sample.split(' ')[1]) > (format === 'cmaf' ? 29 : 14500000))).toBe(true);
      }
      if (v === edge || v === continuation) {
        expect(v.player.playbackPositionMs).toBeGreaterThan(14500);
        expect(v.wire.filter(row => Array.isArray(row) && row[0] === 'subscribe' && row[2] === (shape === 'audio' ? 'audio' : initial)).length).toBeGreaterThan(1);
      }
      observe(v, t.edge());
    }
    capture();
    switch (action) {
      case 'idle': await advance(60); break;
      case 'short': case 'long': case 'expired':
        await apply(v => v.facade.pause());
        await advance(action === 'short' ? 4 : action === 'long' ? 60 : 70);
        await apply(v => v.facade.play());
        await advance(action === 'expired' ? 44 : 10);
        break;
      case 'move': case 'drop':
        if (action === 'move') {
          await apply(async v => {
            await v.peers[0]!.server.sendGoaway({ newSessionUri: 'https://new.example/moq',
              ...(draft === 18 ? { requestId: 1000n, timeout: 0n } : {}) });
          });
          await advance(4);
        }
        await apply(v => { v.peers[0]!.a.close({ closeCode: 0, reason: 'disconnected' }); });
        await advance(12);
        break;
      case 'jump': case 'behind':
        await advance(10, 50);
        if (action === 'jump') await apply(v => { v.events.push({ type: 'jump ' + v.player.jumpToLive() }); });
        await advance(14);
        break;
      case 'up':
        await apply(v => request(v, 'video', v.player.selectVideoTrack('video')));
        await advance(12);
        break;
      // Run the actual ABR controller. Deliver large samples in a burst
      // for headroom, or let each half-second sample take 900 ms.
      case 'autoUp':
        t.ample();
        await apply(v => v.player.setAutoQuality(true));
        await advance(20, 200); await advance(36);
        break;
      case 'auto':
        await apply(v => v.player.setAutoQuality(true));
        await advance(16, 900);
        break;
      case 'manual':
        for (const name of ['low', 'video']) {
          await apply(v => {
            request(v, name, v.player.selectVideoTrack(name));
          });
          await advance(12);
        }
        break;
      case 'program': case 'sound': case 'view':
        await apply(v => {
          const reference = v.player.mediaTimelineReference, audio = v.player.audioTimelineReference;
          const anchor = { sourceTimeUs: 10000000n, referenceTimeUs: 10000000n };
          if (action === 'sound') {
            request(v, action, v.player.selectAudioTrack({ name: 'audio2' }, audio ?
              { timeline: { kind: 'reference-map', referenceToken: audio.token, ...anchor } } : {}));
          } else {
            const picture = shape !== 'audio', sound = shape !== 'video' && action === 'program';
            request(v, action, v.player.selectMedia(action === 'view' ? { videoTrack: { name: 'view' } } : {
              renderGroup: 2, ...(picture ? { videoTrack: { name: 'program' } } : {}),
              ...(sound ? { audioTrack: { name: 'audio3' } } : {}) }, reference ? {
                timeline: { kind: 'reference-map', referenceToken: reference.token,
                  ...(picture ? { video: anchor } : {}), ...(sound ? { audio: anchor } : {}) } } : {}));
          }
        });
        await advance(12);
        break;
      case 'catalog':
        Object.assign(t.catalog.tracks[0]!, { bitrate: 450000 });
        await apply(async v => {
          const peer = v.peers[0]!;
          await peer.send(peer.active().find(([,s]) => s.name === 'catalog')![1].alias, 'catalog');
        });
        await advance(6);
        break;
      case 'end': case 'finished': case 'restart':
        await apply(async v => {
          const peer = v.peers[0]!;
          for (const [id, s] of peer.active()) {
            if (action === 'restart' || s.name === (shape === 'audio' ? 'audio' : 'video')) {
              await peer.server.publishDone(id, varint(action === 'finished' ? 2n : PublishDoneCode18.GOING_AWAY), 'publisher replaced');
            }
          }
        });
        await advance(action === 'end' ? 16 : 70);
        break;
      case 'gap': await advance(2, 500, false); await advance(12); break;
      case 'stall':
        await advance(6, 500, 'stall');
        await apply(v => v.output.source.onStall?.(3000));
        await advance(4);
        await apply(v => v.output.source.onStallRecovered?.(3000));
        await advance(8);
        break;
      case 'seek':
        await apply(v => v.seek(1500)); await advance(6);
        await apply(v => v.seek(0)); await advance(8); break;
      case 'controls':
        await apply(v => { v.facade.setVolume(0.3); v.facade.mute(); v.output.setPlaybackRate(0.75); });
        await advance(6);
        await apply(async v => { v.output.setPlaybackRate(1); await v.facade.unmute(); v.facade.setVolume(1); });
        await advance(6); break;
      case 'destroy':
        await apply(v => v.facade.destroy());
        await advance(8, 5000, false);
        for (const v of all) {
          expect(v.held()).toEqual([]);
          expect(v.output.renderers.size).toBe(0);
          expect(v.output.audioSinks.size).toBe(0);
        }
        expect(vi.getTimerCount()).toBe(0);
    }
    return { fresh: traces[0]!, control: traces[1]!, edge: traces[2]!, continuation: traces[3]! };
  } finally { for (const v of all) await v.close(); }
}

type Frame = ReturnType<typeof observe>;

// Keep exact differences, including order and multiplicity within a clock
// step. Common observations are deliberately outside the fingerprint.
function differences(a: Frame[], b: Frame[]) {
  const changed = new Set<string>();
  const rows: unknown[] = [];
  for (const [index, left] of a.entries()) {
    const right = b[index]!;
    for (const key of Object.keys(left) as (keyof Frame)[]) {
      if (encode(left[key]) === encode(right[key])) continue;
      changed.add(key);
      rows.push([index, key, left[key], right[key]]);
    }
  }
  return { fields: [...changed].sort().join(' '), rows };
}

export function matrix(draft: Draft, format: Format) {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      currentTime = 0;
      async resume() {}
      async close() { this.state = 'closed'; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    });
    vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('requestAnimationFrame', () => 1); vi.stubGlobal('cancelAnimationFrame', () => {});
    for (const key of ['VideoDecoder', 'AudioDecoder', 'MediaSource']) vi.stubGlobal(key, class {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  if (format === 'loc') it.each(['goaway', 'manual', 'repackage'])('moves unpinned LOC playback after seeking (%s)', async mode => {
    const t = stream(draft, format, 'both');
    const timeline = t.catalog.tracks.pop()!;
    if (!('depends' in timeline)) throw new Error('Missing timeline');
    t.catalog.tracks.push({ ...timeline, depends: ['video', 'low'] },
      { ...timeline, name: 'timeline-audio', depends: ['audio', 'audio2'] });
    const v = t.viewer({ pinned: false, measureSkew: true });
    try {
      await v.join(); await t.advance([v], 4);
      await v.seek(1500); await t.advance([v], 4);
      expect(v.events.some(e => e.type === 'seeked'), v.errors.join(' ')).toBe(true);
      const { video, audio } = v.player.selection;
      expect(video).toBeTruthy(); expect(audio).toBeTruthy();
      if (mode === 'repackage') {
        for (const track of t.catalog.tracks) if ('role' in track) track.packaging = 'cmaf';
      }
      v.events.length = 0;
      const result = mode === 'manual' ? v.migrate().catch(String) :
        v.peers[0]!.server.sendGoaway({ newSessionUri: 'https://new.example/moq',
          ...(draft === 18 ? { requestId: 1000n, timeout: 0n } : {}) });
      await t.advance([v], 6);
      expect(await result).toBeUndefined();
      if (mode === 'repackage') {
        expect(v.errors.join(' ')).toContain('packaging changes');
        expect(v.peers[0]!.active().length).toBeGreaterThan(0);
      } else {
        expect(v.errors).toEqual([]);
        expect(v.events.filter(e => e.type === 'session_migrated')).toHaveLength(1);
        expect(v.player.selection).toMatchObject({ video, audio });
        expect(v.player.stats.avSkewMs).not.toBeNull();
        const moved = v.events.findIndex(e => e.type === 'session_migrated');
        expect(v.events.slice(moved + 1).some(e => e.type === 'sync_skew')).toBe(true);
      }
      expect(v.player.state).toBe('playing');
    } finally { await v.close(); }
  });
  it.each(['land', 'refusal', 'close', 'history', 'history-close'] as const)('follows a relay move after seek settlement (%s)', async outcome => {
    const t = stream(draft, format, 'video'), v = t.viewer();
    try {
      await v.join();
      await t.advance([v], outcome === 'refusal' ? 74 : 4);
      const old = v.peers[0]!;
      if (outcome.startsWith('history')) {
        await v.seek(5000);
        await t.advance([v], 2);
        expect(v.events.some(e => e.type === 'seeked')).toBe(true);
        expect(v.player.playbackPositionMs).toBeLessThan(t.edge() - 3000);
      } else {
        // Leave the FETCH unanswered until the control stream has drained.
        await v.player.seek(v.player.duration! - (outcome === 'refusal' ? 35000 : 1500));
      }
      await old.server.sendGoaway({ newSessionUri: 'https://new.example/moq',
        ...(draft === 18 ? { requestId: 1000n, timeout: 0n } : {}) });
      await vi.advanceTimersByTimeAsync(0);
      expect(v.events.some(e => e.type === 'session_goaway')).toBe(true);
      if (!outcome.startsWith('history')) {
        expect(v.peers).toHaveLength(1);
        expect(v.events.some(e => e.type === 'seeked')).toBe(false);
      }
      if (outcome === 'close' || outcome === 'history-close') {
        old.pending.length = 0;
        old.a.close({ closeCode: 0, reason: 'disconnected' });
      }
      await t.advance([v], 8);
      if (outcome === 'land') expect(v.events.filter(e => e.type === 'seeked')).toHaveLength(1);
      if (outcome === 'refusal') expect(v.errors.join(' ')).toMatch(/seek media preparation failed/i);
      expect(v.events.filter(e => e.type === 'session_migrated')).toHaveLength(1);
      expect(v.player.state).toBe('playing');
      expect(v.errors.join(' ')).not.toMatch(/fatal|Cannot migrate/);
      if (outcome.startsWith('history')) {
        if (format === 'loc') {
          expect(v.player.playbackPositionMs).toBeGreaterThan(t.edge() - 2000);
        } else {
          expect(v.player.playbackPositionMs).toBeLessThan(t.edge() - 3000);
          expect(v.output.samples.at(-1)).toBe('video ' + t.edge() / 500);
        }
      }
    } finally { await v.close(); }
  });
  if (format === 'loc') it.each([
    { code: 0x11n, interval: 0n }, { code: 3n, interval: 0n }, { code: 9n, interval: 5000n },
    { code: 0x11n, interval: 5000n }, { code: 0x10n, interval: 1n },
  ])('keeps the paused picture on refusal $code with interval $interval', async ({ code, interval }) => {
    const t = stream(draft, format, 'video'), v = t.viewer();
    try {
      await v.join(); await t.advance([v], 4);
      await v.seek(1500); await t.advance([v], 4);
      v.facade.pause(); await v.drain();
      const paused = v.player.playbackPositionMs;
      await t.advance([v], 8);
      const session = v.peers[0]!.server.session, reject = session.rejectFetch.bind(session);
      // Model a delayed refusal through the real response encoder.
      const refusal = vi.spyOn(session, 'rejectFetch').mockImplementation((id, _, reason) =>
        reject(id, code, reason).map(action =>
          action.type === 'send_control' && action.message.type === 'REQUEST_ERROR'
            ? { ...action, message: { ...action.message, retryInterval: varint(interval) } } : action));
      v.peers[0]!.server.onFetch = id => { void v.peers[0]!.server.rejectFetch(id, code, 'refused'); };
      const moving = code === 0x11n && interval === 0n;
      if (moving) v.player.on('error', () => {
        // Model a queued handover appearing during synchronous error publication.
        (v.player as unknown as { pendingGoaway: object }).pendingGoaway = { sourceConnection: v.peers[0]!.client };
      });
      v.facade.play(); await t.advance([v], 4);
      expect(refusal).toHaveBeenCalledOnce();
      expect(v.errors).toEqual([expect.stringMatching(/^degraded 4864 .*refused/)]);
      if (moving) return;
      expect(v.player.state).toBe('paused');
      expect(v.player.playbackPositionMs).toBe(paused);
    } finally { await v.close(); }
  });
  it('keeps configured subscriber priorities on live media after a seek', async () => {
    const t = stream(draft, format, 'both'), v = t.viewer({ subscriberPriority: 64, audioSubscriberPriority: 0 });
    const priorities = () => v.held().filter(s => s.name === 'video' || s.name === 'audio')
      .map(s => [s.name, s.priority]);
    try {
      await v.join(); await t.advance([v], 4);
      expect(priorities()).toEqual([['audio', 0], ['video', 64]]);
      await v.seek(1500); await t.advance([v], 12);
      expect(v.events.filter(e => e.type === 'seeked')).toHaveLength(1);
      expect(v.errors).toEqual([]);
      expect(priorities()).toEqual([['audio', 0], ['video', 64]]);
    } finally { await v.close(); }
  });
  it('returns to live when a custom connection ignores subscriber priority', async () => {
    const t = stream(draft, format, 'audio'), v = t.viewer();
    try {
      await v.join(); await t.advance([v], 4);
      const client = v.peers[0]!.client, subscribe = client.subscribeTrack.bind(client);
      const priorities: unknown[] = [];
      vi.spyOn(client, 'subscribeTrack').mockImplementation((ns, name, options) => {
        const { subscriberPriority, ...rest } = options ?? {};
        priorities.push(subscriberPriority);
        return subscribe(ns, name, rest);
      });
      await v.seek(1500); await t.advance([v], 12);
      expect(priorities).toEqual([126n]);
      expect(v.held().find(s => s.name === 'audio')?.priority).toBe(128);
      expect(v.player.state).toBe('playing');
      expect(v.errors).toEqual([]);
    } finally { await v.close(); }
  });
  describe.each(['video', 'audio', 'both'] as const)(format + ' %s', shape => {
    for (const action of actions) {
      if ((shape === 'audio' && ['view', 'manual', 'up', 'auto', 'autoUp'].includes(action)) || (shape === 'video' && action === 'sound')) continue;
      it(action, async () => {
        const { fresh, control, edge, continuation } = await compare(draft, format, shape, action);
        expect(differences(fresh, control).rows, 'independent fresh joins').toEqual([]);
        if (process.env.PLAYA_COMPARE_TRACE) console.log('TRACE', encode({ draft, format, shape, action, a: fresh, edge, continuation }));
        // Sensitivity checks against the two independent fresh joins above.
        for (const returned of [edge, continuation]) {
          if (action === 'idle' && shape !== 'video') {
            const audio = (trace: Frame[]) => trace[0]!.held.find(sub => sub.name === 'audio')!.priority;
            expect([audio(fresh), audio(returned)]).toEqual([126, 126]);
          }
          if (action === 'move' && format === 'loc') {
            expect(returned.flatMap(frame => frame.errors)).toEqual([]);
            expect(returned.flatMap(frame => frame.events).filter(event => event.type === 'session_migrated')).toHaveLength(1);
            expect(returned.at(-1)!.state[0]).toBe('playing');
            expect(returned.slice(-4).map(frame => frame.media)).toEqual(fresh.slice(-4).map(frame => frame.media));
          }
          if (action === 'expired' && format === 'loc') {
            expect(returned.flatMap(frame => frame.errors)).toEqual([expect.stringMatching(/^degraded 4864 .*history unavailable/)]);
            expect(returned.at(-1)!.state[0]).toBe('playing');
            for (const output of ['draw', 'pcm']) {
              if (shape === (output === 'draw' ? 'audio' : 'video')) continue;
              const times = (trace: Frame[]) => trace.slice(-4).flatMap(frame => frame.media)
                .filter(sample => sample.startsWith(output + ' ')).map(sample => Number(sample.split(' ')[1]));
              const last = times(returned).at(-1)!;
              expect(times(returned)).toEqual([last - 1500000, last - 1000000, last - 500000, last]);
              expect(Math.abs(last - times(fresh).at(-1)!)).toBeLessThanOrEqual(500000);
            }
          }
          if (action === 'short' && format === 'cmaf') {
            const updates = (trace: Frame[]) => trace.flatMap(frame => frame.wire).filter(row => row[0] === 'update');
            expect([updates(fresh).length, updates(returned).length]).toEqual([shape === 'both' ? 4 : 2, 0]);
          }
        }
        const explicit = differences(fresh, edge), natural = differences(fresh, continuation);
        const fields = explicit.fields === natural.fields ? explicit.fields : explicit.fields + ' / ' + natural.fields;
        const fingerprint = createHash('sha256').update(encode([explicit.rows, natural.rows])).digest('hex').slice(0, 20);
        const key = [format, shape, action].join(' ');
        const row = known[key]!;
        const expected = row[draft === 16 ? 1 : draft === 18 ? 2 : 3];
        const message = key + ' draft ' + draft + ' (set PLAYA_COMPARE_TRACE=1 for both traces)';
        expect([fields, fingerprint], message).toEqual([row[0], expected]);
      });
    }
  });
}
