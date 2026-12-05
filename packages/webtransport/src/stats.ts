import type { PublicationSendStats, SessionStats, SubscriptionReceiveStats } from '@openmoq/transport';
import type { MoqtConnection } from './adapter.js';
import { statsTeardown } from './stats-teardown.js';

type Offered<T> = { readonly [K in keyof T]?: NonNullable<T[K]> };
type BrowserStats = Exclude<Awaited<ReturnType<NonNullable<MoqtConnection['getConnectionStats']>>>, string | undefined>;
/** @experimental Open application entry contract. timestamp is epoch milliseconds. */
export interface ConnectionStatsEntry {
  readonly [member: string]: unknown;
  readonly id: string;
  readonly type: string;
  readonly timestamp: number;
}
/** @experimental Native totals and current backlog, flattened without renaming. */
export interface MoqSessionStats extends ConnectionStatsEntry, Offered<SessionStats['totals'] & SessionStats['sendTotals']>, NonNullable<SessionStats['sendGauges']> {
  readonly type: 'moq-session';
  readonly draft: MoqtConnection['draftVersion'];
  readonly state: MoqtConnection['session']['state'];
  readonly transportId?: string;
  readonly requests?: SessionStats['requests'];
  readonly close?: NonNullable<SessionStats['close']>;
}
/** @experimental Browser-owned gauges: RTT in milliseconds, estimatedSendRate in bits/s. */
export interface MoqTransportStats extends ConnectionStatsEntry, BrowserStats {
  readonly type: 'moq-transport';
  readonly kind: 'webtransport';
  readonly protocol?: string;
  readonly connectionStatsStatus: 'available' | 'unavailable-in-browser' | 'unavailable' | 'not-read';
  /** Epoch time of the read producing values, or the latest failure if no values exist. */
  readonly connectionStatsReadMs?: number;
}
type TrackStats<T> = Offered<Omit<T, 'trackNamespace' | 'trackName'>>;
/** @experimental Native receive counters; lastObjectReceivedMs is epoch milliseconds. */
export interface MoqSubscriptionStats extends ConnectionStatsEntry, TrackStats<SubscriptionReceiveStats> {
  readonly type: 'moq-subscription';
  readonly requestId: bigint;
  readonly sessionId: string;
  readonly namespace?: readonly string[];
  readonly name?: string;
  readonly state?: string;
  readonly largestLocation?: { readonly groupId: bigint; readonly objectId: bigint };
}
/** @experimental Decoded publication identity passed to application metadata providers. */
export interface PublicationIdentity {
  readonly sessionId: string;
  readonly requestId: bigint;
  readonly trackAlias?: bigint;
  readonly namespace?: readonly string[];
  readonly name?: string;
  readonly initiatedBy: PublicationSendStats['initiatedBy'];
}
/** @experimental Sent means handed to transport, not delivered; lastObjectSentMs is epoch milliseconds.
 * Live-state and backlog gauges are absent on ended entries. Native bounded maps retain their original shapes. */
export interface MoqPublicationStats extends ConnectionStatsEntry, TrackStats<PublicationSendStats> {
  readonly type: 'moq-publication';
  readonly requestId: bigint;
  readonly initiatedBy: PublicationSendStats['initiatedBy'];
  readonly sessionId: string;
  readonly namespace?: readonly string[];
  readonly name?: string;
  readonly codecId?: string;
  readonly encoderId?: string;
}
/** @experimental Providers run synchronously during reads and teardown capture; thrown errors reject reads.
 * Either provider creates an independent source. Failed final capture rejects later reads with the original cause. */
