import { expect, it } from 'vitest';
import { TrackAliasManager } from '@openmoq/transport';
import { ns, nm } from './testkit/pair.js';

it('exposes read-only alias revisions and detached owner snapshots', () => {
  const aliases = new TrackAliasManager();
  aliases.register(41n, ns('live'), nm('video'), 1n);
  const token = aliases.ownerToken(41n), owners = aliases.owners(41n);
  expect(typeof token).toBe('number');
  expect(Reflect.set(aliases, 'generation', 99)).toBe(false);
  Reflect.set(owners, '0', 99n);
  expect([...aliases.owners(41n)]).toEqual([1n]);
  aliases.register(41n, ns('live'), nm('video'), 2n);
  expect(aliases.ownerToken(41n)).not.toBe(token);
  expect([...owners]).toEqual([99n]);
  aliases.clear();
  expect(aliases.ownerToken(41n)).toBeUndefined();
});
