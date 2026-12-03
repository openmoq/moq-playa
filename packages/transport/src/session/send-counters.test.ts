import { expect, it } from 'vitest';
import { SendCounters } from './subscription.js';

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
