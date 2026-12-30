import { failedConnections } from './connection-failure.js';
import { MAX_VARINT, MAX_VI64, isDraft22, type FetchOk, type TrackPropertyValue } from '@openmoq/transport';
import type { FetchReceiver, MoqtConnection } from '@openmoq/webtransport';

export class SeekFetchRefused extends Error {
  constructor(readonly code: bigint, readonly retryInterval: bigint, reason: string) {
    super(`Historical FETCH ${code}: ${reason}`);
  }

  missingRange(draft: number): boolean {
    // FETCH_ERROR in draft 14 uses a different code space from REQUEST_ERROR.
    return this.retryInterval === 0n && (draft === 14
      ? [4n, 5n, 6n, 8n].includes(this.code)
      : this.code === 0x10n || this.code === 0x11n);
  }
}

export interface SeekFetchResponse {
  readonly endOfTrack: boolean;
  readonly endLocation: FetchOk['endLocation'];
  /** Defaults carried by this FETCH's own response, never borrowed from a live subscription. */
  readonly trackProperties?: ReadonlyMap<bigint, readonly TrackPropertyValue[]>;
}
/** SDK emission-attempt completion, not delivery, acceptance, or native output. */
export interface SeekFetchIssuance {
  readonly issued: Promise<bigint>;
  readonly cancel: () => void;
}
interface Issuance {
  readonly promise: Promise<bigint>;
  readonly settled: boolean;
  readonly resolve: (id: bigint) => void;
  readonly reject: (error: Error) => void;
}
const aborted = () => Object.assign(new Error('Seek FETCH issuance retired'), { name: 'AbortError' });
type ReceiverOptions = Required<Pick<Parameters<MoqtConnection['fetch']>[2], 'onRequestId' | 'receiver'>>;
interface Options {
  readonly boundRange?: (start: { groupId: bigint; objectId: bigint }, end: Parameters<SeekFetchRequests['open']>[4]) => Parameters<SeekFetchRequests['open']>[4];
  readonly isCurrent: () => boolean;
  readonly onError: (error: Error, receiver: FetchReceiver) => void;
  /** Before bytes are sent; throwing leaves rollback to the SDK. */
  readonly onRegister?: (receiver: FetchReceiver) => void;
}

/** One seek attempt's ordered historical requests; live continuation belongs to the engine. */
export class SeekFetchRequests {
  private readonly cancellations = new Set<() => void>();
  private disposed = false;

  constructor(private readonly connection: Pick<MoqtConnection, 'fetch' | 'fetchCancel' | 'joiningFetch' | 'draftVersion'>, private readonly options: Options) {}

  open(
    track: { readonly namespace: readonly string[]; readonly name: string },
    start: { readonly groupId: bigint; readonly objectId: bigint },
    receiver: FetchReceiver,
    onResponse?: (response: SeekFetchResponse) => void,
    end?: { readonly groupId: bigint; readonly objectId?: bigint },
  ): () => void {
    return this.openRequest(null, track, start, receiver, onResponse, end);
  }

  openIssued(...args: Parameters<SeekFetchRequests['open']>): SeekFetchIssuance {
    const issuance = this.newIssuance();
    return { cancel: this.openRequest(issuance, ...args), issued: issuance.promise };
  }

  private openRequest(
    issuance: Issuance | null,
    track: { readonly namespace: readonly string[]; readonly name: string },
    start: { readonly groupId: bigint; readonly objectId: bigint },
    receiver: FetchReceiver,
    onResponse?: (response: SeekFetchResponse) => void,
    end?: { readonly groupId: bigint; readonly objectId?: bigint },
  ): () => void {
    return this.issue(receiver, onResponse, ownership => {
      const encoder = new TextEncoder();
      end = this.options.boundRange?.(start, end) ?? end;
      // An omitted SDK endGroup means zero. Without an explicit endpoint,
      // request the current published snapshot using the selected wire width.
      return this.connection.fetch(track.namespace.map(field => encoder.encode(field)), encoder.encode(track.name), {
        startGroup: start.groupId, startObject: start.objectId, groupOrder: 'ascending',
        endGroup: end?.groupId ?? (this.connection.draftVersion >= 18 ? MAX_VI64 : MAX_VARINT), endObject: end?.objectId ?? 0n,
        ...ownership,
        onRequestId: id => {
          const checked = this.options.boundRange?.(start, end) ?? end;
          if (checked?.groupId !== end?.groupId || checked?.objectId !== end?.objectId) {
            throw new RangeError('FETCH range aged outside accessibleWindowTime');
          }
          ownership.onRequestId(id);
        },
      });
    }, issuance);
  }

  /** Join the saved boundary of our own fresh subscription; draft22 refuses this in the SDK. */
  join(joiningRequestId: bigint, startGroup: bigint, receiver: FetchReceiver,
      onResponse?: (response: SeekFetchResponse) => void): () => void {
    return this.joinRequest(null, joiningRequestId, startGroup, receiver, onResponse);
  }

  joinIssued(...args: Parameters<SeekFetchRequests['join']>): SeekFetchIssuance {
    const issuance = this.newIssuance();
    return { cancel: this.joinRequest(issuance, ...args), issued: issuance.promise };
  }

