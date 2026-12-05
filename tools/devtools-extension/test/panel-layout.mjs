// Real DOM layout with synthetic view data and a modeled owner port; no player or relay.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createNativeClick } from './native-click.mjs';

const html = await readFile(new URL('../static/panel.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../static/panel.css', import.meta.url), 'utf8');
const source = await readFile(new URL('../src/panel.js', import.meta.url), 'utf8');
const functions = ['renderList', 'renderStats'].map(name => {
  const body = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`))?.[0];
  assert.ok(body, `${name} renderer exists`);
  return body;
}).join('\n');
const start = source.indexOf("  renderList($('instances'),");
const end = source.indexOf('  // Long exact values', start);
assert.ok(start >= 0 && end > start, 'instance renderer exists');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  // A download can click its hidden anchor both before and after native click delivery.
  await page.setContent('<button id="button">Save</button><a id="download" download hidden></a>');
  await page.evaluate(() => {
    const download = () => document.getElementById('download').click();
    document.getElementById('button').addEventListener('mousedown', download);
    document.getElementById('button').addEventListener('click', download);
  });
  const session = await page.context().newCDPSession(page);
  const click = createNativeClick({ session, evaluate: (_, expression) => page.evaluate(expression),
    rpc: (session, method, params) => session.send(method, params) });
  const received = (await click('#button')).received;
  assert.equal(received.isTrusted, true);
  assert.equal(received.targetId, 'button');
  assert.equal(await page.evaluate(() => window.__gateClicks.length), 1);
  await session.detach();
  for (const width of [1200, 800, 550, 320]) {
    for (const height of [900, 450]) {
      await page.setViewportSize({ width, height });
      await page.setContent(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''));
      await page.addStyleTag({ content: css });
      await page.evaluate(({ functions, instances }) => {
        // Execute the shipping renderers against real elements; only owner messages are modeled.
        const setup = `
          const $ = id => document.getElementById(id);
          const el = (tag, cls = '', text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
          const listNodes = new Map();
          const vm = { instances: [
            { id: 'first', name: 'First instance', sub: 'attached', on: true },
            { id: 'second', name: 'Second instance', sub: 'available', on: false }
          ] };
          const host = { core: { sources: [{ sourceId: 'second', runId: 'second-run' }] } };
          window.messages = [];
          const viewPort = { postMessage: message => window.messages.push(message) };
          ${functions}
          ${instances}
          window.paintReport = renderStats;
          $('body').classList.remove('hidden');
        `;
        (0, eval)(setup);
      }, { functions, instances: source.slice(start, end) });
      for (const populated of [false, true]) {
        await page.evaluate(populated => {
          document.querySelectorAll('.cols, .left, .center, .right').forEach(e => { e.scrollTop = 0; });
          window.messages = [];
          window.paintReport(populated ? Array.from({ length: 12 }, (_, i) => ({
            type: 'moq-subscription', id: `subscription-${i}`,
            fields: Array.from({ length: 10 }, (_, j) => ({ field: `field-${j}`, value: '123456789', unit: 'count' })),
          })) : []);
        }, populated);
        const measure = () => page.evaluate(() => {
          const visible = element => {
            let r = element.getBoundingClientRect();
            let box = { left: Math.max(0, r.left), right: Math.min(innerWidth, r.right), top: Math.max(0, r.top), bottom: Math.min(innerHeight, r.bottom) };
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
              const style = getComputedStyle(parent), p = parent.getBoundingClientRect();
              if (style.overflowX !== 'visible') { box.left = Math.max(box.left, p.left); box.right = Math.min(box.right, p.right); }
              if (style.overflowY !== 'visible') { box.top = Math.max(box.top, p.top); box.bottom = Math.min(box.bottom, p.bottom); }
            }
            return box;
          };
          const report = visible(document.querySelector('.report'));
          const overlaps = [...document.querySelectorAll('#instances, .bar, .left, .right, .probe')].filter(e => {
            const r = visible(e);
            return Math.max(r.left, report.left) < Math.min(r.right, report.right) && Math.max(r.top, report.top) < Math.min(r.bottom, report.bottom);
          }).map(e => e.id || e.className);
          return { overlaps, entries: document.querySelectorAll('.statsEntry').length,
            columnsHeight: document.querySelector('.cols').clientHeight,
            horizontalOverflow: document.documentElement.scrollWidth > innerWidth };
        });
        const before = await measure();
        assert.deepEqual(before.overlaps, [], `${width}×${height}, report=${populated}: overlapping controls`);
        assert.ok(before.columnsHeight > 80, 'columns retain a usable viewport');
        assert.equal(before.horizontalOverflow, false, 'document stays within the panel');
        assert.equal(before.entries, populated ? 12 : 0);
        // Native pointer delivery includes scrolling, stability and hit testing; never force the click.
        await page.locator('#instances .inst:not(.on)').click({ timeout: 5000 });
        assert.deepEqual(await page.evaluate(() => window.messages), [{ kind: 'switch', sourceId: 'second', runId: 'second-run' }]);
        assert.deepEqual((await measure()).overlaps, [], 'scrolling to the second instance keeps controls separate');
        console.log(`${width}×${height}, report=${populated}: separate controls and second-instance switch`);
      }
    }
  }
} finally {
  await browser.close();
}
