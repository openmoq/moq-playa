/**
 * Track selection — grouping by renderGroup/altGroup and constraint-based filtering.
 *
 * - renderGroup: tracks designed to be rendered together (§5.1.18)
 * - altGroup: alternate versions, subscriber picks one (§5.1.19)
 * - depends: SVC dependency chain resolution (§5.1.21)
 *
 * @see draft-ietf-moq-msf-00 §5.1.18, §5.1.19, §5.1.21
 * @module
 */

import { identityKey, namespaceFieldsOf, trackIdentityKey } from './track-identity.js';
import type { CatalogTrack, CatalogState, RenderGroup, AltGroup, TrackConstraints } from './types.js';
import { SUPPORTED_LOCMAF_VERSIONS, SUPPORTED_PACKAGINGS } from './types.js';

/**
 * Whether a receiver may subscribe to this track given its packaging and
 * packaging version.
 *
 * Returns false for a packaging not in {@link SUPPORTED_PACKAGINGS}, and for a
 * `locmaf` track whose version (`locmafVersion`, projected from the
 * packagingMetadata `version` key or the draft-01 field) is missing or not in
 * {@link SUPPORTED_LOCMAF_VERSIONS}. Such a track MUST NOT be subscribed, but
 * the catalog remains valid and an alternative packaging of the same source MAY
 * be selected instead. Codec capability is a separate, runtime concern.
 *
 * The `msfDraft` option is accepted for compatibility and no longer changes the
 * result: an unknown packaging is refused in every catalog draft.
 * @see draft-ietf-moq-msf-02 §5.2.4
 * @see draft-einarsson-moq-locmaf-02 §5
 */
export function isTrackPackagingSupported(track: CatalogTrack): boolean;
export function isTrackPackagingSupported(track: CatalogTrack, options: { readonly msfDraft?: 'draft-02' }): boolean;
export function isTrackPackagingSupported(track: CatalogTrack, _options?: { readonly msfDraft?: 'draft-02' }): boolean {
    if (!SUPPORTED_PACKAGINGS.includes(track.packaging)) return false;
    if (track.packaging !== 'locmaf') return true;
    const version = locmafVersionOf(track);
    return version !== undefined && SUPPORTED_LOCMAF_VERSIONS.includes(version);
}

/**
 * The LOCMAF version a locmaf track signals: its packagingMetadata `version`
 * key (draft-einarsson-moq-locmaf-02 §5), else the draft-01 `locmafVersion`
 * field only for 0.3. Undefined for any other packaging, an invalid key, or
 * when the track signals neither.
 */
export function locmafVersionOf(track: Pick<CatalogTrack, 'packaging' | 'packagingMetadata' | 'locmafVersion'>): string | undefined {
    if (track.packaging !== 'locmaf') return undefined;
    const metadata = track.packagingMetadata;
    if (metadata && Object.hasOwn(metadata, 'version')) return metadata['version'] || undefined;
    return track.locmafVersion === '0.3' ? '0.3' : undefined;
}

/**
 * Group tracks by renderGroup.
 * Tracks with the same renderGroup SHOULD be rendered simultaneously and
 * are time-aligned (§4.2). Tracks without renderGroup are returned as ungrouped.
 *
 * @see draft-ietf-moq-msf-00 §5.1.18
 */
export function groupByRender(
    state: CatalogState,
): { groups: RenderGroup[]; ungrouped: CatalogTrack[] } {
    const map = new Map<number, CatalogTrack[]>();
    const ungrouped: CatalogTrack[] = [];

    for (const track of state.tracks) {
        if (track.renderGroup !== undefined) {
            let arr = map.get(track.renderGroup);
            if (!arr) {
                arr = [];
                map.set(track.renderGroup, arr);
            }
            arr.push(track);
        } else {
            ungrouped.push(track);
        }
    }

    const groups: RenderGroup[] = [];
    for (const [renderGroup, tracks] of map) {
        groups.push({ renderGroup, tracks });
    }

    return { groups, ungrouped };
}

