import { expect, expectTypeOf, it } from 'vitest';
import { SendCounters, type SendStats } from './subscription.js';
import type { Session } from './session.js';

it('bounds sent reset codes without losing counts or sharing snapshot storage', () => {
  const counters = new SendCounters();
  for (let code = 0; code < 18; code++) counters.reset(code);
  counters.reset(0);
  const stats = counters.snapshot(true);
  expect(Object.keys(stats.subgroupStreamResetsSentByCode)).toHaveLength(16);
  expect(stats.subgroupStreamResetsSentByCode[0]).toBe(2);
  expect(stats.subgroupStreamResetsSentOverflow).toBe(2);
  Reflect.set(stats.subgroupStreamResetsSentByCode, '0', 99);
  expect(counters.snapshot(true).subgroupStreamResetsSentByCode[0]).toBe(2);
});

it('bounds Object refusal reasons and detaches their snapshots', () => {
  const counters = new SendCounters();
  // Seed future keys to exercise the bound without widening the supported reason type.
  for (let i = 0; i < 15; i++) Reflect.set(counters.objectsRefusedByReason, `future-${i}`, 1);
  counters.refuse('paused');
  counters.refuse('ended');
  counters.refuse('outside-filter');
  counters.refuse('paused');
  const stats = counters.snapshot(true);
  expect(Object.keys(stats.objectsRefusedByReason)).toHaveLength(16);
  expect(stats.objectsRefusedByReason.paused).toBe(2);
  expect(stats.objectsRefusedOverflow).toBe(2);
  Reflect.set(stats.objectsRefusedByReason, 'paused', 99);
  expect(counters.snapshot(true).objectsRefusedByReason.paused).toBe(2);
});

it('restricts sparse refusal maps and recorders to the documented reasons', () => {
  expectTypeOf<SendStats['objectsRefusedByReason']>().toEqualTypeOf<
    Readonly<Partial<Record<'ended' | 'paused' | 'outside-filter', number>>>>();
  expectTypeOf<Parameters<SendCounters['refuse']>[0]>().toEqualTypeOf<'ended' | 'paused' | 'outside-filter'>();
  expectTypeOf<Parameters<Session['recordObjectRefused']>[1]>().toEqualTypeOf<'ended' | 'paused' | 'outside-filter'>();
});
