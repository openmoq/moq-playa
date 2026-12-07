import type { MoqtConnection } from '@openmoq/webtransport';
import { createConnectionStatsSource } from '@openmoq/webtransport/stats';
import type { ConnectionStatsSource } from '@openmoq/webtransport/stats';
import type { Fact, SourceDescriptor } from '@openmoq/devtools-protocol';
import type { CaptureLimits } from './types.js';
import type { DiagnosticRegistry } from './registry.js';
import { DiagnosticCapture } from './capture.js';
import { createRecorder, reportFact } from './observation.js';

export interface ConnectionDiagnosticsOptions {
  readonly registry: DiagnosticRegistry;
  readonly exposure: 'development' | 'production';
  readonly clock?: { readonly id: string; readonly now: () => number };
  readonly recording?: boolean;
  readonly limits?: Partial<CaptureLimits>;
  readonly modules?: SourceDescriptor['modules'];
  /** Application-owned source, including entries and publication metadata; otherwise the cached default. */
  readonly source?: ConnectionStatsSource;
}
export interface ConnectionDiagnosticsInstallation {
  readonly source: SourceDescriptor;
  dispose(): void;
}
const instances = new WeakMap<MoqtConnection, { id: string; installed: WeakMap<DiagnosticRegistry, ConnectionDiagnosticsInstallation> }>();
/** Explicit opt-in for a live connection. Sampling runs only while attached or recording.
 * Close releases an inactive install immediately; while active a final report precedes the end.
 * The ended source stays drainable for up to one second. dispose() cancels all work.
 * Duplicate installs on one registry, invalid exposure and closed connections throw.
 */
