/**
 * Delta catalog update parsing and application.
 *
 * @see draft-ietf-moq-msf-00 §5.2
 * @module
 */

import { namespaceDisplay, referenceIdentityKey, resolveTrackNamespace, trackIdentityKey } from './track-identity.js';
import type { CatalogNamespaceContext } from './track-identity.js';
import type { CatalogDelta, CatalogState, CatalogTrack, RemoveTrackRef } from './types.js';
import { assertFiniteCatalogDelta, assertFiniteCatalogNumbers } from './catalog-validate.js';
import { extractRecognizedOptionalFields, validateLocmafVersion, validateReferences } from './catalog-msf00.js';
import { parsePackagingMetadata } from './catalog-msf02.js';

type CloneTrack = NonNullable<CatalogDelta['cloneTracks']>[number];

/** Fields allowed in a removeTracks entry per §5.1.4. */
const REMOVE_TRACK_ALLOWED_FIELDS = new Set<string>(['name', 'namespace']);

/**
 * Parse a delta catalog update from JSON.
 *
 * Validates all §5.2 requirements:
 * - deltaUpdate must be true
 * - MUST NOT contain version or tracks fields
 * - MUST contain at least one of addTracks, removeTracks, cloneTracks
 * - removeTracks entries: MUST have name, MAY have namespace, MUST NOT have other fields (§5.1.4)
 * - cloneTracks entries: MUST have parentName (§5.1.5)
 *
 * @param json Raw JSON string or UTF-8 bytes
 * @returns Parsed and validated CatalogDelta
 * @throws {Error} If the JSON is invalid or violates spec requirements
 * @see draft-ietf-moq-msf-00 §5.2
 */
export function parseDeltaUpdate(
    json: string | Uint8Array,
): CatalogDelta {
    const text = typeof json === 'string' ? json : new TextDecoder().decode(json);
    const raw: unknown = JSON.parse(text);

    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error('Delta update must be a JSON object');
    }

    const obj = raw as Record<string, unknown>;

    // §5.2: deltaUpdate must be true
    if (obj['deltaUpdate'] !== true) {
        throw new Error('Delta update must have deltaUpdate set to true (§5.2)');
    }

    // §5.2: MUST NOT contain version or tracks fields
    if ('version' in obj) {
        throw new Error('Delta update MUST NOT contain a version field (§5.2)');
    }
    if ('tracks' in obj) {
        throw new Error('Delta update MUST NOT contain a tracks field (§5.2)');
    }

    const hasAdd = Array.isArray(obj['addTracks']);
    const hasRemove = Array.isArray(obj['removeTracks']);
    const hasClone = Array.isArray(obj['cloneTracks']);

    // §5.2: MUST contain at least one operation
    if (!hasAdd && !hasRemove && !hasClone) {
        throw new Error(
            'Delta update must contain at least one of addTracks, removeTracks, or cloneTracks (§5.2)',
        );
    }

    // Validate removeTracks entries (§5.1.4)
    let removeTracks: RemoveTrackRef[] | undefined;
    if (hasRemove) {
        removeTracks = (obj['removeTracks'] as unknown[]).map(
            (entry, i) => validateRemoveTrackRef(entry, i),
        );
    }

    // Validate cloneTracks entries (§5.1.5)
    let cloneTracks: CloneTrack[] | undefined;
    if (hasClone) {
        cloneTracks = (obj['cloneTracks'] as unknown[]).map(
            (entry, i) => validateCloneTrackEntry(entry, i),
        );
    }

    // Parse addTracks entries (regular track objects)
    let addTracks: CatalogTrack[] | undefined;
    if (hasAdd) {
        addTracks = (obj['addTracks'] as unknown[]).map(
            (entry, i) => ({ packaging: 'loc', isLive: true, ...parseTrackFromRaw(entry, `addTracks[${i}]`) }),
        );
    }

    const delta: CatalogDelta = {
        deltaUpdate: true,
        ...(typeof obj['generatedAt'] === 'number' ? { generatedAt: obj['generatedAt'] } : {}),
        ...(addTracks ? { addTracks } : {}),
        ...(removeTracks ? { removeTracks } : {}),
        ...(cloneTracks ? { cloneTracks } : {}),
    };

    // §5.1.6/§5.1.28…: a JSON overflow exponent parses to Infinity, which
    // `typeof === 'number'` accepts. Reject the delta before returning it —
    // callers use the parsed delta directly, they do not always apply it.
    assertFiniteCatalogDelta(delta);

    return delta;
}

