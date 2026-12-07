import type { ConnectionStatsSource } from '@openmoq/webtransport/stats';

/** Own the optional report interval and signal handlers for one publication. */
export async function withPublicationStats(
  stats: ConnectionStatsSource | undefined, publish: () => Promise<void>,
): Promise<void> {
  const print = async () => {
    try {
      if (stats) console.log('[stats]', JSON.stringify([...await stats.getStats()].map(([, e]) => e)
        .filter(e => e.type === 'moq-session' || e.type === 'moq-publication'), (_, v: unknown) => typeof v === 'bigint' ? String(v) : v));
    } catch { /* Statistics must not affect publication or termination. */ }
  };
  const timer = stats ? setInterval(() => { void print(); }, 1000) : undefined;
  const signal = (name: 'SIGINT' | 'SIGTERM') => {
    clearInterval(timer);
    void print().then(() => {
      process.removeListener(name, name === 'SIGINT' ? interrupt : terminate);
      process.kill(process.pid, name);
    });
  };
  const interrupt = () => signal('SIGINT');
  const terminate = () => signal('SIGTERM');
  if (stats) { process.once('SIGINT', interrupt); process.once('SIGTERM', terminate); }
  try {
    await publish();
  } finally {
    clearInterval(timer);
    await print();
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
  }
}