export interface ConnectionStatsOptions {
  /** Entries with reserved connection-* ids are dropped to protect native facts without failing collection. */
  readonly entries?: () => Iterable<ConnectionStatsEntry>;
  readonly publicationMetadata?: (identity: PublicationIdentity) => { readonly codecId?: string; readonly encoderId?: string };
}
/** @experimental Detached values; readers must tolerate new types and members. */
export type ConnectionStatsReport = ReadonlyMap<string, ConnectionStatsEntry>;
/** @experimental Connection-owned lifetime, on-demand collection, no timers. */
export interface ConnectionStatsSource {
  getStats(): Promise<ConnectionStatsReport>;
}
const sources = new WeakMap<MoqtConnection, ConnectionStatsSource>();
function present<T extends object>(value: T): Offered<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined)) as Offered<T>;
}
function timed<T extends { lastObjectSentMs?: number; lastObjectReceivedMs?: number }>(value: T) {
  return present({ ...value,
    lastObjectSentMs: value.lastObjectSentMs === undefined ? undefined : performance.timeOrigin + value.lastObjectSentMs,
    lastObjectReceivedMs: value.lastObjectReceivedMs === undefined ? undefined : performance.timeOrigin + value.lastObjectReceivedMs });
}
function track(value: SubscriptionReceiveStats | PublicationSendStats) {
  const { trackNamespace, trackName, ...rest } = value;
  const decode = (bytes: readonly number[]) => new TextDecoder().decode(Uint8Array.from(bytes));
  return { ...timed(rest), ...present({ namespace: trackNamespace?.map(decode), name: trackName && decode(trackName) }) };
}

/** @experimental Cached per connection only when neither provider is supplied. IDs are stable within a source.
 * Reads return cached browser values immediately, replacing pending refreshes after five seconds.
 * Failed reads preserve values; status describes the latest completed read. Teardown freezes the last
 * completed refresh and all counters, while close and end facts can still arrive afterward.
 * Synchronous freeze requires the same module copy as the connection; a second bundle/version misses
 * it and freezes what remains on its first post-close read. Late attachment cannot recover removed state.
 */