/**
 * Apply a delta update to an existing catalog state.
 *
 * Operations are applied sequentially in document order (§5.2):
 * 1. addTracks — add new tracks
 * 2. removeTracks — remove existing tracks
 * 3. cloneTracks — clone from existing tracks with overrides
 *
 * @param state Current catalog state
 * @param delta Parsed delta update
 * @param catalogNamespace Namespace of the catalog track for inheritance
 * @returns New catalog state with delta applied
 * @throws {Error} If the delta violates spec requirements
 * @see draft-ietf-moq-msf-00 §5.2
 */
export function applyCatalogUpdate(
    state: CatalogState,
    delta: CatalogDelta,
    catalogNamespace?: CatalogNamespaceContext,
): CatalogState {
    // Work on a mutable copy of tracks
    let tracks = [...state.tracks];

    // §5.2: Operations applied sequentially in document order

    // 1. Add tracks
    if (delta.addTracks) {
        for (const track of delta.addTracks) {
            const resolved = applyNamespaceInheritance(track, catalogNamespace);
            // §5.1.11 + §5.2: namespace+name must be unique / immutable
            const key = trackKey(resolved);
            if (tracks.some(t => trackKey(t) === key)) {
                throw new Error(
                    `Cannot add track "${resolved.name}" in namespace "${resolved.namespace ?? ''}": ` +
                    `track already exists (§5.1.11, §5.2)`,
                );
            }
            tracks.push(resolved);
        }
    }

    // 2. Remove tracks
    if (delta.removeTracks) {
        for (const ref of delta.removeTracks) {
            const ns = ref.namespace ?? (typeof catalogNamespace === 'string' ? catalogNamespace : '');
            const key = referenceIdentityKey(ref, catalogNamespace);
            // §5.2: "Remove a track that has been previously declared"
            if (!tracks.some(t => trackKey(t) === key)) {
                throw new Error(
                    `Cannot remove track "${ref.name}" in namespace "${ns}": ` +
                    `track not found in current catalog state (§5.2)`,
                );
            }
            tracks = tracks.filter(t => trackKey(t) !== key);
        }
    }

    // 3. Clone tracks
    if (delta.cloneTracks) {
        const checkRefs: CatalogTrack[] = [];
        for (const clone of delta.cloneTracks) {
            const parentName = clone.parentName!;
            // §5.1.36 identifies the parent by NAME ONLY, and §5.1.11 makes a
            // name unique only per namespace. This dialect has no
            // parentNamespace field, and msf-01 §5.2.34's default cannot be
            // imported as normative text here, so a name that matches parents
            // in two namespaces is genuinely ambiguous. Fail rather than take
            // the first: picking by document order would silently clone from a
            // namespace the publisher never named.
            const parents = tracks.filter(t => t.name === parentName);
            if (parents.length === 0) {
                throw new Error(
                    `Cannot clone track "${clone.name}": parent track "${parentName}" not found (§5.1.5)`,
                );
            }
            if (parents.length > 1) {
                throw new Error(
                    `Cannot clone track "${clone.name}": parent name "${parentName}" is ambiguous — ` +
                    `it exists in namespaces ` +
                    `${parents.map(p => `"${p.namespace ?? '(inherited)'}"`).join(', ')}. ` +
                    `§5.1.36 identifies a parent by name alone and §5.1.11 makes names unique only ` +
                    `per namespace, so this delta does not say which track to clone (§5.1.5).`,
                );
            }
            const parent = parents[0]!;

            // §5.2: Cloned track inherits all attributes except name;
            // redefined attributes overwrite inherited values
            const cloned = cloneTrack(parent, clone, catalogNamespace);

            // Check uniqueness
            const key = trackKey(cloned);
            if (tracks.some(t => trackKey(t) === key)) {
                throw new Error(
                    `Cannot clone track "${cloned.name}" in namespace "${cloned.namespace ?? ''}": ` +
                    `track already exists (§5.1.11, §5.2)`,
                );
            }

            tracks.push(cloned);
            if (clone.initRef !== undefined || clone.contentProtectionRefIDs !== undefined) checkRefs.push(cloned);
        }
        if (checkRefs.length) validateReferences({ ...state, tracks: checkRefs, publishTracks: [] });
    }

    const generatedAt = delta.generatedAt ?? state.generatedAt;

    const next: CatalogState = {
        version: state.version,
        tracks,
        // §5.1.6: generatedAt from delta replaces base if present
        ...(generatedAt !== undefined ? { generatedAt } : {}),
        ...(state.isComplete !== undefined ? { isComplete: state.isComplete } : {}),
        // MSF-01/CMSF-01 root fields carry forward unchanged: the MSF-00 delta
        // dialect mutates only the track list, so dropping them here would strand
        // every initRef / contentProtectionRefID against a now-missing root list.
        ...(state.initDataList !== undefined ? { initDataList: state.initDataList } : {}),
        ...(state.contentProtections !== undefined ? { contentProtections: state.contentProtections } : {}),
        ...(state.publishTracks !== undefined ? { publishTracks: state.publishTracks } : {}),
    };
    // A delta can introduce tracks / generatedAt with a non-finite number — reject
    // the applied state on the same contract as a freshly-parsed catalog.
    assertFiniteCatalogNumbers(next);
    // LOCMAF §5: locmafVersion presence rule on the applied tracks (an added
    // locmaf track may omit it; a clone may change packaging but inherit it).
    for (const t of next.tracks) validateLocmafVersion(t);
    return next;
}

