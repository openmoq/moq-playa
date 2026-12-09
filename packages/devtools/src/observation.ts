import { TraceRecorder } from '@openmoq/transport/trace-recorder';
import { MAX_MESSAGE_BYTES, projectObservation } from '@openmoq/devtools-protocol';
import type { Fact } from '@openmoq/devtools-protocol';
import type { DiagnosticRecorder } from './registry.js';
const noop = () => {};
const utf8 = new TextEncoder();
export function reportFact(values: Iterable<unknown>, clockId: string): Fact {
  const entries = JSON.parse(JSON.stringify([...values], (key, value: unknown) =>
    (key === 'reason' || key === 'errorReason') && typeof value === 'string' ? '[redacted]'
      : typeof value === 'bigint' ? value.toString() : value));
  return projectObservation({ clockId, timeMs: 0, fact: { kind: 'stats_report', entries } }).fact;
}
export function createRecorder(runId: string, clock: { id: string; now: () => number }, maxBytes: number,
  writers: Set<(fact: Fact) => void>, baseline: () => readonly Fact[]): DiagnosticRecorder {
    // A recording runs from Record to Stop, so only its byte budget may evict:
    // no age window, and no event count that could fill before the bytes do.
    const unbounded = Number.MAX_SAFE_INTEGER;
    const trace = new TraceRecorder({ runId, clock: { clock_id: clock.id, clock_type: 'monotonic', now: () => clock.now() }, eventSchemas: [], title: 'Playa DevTools recording',
      limits: { maxLogMessageChars: MAX_MESSAGE_BYTES, denseMaxBytes: Math.floor(maxBytes / 2), sparseMaxBytes: Math.floor(maxBytes / 4), metadataMaxBytes: Math.floor(maxBytes / 8),
        denseMaxAgeMs: unbounded, sparseMaxAgeMs: unbounded, denseMaxEvents: unbounded, sparseMaxEvents: unbounded } });
    const base = { error: noop, warn: noop, info: noop, debug: noop };
    const sparse = trace.logger(base), dense = trace.logger(base, { lane: 'dense' });
    const dropped = { dense: 0n, sparse: 0n };
    const write = (fact: Fact) => {
      const lane = fact.kind === 'object' || fact.kind === 'stage' || fact.kind === 'control' ? 'dense' : 'sparse';
      const message = `[devtools_observation:v1] ${JSON.stringify(fact)}`;
      // Structured observations must never pass through log text truncation.
      if (utf8.encode(message).byteLength > MAX_MESSAGE_BYTES) {
        dropped[lane]++;
        trace.declare('diagnostic_loss', { dense: String(dropped.dense), sparse: String(dropped.sparse) });
        return;
      }
      (lane === 'dense' ? dense : sparse).info(message);
    };
    return {
      start() { trace.start(); trace.declare('trace_capabilities', { source: 'Playa diagnostics', encoding: 'devtools_observation:v1 loglevel text; no media payload or credentials' }); trace.declare('diagnostic_baseline', { facts: baseline() }); writers.add(write); },
      stop() { writers.delete(write); trace.stop(); },
      dump: () => trace.dump(),
      dispose() { writers.delete(write); trace.stop(); trace.clear(); },
    };
}
