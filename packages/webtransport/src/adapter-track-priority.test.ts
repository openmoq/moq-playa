import { expect, it } from 'vitest';
import { MessageParam, varint } from '@openmoq/transport';
import { connectedPair, nm, ns } from './testkit/pair.js';

for (const draft of [14, 16, 18, 22, 23] as const) {
  it(`draft ${draft} preserves the SUBSCRIBE bytes without a track priority and forwards zero`, async () => {
    const { a, client, server, errors } = await connectedPair(draft);
    const priorities: unknown[] = [];
    server.onSubscribe = (id, _, __, params) => {
      priorities.push(params.get(MessageParam.SUBSCRIBER_PRIORITY)?.[0]);
      void server.acceptSubscribe(id, 100n + id);
    };
    try {
      const offset = a.bidiOut[0]?.out.writtenBytes().length ?? 0;
      await client.subscribeTrack(ns('a'), nm('b'));
      const bytes = a.bidiOut.at(-1)!.out.writtenBytes().slice(offset);
      const expected = draft === 14 ? '03000b0001016101628000010100'
        : draft === 23 ? '030700010161016200' : '03000700010161016200';
      expect(Buffer.from(bytes).toString('hex')).toBe(expected);
      await client.subscribeTrack(ns('a'), nm('c'), { subscriberPriority: varint(0n) });
      expect(priorities).toEqual([draft === 14 ? 128n : undefined, 0n]);
      expect(errors).toEqual([]);
    } finally { await client.close(); await server.close(); }
  });
}