// ─── Internal helpers ────────────────────────────────────────────────

function trackKey(track: Parameters<typeof trackIdentityKey>[0]): string {
    return trackIdentityKey(track);
}

function applyNamespaceInheritance(
    track: CatalogTrack,
    catalogNamespace?: CatalogNamespaceContext,
): CatalogTrack {
    if (track.namespace !== undefined) {
        // Declared text: resolve it so the identity is field-aware even when
        // the track arrived without a resolution of its own.
        if (track.resolvedNamespace !== undefined) return track;
        const resolvedNamespace = resolveTrackNamespace(track.namespace, catalogNamespace);
        return resolvedNamespace === undefined ? track : { ...track, resolvedNamespace };
    }
    if (catalogNamespace === undefined) return track;
    const resolvedNamespace = resolveTrackNamespace(undefined, catalogNamespace);
    const namespace = typeof catalogNamespace === 'string'
        ? catalogNamespace
        : resolvedNamespace !== undefined ? namespaceDisplay(resolvedNamespace.fields) : undefined;
    return {
        ...track,
        ...(namespace !== undefined ? { namespace } : {}),
        ...(resolvedNamespace !== undefined ? { resolvedNamespace } : {}),
    };
}

/**
 * Validate a removeTracks entry per §5.1.4:
 * MUST have name, MAY have namespace, MUST NOT have other fields.
 */
function validateRemoveTrackRef(raw: unknown, index: number): RemoveTrackRef {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error(`removeTracks[${index}] must be a JSON object`);
    }

    const obj = raw as Record<string, unknown>;

    if (typeof obj['name'] !== 'string') {
        throw new Error(`removeTracks[${index}]: name is required (§5.1.4)`);
    }

    // §5.1.4: MUST NOT hold any other fields besides name and namespace
    for (const key of Object.keys(obj)) {
        if (!REMOVE_TRACK_ALLOWED_FIELDS.has(key)) {
            throw new Error(
                `removeTracks[${index}]: field "${key}" is not allowed; ` +
                `only name and namespace are permitted (§5.1.4)`,
            );
        }
    }

    return {
        name: obj['name'],
        ...(typeof obj['namespace'] === 'string' ? { namespace: obj['namespace'] } : {}),
    };
}

/**
 * Validate a cloneTracks entry per §5.1.5: MUST include parentName.
 */
function validateCloneTrackEntry(raw: unknown, index: number): CloneTrack {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error(`cloneTracks[${index}] must be a JSON object`);
    }

    const obj = raw as Record<string, unknown>;

    if (typeof obj['parentName'] !== 'string') {
        throw new Error(
            `cloneTracks[${index}]: parentName is required (§5.1.5)`,
        );
    }

    if (typeof obj['name'] !== 'string') {
        throw new Error(`cloneTracks[${index}]: name is required`);
    }

    const fields = extractRecognizedOptionalFields(obj, obj['name']);
    const metadata = fields.packagingMetadata;
    return {
        name: obj['name'],
        parentName: obj['parentName'],
        ...(typeof obj['namespace'] === 'string' ? { namespace: obj['namespace'] } : {}),
        ...(typeof obj['packaging'] === 'string' ? { packaging: obj['packaging'] as CatalogTrack['packaging'] } : {}),
        ...(typeof obj['isLive'] === 'boolean' ? { isLive: obj['isLive'] } : {}),
        ...fields,
        // MSF-00 §5.1 ignores MSF-02 streamMapping. An explicit empty replacement still overrides the parent (§5.2).
        ...(obj['packaging'] === undefined && metadata
            ? { packagingMetadata: Object.hasOwn(metadata, 'version') ? { version: metadata['version']! } : {} }
            : {}),
    };
}

