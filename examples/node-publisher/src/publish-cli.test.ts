import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChunk, videoInit, SYNC_FLAGS } from '../../../packages/locmaf/test-support/cmaf.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('publisher CLI catalog validation', () => {
  it('rejects legacy LOCMAF signaling before loading a fixture or connecting', () => {
    const cli = fileURLToPath(new URL('./publish-cli.ts', import.meta.url));
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli,
      '--packaging', 'locmaf', '--catalog-format', 'msf-00', '/nonexistent-locmaf-fixture'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('LOCMAF publication requires a CMSF-01 catalog');
    expect(result.stdout).not.toContain('connecting');
    expect(result.stderr).not.toContain('fixture manifest');
  });
});

describe('publisher CLI media timeline flags', () => {
  const runCli = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx',
    fileURLToPath(new URL('./publish-cli.ts', import.meta.url)), ...args], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, RELAY_CERT: '/nonexistent-relay-cert.pem' },
  });

  it('exits 2 before connecting when rendition PTS disagree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-'));
    try {
      const tracks = ['video', 'second'].map((name, i) => {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, 'init.mp4'), videoInit());
        writeFileSync(join(dir, name, '1.m4s'), buildChunk({ bmdt: 0,
          samples: [{ duration: 90000, size: 8, flags: SYNC_FLAGS, cto: i * 9000 }], mdat: new Uint8Array(8) }));
        return { name, packaging: 'cmaf', role: 'video', codec: 'avc1.42c01e', init: 'init.mp4', chunks: ['1.m4s'] };
      });
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ namespace: ['demo'], renderGroup: 1, chunkDurationMs: 1000, tracks }));
      const result = runCli(['--timeline', '--pace-media', dir]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('second is chunked differently');
      expect(result.stdout).not.toContain('connecting');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('parses the timeline window and per-chunk groups before connecting', () => {
    const result = runCli(['--pace-media', '--timeline-window-ms', '30000', '--group-per-chunk', 'https://127.0.0.1:1/moq']);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('timeline=30000ms, group-per-chunk)');
  });

  it('defaults the timeline window to 60000ms', () => {
    const result = runCli(['--pace-media', '--timeline', 'https://127.0.0.1:1/moq']);
    expect(result.stdout).toContain('timeline=60000ms)');
  });

  it.each(['0', '-1', '1.5', 'x'])('refuses a timeline window of %s', (value) => {
    const result = runCli(['--pace-media', '--timeline-window-ms', value]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--timeline-window-ms requires a positive integer');
  });

  it.each([
    ['--timeline without --pace-media', ['--timeline']],
    ['--group-per-chunk without --pace-media', ['--group-per-chunk']],
    ['--group-per-chunk with locmaf', ['--pace-media', '--group-per-chunk', '--packaging', 'locmaf']],
    ['--timeline with locmaf', ['--pace-media', '--timeline', '--packaging', 'locmaf']],
  ])('refuses %s before connecting', (_, args) => {
    const result = runCli(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--timeline and --group-per-chunk require --pace-media and cmaf packaging');
    expect(result.stdout).not.toContain('connecting');
  });
});

// Publication and report sources are modeled; child processes and signals are real.
function runStatsCli(outcome: string, enabled = true, fault?: 'read' | 'print') {
  const helper = new URL('./publication-stats.ts', import.meta.url).href;
  const script = `
    import { withPublicationStats } from ${JSON.stringify(helper)};
    let state = 'connected';
    const source = { getStats: async () => {
      if (${fault === 'read'}) { console.log('[read-attempt]'); throw Error('stats read failed'); }
      return new Map([
        ['session', { type: 'moq-session', state, objectsSent: 2, payloadBytesSent: 9 }],
        ['publication', { type: 'moq-publication', requestId: 1n, objectsSent: 2, payloadBytesSent: 9 }],
        ['transport', { type: 'moq-transport' }],
      ]);
    } };
    const interval = globalThis.setInterval;
    globalThis.setInterval = (callback, ms) => {
      if (!${enabled} || ms !== 1000) throw Error('unexpected interval');
      queueMicrotask(callback); return 1;
    };
    globalThis.clearInterval = () => {};
    const once = process.once;
    process.once = function (name, listener) {
      if (!${enabled} && (name === 'SIGINT' || name === 'SIGTERM')) throw Error('unexpected signal handler');
      return once.call(this, name, listener);
    };
    process.on('unhandledRejection', () => console.error('unhandled rejection'));
    const log = console.log;
    if (${fault === 'print'}) console.log = (...args) => {
      if (args[0] === '[stats]') { log('[print-attempt]'); throw Error('stats print failed'); }
      log(...args);
    };
    async function publish() {
      await new Promise(setImmediate);
      ${outcome === 'failure' ? "throw Error('publication failed');" : outcome.startsWith('SIG')
        ? `process.kill(process.pid, '${outcome}'); await new Promise(() => { interval(() => {}, 10000); });` : ''}
      state = 'closed';
    }
    withPublicationStats(${enabled} ? source : undefined, publish)
      .then(() => process.exit(0))
      .catch(err => { console.error('[publish] failed:', err.message); process.exit(1); });
  `;
  // Earlier runtimes warn about native type stripping; application errors remain on stderr.
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', script], {
    encoding: 'utf8', timeout: 5000,
  });
}

