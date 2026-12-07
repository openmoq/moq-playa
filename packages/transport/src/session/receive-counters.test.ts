import { expect, it } from 'vitest';
import { ReceiveCounters } from './subscription.js';

it('omits receipt time until an Object arrives, including a receipt at time zero', () => {
  const counters = new ReceiveCounters();
  const empty = counters.snapshot();
  expect(empty).not.toHaveProperty('lastObjectReceivedMs');
  counters.reset(1);
  expect(counters.snapshot()).not.toHaveProperty('lastObjectReceivedMs');
  counters.object(3, 0);
  expect(counters.snapshot()).toMatchObject({ objectsReceived: 1, payloadBytesReceived: 3, lastObjectReceivedMs: 0 });
  counters.object(2, 12);
  counters.object(1, 10);
  expect(counters.snapshot()).toMatchObject({ objectsReceived: 3, payloadBytesReceived: 6, lastObjectReceivedMs: 12 });
  expect(empty).not.toHaveProperty('lastObjectReceivedMs');
});