/** MSF-00 §5.2: only adds get defaults. Clones inherit omitted fields. */
function parseTrackFromRaw(raw: unknown, label: string): CloneTrack {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error(`${label} must be a JSON object`);
    }

    const obj = raw as Record<string, unknown>;

    if (typeof obj['name'] !== 'string') {
        throw new Error(`${label}: name is required`);
    }

    return {
        name: obj['name'],
        ...(typeof obj['packaging'] === 'string' ? { packaging: obj['packaging'] as CatalogTrack['packaging'] } : {}),
        ...(typeof obj['isLive'] === 'boolean' ? { isLive: obj['isLive'] } : {}),
        ...(typeof obj['namespace'] === 'string' ? { namespace: obj['namespace'] } : {}),
        ...(typeof obj['role'] === 'string' ? { role: obj['role'] } : {}),
        ...(typeof obj['renderGroup'] === 'number' ? { renderGroup: obj['renderGroup'] } : {}),
        ...(typeof obj['altGroup'] === 'number' ? { altGroup: obj['altGroup'] } : {}),
        ...(typeof obj['codec'] === 'string' ? { codec: obj['codec'] } : {}),
        ...(typeof obj['mimeType'] === 'string' ? { mimeType: obj['mimeType'] } : {}),
        ...(typeof obj['framerate'] === 'number' ? { framerate: obj['framerate'] } : {}),
        ...(typeof obj['timescale'] === 'number' ? { timescale: obj['timescale'] } : {}),
        ...(typeof obj['bitrate'] === 'number' ? { bitrate: obj['bitrate'] } : {}),
        ...(typeof obj['width'] === 'number' ? { width: obj['width'] } : {}),
        ...(typeof obj['height'] === 'number' ? { height: obj['height'] } : {}),
        ...(typeof obj['samplerate'] === 'number' ? { samplerate: obj['samplerate'] } : {}),
        ...(typeof obj['channelConfig'] === 'string' ? { channelConfig: obj['channelConfig'] } : {}),
        ...(typeof obj['displayWidth'] === 'number' ? { displayWidth: obj['displayWidth'] } : {}),
        ...(typeof obj['displayHeight'] === 'number' ? { displayHeight: obj['displayHeight'] } : {}),
        ...(typeof obj['lang'] === 'string' ? { lang: obj['lang'] } : {}),
        ...(typeof obj['label'] === 'string' ? { label: obj['label'] } : {}),
        ...(typeof obj['initData'] === 'string' ? { initData: obj['initData'] } : {}),
        ...(Array.isArray(obj['depends']) ? { depends: obj['depends'] as string[] } : {}),
        ...(typeof obj['temporalId'] === 'number' ? { temporalId: obj['temporalId'] } : {}),
        ...(typeof obj['spatialId'] === 'number' ? { spatialId: obj['spatialId'] } : {}),
        ...(typeof obj['targetLatency'] === 'number' ? { targetLatency: obj['targetLatency'] } : {}),
        ...(typeof obj['trackDuration'] === 'number' ? { trackDuration: obj['trackDuration'] } : {}),
        ...(typeof obj['eventType'] === 'string' ? { eventType: obj['eventType'] } : {}),
        ...(typeof obj['locmafVersion'] === 'string' ? { locmafVersion: obj['locmafVersion'] } : {}),
        // draft-einarsson-moq-locmaf-02 §5: a locmaf track's version key.
        ...(obj['packaging'] === 'locmaf' && 'packagingMetadata' in obj
            ? { packagingMetadata: parsePackagingMetadata(obj['packagingMetadata'], 'locmaf') } : {}),
        ...(typeof obj['parentName'] === 'string' ? { parentName: obj['parentName'] } : {}),
    };
}

/**
 * Clone a parent track, applying overrides from the clone descriptor.
 * §5.2: Cloned track inherits all attributes of the parent except name.
 * Attributes redefined in the clone overwrite inherited values.
 */
