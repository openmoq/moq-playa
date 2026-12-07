import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

// DOM double: the browser gate covers the real table and live reports.
class Node {
  children: Node[] = [];
  constructor(readonly tag: string, readonly cls = '', readonly text = '') {}
  append(...nodes: Node[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Node[]) { this.children = nodes; }
}
it('renders grouped field/value/unit tables and replaces the latest report', () => {
  const code = readFileSync(new URL('./panel.js', import.meta.url), 'utf8').match(/function renderStats\([\s\S]*?\n}\n/)?.[0];
  expect(code).toBeDefined();
  const host = new Node('div');
  const paint = runInNewContext(`${code}; renderStats`, { $: () => host,
    el: (tag: string, cls: string, text: string) => new Node(tag, cls, text) }) as (entries: unknown[]) => void;
  paint([{ type: 'moq-transport', id: 'transport-1', fields: [{ field: 'smoothedRtt', value: '12.5', unit: 'ms' }] }]);
  const flat = (n: Node): Node[] => [n, ...n.children.flatMap(flat)];
  expect(flat(host).map(n => n.text)).toEqual(expect.arrayContaining(['moq-transport · transport-1', 'field', 'value', 'unit', 'smoothedRtt', '12.5', 'ms']));
  expect(flat(host).filter(n => n.tag === 'table')).toHaveLength(1);
  paint([]); expect(flat(host).some(n => n.text === 'smoothedRtt')).toBe(false);
});

it('keeps report identity headings in their original case', () => {
  const css = readFileSync(new URL('../static/panel.css', import.meta.url), 'utf8');
  expect(css).toMatch(/\.statsEntry h4\s*\{\s*text-transform: none;/);
});

it('keeps the report inside a scrolling column', () => {
  const html = readFileSync(new URL('../static/panel.html', import.meta.url), 'utf8');
  const center = html.slice(html.indexOf('<div class="center">'), html.indexOf('<!-- Right:'));
  expect(center).toContain('<section class="report">');
});