/**
 * Group tracks by altGroup.
 * Alternate tracks represent the same content at different qualities (§5.1.19).
 * A subscriber typically subscribes to ONE track from an alt group.
 * Tracks without altGroup are returned as ungrouped.
 *
 * @see draft-ietf-moq-msf-00 §5.1.19
 */
export function groupByAlt(
    tracks: readonly CatalogTrack[],
): { groups: AltGroup[]; ungrouped: CatalogTrack[] } {
    const map = new Map<number, CatalogTrack[]>();
    const ungrouped: CatalogTrack[] = [];

    for (const track of tracks) {
        if (track.altGroup !== undefined) {
            let arr = map.get(track.altGroup);
            if (!arr) {
                arr = [];
                map.set(track.altGroup, arr);
            }
            arr.push(track);
        } else {
            ungrouped.push(track);
        }
    }

    const groups: AltGroup[] = [];
    for (const [altGroup, groupTracks] of map) {
        groups.push({ altGroup, tracks: groupTracks });
    }

    return { groups, ungrouped };
}

/**
 * Select one video switching set. Callers filter unsupported tracks first.
 * Omission preserves first-group selection and the legacy ungrouped ladder.
 * An explicit group never falls back to another view.
 * @see draft-ietf-moq-msf-01 §5.2.12
 */
export function selectVideoAltGroup(
    tracks: readonly CatalogTrack[],
    altGroup?: number,
): CatalogTrack[] {
    const { groups } = groupByAlt(tracks);
    if (altGroup !== undefined) {
        const group = groups.find(g => g.altGroup === altGroup);
        if (!group) throw new Error(`Unknown video altGroup: ${altGroup}`);
        return [...group.tracks];
    }
    return groups.length > 0 ? [...groups[0]!.tracks] : [...tracks];
}

/**
 * Select best track from candidates matching constraints.
 *
 * Filtering order:
 * 1. Filter by codec (if specified)
 * 2. Filter by lang (if specified)
 * 3. Filter by role (if specified)
 * 4. Filter by maxWidth/maxHeight (if specified)
 * 5. Filter by minBitrate (if specified)
 * 6. Filter by maxBitrate (if specified)
 * 7. From remaining, pick highest bitrate (best quality that fits)
 *
 * @see draft-ietf-moq-msf-00 §5.1.19
 */
export function selectTrack(
    candidates: readonly CatalogTrack[],
    constraints: TrackConstraints,
): CatalogTrack | undefined {
    let filtered = [...candidates];

    // Filter by codec
    if (constraints.codec !== undefined) {
        filtered = filtered.filter(t => t.codec === constraints.codec);
    }

    // Filter by language
    if (constraints.lang !== undefined) {
        filtered = filtered.filter(t => t.lang === constraints.lang);
    }

    // Filter by role
    if (constraints.role !== undefined) {
        filtered = filtered.filter(t => t.role === constraints.role);
    }

    // Filter by max resolution
    if (constraints.maxWidth !== undefined) {
        filtered = filtered.filter(t => t.width === undefined || t.width <= constraints.maxWidth!);
    }
    if (constraints.maxHeight !== undefined) {
        filtered = filtered.filter(t => t.height === undefined || t.height <= constraints.maxHeight!);
    }

    // Filter by min bitrate
    if (constraints.minBitrate !== undefined) {
        filtered = filtered.filter(t => t.bitrate !== undefined && t.bitrate >= constraints.minBitrate!);
    }

    // Filter by max bitrate
    if (constraints.maxBitrate !== undefined) {
        filtered = filtered.filter(t => t.bitrate === undefined || t.bitrate <= constraints.maxBitrate!);
    }

    if (filtered.length === 0) return undefined;

    // Pick highest bitrate from remaining (best quality that fits constraints)
    filtered.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    return filtered[0];
}

