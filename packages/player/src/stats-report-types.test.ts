import { expectTypeOf, it } from 'vitest';
import type { SessionReceiveStats } from '@openmoq/transport';
import type { MoqSessionStats, MoqSubscriptionStats } from './media-diagnostics.js';

it('exposes the session request snapshot type', () => {
  expectTypeOf<MoqSessionStats['requests']>().toEqualTypeOf<SessionReceiveStats['requests'] | undefined>();
});

it('offers epoch receipt times only when available', () => {
  expectTypeOf<MoqSessionStats['lastObjectReceivedMs']>().toEqualTypeOf<number | undefined>();
  expectTypeOf<MoqSubscriptionStats['lastObjectReceivedMs']>().toEqualTypeOf<number | undefined>();
});
