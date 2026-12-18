/** Draft-specific constraints shared by independent and delta catalogs. */
import { assertUtf8EncodableIdentityText, fieldsFromCatalogText } from './track-identity.js';

/** MSF-02 §11.2.1: catalog bytes are UTF-8 without a BOM. */
export function validateMsf02Encoding(json: string | Uint8Array): void {
    if (typeof json === 'string') {
        if (json.startsWith('\uFEFF')) throw new Error('MSF-02 catalog must not start with a BOM (§11.2.1)');
    } else {
        if (json[0] === 239 && json[1] === 187 && json[2] === 191) {
            throw new Error('MSF-02 catalog must not start with a BOM (§11.2.1)');
        }
        new TextDecoder('utf-8', { fatal: true }).decode(json);
    }
}

/** MSF-02 §5.2.2–3 and §11.2: validate declared naming fields before projection. */
export function validateMsf02Fields(obj: Record<string, unknown>, partial = false): void {
    for (const key of ['name', 'namespace', 'parentName', 'parentNamespace']) {
        if (!(key in obj)) continue;
        const value = obj[key];
        if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
            throw new Error(`MSF-02 ${key} must be a non-empty string without NUL (§11.2.1)`);
        }
        assertUtf8EncodableIdentityText(value, key);
        if (key === 'namespace' || key === 'parentNamespace') {
            const fields = fieldsFromCatalogText(value);
            if (fields.length > 32 || fields.some(field => field === '')) {
                throw new Error(`MSF-02 ${key} must contain 1–32 non-empty fields (§5.2.2)`);
            }
        }
    }
    for (const key of ['accessibleWindowTime', 'keyframeSpacing']) {
        if (!(key in obj)) continue;
        const value = obj[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0
            || (key === 'keyframeSpacing' && (!Number.isInteger(value) || value === 0))) {
            throw new Error(`Invalid MSF-02 ${key} (§5.2.45–46)`);
        }
    }
    if ('depends' in obj) {
        if (!Array.isArray(obj['depends'])) throw new Error('MSF-02 depends must be an array (§5.2.15)');
        for (const dep of obj['depends']) {
            if (typeof dep === 'string') {
                assertUtf8EncodableIdentityText(dep, 'Dependency');
                if (dep.includes('\0')) throw new Error('MSF-02 dependency contains NUL (§11.2.1)');
            } else if (typeof dep !== 'number' || !Number.isFinite(dep)) {
                throw new Error('MSF-02 dependency must be a string or finite number (§5.2.15)');
            }
        }
    }
    if (partial) {
        for (const [key, type] of Object.entries({ packaging: 'string', isLive: 'boolean', codec: 'string',
            bitrate: 'number', samplerate: 'number', channelConfig: 'string', framerate: 'number', lang: 'string' })) {
            if (key in obj && typeof obj[key] !== type) throw new Error(`Invalid MSF-02 ${key} (§5.2.4.1)`);
        }
        return;
    }
    const required: string[] = [];
    const role = obj['role'];
    if (role === 'audio' || role === 'video') required.push('codec', 'bitrate');
    if (role === 'audio' || (obj['packaging'] === 'loc' && role === 'audiodescription')) {
        required.push('codec', 'samplerate', 'channelConfig');
    }
    if (obj['packaging'] === 'loc') {
        if (role === 'video' || role === 'signlanguage') required.push('codec', 'framerate');
        if (role === 'audiodescription') required.push('lang');
    }
    for (const key of required) {
        const type = ['bitrate', 'samplerate', 'framerate'].includes(key) ? 'number' : 'string';
        if (typeof obj[key] !== type) throw new Error(`MSF-02 ${key} is required for ${String(role)} (§5.2.4.1)`);
    }
}

/**
 * Keys each packaging defines for packagingMetadata: LOC's streamMapping
 * (MSF-02 §5.2.5), and LOCMAF's version (draft-einarsson-moq-locmaf-02 §5).
 */
const PACKAGING_METADATA_KEYS: Readonly<Record<string, readonly string[]>> = {
    loc: ['streamMapping'],
    locmaf: ['version'],
};

/**
 * MSF-02 §5.2.5: known keys only, first occurrence wins. With `packaging`
 * undefined (a delta clone or update that inherits it) the keys of every known
 * packaging are kept and no default is applied; the merged track is filtered
 * by its own packaging when it is resolved.
 */
export function parsePackagingMetadata(raw: unknown, packaging: unknown): Readonly<Record<string, string>> {
    const result: Record<string, string> = {};
    const keys = packaging === undefined ? Object.values(PACKAGING_METADATA_KEYS).flat()
        : typeof packaging === 'string' && Object.hasOwn(PACKAGING_METADATA_KEYS, packaging) ? PACKAGING_METADATA_KEYS[packaging] : undefined;
    if (keys === undefined) return result;
    if (typeof raw === 'string') {
        for (const pair of raw.split(';')) {
            const equals = pair.indexOf('=');
            if (equals < 1) continue;
            const key = pair.slice(0, equals), value = pair.slice(equals + 1);
            if (!keys.includes(key) || key in result) continue;
            if (value && !/[\s=;]/.test(value)) result[key] = value;
            // MSF-02 §5.2.5 and LOCMAF-02 §5: an invalid first version still reserves the key.
            else if (key === 'version') result[key] = '';
        }
    }
    if (packaging === 'loc') result['streamMapping'] ??= 'group';
    return result;
}

// MSF-02 §§5.1.6, 5.3 inherit the whole attribute across deltas, even when
// §5.2.5 hides its keys. Shallow track copies share the projection until
// an override replaces it. Remember absence too, so LOC defaults stay implicit.
type PackagingMetadata = Readonly<Record<string, string>>;
const metadataSources = new WeakMap<PackagingMetadata, string | undefined>();

export function parsePackagingMetadataWithSource(raw: unknown, packaging: unknown): PackagingMetadata {
    const metadata = parsePackagingMetadata(raw, packaging);
    metadataSources.set(metadata, typeof raw === 'string' ? raw : undefined);
    return metadata;
}

export function packagingMetadataSource(metadata: PackagingMetadata | undefined): string | undefined {
    if (metadata === undefined) return undefined;
    if (metadataSources.has(metadata)) return metadataSources.get(metadata);
    // Caller-built records and structured clones retain only visible keys.
    return Object.entries(metadata).map(([key, value]) => `${key}=${value}`).join(';');
}