/**
 * Resolve full dependency chain for a track (SVC).
 *
 * Returns all tracks needed to decode the target track, in topological order
 * (base layers first, target track last). The target track is included.
 *
 * Per §5.1.21: "the namespace of the dependencies is assumed to match
 * that of the track declaring the dependencies."
 *
 * @throws {Error} If a dependency is not found or circular dependency detected
 * @see draft-ietf-moq-msf-00 §5.1.21
 */
export function resolveDependencies(
    track: CatalogTrack,
    allTracks: readonly CatalogTrack[],
    options?: { readonly msfDraft?: 'draft-02' },
): CatalogTrack[] {
    // Key by namespace + '\0' + name per §5.1.21: dependencies are assumed
    // to be in the same namespace as the declaring track.
    const byKey = new Map<string, CatalogTrack>();
    for (const t of allTracks) {
        byKey.set(trackKey(t), t);
    }

    const result: CatalogTrack[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();

    function visit(t: CatalogTrack): void {
        const key = trackKey(t);
        if (visited.has(key)) return;

        if (visiting.has(key)) {
            throw new Error(`Circular dependency detected: "${t.name}" (§5.1.21)`);
        }

        visiting.add(key);

        if (options?.msfDraft === 'draft-02') {
            for (const dep of resolveTrackDependencies(t, allTracks, options)) visit(dep);
        } else if (t.depends) {
            for (const depName of t.depends) {
                // msf-01 §5.2.14 / cf01 §3.2.18: a dependency name resolves in
                // the DECLARING track's namespace, so the key is built from
                // that track's resolved fields rather than from the name alone.
                const depKey = identityKey(namespaceFieldsOf(t), depName as string);
                const dep = byKey.get(depKey);
                if (!dep) {
                    throw new Error(
                        `Dependency "${depName}" not found for track "${t.name}" in namespace "${t.namespace ?? '(none)'}" (§5.1.21)`,
                    );
                }
                visit(dep);
            }
        }

        visiting.delete(key);
        visited.add(key);
        result.push(t);
    }

    visit(track);
    return result;
}

/** Composite key for track identity: resolved namespace fields plus name. */
function trackKey(t: CatalogTrack): string {
    return trackIdentityKey(t);
}

/**
 * Resolve direct dependencies to tracks carrying full namespace identities.
 * MSF-02 §5.2.15 resolves names catalog-wide and numbers to render groups;
 * omission preserves namespace-scoped names. Order is retained, duplicates
 * removed, and a render group's declaring track is excluded. No input is mutated.
 * @throws {Error} if a dependency is unresolved or ambiguous.
 */
export function resolveTrackDependencies(
    track: CatalogTrack, allTracks: readonly CatalogTrack[],
    options?: { readonly msfDraft?: 'draft-02' },
): CatalogTrack[] {
    const result = new Map<string, CatalogTrack>();
    for (const dep of track.depends ?? []) {
        const matches = options?.msfDraft === 'draft-02'
            ? allTracks.filter(t => typeof dep === 'number' ? t.renderGroup === dep : t.name === dep && trackKey(t) !== trackKey(track))
            : allTracks.filter(t => trackKey(t) === identityKey(namespaceFieldsOf(track), dep as string));
        if (!matches.length || (typeof dep === 'string' && (matches.length !== 1
            || (options?.msfDraft === 'draft-02' && trackKey(matches[0]!) === trackKey(track))))) {
            throw new Error(`Unresolved or ambiguous dependency "${dep}" for "${track.name}" (${options?.msfDraft === 'draft-02' ? 'MSF-02 §5.2.15' : 'MSF-01 §5.2.14'})`);
        }
        for (const match of matches) {
            if (typeof dep === 'number' && trackKey(match) === trackKey(track)) continue;
            result.set(trackKey(match), match);
        }
    }
    return [...result.values()];
}
