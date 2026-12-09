/**
 * Timeline state management — pure functions for media timeline tracks.
 *
 * Manages the lifecycle of MSF media timeline data: parsing timeline
 * objects, maintaining merged timeline state, and performing PTS→location
 * lookups for seek operations.
 *
 * @see draft-ietf-moq-msf-00 §7 (Media Timeline track)
 * @module
 */

import type { CatalogState, CatalogTrack, MediaTimelineEntry } from '@openmoq/msf';
import { parseMediaTimeline, mergeMediaTimeline, findLocationForPts, resolveTrackDependencies, namespaceFieldsOf, sameNamespaceFields } from '@openmoq/msf';

/**
 * Materialized state of a media timeline track.
 * @see draft-ietf-moq-msf-00 §7
 */
export interface TimelineState {
  /** Merged timeline entries from all received objects. §7.1 */
  entries: MediaTimelineEntry[];
  /** Track duration from catalog, if available. §5.1.37 */
  trackDuration: number | undefined;
  /** Whether the source is live (growing timeline) or VOD (static). §5.1.15 */
  isLive: boolean;
  /** Name of this timeline track in the catalog. */
  trackName: string;
  /** Track names this timeline covers. §7.2: MUST have depends. */
  depends: string[];
  coverage?: readonly { readonly name: string; readonly namespace: readonly string[] }[];
}

/**
 * Create initial timeline state from a catalog track.
 * @see draft-ietf-moq-msf-00 §7.2 (catalog requirements)
 */
export function createTimelineState(track: CatalogTrack, catalog?: CatalogState, namespace: readonly string[] = []): TimelineState {
  return {
    ...(catalog?.msfDraft === 'draft-02' ? { coverage: resolveTrackDependencies(track, catalog.tracks, catalog)
      .map(t => ({ name: t.name, namespace: namespaceFieldsOf(t) ?? namespace })) } : {}),
    entries: [],
    trackDuration: track.trackDuration,
    isLive: track.isLive,
    trackName: track.name,
    depends: catalog?.msfDraft === 'draft-02' ? [] : (track.depends as string[] | undefined) ?? [],
  };
}

/**
 * Process a timeline object payload and merge into existing state.
 *
 * §7.3: The first object of each group is independent (full timeline).
 * Subsequent objects are incremental updates. We use mergeMediaTimeline
 * to handle both cases — it deduplicates by location.
 *
 * @see draft-ietf-moq-msf-00 §7.3 (timeline updating)
 */
export function processTimelineObject(state: TimelineState, payload: Uint8Array): TimelineState {
  return mergeTimelineEntries(state, parseMediaTimeline(payload));
}

/** Merge already parsed records after their declaring owner has checked them. */
export function mergeTimelineEntries(state: TimelineState, newEntries: MediaTimelineEntry[]): TimelineState {
  return {
    ...state,
    // MSF-02 §7.1.1: history and live delivery can race; lookups require time order.
    entries: mergeMediaTimeline(state.entries, newEntries).sort((a, b) =>
      a.mediaPts - b.mediaPts || a.location[0] - b.location[0] || a.location[1] - b.location[1]),
  };
}

/**
 * Find the MOQT location for a seek target PTS.
 * Returns the group/object at or before the given media PTS (floor match).
 *
 * @returns Group/object IDs for the seek target, or undefined if PTS
 *          is before the first timeline entry.
 * @see draft-ietf-moq-msf-00 §7.1 (media presentation timestamp)
 */
export function findSeekTarget(
  state: TimelineState,
  timeMs: number,
): { groupId: number; objectId: number } | undefined {
  const location = findLocationForPts(state.entries, timeMs);
  if (!location) return undefined;
  return { groupId: location[0], objectId: location[1] };
}

/**
 * Get the known duration of the timeline.
 *
 * Prefers the catalog's trackDuration (§5.1.37) when available.
 * Falls back to the maximum mediaPts from received timeline entries.
 *
 * @returns Duration in milliseconds, or undefined if unknown.
 */
export function getTimelineDuration(state: TimelineState): number | undefined {
  if (state.trackDuration !== undefined) return state.trackDuration;
  if (state.entries.length === 0) return undefined;
  const last = state.entries[state.entries.length - 1];
  return last?.mediaPts;
}

/** Exact explicit Location only; no PTS mapping or fallback across unknown entries. */
export function findEncodeAnchor(state: TimelineState, groupId: bigint, objectId: bigint): MediaTimelineEntry | undefined {
  if (groupId < 0n || objectId < 0n) return undefined;
  const matches = state.entries.filter(entry => entry.location.every(value => Number.isSafeInteger(value) && value >= 0)
    && BigInt(entry.location[0]) === groupId && BigInt(entry.location[1]) === objectId);
  if (matches.length !== 1) return undefined;
  const entry = matches[0]!;
  return Number.isFinite(entry.mediaPts) && Number.isFinite(entry.wallclockTime) && entry.wallclockTime > 0
    ? entry : undefined;
}

/** MSF-02 §7.2: coverage is a full identity after dependency expansion. */
export function timelineCovers(state: Pick<TimelineState, 'depends' | 'coverage'>, name: string, namespace?: readonly string[]): boolean {
  return state.coverage === undefined ? state.depends.includes(name)
    : namespace !== undefined && state.coverage.some(t => t.name === name && sameNamespaceFields(t.namespace, namespace));
}

/** Player policy: narrowest resolved coverage, then catalog order; never load-dependent.
 * A declaration `allow` refuses is skipped before its dependencies are resolved. */
export function pickTimeline(catalog: CatalogState, name: string, namespace: readonly string[],
  defaultNamespace: readonly string[], allow?: (track: CatalogTrack) => boolean): CatalogTrack | undefined {
  let picked: CatalogTrack | undefined, width = Infinity;
  for (const track of catalog.tracks) {
    if (track.packaging !== 'mediatimeline' || allow?.(track) === false) continue;
    const declaringNamespace = namespaceFieldsOf(track) ?? defaultNamespace;
    const identities = catalog.msfDraft === 'draft-02'
      ? resolveTrackDependencies(track, catalog.tracks, catalog).map(t =>
        JSON.stringify([namespaceFieldsOf(t) ?? defaultNamespace, t.name]))
      : (track.depends ?? []).map(dependency => JSON.stringify([declaringNamespace, dependency]));
    const coverage = new Set(identities);
    if (coverage.has(JSON.stringify([namespace, name])) && coverage.size < width) {
      picked = track; width = coverage.size;
    }
  }
  return picked;
}
