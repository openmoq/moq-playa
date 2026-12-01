import { readFileSync } from 'node:fs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

const ownerSource = readFileSync(new URL('./owner.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
const panelSource = readFileSync(new URL('./panel.js', import.meta.url), 'utf8');
const labels = panelSource.slice(panelSource.indexOf('const ATTACH ='), panelSource.indexOf('// ── Probe strip'));
const origin = 'https://example.test';
const wait = { text: 'Attaching…', enabled: false, action: null, live: false, line: 'looking for page origin…' };

// Modeled browser APIs hold each discovery response; the real owner handles navigation and attachment.
function setup(unsupported = false) {
  const reads: ((value: string) => void)[] = [];
  let navigate!: () => void;
  const context = createContext({ URL, setTimeout, clearTimeout,
    crypto: { randomUUID: () => 'owner' }, window: { addEventListener() {} },
    chrome: {
      devtools: { inspectedWindow: { tabId: 1, eval: (_: string, done: (value: string) => void) => reads.push(done) },
        network: { onNavigated: { addListener: (fn: () => void) => { navigate = fn; } } },
        panels: { create() {} } },
      runtime: { onConnect: { addListener() {} } },
      tabs: { get: async () => ({ url: origin }), connect() {} },
      permissions: { contains: async () => true },
      scripting: unsupported ? {} : { executeScript: async () => { throw new Error('injection unavailable'); } },
    },
  });
  runInContext(ownerSource, context);
  const state = () => runInContext('outer', context);
  return { reads, context, navigate: () => navigate(), state,
    label: () => runInNewContext(`${labels}\nhostLabel()`, { viewPort: {}, host: { outer: state() }, denied: origin, vm: null }),
    answer: async (value: string) => { expect(reads.length).toBeGreaterThan(0); reads.shift()!(value); await vi.waitFor(() => expect(reads.length).toBe(0)); },
  };
}
afterEach(() => vi.useRealTimers());

it.each([origin, 'https://other.test'])('shows navigation search and carries the grant only for %s', async next => {
  const t = setup();
  expect(t.state().searching).toBe(true);
  expect(t.label()).toEqual(wait);
  await t.answer(origin);
  const attaching = runInContext(`attach(${JSON.stringify(origin)})`, t.context);
  await t.answer(origin);
  await attaching;
  expect(t.state().granted).toBe(true);
  t.navigate();
  expect(t.state()).toMatchObject({ searching: true, origin, pattern: `${origin}/*`, granted: true });
  expect(t.label()).toEqual(wait);
  await t.answer(next);
  expect(t.state()).toMatchObject({ stage: 'ready', origin: next, granted: next === origin ? true : null });
});

it('shows search when navigating away from an unsupported origin', async () => {
  vi.useFakeTimers();
  const t = setup();
  for (let i = 0; i < 6; i++) { await t.answer('null'); if (i < 5) await vi.advanceTimersByTimeAsync(250); }
  expect(t.state()).toMatchObject({ stage: 'unsupported-origin', searching: false });
  t.navigate();
  expect(t.label()).toEqual(wait);
  await t.answer(origin);
  expect(t.state()).toMatchObject({ stage: 'ready', searching: false });
});

it('keeps missing browser APIs unavailable during navigation', () => {
  const t = setup(true);
  t.navigate();
  expect(t.state().stage).toBe('unsupported');
  expect(t.label().text).toBe('Attach unavailable');
});

it('shows search after the tab URL disagrees with the discovered origin', async () => {
  const t = setup();
  await t.answer(origin);
  runInContext("chrome.tabs.get = async () => ({ url: 'https://other.test' })", t.context);
  const attaching = runInContext(`attach(${JSON.stringify(origin)})`, t.context);
  await t.answer(origin);
  await attaching;
  expect(t.state()).toMatchObject({ stage: 'origin-mismatch', searching: true, origin, granted: true });
  expect(t.label()).toEqual(wait);
  await t.answer('https://other.test');
  expect(t.state()).toMatchObject({ stage: 'ready', origin: 'https://other.test', granted: null });
});

it.each([origin, 'https://other.test'])('retains settled knowledge across two pending navigations to %s', async next => {
  const t = setup();
  await t.answer(origin);
  const attaching = runInContext(`attach(${JSON.stringify(origin)})`, t.context);
  await t.answer(origin);
  await attaching;
  t.navigate();
  t.navigate();
  expect(t.reads).toHaveLength(2);
  t.reads.shift()!(origin);
  await Promise.resolve();
  expect(t.label()).toEqual(wait);
  await t.answer(next);
  expect(t.state()).toMatchObject({ stage: 'ready', searching: false, origin: next, granted: next === origin ? true : null });
});

it.each(['automatic', 'manual'])('does not start %s attachment while discovery is pending', async mode => {
  const t = setup();
  await t.answer(origin);
  t.navigate();
  // A joining view can trigger automatic attachment before discovery answers.
  runInContext('views.set({}, { hostUnacked: true })', t.context);
  const contains = vi.fn(async () => true);
  t.context.contains = contains;
  runInContext('chrome.permissions.contains = contains', t.context);
  runInContext(mode === 'automatic' ? 'void maybeAutoAttach()' : `void attach(${JSON.stringify(origin)})`, t.context);
  await Promise.resolve();
  expect(t.reads).toHaveLength(1);
  expect(contains).not.toHaveBeenCalled();
  expect(runInContext('attempt', t.context)).toBeNull();
  expect(t.state()).toMatchObject({ searching: true, origin });
});