export function createConnectionStatsSource(connection: MoqtConnection, options: ConnectionStatsOptions = {}): ConnectionStatsSource {
  const cacheable = options.entries === undefined && options.publicationMetadata === undefined;
  const cached = cacheable && sources.get(connection);
  if (cached) return cached;
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  const idFor = (owner: object): number => {
    let id = ids.get(owner);
    if (id === undefined) { id = ++nextId; ids.set(owner, id); }
    return id;
  };
  const prefix = `connection-${idFor(connection)}`, sessionId = `${prefix}-session`;
  let final: ConnectionStatsReport | undefined;
  let terminal = false;
  let captureError: Error | undefined;
  let browser: Partial<MoqTransportStats> = {};
  let valuesReadMs: number | undefined;
  let refreshing: { started: number } | undefined;
  const read = () => { try { return connection.getStats?.(); } catch { return undefined; } };
  const collect = (): ConnectionStatsReport => {
    const native = read(), info = connection.transportInfo;
    const timestamp = performance.timeOrigin + performance.now();
    const report = new Map<string, ConnectionStatsEntry>();
    const put = (entry: ConnectionStatsEntry) => { report.set(entry.id, entry); };
    if (info?.kind === 'webtransport') put({ id: `${prefix}-transport`, type: 'moq-transport', timestamp,
      kind: info.kind, ...present({ protocol: info.protocol }),
      connectionStatsStatus: connection.getConnectionStats ? 'not-read' : 'unavailable-in-browser', ...browser } as MoqTransportStats);
    put({ id: sessionId, type: 'moq-session', timestamp, draft: connection.draftVersion, state: connection.session.state,
      ...present({ transportId: report.has(`${prefix}-transport`) ? `${prefix}-transport` : undefined,
        requests: native?.requests, close: native?.close }),
      ...timed({ ...native?.totals, ...native?.sendTotals }), ...present(native?.sendGauges ?? {}) } as MoqSessionStats);
    for (const sub of [...native?.subscriptions ?? [], ...native?.endedSubscriptions ?? []]) {
      const owner = connection.session.getSubscription(sub.requestId) ?? connection.session.getIncomingSubscription(sub.requestId);
      put({ ...track(sub), id: `${prefix}-subscription-${sub.requestId}`, type: 'moq-subscription', timestamp, sessionId,
        ...present({ state: sub.endedBy ? 'terminated' : owner?.state, largestLocation: owner?.largestLocation }) } as MoqSubscriptionStats);
    }
    for (const pub of [...native?.publications ?? [], ...native?.endedPublications ?? []]) {
      const decoded = track(pub);
      const identity: PublicationIdentity = { sessionId, requestId: pub.requestId, initiatedBy: pub.initiatedBy,
        ...present({ trackAlias: pub.trackAlias, namespace: decoded.namespace, name: decoded.name }) };
      const metadata = options.publicationMetadata?.(identity);
      put({ ...decoded, id: `${prefix}-publication-${pub.requestId}`, type: 'moq-publication', timestamp, sessionId,
        ...present({ codecId: metadata?.codecId, encoderId: metadata?.encoderId }) } as MoqPublicationStats);
    }
    for (const entry of options.entries?.() ?? []) if (!entry.id.startsWith('connection-')) put(present(entry) as ConnectionStatsEntry);
    return report;
  };
  const freeze = () => {
    if (terminal) return;
    terminal = true; // The browser cutoff holds even when collection or cloning fails.
    const captures = statsTeardown.get(connection);
    captures?.delete(freeze);
    if (!captures?.size) statsTeardown.delete(connection);
    try { final = structuredClone(collect()); }
    catch (cause) { captureError = new Error('Final statistics capture failed', { cause }); }
  };
  const source: ConnectionStatsSource = {
    async getStats() {
      if (connection.session.state === 'closed') freeze();
      if (captureError) throw captureError;
      const report = new Map(final ?? collect());
      if (final) {
        const native = read();
        report.set(sessionId, { ...report.get(sessionId)!, state: connection.session.state, ...present({ close: native?.close }) } as MoqSessionStats);
        for (const value of report.values()) {
          const entry = value as MoqSubscriptionStats | MoqPublicationStats;
          if (entry.type !== 'moq-subscription' && entry.type !== 'moq-publication') continue;
          const end = entry.type === 'moq-subscription' ? native?.endedSubscriptions.find(s => s.requestId === entry.requestId)
            : entry.type === 'moq-publication' ? native?.endedPublications.find(p => p.requestId === entry.requestId) : undefined;
          const updated = { ...entry, ...present({ endedBy: end?.endedBy, errorCode: end?.errorCode,
            terminationCode: end?.terminationCode, errorReason: end?.errorReason }) };
          if (updated.type === 'moq-publication') {
            for (const key of ['state', 'forwardState', 'subscriberPriority', 'openSubgroupStreams', 'objectsInFlight'] as const) delete updated[key];
          } else Object.assign(updated, { state: 'terminated' });
          report.set(entry.id, updated);
        }
      } else {
        const getStats = connection.transportInfo?.kind === 'webtransport' && connection.getConnectionStats;
        const started = performance.now();
        if (getStats && (!refreshing || started - refreshing.started >= 5_000)) {
          const refresh = { started }; refreshing = refresh;
          void Promise.resolve().then(() => terminal ? undefined : getStats()).catch(() => undefined).then(value => {
            if (terminal || refreshing !== refresh) return;
            refreshing = undefined;
            const available = value && typeof value === 'object';
            if (available) valuesReadMs = performance.timeOrigin + started;
            browser = { ...(available ? present(value) : browser),
              connectionStatsStatus: value === 'unavailable-in-browser' ? value : value ? 'available' : 'unavailable',
              connectionStatsReadMs: valuesReadMs ?? performance.timeOrigin + started };
          });
        }
      }
      return structuredClone(report);
    },
  };
  if (cacheable) sources.set(connection, source);
  if (connection.session.state !== 'closed') {
    const captures = statsTeardown.get(connection) ?? new Set<() => void>();
    captures.add(freeze); statsTeardown.set(connection, captures);
  }
  return source;
}
