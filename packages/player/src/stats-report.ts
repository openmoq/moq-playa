import type { VideoPlayoutCounters } from './interfaces.js';
import type { ReceiveStats, SubscriptionReceiveStats, SessionReceiveStats } from '@openmoq/transport';
import type { MoqtConnection, WebTransportLike } from '@openmoq/webtransport';
import { diagnosticTeardown } from './diagnostics.js';
import type { PlayerDiagnosticFacade, PlayerDiagnosticSnapshot, PlayerDiagnosticSubscription, PlayerDiagnosticSource } from './diagnostics.js';
import type { PlayerStats, TTFFBreakdown } from './stats.js';

/** @experimental Common report identity and epoch-millisecond collection time. */
export interface PlayerStatsBase {
  readonly id: string;
  readonly timestamp: number;
}
/** @experimental Native receive totals; lastObjectReceivedMs is converted to the report's epoch-ms clock. */
export interface MoqSessionStats extends PlayerStatsBase, Partial<Omit<ReceiveStats, 'lastObjectReceivedMs'>> {
  readonly type: 'moq-session';
  /** Epoch milliseconds; absent before the first Object is received. */
  readonly lastObjectReceivedMs?: number;
  readonly transportId?: string;
  readonly draft: number;
  readonly state: string;
  readonly close?: NonNullable<SessionReceiveStats['close']>;
  /** Native request snapshot when offered by the connection; no inferred counts. */
  readonly requests?: SessionReceiveStats['requests'];
}
type ConnectionStats = Exclude<Awaited<ReturnType<NonNullable<WebTransportLike['getConnectionStats']>>>, string | undefined>;
/** @experimental Observed binding metadata; no inferred connection timing. */
export interface MoqTransportStats extends PlayerStatsBase, ConnectionStats {
  readonly type: 'moq-transport';
  /** Epoch-millisecond start of the browser read that produced these values; failed-read time if no values exist. */
  readonly connectionStatsReadMs?: number;
  /** @experimental RTT gauges are milliseconds, not WebRTC seconds; receive-only values may refresh rarely.
   * Chrome needs 160 or the experimental flag; Firefox 153 reports not implemented. Datagram fields count native drops.
   * unavailable-in-browser means absent or not implemented; unavailable means another read failure;
   * not-read means no refresh completed. Values survive failed reads; status describes the latest completed read. */
  readonly connectionStatsStatus?: 'available' | 'unavailable-in-browser' | 'unavailable' | 'not-read';
  readonly kind: 'webtransport' | 'quic';
  readonly protocol?: string;
}
/** @experimental Native subscription counters, including the owner's bounded ended history.
 * lastObjectReceivedMs uses the report's epoch-millisecond clock. */
export interface MoqSubscriptionStats extends PlayerStatsBase, Partial<Omit<SubscriptionReceiveStats, 'trackNamespace' | 'trackName' | 'lastObjectReceivedMs'>> {
  readonly type: 'moq-subscription';
  /** Epoch milliseconds; absent before the first Object is received. */
  readonly lastObjectReceivedMs?: number;
  readonly sessionId: string;
  readonly requestId: bigint;
  readonly codecId?: string;
  readonly playoutId?: string;
  readonly namespace?: readonly string[];
  readonly name?: string;
  readonly mediaType?: string;
  readonly state?: string;
  readonly largestLocation?: { readonly groupId: bigint; readonly objectId: bigint };
  /** Largest Object Group minus consumed Group, not publisher live edge or network lag.
   * A gauge on the video frame path only that can restart on seek; absent without both positions or when negative. */
  readonly groupsBehind?: bigint;
  /** Current jitter in milliseconds, measured per frame from capture timestamps, not per-packet RTP jitter.
   * Restarts whenever the player resets the frame pipeline (seek, resume after pause, stall recovery,
   * decode-error recovery, track restart) and when a timing source is installed.
   * Continues across quality switches and session handovers, so a new feeding subscription can carry earlier samples.
   * Absent before measurement and on the media-source path. */
  readonly jitterEmaMs?: number;
  /** Faster-gain average of absolute transit differences, not statistical variance.
   * Same measurement, milliseconds, availability and restart lifetime as jitterEmaMs. */
  readonly jitterVarMs?: number;
}
/** @experimental Catalog metadata for a subscribed track. */
export interface MoqCodecStats extends PlayerStatsBase {
  readonly type: 'moq-codec';
  readonly codec: string;
  readonly mediaType?: string;
  readonly packaging?: string;
}
type Offered<T> = { readonly [K in keyof T]?: NonNullable<T[K]> };
/** @experimental Player lifetime (survives migration) frame counts with PlayerStats semantics, not native load totals.
 * framesDecoded counts decode commands; framesRendered counts renderer callbacks.
 * Both are available only after the video frame path has been used. Absent without video. */