function cloneTrack(
    parent: CatalogTrack,
    overrides: CloneTrack,
    catalogNamespace?: CatalogNamespaceContext,
): CatalogTrack {
    // Start with all parent attributes
    const cloned: CatalogTrack = { ...parent };

    // Apply overrides (only fields that are explicitly set in the clone descriptor)
    const result: Record<string, unknown> = { ...cloned };

    // Name is always from the clone (§5.2: "except the Track Name which MUST be new")
    result['name'] = overrides.name;

    // Remove parentName from final track (it's a clone instruction, not a track field)
    delete result['parentName'];

    // Apply explicit overrides
    if (overrides.namespace !== undefined) result['namespace'] = overrides.namespace;
    // A declared namespace is a NEW identity, so the parent's resolution is
    // stale the moment it is overridden. Dropping it here lets the single
    // resolution below own the field; carrying it forward would leave the
    // clone addressing the parent's namespace under its own text.
    if (overrides.namespace !== undefined) delete result['resolvedNamespace'];
    if (overrides.packaging !== undefined) result['packaging'] = overrides.packaging;
    if (overrides.isLive !== undefined) result['isLive'] = overrides.isLive;
    if (overrides.role !== undefined) result['role'] = overrides.role;
    if (overrides.renderGroup !== undefined) result['renderGroup'] = overrides.renderGroup;
    if (overrides.altGroup !== undefined) result['altGroup'] = overrides.altGroup;
    if (overrides.codec !== undefined) result['codec'] = overrides.codec;
    if (overrides.mimeType !== undefined) result['mimeType'] = overrides.mimeType;
    if (overrides.framerate !== undefined) result['framerate'] = overrides.framerate;
    if (overrides.timescale !== undefined) result['timescale'] = overrides.timescale;
    if (overrides.bitrate !== undefined) result['bitrate'] = overrides.bitrate;
    if (overrides.width !== undefined) result['width'] = overrides.width;
    if (overrides.height !== undefined) result['height'] = overrides.height;
    if (overrides.samplerate !== undefined) result['samplerate'] = overrides.samplerate;
    if (overrides.channelConfig !== undefined) result['channelConfig'] = overrides.channelConfig;
    if (overrides.displayWidth !== undefined) result['displayWidth'] = overrides.displayWidth;
    if (overrides.displayHeight !== undefined) result['displayHeight'] = overrides.displayHeight;
    if (overrides.lang !== undefined) result['lang'] = overrides.lang;
    if (overrides.label !== undefined) result['label'] = overrides.label;
    if (overrides.initData !== undefined) result['initData'] = overrides.initData;
    if (overrides.depends !== undefined) result['depends'] = overrides.depends;
    if (overrides.temporalId !== undefined) result['temporalId'] = overrides.temporalId;
    if (overrides.spatialId !== undefined) result['spatialId'] = overrides.spatialId;
    if (overrides.targetLatency !== undefined) result['targetLatency'] = overrides.targetLatency;
    if (overrides.trackDuration !== undefined) result['trackDuration'] = overrides.trackDuration;
    if (overrides.eventType !== undefined) result['eventType'] = overrides.eventType;
    if (overrides.locmafVersion !== undefined) result['locmafVersion'] = overrides.locmafVersion;
    // MSF-00 §5.2 and CMSF-00 §3.5.2: restated attributes replace the entire inherited value.
    if (overrides.initTrack !== undefined) result['initTrack'] = overrides.initTrack;
    if (overrides.buffers !== undefined) result['buffers'] = overrides.buffers;
    if (overrides.maxGrpSapStartingType !== undefined) result['maxGrpSapStartingType'] = overrides.maxGrpSapStartingType;
    if (overrides.maxObjSapStartingType !== undefined) result['maxObjSapStartingType'] = overrides.maxObjSapStartingType;
    if (overrides.initRef !== undefined) result['initRef'] = overrides.initRef;
    if (overrides.template !== undefined) result['template'] = overrides.template;
    if (overrides.contentProtectionRefIDs !== undefined) result['contentProtectionRefIDs'] = overrides.contentProtectionRefIDs;

    // LOCMAF-02 §5: only the version key applies, including an invalid first value.
    const metadata = overrides.packagingMetadata ?? parent.packagingMetadata;
    if (result['packaging'] === 'locmaf' && metadata && Object.hasOwn(metadata, 'version')) {
        result['packagingMetadata'] = { version: metadata['version'] };
    } else {
        delete result['packagingMetadata'];
    }

    // Resolve the clone's own namespace. With an override this is the declared
    // text; with none the parent's inherited identity carries over, and only a
    // parent that had none at all falls back to the catalog context. The
    // display text is derived from the same resolution so the two can never
    // disagree — assigning the context directly would put a tuple in a field
    // the format declares as a string.
    if (result['namespace'] === undefined && result['resolvedNamespace'] === undefined
        && catalogNamespace !== undefined) {
        const inherited = resolveTrackNamespace(undefined, catalogNamespace);
        if (inherited !== undefined) {
            result['namespace'] = typeof catalogNamespace === 'string'
                ? catalogNamespace
                : namespaceDisplay(inherited.fields);
            result['resolvedNamespace'] = inherited;
        }
    } else if (result['resolvedNamespace'] === undefined && typeof result['namespace'] === 'string') {
        const declared = resolveTrackNamespace(result['namespace'], catalogNamespace);
        if (declared !== undefined) result['resolvedNamespace'] = declared;
    }

    return result as unknown as CatalogTrack;
}
