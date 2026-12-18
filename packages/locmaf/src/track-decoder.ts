/**
 * Stateful per-track LOCMAF decoder for playback: feed MOQT Objects in order,
 * get canonical CMAF chunks (for MSE) or verbatim rawBoxes back.
 *
 * Keeps one in-group reference per recent MOQT group: each group rides its own
 * subgroup stream, so the tail of one group routinely interleaves with the head
 * of the next, and a single shared reference would reject both. A group seen for
 * the first time starts a fresh reference, so its first moof-carrying Object must
 * be a full header (section 7.1). Rejections are returned, not thrown, and discard
 * that group's reference until its next full header (section 3). Free of browser
 * APIs.
 *
 * @see draft-einarsson-moq-locmaf-01 sections 3, 6, 15, 16
 * @module
 */

import type { LocmafVersion } from './fields.js';
import { deserializeLocmafObject } from './deserializer.js';
import { isSyncSampleFlags, type LocmafEffectiveSamples } from './effective.js';
import { LocmafFormatError } from './errors.js';
import { LocmafGroupState } from './group-state.js';
import type { GenBox } from './model.js';
import { LocmafReconstructor, type LocmafReconstructorOptions } from './reconstruct.js';
import { parseLocmafTrackContext, type LocmafTrackContext } from './track-context.js';

/** Outcome of {@link LocmafTrackDecoder.push}. */
export type LocmafDecodeResult =
    | {
          readonly kind: 'chunk';
          /** Canonical CMAF chunk: genBoxes, moof, mdat. */
          readonly bytes: Uint8Array;
          /** The first sample's effective flags have sample_is_non_sync_sample clear. */
          readonly startsWithSync: boolean;
          readonly baseMediaDecodeTime: bigint;
          /** mdhd.timescale of the track. */
          readonly timescale: number;
          readonly sampleCount: number;
          /** Effective per-sample values, for frame-based consumers (section 16). */
          readonly effective: LocmafEffectiveSamples;
          /** The mdat payload alone (coded samples back to back), for slicing into frames (section 16). */
          readonly mdat: Uint8Array;
          /** The chunk's generic boxes verbatim, e.g. the emsg boxes of an event-only track (section 14). */
          readonly genBoxes: readonly GenBox[];
      }
    | {
          /** A rawBoxes Object: complete ISO boxes, verbatim (possibly a CMAF Header). */
          readonly kind: 'raw';
          readonly bytes: Uint8Array;
      }
    | {
          readonly kind: 'rejected';
          readonly error: LocmafFormatError;
      };

/** Groups whose in-group references are kept at once; older ones are dropped first. */
export const MAX_TRACKED_GROUPS = 8;

export class LocmafTrackDecoder {
    /** Constants from the CMAF Header. */
    readonly context: LocmafTrackContext;
    private readonly version: LocmafVersion | undefined;
    private readonly reconstructor: LocmafReconstructor;
    /** In-group reference per MOQT group, in first-seen order. */
    private readonly states = new Map<bigint, LocmafGroupState>();

    /**
     * @param init the track's CMAF Header (ftyp + moov with exactly one trak).
     * @param options the packaging version to reconstruct; defaults to the latest.
     * @throws {LocmafFormatError} when the CMAF Header cannot seed reconstruction.
     */
    constructor(init: Uint8Array, options: LocmafReconstructorOptions = {}) {
        this.context = parseLocmafTrackContext(init);
        this.version = options.version;
        this.reconstructor = new LocmafReconstructor(options);
    }

    /**
     * Last successfully reconstructed chunk/rawBoxes Object in a retained group.
     * Rejection clears its reference but preserves this input frontier. An
     * explicit reset or normal group-state eviction removes the frontier too.
     */
    getLastObjectId(groupId: bigint): bigint | undefined {
        const id = this.states.get(groupId)?.lastObjectId;
        return id === -1n ? undefined : id;
    }

    /** Decode one MOQT Object payload. Objects of a group must arrive in Object ID order. */
    push(groupId: bigint, objectId: bigint, payload: Uint8Array): LocmafDecodeResult {
        let state = this.states.get(groupId);
        if (!state) {
            state = new LocmafGroupState();
            this.states.set(groupId, state);
            if (this.states.size > MAX_TRACKED_GROUPS) {
                const oldest = this.states.keys().next().value;
                if (oldest !== undefined) this.states.delete(oldest);
            }
        }
        try {
            const object = deserializeLocmafObject(payload, undefined, this.version);
            const out = this.reconstructor.reconstruct(object, state, this.context, objectId);
            if (out.kind === 'raw' || object.kind !== 'moof') return { kind: 'raw', bytes: out.bytes };
            const effective = out.effective;
            const first = effective.flags[0];
            return {
                kind: 'chunk',
                bytes: out.bytes,
                startsWithSync: first !== undefined && isSyncSampleFlags(first),
                baseMediaDecodeTime: effective.baseMediaDecodeTime,
                timescale: this.context.timescale,
                sampleCount: effective.durations.length,
                effective,
                mdat: object.mdat,
                genBoxes: object.genBoxes,
            };
        } catch (e) {
            if (e instanceof LocmafFormatError) {
                state.clear();
                return { kind: 'rejected', error: e };
            }
            throw e;
        }
    }

    /** Forget one group's reference after a subgroup stream reset (section 3). */
    resetGroup(groupId: bigint): void {
        this.states.delete(groupId);
    }

    /** Forget every group's reference (e.g. after a subscription restart). */
    reset(): void {
        this.states.clear();
    }
}