export interface VideoPlayoutStats extends PlayerStatsBase, VideoPlayoutCounters, Offered<Pick<PlayerStats, 'framesDecoded' | 'framesDropped' | 'framesRendered'>> {
  /** Player lifetime (survives migration) keyframes submitted to decoders, not decoded; submission can still fail.
   * Includes all frame pipelines, including seek pipelines; framesDropped samples only playing pipelines.
   * Absent until a video frame pipeline has existed. */
  readonly keyframesSubmitted?: number;
  /** Player lifetime (survives migration) native total of video frames on the media-element path, in frames:
   * VideoPlaybackQuality.totalVideoFrames, drops included, accumulated across element loads and replaced media sources.
   * The denominator for the native drops in framesDropped; the report offers both counters and no ratio.
   * Absent on the frame path and until a media source has measured it. */
  readonly totalVideoFrames?: number;
  readonly type: 'video-playout';
}
/** @experimental Output-owned totals for the player lifetime (survives migration); durations are milliseconds of context time.
 * Source silence is indistinguishable from starvation; starvation ending in a player flush (pause, seek) is not counted.
 * scheduledDurationMs uses the rate when scheduled and includes queued audio later cancelled by flush, not just audible audio. */
export interface AudioPlayoutStats extends PlayerStatsBase, NonNullable<PlayerDiagnosticSnapshot['audioPlayout']> {
  readonly type: 'audio-playout';
}
/** @experimental Current context's playbackStats: seconds except underrunEvents; not accumulated across contexts.
 * Context-wide: every output on the context sees the same values. Updated by the browser at most once per second,
 * only while the context runs and the page is fully active and visible or has microphone permission.
 * underrunEvents/underrunDuration count audio render-thread deadline misses. A starved graph renders silence on time;
 * starvation is counted by audio-playout runDryCount/runDrySilenceMs, not these underrun members.
 * Latencies run since context creation or since anyone holding the context last called resetLatency(). */
export interface AudioContextStats extends PlayerStatsBase, NonNullable<PlayerDiagnosticSnapshot['audioContextPlaybackStats']> {
  readonly type: 'audio-context';
}
type PlaybackMembers = Pick<PlayerStats, 'timeToFirstFrameMs' | 'qualitySwitchCount' | 'qualitySwitchCountByDirection'
  | 'qualitySwitchCountByReason' | 'qualitySwitchCountByReasonOverflow' | 'seeksStarted' | 'seeksLanded' | 'seeksFailed' | 'stallCount' | 'totalStallDurationMs' | 'currentStallDurationMs'
  | 'gapCount' | 'gapJumpCount' | 'recoveryActionCount' | 'decodeErrorCount' | 'reconnectCount' | 'videoBufferDepth'
  | 'captureTimestampAgeMs' | 'avSkewMs' | 'avSkewEwmaMs'>;
/** @experimental Player-owned counters and measured gauges, under their existing names and units.
 * Counters span the player lifetime (survives migration). gapCount requires the frame path; gapJumpCount requires the media-element path.
 * videoBufferDepth is seconds, available with a measured duration for the selected video track or a video media element, including during FETCH seeks.
 * Frame depth approximates buffered Group count times that track's measured Group duration; other times here are milliseconds. */
export interface PlaybackStats extends PlayerStatsBase, Offered<PlaybackMembers>, Offered<TTFFBreakdown> {
  readonly type: 'playback';
  readonly state: PlayerDiagnosticSource['state'];
  readonly renderCushionMs?: number;
  readonly encodeToPresentationMs?: number;
}
export type PlayerStatsObject = MoqSessionStats | MoqTransportStats | MoqSubscriptionStats | MoqCodecStats | VideoPlayoutStats | AudioPlayoutStats | AudioContextStats | PlaybackStats;
/** @experimental Capped breakdowns retain the first 16 keys in a By<Key> map with a matching overflow count;
 * the map sum plus overflow is the total, and no key is reserved for overflow.
 * Detached map. IDs are stable per owner; counters never reset within an ID,
 * except audio-context, which follows the current context and may restart.
 * Unavailable measurements are omitted. Readers must tolerate new types and members. */
