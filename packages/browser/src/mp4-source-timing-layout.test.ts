/**
 * Box header forms that readFirstSamplePresentationTime rejects or accepts,
 * in addition to the cases of mp4-source-timing.test.ts.
 *
 * The function walks boxes with the `@svta/cml-iso-bmff` read cursor. The
 * cursor accepts a `size == 0` header (the box extends to the end of its
 * container) and a `size == 1` header (largesize), as ISO/IEC 14496-12
 * allows. The function rejects both, and these tests pin that. They also pin
 * the cursor's rule for a `uuid` box: its header includes the 16 bytes of
 * `usertype`, so a shorter `uuid` box is truncated and ends the walk.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { buildBox, readFirstSamplePresentationTime, writeU32 } from './mp4-box.js';
import { ascii, concat, fullBox, indexOfFourcc, u32, u64 } from '../../locmaf/test-support/bytes.js';

const tfhd = fullBox('tfhd', 0, 0x020000, u32(1));
const tfdt = fullBox('tfdt', 1, 0, u64(90_000n));
const trun = fullBox('trun', 0, 0, u32(1));
const moof = (...children: Uint8Array[]) => buildBox('moof', [buildBox('traf', children)]);

/** A box with a `size == 1` header: the size is in the 8 bytes of largesize. */
function largeBox(type: string, ...contents: Uint8Array[]): Uint8Array {
  const body = concat(...contents);
  return concat(u32(1), ascii(type), u64(BigInt(16 + body.length)), body);
}

/** Set the size field of the first box of `type` to 0. */
function withSizeZero(bytes: Uint8Array, type: string): Uint8Array {
  const out = bytes.slice();
  writeU32(out, indexOfFourcc(out, type) - 4, 0);
  return out;
}

describe('first raw sample presentation time: box header forms', () => {
  it('reads the fragment that the header cases change', () => {
    expect(readFirstSamplePresentationTime(moof(tfhd, tfdt, trun))).toBe(90_000n);
  });

  it.each(['moof', 'traf', 'trun'])('returns null for a %s that extends to the end with size 0', type => {
    expect(readFirstSamplePresentationTime(withSizeZero(moof(tfhd, tfdt, trun), type))).toBeNull();
  });

  it('returns null for a prefix box that extends to the end with size 0', () => {
    expect(readFirstSamplePresentationTime(withSizeZero(buildBox('free', []), 'free'))).toBeNull();
  });

  const large: Array<[string, () => Uint8Array]> = [
    ['moof', () => largeBox('moof', buildBox('traf', [tfhd, tfdt, trun]))],
    ['traf', () => buildBox('moof', [largeBox('traf', tfhd, tfdt, trun)])],
    ['tfhd', () => moof(largeBox('tfhd', tfhd.subarray(8)), tfdt, trun)],
    ['tfdt', () => moof(tfhd, largeBox('tfdt', tfdt.subarray(8)), trun)],
    ['trun', () => moof(tfhd, tfdt, largeBox('trun', trun.subarray(8)))],
    ['free prefix', () => concat(largeBox('free'), moof(tfhd, tfdt, trun))],
    ['free in the traf', () => moof(tfhd, tfdt, trun, largeBox('free'))],
  ];
  it.each(large)('returns null for a well-formed largesize header on %s', (_label, bytes) => {
    expect(readFirstSamplePresentationTime(bytes())).toBeNull();
  });

  it('skips a uuid box that holds its 16-byte usertype', () => {
    const uuid = buildBox('uuid', [new Uint8Array(16)]);
    expect(readFirstSamplePresentationTime(moof(tfhd, tfdt, trun, uuid))).toBe(90_000n);
    expect(readFirstSamplePresentationTime(concat(uuid, moof(tfhd, tfdt, trun)))).toBe(90_000n);
    expect(readFirstSamplePresentationTime(buildBox('moof', [uuid, buildBox('traf', [tfhd, tfdt, trun])])))
      .toBe(90_000n);
  });

  // The hand-written walker this function used before skipped a uuid box of
  // any size from 8 bytes. A uuid box has no room for usertype below 24 bytes.
  it.each([0, 8, 15])('returns null for a uuid box with %s bytes after its 8-byte header', length => {
    const uuid = buildBox('uuid', [new Uint8Array(length)]);
    expect(readFirstSamplePresentationTime(moof(tfhd, tfdt, trun, uuid))).toBeNull();
    expect(readFirstSamplePresentationTime(concat(uuid, moof(tfhd, tfdt, trun)))).toBeNull();
    expect(readFirstSamplePresentationTime(buildBox('moof', [uuid, buildBox('traf', [tfhd, tfdt, trun])])))
      .toBeNull();
  });
});
