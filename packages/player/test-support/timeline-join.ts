import { expect } from 'vitest';
import { MessageParam, type ControlMessage } from '@openmoq/transport';
import type { MoqtConnection } from '@openmoq/webtransport';

/** Existing seek fixtures publish their index live; decline only its optional prefix. */
export function refuseTimelineJoin(server: MoqtConnection, id: bigint,
  message: Extract<ControlMessage, { type: 'FETCH' }>, subscriptions: readonly { id: bigint; name: string }[], name = 'timeline'): boolean {
  const fetch = message.fetch;
  if (fetch.fetchType !== 2 || subscriptions.find(sub => sub.id === fetch.joiningRequestId)?.name !== name) return false;
  expect(fetch.joiningStart).toBe(0n);
  expect(message.parameters.get(MessageParam.GROUP_ORDER)).toEqual([1n]);
  void server.rejectFetch(id, 0x11n, 'Fixture supplies timeline on the live subscription');
  return true;
}
