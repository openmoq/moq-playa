import type { ControlMessage } from '../control/messages.js';
import type { DraftVersion } from '../control/codec.js';
import { RequestError, RequestError18, RequestError22, RequestError23,
  PublishDoneCode, PublishDoneCode18, PublishDoneCode23 } from '../errors.js';

/** @experimental Request kinds use the session's names, including draft-14 SUBSCRIBE_UPDATE as REQUEST_UPDATE. */
export type RequestKind = 'SUBSCRIBE' | 'FETCH' | 'PUBLISH' | 'TRACK_STATUS' | 'PUBLISH_NAMESPACE'
  | 'SUBSCRIBE_NAMESPACE' | 'SUBSCRIBE_TRACKS' | 'REQUEST_UPDATE';
/** @experimental Session instance lifetime counts; only pending requests acquire one outcome.
 * Sent means constructed for sending, even if later rolled back as unsent. Accepted requests
 * never acquire another outcome on closure. Draft-14 updates have no success response and
 * remain without an outcome until refused or ended. Joining and standalone FETCH share a kind. */
export interface RequestCounts {
  readonly total: number;
  readonly accepted: number;
  readonly refused: number;
  readonly ended: number;
  readonly unsent: number;
}
/** @experimental First 16 distinct names (unknown codes use hexadecimal strings); further codes count in overflow.
 * Legacy TRACK_DOES_NOT_EXIST / NAMESPACE_PREFIX_UNKNOWN use DOES_NOT_EXIST;
 * NAMESPACE_PREFIX_OVERLAP uses PREFIX_OVERLAP. Missing keys mean zero. */
export interface RequestCodeCounts {
  readonly byCode: Readonly<Record<string, number>>;
  readonly overflow: number;
}
/** @experimental Detached session instance lifetime values; directions name the request or message sender. Missing kinds mean zero. */
export interface SessionRequestStats {
  readonly sent: Readonly<Partial<Record<RequestKind, RequestCounts>>>;
  readonly received: Readonly<Partial<Record<RequestKind, RequestCounts>>>;
  readonly refusals: { readonly sent: RequestCodeCounts; readonly received: RequestCodeCounts };
  /** Counts status messages even when the request already has an accepted outcome. */
  readonly publishDone: { readonly sent: RequestCodeCounts; readonly received: RequestCodeCounts };
}

type Direction = 'sent' | 'received';
type Outcome = Exclude<keyof RequestCounts, 'total'>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Pending = { kind: RequestKind; target?: bigint };
const kinds = new Set<string>(['SUBSCRIBE', 'FETCH', 'PUBLISH', 'TRACK_STATUS', 'PUBLISH_NAMESPACE',
  'SUBSCRIBE_NAMESPACE', 'SUBSCRIBE_TRACKS', 'REQUEST_UPDATE']);

// Draft 14 §§9.9, 9.15, 9.18, 9.22, 9.25, 9.30: codes are per kind, not generic.
const common14 = { INTERNAL_ERROR: 0n, UNAUTHORIZED: 1n, TIMEOUT: 2n, NOT_SUPPORTED: 3n };
const auth14 = { MALFORMED_AUTH_TOKEN: 16n, EXPIRED_AUTH_TOKEN: 18n };
const subscribe14 = { ...common14, ...auth14, DOES_NOT_EXIST: 4n, INVALID_RANGE: 5n };
const errors14: Partial<Record<RequestKind, Readonly<Record<string, bigint>>>> = {
  SUBSCRIBE: subscribe14, TRACK_STATUS: subscribe14,
  FETCH: { ...subscribe14, NO_OBJECTS: 6n, INVALID_JOINING_REQUEST_ID: 7n, UNKNOWN_STATUS_IN_RANGE: 8n, MALFORMED_TRACK: 9n },
  PUBLISH: { ...common14, UNINTERESTED: 4n },
  PUBLISH_NAMESPACE: { ...common14, ...auth14, UNINTERESTED: 4n },
  SUBSCRIBE_NAMESPACE: { ...common14, ...auth14, DOES_NOT_EXIST: 4n, PREFIX_OVERLAP: 5n },
};
// Draft 14 §13.1.3 differs from both the draft-16 and draft-18 tables.
const done14 = { INTERNAL_ERROR: 0n, UNAUTHORIZED: 1n, TRACK_ENDED: 2n, SUBSCRIPTION_ENDED: 3n,
  GOING_AWAY: 4n, EXPIRED: 5n, TOO_FAR_BEHIND: 6n, MALFORMED_TRACK: 7n };
// Draft 16 §13.4.2 excludes later additions carried by the shared legacy export.
const errors16 = Object.fromEntries(Object.entries(RequestError).filter(([, code]) =>
  code !== 0x31n && code !== 0x33n && code !== 0x34n));
const refusalTables = { 16: errors16, 18: RequestError18, 22: RequestError22, 23: RequestError23 };
// Draft 22 §§12.4, 16.11.3 removes SUBSCRIPTION_ENDED.
const done22 = Object.fromEntries(Object.entries(PublishDoneCode18).filter(([, code]) => code !== 0x3n));
const doneTables = { 14: done14, 16: PublishDoneCode, 18: PublishDoneCode18, 22: done22, 23: PublishDoneCode23 };

