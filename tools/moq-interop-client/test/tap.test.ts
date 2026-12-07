import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const roles: Record<string, string[]> = {
  'setup-only': ['client'],
  'announce-only': ['publisher'],
  'publish-namespace-done': ['publisher'],
  'subscribe-error': ['subscriber'],
  'announce-subscribe': ['publisher', 'subscriber'],
  'subscribe-before-announce': ['publisher', 'subscriber'],
};
function run(name: string, mode = '') {
  const result = spawnSync(process.execPath, [
    '--import', fileURLToPath(new URL('./tap-preload.js', import.meta.url)),
    fileURLToPath(new URL('../src/main.js', import.meta.url)),
  ], { encoding: 'utf8', env: { ...process.env, RELAY_URL: 'https://relay.invalid', TESTCASE: name,
    MOQT_DRAFT: '18', DIAGNOSTIC_MODE: mode } });
  assert.equal(result.error, undefined);
  assert.equal(result.status, ['failure', 'partial', 'empty'].includes(mode) ? 1 : 0, result.stderr);
  assert.match(result.stdout, /\n1\.\.1\n/);
  assert.match(result.stdout, new RegExp(`\n${result.status ? 'not ok' : 'ok'} 1 - ${name}\n`));
  const block = result.stdout.match(/\n  ---\n([\s\S]*?)  \.\.\.\n/);
  assert.ok(block, result.stdout);
  return block[1];
}
// No YAML parser is installed. This checks the fixed mapping grammar and uses
// JSON decoding for YAML double-quoted scalars, rejecting raw control characters.
function parse(block: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack = [{ indent: 0, value: root }];
  for (const line of block.trimEnd().split('\n')) {
    const match = /^( +)([a-z_]+):(?: (.*))?$/.exec(line);
    assert.ok(match, line);
    const [, spaces, key, raw] = match;
    while (stack.at(-1)!.indent >= spaces.length) stack.pop();
    assert.equal(spaces.length, stack.at(-1)!.indent + 2);
    let value: unknown;
    if (raw === undefined || raw === '{}') value = {};
    else if (/^\d+$/.test(raw)) value = Number(raw);
    else {
      assert.match(raw, /^"(?:[^"\\\x00-\x1f\x7f-\x9f\u2028\u2029]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"$/);
      value = JSON.parse(raw);
    }
    stack.at(-1)!.value[key] = value;
    if (raw === undefined) stack.push({ indent: spaces.length, value: value as Record<string, unknown> });
  }
  return root;
}
const wt = { moqt_version: 'moqt-18', transport: 'webtransport-h3', webtransport_protocol: 'moqt-18' };
for (const [name, expected] of Object.entries(roles)) {
  test(`controlled sessions report ${name} roles on a passing point`, () => {
    assert.deepEqual(parse(run(name)), { sessions: Object.fromEntries(expected.map(role => [role, wt])) });
  });
}
for (const name of ['announce-subscribe', 'subscribe-before-announce']) {
  test(`controlled sessions preserve role identity in ${name}`, () => {
    assert.deepEqual(parse(run(name, 'roles')), { sessions: { publisher: wt,
      subscriber: { ...wt, moqt_version: 'moqt-16', webtransport_protocol: 'moqt-16' } } });
  });
}
test('draft 14 omits unavailable version and application protocol', () => {
  assert.deepEqual(parse(run('setup-only', 'legacy')), { sessions: { client: { transport: 'webtransport-h3' } } });
});
test('unknown negotiation fields are omitted', () => {
  assert.deepEqual(parse(run('setup-only', 'unknown')), { sessions: { client: { transport: 'webtransport-h3' } } });
});
test('native QUIC reports its selected ALPN without a WebTransport protocol', () => {
  assert.deepEqual(parse(run('setup-only', 'quic')), { sessions: { client: { moqt_version: 'moqt-18', transport: 'quic', alpn: 'moqt-18' } } });
});
test('failure strings round trip through quoted YAML scalars', () => {
  assert.deepEqual(parse(run('setup-only', 'failure')), {
    sessions: { client: wt }, qlog_control_events: 1, message: 'bad: "value"\nnext\r\t\0\u0085\u2028\u2029', teardown: 'close: "failed"\nagain',
  });
});
test('a partial failure retains the opened publisher session', () => {
  assert.deepEqual(parse(run('announce-subscribe', 'partial')), { sessions: { publisher: wt }, message: 'connection refused' });
});
test('a connection failure emits an empty sessions mapping', () => {
  assert.deepEqual(parse(run('setup-only', 'empty')), { sessions: {}, message: 'connection refused' });
});

test('a configured draft without a selected SETUP version stays unknown', () => {
  assert.deepEqual(parse(run('setup-only', 'legacy-unknown')), { sessions: { client: { transport: 'webtransport-h3' } } });
});
test('the full plan and passing descriptions are unchanged', () => {
  const result = spawnSync(process.execPath, [
    '--import', fileURLToPath(new URL('./tap-preload.js', import.meta.url)),
    fileURLToPath(new URL('../src/main.js', import.meta.url)),
  ], { encoding: 'utf8', env: { ...process.env, RELAY_URL: 'https://relay.invalid', TESTCASE: '',
    MOQT_DRAFT: '18', DIAGNOSTIC_MODE: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\n1\.\.6\n/);
  assert.deepEqual(result.stdout.match(/^ok .*$/gm), Object.keys(roles).map((name, i) => `ok ${i + 1} - ${name}`));
  assert.equal(result.stdout.match(/^  ---$/gm)?.length, 6);
  assert.equal(result.stdout.match(/^  \.\.\.$/gm)?.length, 6);
});

test('selected reliable-only WebTransport reports HTTP/2', () => {
  assert.deepEqual(parse(run('setup-only', 'h2')), {
    sessions: { client: { ...wt, transport: 'webtransport-h2' } },
  });
});
for (const mode of ['reliability-absent', 'reliability-pending', 'reliability-unrecognized']) {
  test(`${mode} omits the stack while retaining the selected application protocol`, () => {
    assert.deepEqual(parse(run('setup-only', mode)), {
      sessions: { client: { moqt_version: 'moqt-18', webtransport_protocol: 'moqt-18' } },
    });
  });
}
test('a session with no known metadata remains an empty mapping', () => {
  const block = run('setup-only', 'unknown-all');
  assert.match(block, /^    client: \{\}$/m);
  assert.deepEqual(parse(block), { sessions: { client: {} } });
});