export type PlayerStatsReport = ReadonlyMap<string, PlayerStatsObject>;
export interface PlayerStatsSource extends PlayerDiagnosticFacade {
  /** Collect only on demand. After destroy, return detached final values.
   * Returns cached connection values immediately; live reads replace in-flight refreshes after five seconds.
   * Teardown freezes the last completed browser read; in-flight results cannot change it.
   * A late attachment cannot recover metadata already removed by teardown. */
  getStats(): Promise<PlayerStatsReport>;
}

function receive(value: ReceiveStats | undefined): Partial<ReceiveStats> {
  if (!value) return {};
  const { objectsReceived, payloadBytesReceived, lastObjectReceivedMs, subgroupStreamResetsByCode, subgroupStreamResetsOverflow } = value;
  return { objectsReceived, payloadBytesReceived, subgroupStreamResetsByCode, subgroupStreamResetsOverflow,
    ...(lastObjectReceivedMs !== undefined ? { lastObjectReceivedMs: performance.timeOrigin + lastObjectReceivedMs } : {}) };
}

function read(connection: MoqtConnection): SessionReceiveStats | undefined {
  try { return connection.getStats?.(); } catch { return undefined; }
}
type SubscriptionIdentity = Pick<PlayerDiagnosticSubscription, 'namespace' | 'name'> & { readonly mediaType?: string };
const sources = new WeakMap<PlayerDiagnosticSource, PlayerStatsSource>();
const playbackKeys = ['timeToFirstFrameMs', 'qualitySwitchCount', 'qualitySwitchCountByDirection', 'qualitySwitchCountByReason', 'qualitySwitchCountByReasonOverflow',
  'seeksStarted', 'seeksLanded', 'seeksFailed', 'stallCount', 'totalStallDurationMs', 'currentStallDurationMs',
  'recoveryActionCount', 'decodeErrorCount', 'reconnectCount', 'captureTimestampAgeMs', 'avSkewMs', 'avSkewEwmaMs'] as const;
function present<T extends object>(value: T): Offered<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined)) as Offered<T>;
}

/**
 * @experimental Opt-in stats adapter, cached by engine identity while 0.x.
 * Pass the engine or a facade's diagnosticSource. The engine owns its lifetime;
 * no timers or media observers are installed. Destroy freezes values before teardown.
 * Synchronous capture requires the same player module copy as the engine. A second bundle
 * or version misses that freeze; the first post-destroy read freezes what remains available.
 * Final close and subscription termination facts may arrive later without changing counters.
 */