  private joinRequest(issuance: Issuance | null, joiningRequestId: bigint, startGroup: bigint, receiver: FetchReceiver,
      onResponse?: (response: SeekFetchResponse) => void): () => void {
    return this.issue(receiver, onResponse, ownership => {
      if (isDraft22(this.connection.draftVersion)) throw new Error('Joining FETCH is not available in draft-22; use FILL');
      return this.connection.joiningFetch({
        joiningFetchType: 'absolute', joiningRequestId, joiningStart: startGroup, groupOrder: 'ascending', ...ownership,
      });
    }, issuance);
  }

  private newIssuance(): Issuance {
    let resolve!: (id: bigint) => void, reject!: (error: Error) => void, settled = false;
    const promise = new Promise<bigint>((yes, no) => { resolve = yes; reject = no; });
    // Legacy/background callers may intentionally ignore this additive surface.
    void promise.catch(() => {});
    return { promise, get settled() { return settled; },
      resolve: id => { if (!settled) { settled = true; resolve(id); } },
      reject: error => { if (!settled) { settled = true; reject(error); } },
    };
  }

  private issue(receiver: FetchReceiver, onResponse: ((response: SeekFetchResponse) => void) | undefined,
      send: (ownership: ReceiverOptions) => Promise<bigint>, issuance: Issuance | null): () => void {
    let requestId: bigint | undefined;
    let cancelled = false, failing = false, registrationRejected = false;
    let accepted = false, finished = false;
    const current = () => !cancelled && !this.disposed && this.options.isCurrent() && !cancelled && !this.disposed;
    const cancel = () => {
      if (!failing) issuance?.reject(aborted());
      cancelled = true;
      this.cancellations.delete(cancel);
      if (requestId === undefined || failedConnections.has(this.connection)) return;
      const id = requestId;
      requestId = undefined;
      try { void this.connection.fetchCancel(id).catch(() => {}); }
      catch { /* the local consumer is already retired */ }
    };
    const release = () => {
      if (!accepted || !finished) return;
      requestId = undefined;
      // The response and FIN can both precede the original SDK write.
      if (!issuance || issuance.settled) this.cancellations.delete(cancel);
    };
    const fail = (cause: unknown) => {
      if (failing) return;
      if (!current()) { cancel(); return; }
      // Error conversion can itself reenter disposal. Reserve this outcome first.
      failing = true;
      let error: Error;
      try { error = cause instanceof Error ? cause : new Error(String(cause), { cause }); }
      catch { error = new Error('Seek FETCH failed', { cause }); }
      issuance?.reject(error);
      cancel();
      try { this.options.onError(error, receiver); }
      catch { /* observer exceptions cannot strand cleanup */ }
    };
    if (!current()) { issuance?.reject(aborted()); return () => {}; }
    this.cancellations.add(cancel);
    let registeredId: bigint | undefined;
    try {
      const pending = send({
        onRequestId: id => {
          if (this.options.onRegister) {
            if (!current()) throw aborted();
            try { this.options.onRegister(receiver); }
            catch (error) { registrationRejected = true; throw error; }
            if (!current()) throw aborted();
          }
          registeredId = requestId = id;
          if (!current()) cancel();
        },
        receiver: {
          exclusive: true,
          onResponse: message => {
            if (registrationRejected) return;
            if (message instanceof Error || message.type === 'REQUEST_ERROR') {
              const error = message instanceof Error ? message
                : new SeekFetchRefused(message.errorCode, message.retryInterval ?? 0n, message.errorReason);
              // Let the consumer observe its terminal before reporting the refusal.
              queueMicrotask(() => fail(error));
              return;
            }
            if (!current()) { cancel(); return; }
            accepted = true;
            try {
              const properties = message.trackProperties ?? message.trackExtensions;
              const trackProperties = properties?.size ? new Map([...properties].map(([type, values]) =>
                [type, values.map(value => typeof value === 'bigint' ? value : value.slice())])) : undefined;
              onResponse?.({ endOfTrack: message.endOfTrack === 1, endLocation: { ...message.endLocation },
                ...(trackProperties ? { trackProperties } : {}) });
            } catch (error) { fail(error); }
            release();
          },
          onObject: async (object, context) => {
            if (!current() || context.signal.aborted) { cancel(); return; }
            try { await receiver.onObject(object, context); }
            catch (error) {
              if (!context.signal.aborted) fail(error);
              throw error;
            }
            if (!current() || context.signal.aborted) cancel();
          },
          onClosed: (terminal, context) => {
            // An unsent ID can be reused synchronously by the next request.
            if (terminal !== 'fin') requestId = undefined;
            if (registrationRejected || !current()) return;
            finished = true;
            if (terminal !== 'fin') queueMicrotask(() => fail(new Error(`Historical FETCH ended with ${terminal}`)));
            try { void Promise.resolve(receiver.onClosed?.(terminal, context)).catch(fail); }
            catch (error) { fail(error); }
            release();
          },
        },
      });
      void pending.then(id => {
        if (registeredId === undefined) {
          requestId = id;
          fail(new Error('FETCH returned without onRequestId ownership'));
          return;
        }
        if (issuance && id !== registeredId) { fail(new Error('FETCH returned a different request ID')); return; }
        if (!current()) cancel();
        else issuance?.resolve(id);
        release();
      }, fail);
    } catch (error) { fail(error); }
    return cancel;
  }

  dispose(): void {
    this.disposed = true;
    for (const cancel of this.cancellations) cancel();
  }
}
