/**
 * Browser WebTransport factory for @openmoq/player.
 *
 * Creates a `createTransport` factory that the player calls with a URL
 * to get a ready WebTransport connection. Handles cert hash pinning
 * for local development with self-signed certificates and MOQT version
 * negotiation via WT-Available-Protocols.
 *
 * Usage:
 * ```ts
 * const player = new MoqtPlayer({
 *   url: relayUrl,
 *   namespace,
 *   createTransport: createWebTransport({ certHash, draftVersion: 14 }),
 *   createConnection: () => new MoqtConnection(14),
 *   ...
 * });
 * ```
 *
 * @see draft-ietf-moq-transport-16 §3.1 (WebTransport + WT-Available-Protocols)
 * @module
 */

import type { WebTransportLike } from '@openmoq/webtransport';

/** Options for creating the WebTransport factory. */
export interface WebTransportFactoryOptions {
  /** Cancels startup only; after readiness the caller owns transport shutdown. */
  readonly signal?: AbortSignal;
  /**
   * SHA-256 certificate hash as ArrayBuffer for self-signed certs.
   * Passed to `serverCertificateHashes` in the WebTransport constructor.
   */
  readonly certHash?: ArrayBuffer;

  /**
   * MOQT draft version for protocol negotiation.
   *
   * Sets the `protocols` option on the WebTransport constructor, which
   * sends the `WT-Available-Protocols` header to the server. The server
   * selects a protocol and the result is available on `transport.protocol`.
   *
   * - 23 → `["moqt-23"]`
   * - 22 → `["moqt-22"]`
   * - 18 → `["moqt-18"]`
   * - 16 → `["moqt-16"]`
   * - 14 → no protocols sent (h3 ALPN fallback, in-band CLIENT_SETUP negotiation)
   * - undefined → `["moqt-16"]` (the default draft, {@link DEFAULT_DRAFT_VERSION})
   *
   * @see draft-ietf-moq-transport-16 §3.1 (version negotiation)
   * @see W3C WebTransport §3.3 (WT-Available-Protocols)
   */
  readonly draftVersion?: 14 | 16 | 18 | 22 | 23;
}

/** The draft offered when the caller names none. */
const DEFAULT_DRAFT_VERSION = 16;

/**
 * Create a `createTransport` factory for the player config.
 *
 * Returns an async function that creates and awaits a WebTransport connection.
 * The player calls this with the constructed URL.
 *
 * @param options - Optional cert hash and draft version.
 * @returns Factory function: `(url: string) => Promise<WebTransportLike>`
 */
