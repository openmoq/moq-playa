/**
 * In-group reference state, one instance per MOQT group per track, shared in
 * shape by the encoder and the reconstructor so both keep identical references.
 *
 * @see draft-einarsson-moq-locmaf-01 sections 3, 7.1, 9.3, 12.1 (the reference
 *   is the previous chunk's represented fields, not its expanded values)
 * @module
 */

import type { LocmafEffectiveSamples } from './effective.js';
import type { LocmafHeader } from './model.js';
import type { LocmafReadBudget } from './read-budget.js';

export class LocmafGroupState {
    private ref: LocmafHeader | null = null;
    private effective: LocmafEffectiveSamples | null = null;
    private bmdt = 0n;
    private step = 0;
    private objectId = -1n;

    /** Whether a full header (or delta built on one) anchors this group. */
    get hasReference(): boolean {
        return this.ref !== null;
    }

    /** A copy of the previous chunk's represented fields, in full (absolute) form. */
    get reference(): LocmafHeader | null {
        return this.copyReference();
    }

    /** Mutable private snapshot; list/byte values remain borrowed. */
    copyReference(budget?: LocmafReadBudget): LocmafHeader | null {
        return this.ref === null ? null : this.ref.copy(true, budget);
    }

    /** Effective values of the previous chunk. */
    get lastEffective(): LocmafEffectiveSamples | null {
        return this.effective;
    }

    /** BMDT of the previous chunk. */
    get baseMediaDecodeTime(): bigint {
        return this.bmdt;
    }

    /** The mfhd sequence-number step after the previous chunk; 0 after a full header (section 12.3). */
    get sequenceStep(): number {
        return this.step;
    }

    /** MOQT Object ID of the previous Object, or -1 before the first. */
    get lastObjectId(): bigint {
        return this.objectId;
    }

    /** Logical Header/effective-vector slots, not byte backing or exact heap size. */
    get retainedEntryCount(): number {
        let count = this.ref?.retainedEntryCount ?? 0;
        const effective = this.effective;
        if (effective) {
            count += effective.durations.length + effective.sizes.length
                + effective.flags.length + effective.compositionTimeOffsets.length;
            const cenc = effective.cenc;
            if (cenc) count += (cenc.subsampleCounts?.length ?? 0)
                + (cenc.clearBytes?.length ?? 0) + (cenc.protectedBytes?.length ?? 0);
        }
        return count;
    }

    /** Independent Header map/frontier; immutable list and effective values stay shared. */
    fork(budget?: LocmafReadBudget): LocmafGroupState {
        budget?.claimEntries(1);
        const out = new LocmafGroupState();
        out.ref = this.ref === null ? null : this.ref.copy(true, budget);
        out.effective = this.effective;
        out.bmdt = this.bmdt;
        out.step = this.step;
        out.objectId = this.objectId;
        return out;
    }

    /** Discard the reference: the next moof-carrying Object must carry a full header. */
    clear(): void {
        this.ref = null;
        this.effective = null;
        this.bmdt = 0n;
        this.step = 0;
    }

    /**
     * Record the represented fields and effective values of the chunk just
     * processed, with its sequence-number step (0 for a full chunk).
     */
    anchor(represented: LocmafHeader, effective: LocmafEffectiveSamples, objectId: bigint, budget?: LocmafReadBudget, sequenceStep = 0): void {
        this.ref = represented.copy(true, budget);
        this.effective = effective;
        this.bmdt = effective.baseMediaDecodeTime;
        this.step = sequenceStep;
        this.objectId = objectId;
    }

    /** Record an Object that carried no reference (rawBoxes). */
    noteObject(objectId: bigint): void {
        this.objectId = objectId;
    }
}