export function installConnectionDiagnostics(connection: MoqtConnection, options: ConnectionDiagnosticsOptions): ConnectionDiagnosticsInstallation {
  if (options.exposure !== 'development' && options.exposure !== 'production') throw new Error('Explicit diagnostic exposure is required');
  if (options.registry.sourceKind !== 'attached') throw new Error('Connection diagnostics require an attached-source registry');
  if (connection.session.state === 'closed') throw new Error('Cannot observe a closed connection');
  let instance = instances.get(connection);
  if (!instance) { instance = { id: crypto.randomUUID(), installed: new WeakMap() }; instances.set(connection, instance); }
  if (instance.installed.has(options.registry)) throw new Error('Connection diagnostics already installed for this connection and registry');
  const clock = options.clock ?? { id: 'performance', now: () => performance.now() };
  const writers = new Set<(fact: Fact) => void>();
  const baseline = new Map<string, Fact>();
  let baselineBytes = 0;
  let requestTypes = new Map<bigint, string>();
  const utf8 = new TextEncoder();
  const sessionId = crypto.randomUUID();
  let active = false, disposed = false, ending = false, epoch = 0;
  let timer: ReturnType<typeof setInterval> | undefined, reportTimer: ReturnType<typeof setInterval> | undefined;
  let withdrawal: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined, source = options.source;
  let off = () => {};
  let setupStart: number | null = null, setupDuration: number | null = null;
  const emit = (fact: Fact, lane: 'sparse' | 'dense' = 'sparse') => {
    if (!active || disposed) return;
    const key = fact.kind === 'session' ? 'session' : fact.kind === 'request' ? fact.requestId : null;
    if (key !== null) {
      const text = JSON.stringify(fact), old = baseline.get(key);
      if (old && JSON.stringify(old) === text) return;
      if (old) { baselineBytes -= utf8.encode(JSON.stringify(old)).byteLength; baseline.delete(key); }
      const bytes = utf8.encode(text).byteLength;
      if (bytes <= 524288) {
        while (baseline.size >= 2048 || baselineBytes + bytes > 524288) {
          const [id, value] = baseline.entries().next().value!;
          baselineBytes -= utf8.encode(JSON.stringify(value)).byteLength; baseline.delete(id);
        }
        baseline.set(key, fact); baselineBytes += bytes;
      }
    }
    capture.emit(fact, lane);
    for (const write of writers) { try { write(fact); } catch { /* Recording cannot affect the connection. */ } }
  };
  const stop = () => {
    active = false; epoch++;
    clearInterval(timer); clearInterval(reportTimer); timer = reportTimer = undefined;
    off(); off = () => {}; baseline.clear(); baselineBytes = 0;
  };
  const guarded = (run: () => void) => { try { run(); } catch { stop(); capture.dispose(); } };
  const readReport = (final = false) => {
    if (!active || disposed || pending) return;
    const current = epoch;
    source ??= createConnectionStatsSource(connection);
    pending = source.getStats().then(report => {
      if (active && !disposed && current === epoch && (!ending || final)) emit(reportFact(report.values(), clock.id));
    }).catch(() => { /* A failed read supplies no invented values. */ }).finally(() => {
      pending = undefined;
      if (active && !disposed && !ending && current !== epoch) readReport();
    });
  };
  const finish = () => {
    if (ending || disposed) return;
    if (!active) { installation.dispose(); return; }
    ending = true; clearInterval(timer); clearInterval(reportTimer);
    withdrawal = setTimeout(() => installation.dispose(), 1000);
    const current = epoch;
    void Promise.resolve(pending).then(() => {
      if (active && !disposed && current === epoch) { guarded(sample); readReport(true); return pending; }
    }).finally(() => { if (!disposed) { stop(); capture.dispose(); } });
  };
  const sample = () => {
    const state = connection.session.state, binding = connection.transportInfo, draft = connection.draftVersion;
    if (binding) {
      if (state === 'established' && setupStart !== null && setupDuration === null) {
        const elapsed = clock.now() - setupStart;
        if (Number.isFinite(elapsed) && elapsed >= 0) setupDuration = elapsed;
      }
      emit({ kind: 'session', sessionId, state: state === 'closed' ? 'closed' : state === 'draining' ? 'closing'
        : state === 'established' ? 'ready' : state === 'setup_pending' ? 'setup' : 'dialing',
        transport: binding.kind, endpoint: null, draft,
        draftEvidence: binding.protocol === (draft === 14 ? 'moq-00' : `moqt-${draft}`) ? 'transport' : 'configured',
        offeredProtocols: [], negotiatedProtocol: binding.protocol, setupDurationMs: setupDuration,
        maxRequestId: draft === 18 || draft === 22 || draft === 23 ? { value: null, unavailable: 'not-applicable' }
          : state === 'established' || state === 'draining' ? { value: String(connection.session.peerMaxRequestId), unavailable: null }
            : { value: null, unavailable: 'not-observed' } });
    }
    const stats = connection.getStats?.();
    const remembered = new Map<bigint, string>();
    for (const sub of [...stats?.subscriptions ?? [], ...stats?.endedSubscriptions ?? [], ...stats?.publications ?? [], ...stats?.endedPublications ?? []]) {
      const owner = connection.session.getSubscription(sub.requestId) ?? connection.session.getIncomingSubscription(sub.requestId);
      const requestType = ('initiatedBy' in sub ? sub.initiatedBy === 'publish' : owner?.isPublishInitiated)
        ? 'PUBLISH' : requestTypes.get(sub.requestId) ?? 'SUBSCRIBE';
      remembered.set(sub.requestId, requestType);
      const state = 'state' in sub ? sub.state : owner?.state;
      const ended = sub.endedBy;
      emit({ kind: 'request', sessionId, requestId: String(sub.requestId), requestType,
        trackId: null, trackAlias: sub.trackAlias === undefined ? null : String(sub.trackAlias),
        state: ended === 'request-error' ? 'refused' : ended === 'unsubscribed' ? 'cancelled' : ended === 'rollback' ? 'failed'
          : ended ? 'done' : state === 'established' ? 'accepted' : 'pending' });
    }
    requestTypes = remembered; // Retain types only for the native live/ended inventory.
    if (state === 'closed') finish();
  };
  const capture = new DiagnosticCapture({ source: { sourceId: instance.id, runId: crypto.randomUUID(), kind: 'attached',
    exposure: options.exposure, label: 'Connection', synthetic: false, modules: options.modules ?? [],
    capabilities: ['stats-report', 'session', 'requests', ...(options.recording === false ? [] : ['recording'])] },
    clock, ...(options.limits ? { limits: options.limits } : {}), onActiveChange(enabled) {
      if (!enabled) { stop(); return; }
      if (active || disposed || ending) return;
      active = true; epoch++;
      guarded(() => {
        off = connection.observeQlogEvents(event => {
          if (!active || disposed || ending) return;
          if (event.type !== 'control_message_created' && event.type !== 'control_message_parsed') return;
          guarded(() => {
            const message = event.message;
            emit({ kind: 'control', sessionId, streamId: null,
              requestId: 'requestId' in message && message.requestId !== undefined ? String(message.requestId) : null,
              messageType: message.type, direction: event.type === 'control_message_created' ? 'sent' : 'received' }, 'dense');
            if (event.type === 'control_message_created' && (message.type === 'CLIENT_SETUP' || message.type === 'SETUP')) setupStart = clock.now();
            const current = epoch;
            queueMicrotask(() => { if (active && !ending && current === epoch) guarded(sample); });
          });
        });
        sample();
        if (!ending) { readReport(); timer = setInterval(() => guarded(sample), 250); reportTimer = setInterval(() => guarded(readReport), 1000); }
      });
    } });
  const unregister = options.registry.register(capture, options.recording === false ? undefined : {
    createRecorder: ({ maxBytes }) => createRecorder(capture.descriptor.runId, clock, maxBytes, writers, () => [...baseline.values()]),
  });
  const installation: ConnectionDiagnosticsInstallation = {
    get source() { return capture.descriptor; },
    dispose() {
      if (disposed) return;
      disposed = true; closeOff(); requestTypes.clear(); clearTimeout(withdrawal); stop(); capture.dispose(); unregister(); instance!.installed.delete(options.registry);
    },
  };
  const closeOff = connection.observeClose(() => guarded(finish));
  instance.installed.set(options.registry, installation);
  return installation;
}
