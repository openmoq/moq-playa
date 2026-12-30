import { vi } from 'vitest';
import type { FetchReceiver, MoqtConnection } from '@openmoq/webtransport';

// Observe actual receiver calls, including cancellation after the actor retires.
export function observeSeekFetches(client: Pick<MoqtConnection, 'fetch' | 'joiningFetch'>, observer: Partial<FetchReceiver>) {
  function wrap(receiver: FetchReceiver): FetchReceiver {
    return {
      ...receiver,
      onResponse(message, context) {
        observer.onResponse?.(message, context);
        return receiver.onResponse?.(message, context);
      },
      onClosed(terminal, context) {
        observer.onClosed?.(terminal, context);
        return receiver.onClosed?.(terminal, context);
      },
    };
  }
  const fetch = client.fetch.bind(client), join = client.joiningFetch.bind(client);
  vi.spyOn(client, 'fetch').mockImplementation((namespace, name, options) =>
    fetch(namespace, name, options.receiver ? { ...options, receiver: wrap(options.receiver) } : options));
  vi.spyOn(client, 'joiningFetch').mockImplementation(options =>
    join(options.receiver ? { ...options, receiver: wrap(options.receiver) } : options));
}

// These tests probe retirement independently of the outstanding write promise.
export function registrations(client: MoqtConnection) {
  return (client as unknown as { fetchReceivers?: Map<bigint, { context: { streamId: bigint | null } }> }).fetchReceivers;
}