describe('publisher CLI statistics with a modeled connection', () => {
  it.each(['complete', 'failure', 'SIGINT', 'SIGTERM'])('prints periodic and final reports on %s', outcome => {
    const result = runStatsCli(outcome);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe(outcome === 'failure' ? '[publish] failed: publication failed\n' : '');
    expect(result.signal).toBe(outcome.startsWith('SIG') ? outcome : null);
    expect(result.status).toBe(outcome.startsWith('SIG') ? null : outcome === 'failure' ? 1 : 0);
    const lines = result.stdout.split('\n').filter(line => line.startsWith('[stats] '));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const entries = JSON.parse(line.slice(8)) as { type: string; objectsSent: number; payloadBytesSent: number }[];
      expect(entries.map(e => e.type)).toEqual(['moq-session', 'moq-publication']);
      expect(entries.every(e => e.objectsSent === 2 && e.payloadBytesSent === 9)).toBe(true);
    }
    expect(JSON.parse(lines.at(-1)!.slice(8))[0].state).toBe(outcome === 'complete' ? 'closed' : 'connected');
  });

  it.each(['complete', 'failure', 'SIGINT', 'SIGTERM'])('preserves disabled behavior on %s', outcome => {
    const result = runStatsCli(outcome, false);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBe(outcome.startsWith('SIG') ? outcome : null);
    expect(result.status).toBe(outcome.startsWith('SIG') ? null : outcome === 'failure' ? 1 : 0);
    expect(result.stdout).not.toContain('[stats]');
  });

  it.each((['read', 'print'] as const).flatMap(fault =>
    ['complete', 'failure', 'SIGINT', 'SIGTERM'].map(outcome => ({ fault, outcome }))))('contains $fault failures on $outcome', ({ fault, outcome }) => {
      const result = runStatsCli(outcome, true, fault);
      expect(result.error).toBeUndefined();
      expect(result.stdout.split(`[${fault}-attempt]`)).toHaveLength(3);
      expect(result.signal).toBe(outcome.startsWith('SIG') ? outcome : null);
      expect(result.status).toBe(outcome.startsWith('SIG') ? null : outcome === 'failure' ? 1 : 0);
      expect(result.stderr).toBe(outcome === 'failure' ? '[publish] failed: publication failed\n' : '');
  });
});

it('only supplies a statistics source when the CLI flag is enabled', () => {
  // Structural coverage avoids connecting the command to a relay.
  const cli = readFileSync(new URL('./publish-cli.ts', import.meta.url), 'utf8');
  expect(cli).toContain('let statsEnabled = false;');
  expect(cli).toContain("else if (a === '--stats') statsEnabled = true;");
  expect(cli).toContain('const stats = statsEnabled ? createConnectionStatsSource(h.conn) : undefined;');
  expect(cli).toContain('await withPublicationStats(stats, async () => {');
  expect(cli).not.toMatch(/setInterval|process\.once/);
});
