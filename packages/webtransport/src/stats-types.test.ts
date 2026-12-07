import { expect, it } from 'vitest';
import { MoqtConnection } from '@openmoq/webtransport';
import { createConnectionStatsSource, type ConnectionStatsOptions, type ConnectionStatsSource,
  type ConnectionStatsReport, type MoqSessionStats } from '@openmoq/webtransport/stats';
import { createLoopback } from './testkit/loopback.js';

it('offers the connection report through the public entry point', async () => {
  const { a, b } = createLoopback();
  const client = new MoqtConnection(23), server = new MoqtConnection(23, { role: 'server' });
  await Promise.all([client.connect(a), server.connect(b)]);
  try {
    const options: ConnectionStatsOptions = { entries: () => [{ id: 'queue', type: 'publish-queue', timestamp: 1, objectsQueued: 3 }] };
    const source: ConnectionStatsSource = createConnectionStatsSource(client, options);
    const report: ConnectionStatsReport = await source.getStats();
    const session = report.get('connection-1-session') as MoqSessionStats;
    expect(session.objectsSent).toBe(0);
    expect(session.lastObjectSentMs).toBeUndefined();
    expect(report.get('queue')).toHaveProperty('objectsQueued', 3);
  } finally { await client.close(); await server.close(); }
});
