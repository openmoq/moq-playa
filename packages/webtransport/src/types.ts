/**
 * Minimal byte-transport interfaces for testability.
 *
 * These mirror the browser WebTransport API. A native QUIC binding can expose
 * the same byte-stream surface while identifying its transport kind.
 *
 * @see https://www.w3.org/TR/webtransport/
 * @module
 */

/** Bidirectional stream — readable + writable byte channels. */
export interface WebTransportBidirectionalStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}

/** Info returned when a WebTransport session closes. */
export interface WebTransportCloseInfo {
  closeCode?: number;
  reason?: string;
}

/** URI identity copied into native-QUIC MOQT SETUP. */
export interface MoqtSetupRouting {
  readonly authority: string;
  readonly path: string;
}

/**
 * Minimal transport surface used by MoqtConnection.
 *
 * Implementations can supply browser WebTransport, a native QUIC adapter, or
 * a mock for testing. The historical name is retained for API compatibility.
 */
export interface WebTransportLike {
  /**
   * Transport binding. Omitted preserves the historical WebTransport behavior;
   * native QUIC adapters must identify themselves explicitly.
   */
  readonly kind?: 'webtransport' | 'quic';

  /**
   * Negotiated application protocol from WT-Available-Protocols or ALPN.
   * Empty string if no protocol was negotiated.
   * @see draft-ietf-moq-transport-18 §3.1
   * @see W3C WebTransport §3.3
   */
  readonly protocol?: string;

  /**
   * Milliseconds from constructing the transport to its being ready: the
   * connection setup time, including the QUIC and TLS handshakes and the
   * session request. Not a round-trip time sample. Set by the transport
   * factory; the player uses it to choose its render cushion floor.
   */
  readonly handshakeRttMs?: number;

  /**
   * @experimental On-demand detached connection statistics; omitted when unsupported.
   * RTT gauges use WebTransport milliseconds, not WebRTC seconds, and may refresh
   * rarely on receive-only connections. Chrome requires 160 (or the experimental flag).
   * Withheld measurements are absent; rejection resolves undefined (unavailable).
   * Firefox 153 rejects as not implemented: resolves 'unavailable-in-browser'.
   * After close the browser supplies its last values; a failed connection may be unavailable.
   */
  readonly getConnectionStats?: () => Promise<{
    readonly smoothedRtt?: number;
    readonly minRtt?: number;
    readonly rttVariation?: number;
    /** Estimated send rate in bits per second; absent when the browser withholds it. */
    readonly estimatedSendRate?: number;
    readonly datagrams?: {
      readonly droppedIncoming?: number;
      readonly expiredIncoming?: number;
      readonly expiredOutgoing?: number;
      readonly lostOutgoing?: number;
    };
  } | 'unavailable-in-browser' | undefined>;

  /** Maximum peer-accepted QUIC datagram payload. Required and non-zero for
   * native QUIC, where MOQT negotiates datagrams at the QUIC layer. */
  readonly maxDatagramSize?: number;

  /**
   * URI-derived MOQT routing fields for native QUIC. Native adapters must
   * provide these so callers cannot accidentally omit or alter the AUTHORITY
   * and PATH carried in SETUP. WebTransport implementations omit this field.
   */
  readonly setupOptions?: MoqtSetupRouting;

  /** Open a new client-initiated bidirectional stream. */
  createBidirectionalStream(): Promise<WebTransportBidirectionalStream>;

  /** Server-initiated unidirectional streams (data streams). */
  readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;

  /**
   * Peer-initiated bidirectional streams. In draft-18 these carry inbound
   * request-stream openers (e.g. a publisher's PUBLISH, §10.10). Optional so
   * existing transports/tests that never receive them need not provide it.
   */
  readonly incomingBidirectionalStreams?: ReadableStream<WebTransportBidirectionalStream>;

  /** Datagram channel. `writable` is present on transports that support sending
   *  datagrams (draft-18 publisher path). */
  readonly datagrams: {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable?: WritableStream<Uint8Array>;
  };

  /**
   * Open a new client-initiated unidirectional stream for publishing.
   * @see https://www.w3.org/TR/webtransport/#dom-webtransport-createunidirectionalstream
   */
  createUnidirectionalStream?(): Promise<WritableStream<Uint8Array>>;

  /**
   * Build the binding-native RESET_STREAM/STOP_SENDING reason for the four
   * explicit termination operations. Called once per active operation with
   * this transport as receiver and `(code, cause)`; the same object is used for
   * every direction it ends. Browser bindings must retain WebTransportError's
   * stream brand and code. Omission or a thrown error rejects the operation
   * before ownership changes. resetSubgroup supports all drafts; the request
   * operations support drafts 18 and 22. This hook proves no peer acknowledgement.
   */
  createStreamError?(code: number, cause?: unknown): Error;

  /**
   * Reset a send stream created by this transport. Fulfillment must prove that
   * sending was aborted; rejection or non-settlement leaves the reset unproven.
   * `pendingFin` is the caller's in-flight writer.close() promise, if any.
   * Backends may normalize transport-specific abort outcomes here. Omission
   * uses writer.abort() without interpreting its rejection as a successful reset.
   */
  resetSendStream?(
    writer: WritableStreamDefaultWriter<Uint8Array>,
    reason: unknown,
    pendingFin?: Promise<void>,
  ): Promise<void>;

  /** Close the session with optional error code and reason. */
  close(info?: WebTransportCloseInfo): void;

  /** Resolves when the session is closed. */
  readonly closed: Promise<WebTransportCloseInfo>;
}
