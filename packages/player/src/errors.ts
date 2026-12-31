/**
 * Error taxonomy — structured error classification for the player.
 *
 * Classifies all errors by severity (transient/degraded/fatal),
 * source (connection/pipeline/decoder/catalog/player/subscription), and numeric code.
 *
 * Error codes use 0x1000+ range to avoid collision with IANA-assigned
 * MOQT error codes (§13.4) which live in 0x0–0xFFF.
 *
 * @see draft-ietf-moq-transport-16 §13.4 (IANA Error Codes)
 * @module
 */

// ─── Severity ─────────────────────────────────────────────────────────

/**
 * How bad is it?
 *
 * - `transient`: Momentary glitch, self-recoverable (e.g., single datagram decode error).
 * - `degraded`: Quality or functionality reduced but playback continues (e.g., data stream reset).
 * - `fatal`: Playback cannot continue (e.g., control stream lost).
 */
export type ErrorSeverity = 'transient' | 'degraded' | 'fatal';

// ─── Source ───────────────────────────────────────────────────────────

/**
 * Where did the error originate?
 *
 * - `connection`: Network/protocol layer (MoqtConnection).
 * - `pipeline`: Playback pipeline (jitter buffer, gap detection, sync).
 * - `decoder`: Browser decoder (WebCodecs VideoDecoder/AudioDecoder).
 * - `catalog`: Catalog parsing (MSF catalog or delta update).
 * - `player`: Player lifecycle (load, destroy, state machine).
 * - `subscription`: Media track subscription refusal.
 */
export type ErrorSource = 'connection' | 'pipeline' | 'decoder' | 'catalog' | 'player' | 'subscription';

// ─── Error Codes ──────────────────────────────────────────────────────

/**
 * Structured error codes in the 0x1000+ range.
 *
 * Organized by source:
 * - 0x1000–0x10FF: Connection errors
 * - 0x1100–0x11FF: Decoder errors
 * - 0x1200–0x12FF: Catalog errors
 * - 0x1300–0x13FF: Player errors
 * - 0x1400–0x14FF: Pipeline errors
 */
