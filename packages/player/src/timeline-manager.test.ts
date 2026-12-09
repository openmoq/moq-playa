/**
 * Timeline manager tests.
 * @see draft-ietf-moq-msf-00 §7 (Media Timeline track)
 */

import { describe, it, expect } from 'vitest';
import { parseCatalogAuto, type CatalogTrack } from '@openmoq/msf';
import {
  createTimelineState,
  pickTimeline,
  processTimelineObject,
  findSeekTarget,
  getTimelineDuration,
} from './timeline-manager.js';

/** §5.3.8: VOD catalog track with mediatimeline packaging */
function vodTimelineTrack(overrides?: Partial<CatalogTrack>): CatalogTrack {
  return {
    name: 'timeline',
    packaging: 'mediatimeline',
    isLive: false,
    trackDuration: 10000,
    depends: ['video'],
    mimeType: 'application/json',
    ...overrides,
  } as CatalogTrack;
}

/** §5.3.8: Live catalog track with mediatimeline packaging */
function liveTimelineTrack(overrides?: Partial<CatalogTrack>): CatalogTrack {
  return {
    name: 'history',
    packaging: 'mediatimeline',
    isLive: true,
    depends: ['1080p-video', 'audio'],
    mimeType: 'application/json',
    ...overrides,
  } as CatalogTrack;
}

/** Encode a media timeline JSON payload as Uint8Array per §7.1 */
function encodeTimeline(entries: [number, [number, number], number][]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(entries));
}

describe('timeline-manager', () => {
  describe('createTimelineState', () => {
    it('extracts trackDuration, isLive, depends from VOD catalog track (§7.2)', () => {
      const state = createTimelineState(vodTimelineTrack());

      expect(state.trackName).toBe('timeline');
      expect(state.trackDuration).toBe(10000);
      expect(state.isLive).toBe(false);
      expect(state.depends).toEqual(['video']);
      expect(state.entries).toEqual([]);
    });

    it('creates state from live catalog track without trackDuration (§5.1.37)', () => {
      const state = createTimelineState(liveTimelineTrack());

      expect(state.trackName).toBe('history');
      expect(state.trackDuration).toBeUndefined();
      expect(state.isLive).toBe(true);
      expect(state.depends).toEqual(['1080p-video', 'audio']);
    });
  });

  describe('processTimelineObject', () => {
    it('parses JSON payload into timeline entries (§7.1)', () => {
      const state = createTimelineState(vodTimelineTrack());
      const payload = encodeTimeline([
        [0, [0, 0], 0],
        [2002, [1, 0], 0],
        [4004, [2, 0], 0],
      ]);

      const updated = processTimelineObject(state, payload);

      expect(updated.entries).toHaveLength(3);
      expect(updated.entries[0]).toEqual({ mediaPts: 0, location: [0, 0], wallclockTime: 0 });
      expect(updated.entries[2]).toEqual({ mediaPts: 4004, location: [2, 0], wallclockTime: 0 });
    });

    it('merges incremental updates without duplicates (§7.3)', () => {
      const state = createTimelineState(vodTimelineTrack());

      // First object: independent timeline (§7.3: first object of each group)
      const first = processTimelineObject(state, encodeTimeline([
        [0, [0, 0], 0],
        [2002, [1, 0], 0],
      ]));

      // Second object: incremental update (§7.3: subsequent objects)
      const second = processTimelineObject(first, encodeTimeline([
        [4004, [2, 0], 0],
        [6006, [3, 0], 0],
      ]));

      expect(second.entries).toHaveLength(4);
      expect(second.entries[3]!.mediaPts).toBe(6006);
    });
  });

  describe('findSeekTarget', () => {
    it('returns correct group/object for known PTS (§7)', () => {
      let state = createTimelineState(vodTimelineTrack());
      state = processTimelineObject(state, encodeTimeline([
        [0, [0, 0], 0],
        [2002, [1, 0], 0],
        [4004, [2, 0], 0],
        [6006, [3, 0], 0],
      ]));

      const target = findSeekTarget(state, 5000);

      // Floor match: 4004 <= 5000, so group 2
      expect(target).toEqual({ groupId: 2, objectId: 0 });
    });

    it('returns undefined for PTS before first entry', () => {
      let state = createTimelineState(vodTimelineTrack());
      state = processTimelineObject(state, encodeTimeline([
        [2000, [1, 0], 0],
        [4000, [2, 0], 0],
      ]));

      const target = findSeekTarget(state, 500);

      expect(target).toBeUndefined();
    });

    it('returns last entry for PTS at or beyond end', () => {
      let state = createTimelineState(vodTimelineTrack());
      state = processTimelineObject(state, encodeTimeline([
        [0, [0, 0], 0],
        [2002, [1, 0], 0],
        [4004, [2, 0], 0],
      ]));

      const target = findSeekTarget(state, 99999);

      expect(target).toEqual({ groupId: 2, objectId: 0 });
    });
  });

  describe('getTimelineDuration', () => {
    it('returns trackDuration when available (§5.1.37)', () => {
      const state = createTimelineState(vodTimelineTrack({ trackDuration: 8072340 }));

      expect(getTimelineDuration(state)).toBe(8072340);
    });

    it('falls back to max mediaPts from entries when no trackDuration', () => {
      let state = createTimelineState(liveTimelineTrack());
      state = processTimelineObject(state, encodeTimeline([
        [0, [0, 0], 1759924158381],
        [2002, [1, 0], 1759924160383],
        [8008, [4, 0], 1759924166389],
      ]));

      expect(getTimelineDuration(state)).toBe(8008);
    });

    it('returns undefined when no trackDuration and no entries', () => {
      const state = createTimelineState(liveTimelineTrack());

      expect(getTimelineDuration(state)).toBeUndefined();
    });
  });
});


