import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { createNativeClick } from './native-click.mjs';

// Modeled DOM and input delivery exercise accounting; panel-layout covers native delivery.
function setup(deliver) {
  let listener;
  const button = { id: 'button', tagName: 'BUTTON', scrollIntoView() {}, contains: () => false,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 20, height: 20, toJSON() { return this; } }) };
  const anchor = { id: '', tagName: 'A', hasAttribute: name => name === 'download' };
  const context = createContext({ document: {
    addEventListener: (_, fn) => { listener = fn; }, querySelector: () => button, elementFromPoint: () => button,
  }, requestAnimationFrame: fn => queueMicrotask(fn) });
  context.window = context;
  const emit = (target = button, isTrusted = true) => listener({ target, isTrusted, clientX: isTrusted ? 20 : 0, clientY: isTrusted ? 20 : 0 });
  const click = createNativeClick({ session: 'page', evaluate: (_, expression) => runInContext(expression, context),
    rpc: async (_, method, params) => { assert.equal(method, 'Input.dispatchMouseEvent'); if (params.type === 'mouseReleased') deliver({ emit, button, anchor, context }); } });
  return { click, context };
}

test('ignores programmatic download anchor clicks before and after native delivery', async () => {
  const { click, context } = setup(({ emit, anchor }) => { emit(anchor, false); emit(); emit(anchor, false); });
  const result = await click('#button');
  assert.equal(result.received.isTrusted, true);
  assert.equal(context.__gateClicks.length, 1);
  assert.equal(context.__gateClickExpect, null);
});

test('rejects two trusted clicks', async () => {
  const { click } = setup(({ emit }) => { emit(); emit(); });
  await assert.rejects(click('#button'), /expected exactly one new click event, got 2/);
});

test('rejects a trusted click on another element', async () => {
  const { click } = setup(({ emit, anchor }) => emit(anchor));
  await assert.rejects(click('#button'), /landed on A .*harness interaction failure/);
});

test('rejects missing native delivery', async () => {
  const { click } = setup(({ emit, anchor }) => emit(anchor, false));
  await assert.rejects(click('#button'), /expected exactly one new click event, got 0/);
});

test('rejects lost target bookkeeping', async () => {
  const { click } = setup(({ emit, context }) => { context.__gateClickExpect = null; emit(); });
  await assert.rejects(click('#button'), /harness bookkeeping failure/);
});

for (const target of ['button', 'anchor']) {
  test(`rejects an unexpected programmatic second click on ${target}`, async () => {
    const { click } = setup(({ emit, button }) => {
      emit();
      emit(target === 'button' ? button : { tagName: 'A', hasAttribute: () => false }, false);
    });
    await assert.rejects(click('#button'), /expected exactly one new click event, got 2/);
  });
}

test('rejects an untrusted intended-target click as the only delivery', async () => {
  const { click } = setup(({ emit, button }) => emit(button, false));
  await assert.rejects(click('#button'), /recorded click was not trusted/);
});