export const PlayerErrorCode = {
  // ── Connection (0x1000) ───────────────────────────────────
  /** Control stream lost — session is dead. @see §3.2 */
  CONTROL_STREAM_LOST: 0x1000,
  /** Data stream reset by publisher. @see §10.4 */
  DATA_STREAM_RESET: 0x1001,
  /** Datagram decode error (unreliable, non-fatal). @see §10.3 */
  DATAGRAM_DECODE_ERROR: 0x1002,
  /** WebTransport connection lost. */
  CONNECTION_LOST: 0x1003,
  /** REQUEST_UPDATE failed — forward state change not sent. @see §9.11 */
  REQUEST_UPDATE_FAILED: 0x1004,
  /** Media delivery starved and the restart ladder was exhausted. */
  MEDIA_STARVED: 0x1005,
  /** One request failed; the session continues. */
  REQUEST_FAILED: 0x1006,

  // ── Decoder (0x1100) ──────────────────────────────────────
  /** Video decoder error (WebCodecs). */
  VIDEO_DECODE_ERROR: 0x1100,
  /** Audio decoder error (WebCodecs). */
  AUDIO_DECODE_ERROR: 0x1101,
  /**
   * MSE media element wedged beyond recovery (Safari frozen-playhead class):
   * the adapter's nudge/pulse/seek ladder was exhausted — the MediaSource
   * must be rebuilt (fresh tune-in). Fatal.
   */
  MEDIA_ELEMENT_WEDGED: 0x1102,
  /**
   * Buffered-gap recovery was unrecoverable. Two conditions share this
   * code (the error message distinguishes them): a buffered hole exceeded
   * the MSE adapter's bounded-skip policy and persisted at the playhead
   * when live recovery declined or was not possible, or a skip's landing never resumed
   * playback. Either way the stream cannot proceed; the MediaSource must
   * be rebuilt (fresh tune-in). Fatal.
   */
  MEDIA_GAP_UNRECOVERABLE: 0x1104,
  /**
   * MediaSource.isTypeSupported() rejected a selected track's codec string —
   * MSE cannot be configured on this UA. Fatal.
   */
  CODEC_UNSUPPORTED: 0x1103,

  // ── Catalog (0x1200) ──────────────────────────────────────
  /** Initial catalog parse failed — cannot proceed. @see MSF §5.1 */
  CATALOG_PARSE_ERROR: 0x1200,
  /** Delta catalog update failed — degraded. @see MSF §5.2 */
  CATALOG_DELTA_ERROR: 0x1201,
  /**
   * A selected CMAF track's bootstrap metadata is invalid: codec string
   * missing, or inline initData that is not valid base64 / decodes to zero
   * bytes. Detected BEFORE any media SUBSCRIBE is issued. Fatal.
   * @see draft-ietf-moq-cmsf-00 §3.1 (Initialization headers)
   */
  CMAF_INIT_INVALID: 0x1202,
  /**
   * CMAF bootstrap deadline expired: media objects are arriving but no init
   * segment materialized from initData/initTrack/in-band ftyp+moov within
   * cmafBootstrapTimeoutMs — or MSE initialized but no frame rendered.
   * Fatal.
   */
  CMAF_INIT_TIMEOUT: 0x1203,
  /** Catalog delivery is still pending after the diagnostic deadline; nonfatal. */
  CATALOG_WAIT_TIMEOUT: 0x1204,
  /** Catalog subscription send failed, ended before arrival, or retrieval overflowed. Fatal. */
  CATALOG_LOAD_FAILED: 0x1205,

  // ── Playback (0x1300) ────────────────────────────────────
  /** Seek failed — timeline lookup or REQUEST_UPDATE error. @see MSF §7 */
  SEEK_FAILED: 0x1300,

  /** Media track subscription failed during load (subscribeToMediaTracks rejection). */
  LOAD_FAILED: 0x1301,
  /** Media track subscription refused by relay (REQUEST_ERROR). @see §9.8 */
  SUBSCRIPTION_REFUSED: 0x1302,
  /** All media track subscriptions refused — no playable content. @see §9.8 */
  ALL_TRACKS_REFUSED: 0x1303,
  /** An explicit application selection could not be adopted. */
  SELECTION_FAILED: 0x1304,
  /** A competing transition must settle before another selection can start. */
  SELECTION_BUSY: 0x1305,
  /** Obtain a new timeline reference and rebuild the mapping. */
  SELECTION_REFERENCE_UNAVAILABLE: 0x1306,
  // 0x1400 reserved: BUFFER_OVERFLOW (when pipeline backpressure lands)
} as const;

/** Type of a PlayerErrorCode value. */
export type PlayerErrorCodeValue = typeof PlayerErrorCode[keyof typeof PlayerErrorCode];

/** A selection rejection that calls for waiting or obtaining a fresh timeline reference. */
export type SelectionError = Error & {
  readonly code: typeof PlayerErrorCode.SELECTION_BUSY | typeof PlayerErrorCode.SELECTION_REFERENCE_UNAVAILABLE;
};

// ─── PlayerError ──────────────────────────────────────────────────────

/**
 * Structured player error — all errors flow through this type.
 *
 * Application code can switch on `severity` for recovery decisions,
 * `source` for routing to the right handler, and `code` for
 * specific error identification.
 */
export interface PlayerError {
  /** How bad is it? */
  readonly severity: ErrorSeverity;
  /** Where did it come from? */
  readonly source: ErrorSource;
  /** Numeric code for programmatic matching. */
  readonly code: PlayerErrorCodeValue;
  /** Human-readable description. */
  readonly message: string;
  /** Original error, if wrapping. */
  readonly cause?: Error;
  /** When it happened (ms since epoch). */
  readonly timestampMs: number;
  /** Additional context (streamId, errorCode, mediaType, etc.). */
  readonly context?: Record<string, unknown>;
}

// ─── Factory ──────────────────────────────────────────────────────────

/**
 * Create a well-formed PlayerError.
 *
 * Stamps `timestampMs` automatically. Accepts optional `cause` and `context`.
 */
export function createPlayerError(
  severity: ErrorSeverity,
  source: ErrorSource,
  code: PlayerErrorCodeValue,
  message: string,
  options?: { cause?: Error; context?: Record<string, unknown> },
): PlayerError {
  return {
    severity,
    source,
    code,
    message,
    ...(options?.cause ? { cause: options.cause } : {}),
    timestampMs: Date.now(),
    ...(options?.context ? { context: options.context } : {}),
  };
}