describe('timeline total order', () => {
  it('orders late history by media time, group and object, retaining duplicate-free input', () => {
    const rows: [number, [number, number], number][] = [
      [1000, [3, 0], 0], [3000, [4, 0], 0], [3000, [4, 1], 0], [3000, [5, 0], 0], [5000, [6, 0], 0],
    ];
    const empty = createTimelineState(vodTimelineTrack({ trackDuration: undefined }));
    const ordered = processTimelineObject(empty, encodeTimeline(rows));
    const live = processTimelineObject(empty, encodeTimeline([rows[4]!, rows[3]!]));
    const merged = processTimelineObject(live, encodeTimeline([rows[2]!, rows[1]!, rows[0]!, rows[3]!]));
    expect(merged.entries).toEqual(ordered.entries);
    expect(getTimelineDuration(merged)).toBe(5000);
    expect(findSeekTarget(merged, 2000)).toEqual({ groupId: 3, objectId: 0 });
    expect(processTimelineObject(ordered, encodeTimeline(rows)).entries).toEqual(ordered.entries);
  });
});

describe('timeline selection policy', () => {
  const media = (name: string, renderGroup = 1) => ({ name, renderGroup, packaging: 'loc', role: 'video', isLive: true, codec: 'avc1', bitrate: 1, framerate: 30 });
  const index = (name: string, depends: (string | number)[], namespace?: string[]) => ({ name, depends, namespace,
    packaging: 'mediatimeline', isLive: true, mimeType: 'application/json' });
  const catalog = (tracks: object[], version: string | number = 'draft-02') => parseCatalogAuto(JSON.stringify({ version, tracks }), ['live']);
  it('picks separate indexes, ignores an unselected broad index and resolves a single-track render group', () => {
    const state = catalog([media('v'), media('a', 2), index('broad', ['v', 'a']), index('v-index', [1]), index('a-index', ['a'])]);
    expect(pickTimeline(state, 'v', ['live'], ['live'])?.name).toBe('v-index');
    expect(pickTimeline(state, 'a', ['live'], ['live'])?.name).toBe('a-index');
    expect(pickTimeline(state, 'missing', ['live'], ['live'])).toBeUndefined();
  });
  it('counts resolved identities once and breaks ties in catalog order', () => {
    const state = catalog([media('v'), media('a', 2), index('broad', ['v', 'a']), index('first', ['v', 'v', 1]), index('second', ['v'])]);
    expect(pickTimeline(state, 'v', ['live'], ['live'])?.name).toBe('first');
    state.tracks.reverse();
    expect(pickTimeline(state, 'v', ['live'], ['live'])?.name).toBe('second');
  });
  it('skips a refused declaration before resolving it and picks the next narrowest', () => {
    const state = catalog([media('v'), media('a', 2), index('broad', ['v', 'a']), index('narrow', ['v'])]);
    state.tracks.push({ ...state.tracks.at(-1)!, name: 'templated', depends: ['v-%id%'] });
    expect(() => pickTimeline(state, 'v', ['live'], ['live'])).toThrow('Unresolved or ambiguous dependency');
    expect(pickTimeline(state, 'v', ['live'], ['live'], track => track.name === 'broad')?.name).toBe('broad');
  });
  it('shares a sole index and scopes older dependency names to the declaring namespace', () => {
    const shared = catalog([media('v'), media('a'), index('shared', [1])]);
    expect(pickTimeline(shared, 'v', ['live'], ['live'])).toBe(pickTimeline(shared, 'a', ['live'], ['live']));
    const legacy = catalog([media('v'), { ...index('foreign', ['v']), namespace: 'other' }, index('local', ['v'])], '1');
    expect(pickTimeline(legacy, 'v', ['live'], ['live'])?.name).toBe('local');
    expect(pickTimeline(legacy, 'v', ['other'], ['live'])?.name).toBe('foreign');
  });
});
