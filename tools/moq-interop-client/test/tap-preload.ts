import { registerHooks } from 'node:module';
import type { connectPeer, ConnectFn } from '../src/main.js';

// Exercise the entrypoint with controlled sessions through its existing seam.
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith('/src/main.js')) return loaded;
    const source = String(loaded.source).replace(
      'if (process.argv[1] && import.meta.url',
      `__setConnect((await import(${JSON.stringify(import.meta.url)})).controlledConnect(connectPeer));
__setBoundScale(0.001);
if (process.argv[1] && import.meta.url`,
    );
    return { ...loaded, source };
  },
});

export function controlledConnect(open: typeof connectPeer): ConnectFn {
  const connections = new Map<string, { onSubscribe?: (id: bigint, ns: Uint8Array[], track: Uint8Array) => void }>();
  return async (draft, label, scope, ...rest) => {
    const mode = process.env.DIAGNOSTIC_MODE;
    if (mode === 'partial' && label === 'subscriber') throw new Error('connection refused');
    if (mode === 'empty') throw new Error('connection refused');
    const protocol = mode === 'unknown-all' || mode === 'unknown' || mode === 'legacy' || mode === 'legacy-unknown' ? undefined
      : mode === 'roles' && label === 'subscriber' ? 'moqt-16' : 'moqt-18';
    const transport = {
      kind: mode === 'quic' ? 'quic' : 'webtransport',
      protocol,
      ...(mode === 'reliability-absent' || mode === 'unknown-all' ? {} : {
        reliability: mode === 'h2' ? 'reliable-only'
          : mode === 'reliability-pending' ? 'pending'
          : mode === 'reliability-unrecognized' ? 'unrecognized' : 'supports-unreliable',
      }),
      closed: Promise.resolve(),
    };
    let withdrawn = false;
    const conn = {
      onMessage: (_message: unknown) => {},
      onQlogEvent: (_event: unknown) => {},
      onSubscribe: undefined as ((id: bigint, ns: Uint8Array[], track: Uint8Array) => void) | undefined,
      draftVersion: 14,
      async connect() {
        if (mode === 'legacy') this.onQlogEvent({ type: 'control_message_parsed',
          message: { type: 'SERVER_SETUP', parameters: new Map() } });
        if (mode === 'failure') this.onQlogEvent({ type: 'control_message_parsed', message: { type: 'SETUP' } });
        if (mode === 'failure') throw new Error('bad: "value"\nnext\r\t\0\u0085\u2028\u2029');
      },
      async close() { if (mode === 'failure') throw new Error('close: "failed"\nagain'); },
      publishNamespace() { this.onMessage({ type: 'REQUEST_OK', requestId: 0n }); return 0n; },
      async publishNamespaceDone() {
        if (withdrawn) throw new Error('already withdrawn');
        withdrawn = true;
      },
      async subscribe(ns: Uint8Array[], track: Uint8Array, options: { onRequestId: (id: bigint) => void }) {
        options.onRequestId(0n);
        const pub = connections.get('publisher');
        pub?.onSubscribe?.(0n, ns, track);
        this.onMessage({ type: pub ? 'SUBSCRIBE_OK' : 'REQUEST_ERROR', requestId: 0n });
      },
      async acceptSubscribe() {},
      async rejectSubscribe() {},
    };
    connections.set(label, conn);
    // The optional role argument is forwarded without changing old seam calls.
    return open(mode?.startsWith('legacy') ? 14 : draft, label, scope, {
      makeTransport: async () => transport,
      makeConnection: () => conn,
    }, ...rest);
  };
}
