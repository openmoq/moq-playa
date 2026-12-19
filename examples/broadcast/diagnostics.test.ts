import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const hint = html.match(/<p id="devtools-mode">(.+?)<\/p>/)?.[1]?.replace(/<\/?code>/g, '');

// Model page startup and Apply without requesting media or starting a session.
function setup(query: string, embedded = false) {
  vi.resetModules();
  const location = { origin: 'https://example.test', pathname: '/broadcast/', search: '?url=https://relay.test/moq&' + query, href: '' };
  const win = Object.assign(new EventTarget(), { location, performance });
  Object.assign(win, { top: embedded ? {} : win });
  const listen = vi.spyOn(win, 'addEventListener'), remove = vi.spyOn(win, 'removeEventListener');
  const fields = new Map<string, EventTarget>();
  const getElementById = (id: string) => {
    if (!fields.has(id)) fields.set(id, Object.assign(new EventTarget(), { value: '', classList: { add() {} } }));
    return fields.get(id)!;
  };
  const indicator = Object.assign(getElementById('devtools-mode'), { textContent: hint });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { getElementById });
  return { location, win, listen, remove, getElementById, indicator };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['', null], ['devtools=on', null], ['devtools=production&devtools=production', null],
  ['devtools=development', 'development'], ['devtools=production', 'production'],
] as const)('shows and preserves only one explicit exposure on Apply for "%s"', async (query, mode) => {
  const { location, win, listen, remove, getElementById, indicator } = setup(query);
  await import('./main.js');
  expect(listen.mock.calls.filter(([name]) => name === 'message')).toHaveLength(mode ? 1 : 0);
  if (mode) expect(indicator.textContent).toBe(`Playa DevTools enabled (${mode})`);
  else {
    expect(indicator.textContent).toContain('?devtools=development');
    expect(indicator.textContent).toContain('?devtools=production');
  }
  getElementById('settings-btn').dispatchEvent(new Event('click'));
  getElementById('settings-apply').dispatchEvent(new Event('click'));
  expect(new URL(location.href, location.origin).searchParams.getAll('devtools')).toEqual(mode ? [mode] : []);
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(remove).not.toHaveBeenCalled();
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
  expect(remove.mock.calls.filter(([name]) => name === 'message')).toHaveLength(mode ? 1 : 0);
});

it('reports an unavailable bridge in a frame and still wires Camera', async () => {
  const { indicator, listen, getElementById } = setup('devtools=production', true);
  const camera = vi.spyOn(getElementById('start-camera'), 'addEventListener');
  await import('./main.js');
  expect(indicator.textContent).toBe('Playa DevTools bridge unavailable');
  expect(listen).not.toHaveBeenCalledWith('message', expect.any(Function));
  expect(camera).toHaveBeenCalledWith('click', expect.any(Function));
});

it('releases the registry even when bridge disposal throws', async () => {
  const { listen, remove } = setup('devtools=development');
  const { DiagnosticRegistry } = await import('@openmoq/devtools');
  const dispose = vi.spyOn(DiagnosticRegistry.prototype, 'dispose');
  await import('./main.js');
  // Invoke the page handler directly so EventTarget cannot rethrow asynchronously.
  const hide = listen.mock.calls.filter(([name]) => name === 'pagehide').at(-1)?.[1];
  if (typeof hide !== 'function') throw new Error('Missing pagehide handler');
  remove.mockImplementationOnce(() => { throw new Error('bridge teardown'); });
  expect(() => hide(new Event('pagehide'))).toThrow('bridge teardown');
  expect(dispose).toHaveBeenCalledOnce();
});