export function createWebTransport(
  options?: WebTransportFactoryOptions,
): (url: string) => Promise<WebTransportLike> {
  return async (url: string): Promise<WebTransportLike> => {
    // Build options as a plain object — WebTransportOptions varies by environment.
    // §3.1: WT-Available-Protocols for MOQT version negotiation.
    // Default: offer ['moqt-16']. Draft-14 does not send protocols —
    // it relies on h3 ALPN with in-band CLIENT_SETUP version list.
    const draftVersion = options?.draftVersion ?? DEFAULT_DRAFT_VERSION;
    const buildOpts = (withProtocols: boolean): any => {
      const opts: any = {};
      if (options?.certHash) {
        opts.serverCertificateHashes = [{
          algorithm: 'sha-256',
          value: options.certHash,
        }];
      }
      if (!withProtocols) return opts;
      // Protocol negotiation via WT-Available-Protocols (§3.1).
      // Draft-14 and below used "moq-00" ALPN over raw QUIC, but over WebTransport
      // the protocol string isn't recognized by servers. Draft-14 falls back to
      // plain h3 ALPN with in-band version negotiation in CLIENT_SETUP (§9.3).
      // Draft-15+ use "moqt-{N}" which servers recognize over WebTransport.
      // Don't offer moq-00/moqt-14 — servers reject unknown protocol strings.
      if (draftVersion >= 15) opts.protocols = [`moqt-${draftVersion}`];
      // draft-14: no protocols sent — h3 ALPN fallback with CLIENT_SETUP version list
      return opts;
    };

    const failureDetail = (err: unknown, protocols?: string[]): string => {
      const wte = err as { source?: string; streamErrorCode?: number; message?: string };
      return [
        wte.message ?? 'unknown',
        wte.source ? `source=${wte.source}` : '',
        wte.streamErrorCode != null ? `code=${wte.streamErrorCode}` : '',
        protocols ? `protocols=[${protocols.join(',')}]` : '',
      ].filter(Boolean).join(' | ');
    };

    const attempt = async (withProtocols: boolean) => {
      if (options?.signal?.aborted) throw options.signal.reason;
      const opts = buildOpts(withProtocols);
      const transport = new WebTransport(url, opts);
      // Park `closed`: when `ready` rejects, `closed` rejects too, and an
      // unobserved rejection spams the console on strict UAs (Safari).
      (transport as any).closed?.catch?.(() => {});
      const connectStart = performance.now();
      const signal = options?.signal;
      if (signal) {
        let rejectAbort!: (error: unknown) => void;
        const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
        const onAbort = () => {
          try { transport.close(); } catch { /* ready may already have failed */ }
          rejectAbort(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (signal.aborted) onAbort();
          await Promise.race([transport.ready, cancelled]);
          if (signal.aborted) throw signal.reason;
        } finally { signal.removeEventListener('abort', onAbort); }
      } else {
        await transport.ready;
      }
      const required = draftVersion >= 22 ? draftVersion : undefined;
      if (required !== undefined && (transport as unknown as { protocol?: string }).protocol !== `moqt-${required}`) {
        transport.close();
        throw new Error(`WebTransport did not negotiate moqt-${required} (draft-${required} section 6.2.1)`);
      }
      return { transport, handshakeRttMs: performance.now() - connectStart };
    };

    const firstOpts = buildOpts(true);
    let connected: Awaited<ReturnType<typeof attempt>>;
    try {
      connected = await attempt(true);
    } catch (err) {
      if (options?.signal?.aborted) throw options.signal.reason;
      const detail = failureDetail(err, firstOpts.protocols);
      if (!firstOpts.protocols || draftVersion >= 22) {
        throw new Error(`WebTransport connection failed: ${detail}`);
      }
      // Preserve the older-draft compatibility retry for deployed endpoints
      // without WT subprotocol negotiation. Drafts 22 and 23 require negotiation
      // and cannot use this fallback; SETUP does not carry a version list.
      try {
        connected = await attempt(false);
      } catch (retryErr) {
        if (options?.signal?.aborted) throw options.signal.reason;
        throw new Error(
          `WebTransport connection failed: ${detail} ` +
          `(retry without protocols also failed: ${failureDetail(retryErr)})`,
        );
      }
    }
    const { transport, handshakeRttMs } = connected;
    const wt = transport as unknown as WebTransportLike;
    const native = transport as unknown as {
      getStats?: () => Promise<Omit<
        Exclude<Awaited<ReturnType<NonNullable<WebTransportLike['getConnectionStats']>>>, string | undefined>,
        'estimatedSendRate'
      > & { readonly estimatedSendRate?: number | null }>;
    };

    // Return a thin wrapper that adds handshakeRttMs without mutating
    // the original WebTransport object (which may freeze properties).
    const wrappedTransport = {
      get handshakeRttMs() { return handshakeRttMs; },
      createBidirectionalStream: () => wt.createBidirectionalStream(),
      createUnidirectionalStream: () => (transport as any).createUnidirectionalStream(),
      createStreamError(code: number, cause?: unknown): Error {
        const Constructor = (globalThis as unknown as {
          WebTransportError?: new (message: string, options: { source: string; streamErrorCode: number }) => Error & { source: string; streamErrorCode: number };
        }).WebTransportError;
        if (!Constructor) throw new Error('WebTransportError is unavailable');
        const reason = new Constructor('Stream cancelled', { source: 'stream', streamErrorCode: code });
        if (!(reason instanceof Constructor) || reason.source !== 'stream' || reason.streamErrorCode !== code) {
          throw new Error('WebTransportError did not retain the stream code');
        }
        Object.defineProperty(reason, 'cause', { value: cause, configurable: true });
        return reason;
      },
      async resetSendStream(
        writer: WritableStreamDefaultWriter<Uint8Array>,
        reason: unknown,
        pendingFin?: Promise<void>,
      ): Promise<void> {
        try {
          await writer.abort(reason);
        } catch (error) {
          if (error !== reason || !pendingFin) throw error;
          // W3C WebTransport §7.4 rejects PendingOperation with the abort
          // signal's reason only AFTER the underlying reset fulfills. When a
          // FIN is pending, Web Streams propagates that rejection to abort().
          // This is reset evidence for WebTransport, not for arbitrary sinks.
          const resetFin = await pendingFin.then(() => false, (finError) => finError === reason);
          if (!resetFin) throw error;
        }
      },
      get incomingUnidirectionalStreams() { return wt.incomingUnidirectionalStreams; },
      // draft-18 inbound request streams (e.g. a publisher's PUBLISH, §10.10)
      // arrive as peer-initiated bidi streams; surface them when present.
      get incomingBidirectionalStreams() { return (transport as any).incomingBidirectionalStreams; },
      get datagrams() { return wt.datagrams; },
      close: (info: Parameters<WebTransportLike['close']>[0]) => wt.close(info),
      get closed() { return wt.closed; },
    };

    const protocol = (transport as any).protocol as string | undefined;
    return {
      ...(protocol !== undefined ? { protocol } : {}),
      ...wrappedTransport,
      ...(typeof native.getStats === 'function' ? { getConnectionStats: async () => {
        try {
          const stats = await native.getStats!();
          const { smoothedRtt, minRtt, rttVariation, estimatedSendRate, datagrams } = stats;
          const drops = datagrams ? Object.fromEntries(
            ['droppedIncoming', 'expiredIncoming', 'expiredOutgoing', 'lostOutgoing']
              .filter(key => datagrams[key as keyof typeof datagrams] !== undefined)
              .map(key => [key, datagrams[key as keyof typeof datagrams]]),
          ) : {};
          return {
            ...(smoothedRtt !== undefined ? { smoothedRtt } : {}),
            ...(minRtt !== undefined ? { minRtt } : {}),
            ...(rttVariation !== undefined ? { rttVariation } : {}),
            ...(estimatedSendRate != null ? { estimatedSendRate } : {}),
            ...(Object.keys(drops).length ? { datagrams: drops } : {}),
          };
        } catch (error) {
          try {
            const failure = error as { name?: unknown; result?: unknown } | null;
            if (failure?.name === 'NS_ERROR_NOT_IMPLEMENTED' || failure?.result === 0x80004001) return 'unavailable-in-browser' as const;
          } catch { /* Rejection fields may themselves throw. */ }
          return undefined;
        }
      } } : {}),
    } satisfies WebTransportLike;
  };
}