export function createStatsSource(player: PlayerDiagnosticSource): PlayerStatsSource {
  const cached = sources.get(player);
  if (cached) return cached;
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  const idFor = (owner: object): number => {
    let id = ids.get(owner);
    if (id === undefined) { id = ++nextId; ids.set(owner, id); }
    return id;
  };
  // Four retired sessions cover ordinary overlapping handovers without unbounded history.
  const retired = new Set<MoqtConnection>();
  const retiredRead = new WeakSet<MoqtConnection>();
  const identities = new WeakMap<MoqtConnection, Map<bigint, SubscriptionIdentity>>();
  const connectionStats = new WeakMap<MoqtConnection, ConnectionStats & Pick<MoqTransportStats, 'connectionStatsStatus' | 'connectionStatsReadMs'>>();
  const connectionStatsValuesReadMs = new WeakMap<MoqtConnection, number>();
  // Reads may replace refreshes after five seconds; identity rejects superseded results.
  const refreshing = new WeakMap<MoqtConnection, { started: number }>();
  let final: PlayerStatsReport | undefined;
  let terminalConnections: readonly MoqtConnection[] = [];
  const collect = (snapshot: PlayerDiagnosticSnapshot): PlayerStatsReport => {
    const stats = player.stats;
    const trackKey = (namespace: readonly string[], name: string) => JSON.stringify([namespace, name]);
    const tracks = new Map(snapshot.tracks.map(track => [trackKey(track.namespace, track.name), track]));
    const timestamp = performance.timeOrigin + performance.now();
    const report = new Map<string, PlayerStatsObject>();
    const put = (value: PlayerStatsObject): void => { report.set(value.id, value); };
    if (snapshot.playbackPaths?.videoFrame || snapshot.playbackPaths?.videoDrops || snapshot.keyframesSubmitted !== undefined || snapshot.totalVideoFrames !== undefined || Object.keys(snapshot.videoPlayout ?? {}).length) put({ id: 'video-playout', type: 'video-playout', timestamp,
      ...(snapshot.playbackPaths?.videoDrops ? { framesDropped: stats.framesDropped } : {}),
      ...(snapshot.playbackPaths?.videoFrame ? { framesDecoded: stats.framesDecoded, framesRendered: stats.framesRendered } : {}),
      ...present({ keyframesSubmitted: snapshot.keyframesSubmitted, totalVideoFrames: snapshot.totalVideoFrames, ...snapshot.videoPlayout }) });
    if (snapshot.audioContextPlaybackStats) put({ id: 'audio-context', type: 'audio-context', timestamp, ...snapshot.audioContextPlaybackStats });
    if (snapshot.audioPlayout) put({ id: 'audio-playout', type: 'audio-playout', timestamp, ...snapshot.audioPlayout });
    put({ id: 'playback', type: 'playback', timestamp, state: snapshot.state,
      ...present(Object.fromEntries(playbackKeys.map(key => [key, stats[key]]))),
      ...(snapshot.playbackPaths?.frame ? { gapCount: stats.gapCount } : {}),
      ...(snapshot.playbackPaths?.mediaElement ? { gapJumpCount: stats.gapJumpCount } : {}),
      ...present(stats.ttffBreakdown ?? {}),
      ...(snapshot.playbackPaths?.videoBuffer ? { videoBufferDepth: stats.videoBufferDepth } : {}),
      ...present({ renderCushionMs: stats.loc.renderCushionMs, encodeToPresentationMs: stats.videoPresentationObservation?.encodeToPresentationMs }) });
    for (const connection of new Set([...snapshot.connections.map(c => c.connection), ...retired])) {
      const prefix = `connection-${idFor(connection)}`, sessionId = `${prefix}-session`;
      const native = read(connection), info = connection.transportInfo;
      if (info) put({ id: `${prefix}-transport`, type: 'moq-transport', timestamp, kind: info.kind, ...present({ protocol: info.protocol }),
        ...(info.kind === 'webtransport' ? connectionStats.get(connection) ?? {
          connectionStatsStatus: connection.getConnectionStats ? 'not-read' : 'unavailable-in-browser',
        } : {}) });
      put({ id: sessionId, type: 'moq-session', timestamp, draft: connection.draftVersion,
        state: connection.session.state, ...(info ? { transportId: `${prefix}-transport` } : {}),
        ...receive(native?.totals), ...present({ close: native?.close }),
        ...(native && 'requests' in native ? { requests: native.requests } : {}) });
      const metadata = identities.get(connection) ?? new Map<bigint, SubscriptionIdentity>(); identities.set(connection, metadata);
      const active = snapshot.subscriptions.filter(s => s.connection === connection);
      for (const sub of active) metadata.set(sub.requestId, { namespace: sub.namespace, name: sub.name, mediaType: sub.mediaType });
      const subscriptions = new Map<bigint, SubscriptionReceiveStats | undefined>((native ? [...native.subscriptions, ...native.endedSubscriptions] : []).map(s => [s.requestId, s]));
      for (const sub of active) if (!subscriptions.has(sub.requestId)) subscriptions.set(sub.requestId, undefined);
      if (!native) for (const id of metadata.keys()) subscriptions.set(id, undefined);
      for (const id of metadata.keys()) if (!subscriptions.has(id)) metadata.delete(id);
      for (const [requestId, received] of subscriptions) {
        const namespace = received?.trackNamespace?.map(field => new TextDecoder().decode(Uint8Array.from(field)));
        const name = received?.trackName && new TextDecoder().decode(Uint8Array.from(received.trackName));
        if (!metadata.has(requestId) && namespace && name !== undefined) metadata.set(requestId,
          { namespace, name, ...present({ mediaType: tracks.get(trackKey(namespace, name))?.mediaType }) });
        const meta = metadata.get(requestId);
        const track = meta && tracks.get(trackKey(meta.namespace, meta.name));
        const codec = track?.codec;
        const codecId = codec ? `codec-${JSON.stringify([meta?.mediaType, codec, track?.packaging])}` : undefined;
        if (codecId && codec) put({ id: codecId, type: 'moq-codec', timestamp, codec,
          ...present({ mediaType: meta?.mediaType, packaging: track?.packaging }) });
        const sub = (connection.session.getSubscription(requestId) ?? connection.session.getIncomingSubscription(requestId)), largestLocation = sub?.largestLocation;
        const group = snapshot.currentVideoGroup;
        const jitter = snapshot.pipelineJitter?.find(value => value.connection === connection && value.requestId === requestId);
        put({ id: `${prefix}-subscription-${requestId}`, type: 'moq-subscription', timestamp, sessionId, requestId,
          ...present({ jitterEmaMs: jitter?.jitterEmaMs, jitterVarMs: jitter?.jitterVarMs }),
          ...receive(received), ...present({ trackAlias: received?.trackAlias, endedBy: received?.endedBy,
            errorCode: received?.errorCode, terminationCode: received?.terminationCode, errorReason: received?.errorReason }), ...present({ codecId, state: sub?.state, largestLocation }),
          ...(meta ? { namespace: meta.namespace, name: meta.name, mediaType: meta.mediaType } : {}),
          ...(meta?.mediaType === 'audio' && snapshot.audioPlayout ? { playoutId: 'audio-playout' } : {}),
          ...(meta?.mediaType === 'video' ? { ...(report.has('video-playout') ? { playoutId: 'video-playout' } : {}),
            ...(group?.connection === connection && group.requestId === requestId && largestLocation && largestLocation.groupId >= group.groupId ? { groupsBehind: largestLocation.groupId - group.groupId } : {}) } : {}) });
      }
    }
    return report;
  };
  const freeze = (snapshot = player.diagnosticSnapshot()): void => {
    if (final) return;
    terminalConnections = [...new Set([...snapshot.connections.map(c => c.connection), ...retired])];
    final = collect(snapshot);
  };
  const source: PlayerStatsSource = {
    diagnosticSource: player,
    async getStats() {
      const snapshot = final ? undefined : player.diagnosticSnapshot();
      if (snapshot?.destroyed || snapshot?.state === 'error') freeze(snapshot);
      const report = new Map(final ?? collect(snapshot!));
      if (final) report.set('playback', { ...report.get('playback') as PlaybackStats, state: player.state });
      for (const connection of terminalConnections) {
        const native = read(connection), close = native?.close, id = `connection-${idFor(connection)}-session`, session = report.get(id);
        if (session?.type === 'moq-session') report.set(id, { ...session, state: connection.session.state, ...present({ close }) });
        for (const value of report.values()) if (value.type === 'moq-subscription' && value.sessionId === id) {
          const end = native?.endedSubscriptions.find(s => s.requestId === value.requestId);
          if (end) report.set(value.id, { ...value, state: 'terminated', ...present({ endedBy: end.endedBy,
            errorCode: end.errorCode, terminationCode: end.terminationCode, errorReason: end.errorReason }) });
        }
      }
      if (!final) for (const connection of new Set([...snapshot!.connections.map(c => c.connection), ...retired])) {
        const getStats = connection.getConnectionStats;
        const started = performance.now(), pending = refreshing.get(connection);
        if (!getStats || retiredRead.has(connection) || (pending && started - pending.started < 5_000)) continue;
        const refresh = { started }, afterRetirement = retired.has(connection);
        refreshing.set(connection, refresh);
        void Promise.resolve().then(() => final ? undefined : getStats()).catch(() => undefined).then(value => {
          if (final || refreshing.get(connection) !== refresh) return;
          refreshing.delete(connection);
          if (afterRetirement) retiredRead.add(connection);
          const connectionStatsStatus = value === 'unavailable-in-browser' ? value : value ? 'available' : 'unavailable';
          const available = value && typeof value === 'object';
          if (available) connectionStatsValuesReadMs.set(connection, performance.timeOrigin + started);
          connectionStats.set(connection, { ...(available ? value : connectionStats.get(connection)), connectionStatsStatus,
            connectionStatsReadMs: connectionStatsValuesReadMs.get(connection) ?? performance.timeOrigin + started });
        });
      }
      return structuredClone(report);
    },
  };
  sources.set(player, source);
  diagnosticTeardown.set(player, freeze);
  const offConnections = player.observeConnections(event => {
    if (event.kind !== 'retired' || final) return;
    retired.add(event.connection);
    if (retired.size > 4) retired.delete(retired.values().next().value!);
  });
  player.observeDestroy?.(offConnections);
  return source;
}