class CodeCounters {
  private readonly byCode: Record<string, number> = {};
  private overflow = 0;
  add(code: bigint, table: Readonly<Record<string, bigint>>): void {
    const name = Object.entries(table).find(([, value]) => value === code)?.[0] ?? `0x${code.toString(16)}`;
    if (this.byCode[name] === undefined && Object.keys(this.byCode).length >= 16) this.overflow++;
    else this.byCode[name] = (this.byCode[name] ?? 0) + 1;
  }
  snapshot(): RequestCodeCounts { return { byCode: { ...this.byCode }, overflow: this.overflow }; }
}

/** @internal Request-only accounting; pending correlation is discarded on the first outcome. */
export class RequestCounters {
  private readonly totals: Record<Direction, Partial<Record<RequestKind, Mutable<RequestCounts>>>> = { sent: {}, received: {} };
  private readonly pending: Record<Direction, Map<bigint, Pending>> = { sent: new Map(), received: new Map() };
  private readonly children: Record<Direction, Map<bigint, Set<bigint>>> = { sent: new Map(), received: new Map() };
  private readonly refusals = { sent: new CodeCounters(), received: new CodeCounters() };
  private readonly done = { sent: new CodeCounters(), received: new CodeCounters() };

  message(message: ControlMessage, direction: Direction, draft: DraftVersion, kindHint?: RequestKind): void {
    if (!('requestId' in message) || message.requestId === undefined) return;
    const id = message.requestId;
    const other = direction === 'sent' ? 'received' : 'sent';
    if (kinds.has(message.type)) {
      this.end(direction, id); // Reuse must not erase an earlier request's outcome.
      const kind = message.type as RequestKind;
      const counts = this.totals[direction][kind] ??= { total: 0, accepted: 0, refused: 0, ended: 0, unsent: 0 };
      counts.total++;
      const target = message.type === 'REQUEST_UPDATE' ? message.existingRequestId : undefined;
      this.pending[direction].set(id, target === undefined ? { kind } : { kind, target });
      if (target !== undefined) {
        const children = this.children[direction].get(target) ?? new Set<bigint>();
        children.add(id);
        this.children[direction].set(target, children);
      }
    } else if (message.type === 'REQUEST_ERROR' || message.type === 'PUBLISH_ERROR' || message.type === 'PUBLISH_NAMESPACE_ERROR') {
      const pending = this.pending[other].get(id);
      const kind = pending?.kind ?? (message.type === 'REQUEST_ERROR' ? message.requestKind : undefined) ?? kindHint;
      this.refusals[direction].add(message.errorCode, draft === 14 ? (kind ? errors14[kind] : undefined) ?? common14 : refusalTables[draft]);
      this.end(other, id, 'refused');
    } else if (message.type === 'SUBSCRIBE_OK' || message.type === 'FETCH_OK' || message.type === 'REQUEST_OK'
      || message.type === 'PUBLISH_OK' || message.type === 'PUBLISH_NAMESPACE_OK') {
      this.finish(other, id, 'accepted');
    } else if (message.type === 'PUBLISH_DONE') {
      this.publishDone(direction, id, message.statusCode, draft);
    } else if (message.type === 'UNSUBSCRIBE' || message.type === 'FETCH_CANCEL' || message.type === 'PUBLISH_NAMESPACE_DONE') {
      this.end('sent', id);
      this.end('received', id);
    }
  }

  private finish(direction: Direction, id: bigint, outcome: Outcome): void {
    const pending = this.pending[direction].get(id);
    if (!pending) return;
    this.totals[direction][pending.kind]![outcome]++;
    this.pending[direction].delete(id);
    if (pending.target !== undefined) {
      const children = this.children[direction].get(pending.target)!;
      children.delete(id);
      if (children.size === 0) this.children[direction].delete(pending.target);
    }
  }

  end(direction: Direction, id: bigint, outcome: Outcome = 'ended'): void {
    this.finish(direction, id, outcome);
    // Updates can be issued by either endpoint; closing their target ends any still pending.
    for (const side of ['sent', 'received'] as const) {
      for (const updateId of this.children[side].get(id) ?? []) this.finish(side, updateId, 'ended');
    }
  }

  publishDone(direction: Direction, id: bigint, code: bigint | undefined, draft: DraftVersion): void {
    if (code !== undefined) this.done[direction].add(code, doneTables[draft]);
    this.end('sent', id);
    this.end('received', id);
  }

  close(): void {
    for (const direction of ['sent', 'received'] as const) {
      for (const id of this.pending[direction].keys()) this.finish(direction, id, 'ended');
    }
  }

  snapshot(): SessionRequestStats {
    return { ...structuredClone(this.totals),
      refusals: { sent: this.refusals.sent.snapshot(), received: this.refusals.received.snapshot() },
      publishDone: { sent: this.done.sent.snapshot(), received: this.done.received.snapshot() } };
  }
}
