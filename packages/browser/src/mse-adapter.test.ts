/**
 * Integration tests for MseMediaSource's timeline-owned append path.
 *
 * The node environment has no MSE / HTMLVideoElement. These tests use
 * hand-rolled mocks that model the shape the adapter actually consumes:
 * SourceBuffer events, updateend sequencing, appendBuffer throw
 * behavior, and video-element error events.
 *
 * Scope — these guard behaviors visible at the boundary:
 *   - Is `appendBuffer` called (or dropped) for a given payload?
 *   - Is the timeline correctly updated on `updateend`?
 *   - Does the diagnostic warn-once fire per mediaType+kind?
 *   - Do failure paths correctly clear pending ranges?
 *
 * Unit-level correctness of the ISOBMFF parsing and the interval
 * arithmetic is covered in mp4-box.test.ts and timeline-index.test.ts.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { format } from 'node:util';
import { MseMediaSource } from './mse-adapter.js';
import { MoqtPlayer } from '../../player/src/player.js';
import { composeSelection } from '../../player/src/selection-composition.js';
import { QualityController } from '../../player/src/quality-controller.js';
import { varint } from '@openmoq/transport';
import { MoqtConnection } from '@openmoq/webtransport';
import { createLoopback, flush as flushWire } from '../../webtransport/src/testkit/loopback.js';
import { CmafAssembler } from './cmaf-assembler.js';
import type { DrmConfig, MseStartupReport, MseMediaSourceOptions } from './mse-adapter.js';

// ─── Shared byte-building helpers (subset from mp4-box.test.ts) ──

function cat(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.byteLength; }
    return out;
}
function u32(n: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, n);
    return out;
}
function fourcc(type: string): Uint8Array {
    return new TextEncoder().encode(type);
}
function box(type: string, body: Uint8Array): Uint8Array {
    return cat(u32(8 + body.byteLength), fourcc(type), body);
}
function fullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
    const vf = new Uint8Array(4);
    vf[0] = version & 0xff;
    vf[1] = (flags >> 16) & 0xff;
    vf[2] = (flags >> 8) & 0xff;
    vf[3] = flags & 0xff;
    return box(type, cat(vf, body));
}
function tfdt(bmd: number): Uint8Array {
    return fullBox('tfdt', 0, 0, u32(bmd));
}
function tfhd(trackId: number, dur?: number): Uint8Array {
    const flags = dur !== undefined ? 0x8 : 0;
    const body = dur !== undefined ? cat(u32(trackId), u32(dur)) : u32(trackId);
    return fullBox('tfhd', 0, flags, body);
}
function trun(sampleCount: number): Uint8Array {
    return fullBox('trun', 0, 0, u32(sampleCount));
}
function makeSegment(opts: {
    bmd: number;
    trackId?: number;
    defaultDur?: number;
    sampleCount: number;
}): Uint8Array {
    const trackId = opts.trackId ?? 1;
    return cat(
        box('moof', cat(
            box('traf', cat(tfhd(trackId, opts.defaultDur), tfdt(opts.bmd), trun(opts.sampleCount))),
        )),
        box('mdat', new Uint8Array(16)),
    );
}
/** Minimal init segment with an mvex/trex for trex-default tests. */
function makeInit(trackId: number, defaultDur: number, handler: 'vide' | 'soun' = 'vide', timescale?: number): Uint8Array {
    // Wrap moov → mvex → trex. filterInitSegment won't run on a truly
    // minimal init (no trak/vide), so we build a slightly richer one.
    const trex = fullBox('trex', 0, 0, cat(
        u32(trackId), u32(1), u32(defaultDur), u32(0), u32(0),
    ));
    const mvex = box('mvex', trex);
    // Minimal trak with vide hdlr so filterInitSegment's selection
    // passes through.
    const hdlr = fullBox('hdlr', 0, 0, cat(
        u32(0),                  // pre_defined
        fourcc(handler),          // handler_type
        u32(0), u32(0), u32(0),  // reserved
        new Uint8Array([0]),     // name (null terminator)
    ));
    const mdhd = timescale === undefined ? new Uint8Array()
        : fullBox('mdhd', 0, 0, cat(u32(0), u32(0), u32(timescale), u32(0), u32(0)));
    const mdia = box('mdia', cat(mdhd, hdlr));
    const tkhd = fullBox('tkhd', 0, 0, cat(
        u32(0), u32(0), u32(trackId), u32(0),
        u32(0), u32(0), new Uint8Array(56),
    ));
    const trak = box('trak', cat(tkhd, mdia));
    const moov = box('moov', cat(trak, mvex));
    const ftyp = box('ftyp', cat(fourcc('iso6'), u32(0), fourcc('iso6')));
    return cat(ftyp, moov);
}

// ─── Mocks ────────────────────────────────────────────────────────
//
// Minimal SourceBuffer / MediaSource / HTMLVideoElement that model
// the exact surface the adapter uses. Kept in this file (not shared)
// because other adapter tests don't use MSE mocks.

class MockEventTarget {
    private readonly listeners = new Map<string, Array<(e?: Event) => void>>();
    addEventListener(type: string, fn: (e?: Event) => void): void {
        const arr = this.listeners.get(type) ?? [];
        arr.push(fn);
        this.listeners.set(type, arr);
    }
    removeEventListener(type: string, fn: (e?: Event) => void): void {
        const arr = this.listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
    }
    /** Public: tests drive element events directly (e.g. a late `seeked`). */
    fire(type: string): void {
        const arr = this.listeners.get(type);
        if (!arr) return;
        for (const fn of arr.slice()) fn();
    }
    /** Dispatch a constructed Event (carries payload like addedRanges). */
    dispatch(event: Event): void {
        const arr = this.listeners.get(event.type);
        if (!arr) return;
        for (const fn of arr.slice()) fn(event);
    }
    /** Attached listener count — used to assert cleanup leaves nothing behind. */
    listenerCount(type: string): number {
        return this.listeners.get(type)?.length ?? 0;
    }
}

class MockSourceBuffer extends MockEventTarget {
    updating = false;
    mode: 'segments' | 'sequence' = 'segments';
    timestampOffset = 0;
    readonly appendedPayloads: Uint8Array[] = [];
    buffered = makeTimeRanges([]);
    /** Throw on the NEXT appendBuffer call. */
    throwNextAppend?: Error | undefined;
    /** Throw on the NEXT remove() call. */
    throwNextRemove?: Error | undefined;
    /** When false, appends stay `updating` until the test fires updateend. */
    autoComplete = true;
    /** Fire an `error` before the next appendBuffer's `updateend` (MSE §5.5.3). */
    errorNextAppend = false;

    appendBuffer(data: ArrayBuffer | ArrayBufferView): void {
        if (this.throwNextAppend) {
            const err = this.throwNextAppend;
            this.throwNextAppend = undefined;
            throw err;
        }
        // Record a copy of the payload. The adapter passes `data.buffer`
        // (ArrayBuffer); normalize by reading the full range.
        const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array((data as ArrayBufferView).buffer)
            : new Uint8Array(data);
        this.appendedPayloads.push(bytes);

        // Simulate async completion on a microtask turn. Per MSE §5.5.3 the
        // append-error algorithm queues `error` and THEN `updateend`, so a
        // failed append still terminates with updateend — the mock models both
        // events rather than substituting one for the other.
        this.updating = true;
        if (!this.autoComplete) return; // held in flight for the test to complete
        queueMicrotask(() => {
            this.updating = false;
            if (this.errorNextAppend) {
                this.errorNextAppend = false;
                this.fire('error');
            } else this.fire('update');
            this.fire('updateend');
        });
    }

    /** Every remove() call, recorded as [start, end]. */
    readonly removeCalls: Array<[number, number]> = [];

    remove(start: number, end: number): void {
        if (this.throwNextRemove) {
            const err = this.throwNextRemove;
            this.throwNextRemove = undefined;
            throw err;
        }
        this.removeCalls.push([start, end]);
        // Real MSE semantics: remove() sets updating, fires updateend, and the
        // removed span disappears from .buffered. Model both so eviction logic
        // doesn't loop forever against a never-shrinking buffer.
        this.updating = true;
        queueMicrotask(() => {
            const out: [number, number][] = [];
            for (let i = 0; i < this.buffered.length; i++) {
                const s = this.buffered.start(i);
                const e = this.buffered.end(i);
                if (e <= start || s >= end) { out.push([s, e]); continue; }
                if (s < start) out.push([s, start]);
                if (e > end) out.push([end, e]);
            }
            this.buffered = makeTimeRanges(out);
            this.updating = false;
            this.fire('update');
            this.fire('updateend');
        });
    }

    /** Records every changeType mime so tests can assert the codec pivot. */
    readonly changeTypeCalls: string[] = [];
    changeType(mimeType: string): void {
        this.changeTypeCalls.push(mimeType);
    }
}

class MockMediaSource extends MockEventTarget {
    readyState: 'closed' | 'open' | 'ended' = 'closed';
    /** Latest buffer per kind. A NEW instance per addSourceBuffer call, as a
     *  real MediaSource does — reusing one object would make the adapter's
     *  identity guard untestable. */
    videoBuffer = new MockSourceBuffer();
    audioBuffer = new MockSourceBuffer();
    /** Mime types passed to addSourceBuffer, for created-nothing assertions. */
    readonly addSourceBufferCalls: string[] = [];
    readonly sourceBuffers: MockSourceBuffer[] = [];
    addSourceBuffer(mimeType: string): MockSourceBuffer {
        this.addSourceBufferCalls.push(mimeType);
        const sb = new MockSourceBuffer();
        this.sourceBuffers.push(sb);
        if (mimeType.startsWith('video/')) this.videoBuffer = sb; else this.audioBuffer = sb;
        return sb;
    }
    removeSourceBuffer(sb: unknown): void {
        const index = this.sourceBuffers.indexOf(sb as MockSourceBuffer);
        if (index >= 0) this.sourceBuffers.splice(index, 1);
    }
    endOfStream(): void { this.readyState = 'ended'; }
    open(): void {
        this.readyState = 'open';
        this.fire('sourceopen');
    }
}

class MockVideoElement extends MockEventTarget {
    src = '';
    /** Present on real elements; the adapter feature-detects it for attachment. */
    srcObject: unknown = null;
    disableRemotePlayback = false;
    muted = false;
    paused = false;
    seeking = false;

    /**
     * Assigning currentTime starts an ASYNCHRONOUS seek, exactly as a real
     * element does: `seeking` latches immediately and `seeked` fires on a later
     * turn. Startup positioning depends on that lifecycle, so the mock models
     * it rather than pretending the assignment completes synchronously.
     *
     * With the lifecycle modelled, `seeking` latches true on assignment and is
     * cleared immediately before `seeked` fires. `autoFireSeeked = false` models
     * a browser that never completes the seek (the timeout path), leaving
     * `seeking` true. The lifecycle is OFF by default so suites that assign
     * currentTime and assert synchronously are unaffected.
     */
    private _currentTime = 0;
    seekCount = 0;

    /**
     * OFF by default so suites that assign currentTime and assert synchronously
     * (wedge watchdog, chase seeks) are unaffected. Startup-lifecycle tests turn
     * it ON to get the real behavior: `seeking` latches true on assignment and
     * clears immediately before `seeked` fires on a later turn.
     */
    modelSeekLifecycle = false;
    /** With the lifecycle modelled, suppress settlement (the timeout path). */
    autoFireSeeked = true;
    /** Model an element whose currentTime setter throws synchronously. */
    throwOnSeek: Error | null = null;

    get currentTime(): number { return this._currentTime; }
    set currentTime(v: number) {
        if (this.throwOnSeek) throw this.throwOnSeek;
        this._currentTime = v;
        this.seekCount++;
        if (!this.modelSeekLifecycle) return;
        this.seeking = true;                   // latches synchronously, as in a real element
        if (!this.autoFireSeeked) return;      // never settles — stays seeking
        queueMicrotask(() => {
            this.seeking = false;              // cleared BEFORE the event, per spec order
            this.fire('seeked');
        });
    }
    advancePlayback(seconds: number): void {
        this._currentTime += seconds;
    }
    readyState = 4;
    error: { code: number; message: string } | null = null;
    buffered = makeTimeRanges([]);
    /** When true, play() rejects (autoplay blocked) → playTriggered stays false. */
    rejectPlay = false;
    playCalls = 0;
    pauseCalls = 0;
    /**
     * Model a play() that resolves LATER, as real elements do. The element is
     * playing once the promise resolves, so a pause issued while it is pending
     * is the case that a generation check alone cannot cover.
     */
    deferPlay: (() => Promise<void>) | null = null;
    async play(): Promise<void> {
        this.playCalls++;
        if (this.rejectPlay) throw new Error('autoplay blocked');
        if (this.deferPlay) await this.deferPlay();
        this.paused = false;
    }
    pause(): void {
        this.pauseCalls++;
        this.paused = true;
    }
    getVideoPlaybackQuality(): { totalVideoFrames: number; droppedVideoFrames: number } {
        return { totalVideoFrames: 100, droppedVideoFrames: 2 };
    }
    load(): void { /* no-op */ }
    removeAttribute(_n: string): void { /* no-op */ }
    /** Trigger the error event, setting .error first. */
    setError(code: number, message: string): void {
        this.error = { code, message };
        this.fire('error');
    }
}

function makeTimeRanges(ranges: readonly [number, number][]): TimeRanges {
    return {
        length: ranges.length,
        start: (i: number) => ranges[i]![0],
        end: (i: number) => ranges[i]![1],
    } as unknown as TimeRanges;
}

// ─── Global stubs ────────────────────────────────────────────────

let currentMs: MockMediaSource;

beforeEach(() => {
    // Stub MediaSource constructor + URL.createObjectURL.
    currentMs = new MockMediaSource();
    vi.stubGlobal('MediaSource', class { constructor() { return currentMs; } });
    vi.stubGlobal('URL', {
        createObjectURL: () => 'blob:mock',
        revokeObjectURL: () => {},
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
});

// ─── Test harness helper ─────────────────────────────────────────

async function makeReadyAdapter(options: ConstructorParameters<typeof MseMediaSource>[1] = {}): Promise<{
    adapter: MseMediaSource;
    video: MockVideoElement;
    vsb: MockSourceBuffer;
}> {
    const video = new MockVideoElement();
    const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, options);
    adapter.debug = true; // Enable diagnostic logging for tests
    const initData = makeInit(1, 100); // trex default_sample_duration=100
    adapter.initialize({ video: { codec: 'avc1.42c01e', initData } });
    currentMs.open();
    // Wait for init-segment appendBuffer's updateend to fire.
    await Promise.resolve();
    await Promise.resolve();
    return { adapter, video, vsb: currentMs.videoBuffer };
}

/** Flush queued microtasks so updateend handlers run. */
async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

// ─── Tests ────────────────────────────────────────────────────────

describe('MseMediaSource — attachment (sourceopen) reporting', () => {
    it('attached is false until sourceopen creates the SourceBuffers, then onAttached fires once', async () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const onAttached = vi.fn();
        adapter.onAttached = onAttached;
        expect(adapter.attached).toBe(false);

        // Browsers defer the attachment while the tab is hidden: initialize()
        // must not claim attachment before sourceopen.
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        expect(adapter.attached).toBe(false);
        expect(onAttached).not.toHaveBeenCalled();
        // …and appendChunk() has nothing to append to yet (dropped, logged once).
        adapter.appendChunk('video', new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]), 'v');
        expect(currentMs.addSourceBufferCalls).toEqual([]);

        currentMs.open();
        expect(adapter.attached).toBe(true);
        expect(onAttached).toHaveBeenCalledTimes(1);
        expect(currentMs.addSourceBufferCalls).toHaveLength(1);
        await flush();
    });

    it('attached is true immediately when the MediaSource is already open at initialize()', () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const onAttached = vi.fn();
        adapter.onAttached = onAttached;
        currentMs.open();
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        expect(adapter.attached).toBe(true);
        expect(onAttached).toHaveBeenCalledTimes(1);
    });

    it('reset() clears attached; a re-initialize re-attaches', async () => {
        const { adapter } = await makeReadyAdapter();
        expect(adapter.attached).toBe(true);
        adapter.reset();
        expect(adapter.attached).toBe(false);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        expect(adapter.attached).toBe(true); // MediaSource still open → synchronous doInit
        await flush();
    });

    it('reset invalidates a sourceopen deferred by the old initialization', () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const onAttached = vi.fn();
        adapter.onAttached = onAttached;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });

        adapter.reset();
        currentMs.open();

        expect(adapter.attached).toBe(false);
        expect(onAttached).not.toHaveBeenCalled();
        expect(currentMs.addSourceBufferCalls).toEqual([]);
        expect(currentMs.listenerCount('sourceopen')).toBe(0);
    });

    it('destroy invalidates a deferred sourceopen and clears its callback', () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const onAttached = vi.fn();
        adapter.onAttached = onAttached;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });

        adapter.destroy();
        currentMs.open();

        expect(onAttached).not.toHaveBeenCalled();
        expect(adapter.onAttached).toBeNull();
        expect(currentMs.addSourceBufferCalls).toEqual([]);
        expect(currentMs.listenerCount('sourceopen')).toBe(0);
    });
});

describe('MseMediaSource — timeline-owned append integration', () => {
    it('non-overlapping segments both get appended', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;

        const seg1 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        const seg2 = makeSegment({ bmd: 500, defaultDur: 100, sampleCount: 5 });

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
    });

    it('fully-contained duplicate segment is dropped before append', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg1 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        // [200, 400) is fully inside seg1's recorded [0, 500) — treated as a replay.
        const seg2 = makeSegment({ bmd: 200, defaultDur: 100, sampleCount: 2 });

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );

        warn.mockRestore();
    });

    it('overlap from a different track is allowed (ABR splice)', async () => {
        // Switching from track A to track B at a splice point: B's first
        // segments cover the same decode-time range as A's last segments.
        // MSE handles the splice; the timeline detector must not drop B.
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const segA = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        // segB's range [200, 700) overlaps segA's [0, 500), but on a
        // different track — must be accepted.
        const segB = makeSegment({ bmd: 200, defaultDur: 100, sampleCount: 5 });

        adapter.appendChunk('video', segA, 'video_900k');
        await flush();
        adapter.appendChunk('video', segB, 'video_600k');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );

        warn.mockRestore();
    });

    it('contained duplicate on the same track is still dropped after a switch', async () => {
        // Per-track timelines must still catch within-track duplicates
        // (e.g., a relay publishing both IDR-GOP and CRA-entry segments
        // under one track-name).
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg1 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        const seg2 = makeSegment({ bmd: 200, defaultDur: 100, sampleCount: 2 }); // [200,400) inside [0,500)

        adapter.appendChunk('video', seg1, 'cmsf/clear:video_main');
        await flush();
        // After a brief switch to a different track and back, duplicate
        // ranges on the original track must still be dropped.
        const segOther = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        adapter.appendChunk('video', segOther, 'cmsf/clear:video_alt');
        await flush();

        adapter.appendChunk('video', seg2, 'cmsf/clear:video_main');
        await flush();

        // initCount + seg1 + segOther — seg2 dropped (overlap on video_main).
        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload on track "cmsf/clear:video_main"'),
        );

        warn.mockRestore();
    });

    it('failed append clears pending — legitimate retransmit is not treated as overlap', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;

        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });

        // First append: fire SourceBuffer error on the async path.
        vsb.errorNextAppend = true;
        adapter.appendChunk('video', seg, 'track1');
        await flush();

        // Pending should be cleared, timeline empty. The same segment
        // should now be accepted (i.e. appendBuffer called again).
        adapter.appendChunk('video', seg, 'track1');
        await flush();

        // Both attempts hit appendBuffer; the first was the errored one,
        // the second is the retransmit. Plus init.
        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
    });

    it('synchronous appendBuffer throw clears pending', async () => {
        const { adapter, vsb } = await makeReadyAdapter();

        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });

        vsb.throwNextAppend = new Error('QuotaExceededError');
        let caught: Error | undefined;
        const origOnError = (err: Error) => { caught = err; };
        adapter.onError = origOnError;

        adapter.appendChunk('video', seg, 'track1');
        // No updateend will fire because the append threw synchronously.
        await flush();
        expect(caught?.message).toContain('QuotaExceededError');

        // Now retransmit the same range — should succeed (pending cleared).
        adapter.appendChunk('video', seg, 'track1');
        await flush();

        // Assertion: the retransmit was not rejected as overlapping.
        // Last append recorded is the retransmit bytes.
        expect(vsb.appendedPayloads.length).toBeGreaterThanOrEqual(2);
    });

    it('trex default is used when tfhd/trun supply no duration', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const initCount = vsb.appendedPayloads.length;

        // Segment with NO tfhd default and NO per-sample trun duration,
        // but trex provided dur=100 via init.
        const segA = makeSegment({ bmd: 0, sampleCount: 3 });   // duration 300 via trex
        const segB = makeSegment({ bmd: 100, sampleCount: 2 }); // [100, 300) inside segA's [0, 300)

        adapter.appendChunk('video', segA, 'track1');
        await flush();
        adapter.appendChunk('video', segB, 'track1');
        await flush();

        // segA appended; segB dropped because trex default scored it
        // as a contained duplicate.
        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );

        warn.mockRestore();
    });

    it('moof-less payload (mdat-only) fails open to append', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;

        const mdatOnly = box('mdat', new Uint8Array(32));
        adapter.appendChunk('video', mdatOnly, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
    });

    // ─── Containment policy: drop ONLY when every decoded range is fully
    // contained in the track's timeline; anything extending it appends. MSE's
    // coded-frame replacement handles small overlaps natively — dropping a
    // whole fragment over a few-tick seam manufactures holes and stalls
    // playback (observed live as fragment-sized buffered holes). ───────────

    it('seam overlap appends: next fragment starts ticks before the recorded end but extends past it', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg1 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });   // [0, 500)
        const seg2 = makeSegment({ bmd: 497, defaultDur: 100, sampleCount: 5 }); // [497, 997) — 3-tick seam

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('exact-boundary fragment appends without any drop diagnostic', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg1 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });   // [0, 500)
        const seg2 = makeSegment({ bmd: 500, defaultDur: 100, sampleCount: 5 }); // [500, 1000) — touching

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('exact full replay is dropped', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });    // [0, 500)

        adapter.appendChunk('video', seg, 'track1');
        await flush();
        adapter.appendChunk('video', seg, 'track1');                              // relay replay
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('partial containment extending backwards appends (start-side extension)', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const seg1 = makeSegment({ bmd: 100, defaultDur: 100, sampleCount: 1 }); // [100, 200)
        const seg2 = makeSegment({ bmd: 50, defaultDur: 100, sampleCount: 1 });  // [50, 150) — extends before

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('superset payload appends (covers and extends the recorded range)', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;

        const seg1 = makeSegment({ bmd: 100, defaultDur: 100, sampleCount: 2 }); // [100, 300)
        const seg2 = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });   // [0, 500) — superset

        adapter.appendChunk('video', seg1, 'track1');
        await flush();
        adapter.appendChunk('video', seg2, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
    });

    it('multi-moof payload with one contained and one extending moof appends', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 }), 'track1'); // [0, 500)
        await flush();

        const payload = cat(
            makeSegment({ bmd: 200, defaultDur: 100, sampleCount: 2 }),  // [200, 400) — contained
            makeSegment({ bmd: 500, defaultDur: 100, sampleCount: 3 }),  // [500, 800) — extends
        );
        adapter.appendChunk('video', payload, 'track1');
        await flush();

        // Not EVERY range is contained → the payload extends the timeline → append.
        expect(vsb.appendedPayloads.length).toBe(initCount + 2);
        expect(warn).not.toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('multi-moof payload with every moof contained is dropped', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 6 }), 'track1'); // [0, 600)
        await flush();

        const payload = cat(
            makeSegment({ bmd: 100, defaultDur: 100, sampleCount: 1 }),  // [100, 200) — contained
            makeSegment({ bmd: 350, defaultDur: 100, sampleCount: 1 }),  // [350, 450) — contained
        );
        adapter.appendChunk('video', payload, 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('multi-moof payload appends once, timeline picks up both ranges', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;

        const payload = cat(
            makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 3 }),     // [0, 300)
            makeSegment({ bmd: 300, defaultDur: 100, sampleCount: 3 }),   // [300, 600)
        );
        adapter.appendChunk('video', payload, 'track1');
        await flush();
        expect(vsb.appendedPayloads.length).toBe(initCount + 1);

        // Next segment [200, 400) is contained in the merged [0, 600) — drop.
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const seg2 = makeSegment({ bmd: 200, defaultDur: 100, sampleCount: 2 });
        adapter.appendChunk('video', seg2, 'track1');
        await flush();
        expect(vsb.appendedPayloads.length).toBe(initCount + 1);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('drop contained replay candidate: video payload'),
        );
        warn.mockRestore();
    });

    it('multi-moof payload with one unscorable moof drops the whole payload', async () => {
        const { vsb } = await makeReadyAdapter();
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        // One healthy moof (defaultDur 100, 3 samples → dur 300) plus
        // one unscorable (no defaultDur, no per-sample). Since init
        // supplied trex=100, BOTH are actually scorable via trex...
        // so build the broken moof WITHOUT a usable duration source
        // by using a trackId that doesn't match the trex.
        const healthy = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 3 });
        // trackId=99 doesn't match the trex's trackId=1, and trex map
        // is single-entry in this adapter's cache, so... actually the
        // adapter stores the first trex entry regardless of trackId.
        // To reliably get no-duration, just don't pass a tfhd default
        // and undermine the trex by giving the adapter a different
        // init. Simpler test path:
        // Build an adapter WITHOUT trex defaults.
        // Isolated MediaSource: this test runs a SECOND adapter, and buffers are
        // now distinct objects per addSourceBuffer, so sharing `currentMs` would
        // let the two adapters' buffers collide.
        const bareMs = new MockMediaSource();
        vi.stubGlobal('MediaSource', class { constructor() { return bareMs; } });
        const video = new MockVideoElement();
        const adapterBare = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapterBare.debug = true;
        // Init with NO mvex/trex — so videoTrex stays undefined.
        const initNoTrex = cat(
            box('ftyp', cat(fourcc('iso6'), u32(0), fourcc('iso6'))),
            box('moov', box('trak', cat(
                fullBox('tkhd', 0, 0, cat(u32(0), u32(0), u32(1), u32(0), u32(0), u32(0), new Uint8Array(56))),
                box('mdia', fullBox('hdlr', 0, 0, cat(
                    u32(0), fourcc('vide'),
                    u32(0), u32(0), u32(0), new Uint8Array([0]),
                ))),
            ))),
        );
        adapterBare.initialize({ video: { codec: 'avc1.42c01e', initData: initNoTrex } });
        bareMs.open();
        await flush();
        const vsb2 = bareMs.videoBuffer;
        const initAppendsBare = vsb2.appendedPayloads.length;

        const broken = makeSegment({ bmd: 500, sampleCount: 3 }); // no defaultDur
        const payload = cat(healthy, broken);

        adapterBare.appendChunk('video', payload, 'track1');
        await flush();

        // Fail-open: payload IS appended even when analysis is incomplete.
        // MSE itself will reject truly corrupt data.
        expect(vsb2.appendedPayloads.length).toBe(initAppendsBare + 1);

        // Two warns: the 'no-duration' diagnostic + the fail-open message.
        const calls = warn.mock.calls.map((c) => String(c[0]));
        expect(calls.some((m) => m.includes('no-duration'))).toBe(true);
        expect(calls.some((m) => m.includes('appending anyway'))).toBe(true);

        warn.mockRestore();
        // Prevent the outer init count from being asserted on this path.
        void initCount;
        void vsb;
    });

    it('warn-once is per mediaType + kind', async () => {
        // Build an adapter with both video AND audio, no trex for either.
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.debug = true;
        const initNoTrex = cat(
            box('ftyp', cat(fourcc('iso6'), u32(0), fourcc('iso6'))),
            box('moov', box('trak', cat(
                fullBox('tkhd', 0, 0, cat(u32(0), u32(0), u32(1), u32(0), u32(0), u32(0), new Uint8Array(56))),
                box('mdia', fullBox('hdlr', 0, 0, cat(
                    u32(0), fourcc('vide'),
                    u32(0), u32(0), u32(0), new Uint8Array([0]),
                ))),
            ))),
        );
        const initAudio = cat(
            box('ftyp', cat(fourcc('iso6'), u32(0), fourcc('iso6'))),
            box('moov', box('trak', cat(
                fullBox('tkhd', 0, 0, cat(u32(0), u32(0), u32(1), u32(0), u32(0), u32(0), new Uint8Array(56))),
                box('mdia', fullBox('hdlr', 0, 0, cat(
                    u32(0), fourcc('soun'),
                    u32(0), u32(0), u32(0), new Uint8Array([0]),
                ))),
            ))),
        );
        adapter.initialize({
            video: { codec: 'avc1.42c01e', initData: initNoTrex },
            audio: { codec: 'mp4a.40.2', initData: initAudio },
        });
        currentMs.open();
        await flush();

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const broken = makeSegment({ bmd: 0, sampleCount: 3 });

        // Two video appends of the same-shape unscorable payload →
        // 'no-duration' warn once for video.
        adapter.appendChunk('video', broken, 'track1');
        await flush();
        adapter.appendChunk('video', broken, 'track1');
        await flush();

        // First audio append with same unscorable shape → 'no-duration'
        // warn for audio (not suppressed by the video one).
        adapter.appendChunk('audio', broken, 'track1');
        await flush();

        const noDurMsgs = warn.mock.calls
            .map((c) => String(c[0]))
            .filter((m) => m.includes('no-duration'));
        // One video, one audio — NOT one total.
        expect(noDurMsgs.length).toBe(2);
        expect(noDurMsgs.some((m) => m.startsWith('[MSE] video'))).toBe(true);
        expect(noDurMsgs.some((m) => m.startsWith('[MSE] audio'))).toBe(true);

        warn.mockRestore();
    });
});

// ─── changeType (codec switch) ───────────────────────────────────

describe('MseMediaSource — changeType', () => {
    it('drains queue, calls SourceBuffer.changeType, appends new init', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCountBefore = vsb.appendedPayloads.length;

        const newInit = makeInit(1, 200); // different default_sample_duration
        await adapter.changeType('video', 'hvc1.1.6.L93.90', newInit);

        // SourceBuffer.changeType called with the new mime
        expect(vsb.changeTypeCalls).toEqual(['video/mp4; codecs="hvc1.1.6.L93.90"']);
        // The init segment was appended (after filtering — bytes may
        // differ from the input but length should be > 0).
        expect(vsb.appendedPayloads.length).toBe(initCountBefore + 1);
    });

    it('appends queued during changeType drain after the new init', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const initCountBefore = vsb.appendedPayloads.length;

        const newInit = makeInit(1, 100);
        // Start changeType but don't await yet.
        const changing = adapter.changeType('video', 'hvc1.1.6.L93.90', newInit);

        // Concurrent appendChunk during change — must queue, not dispatch.
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        adapter.appendChunk('video', seg, 'video_hevc');

        await changing;
        await flush();
        await flush();

        // Order on the SourceBuffer:
        //   [initial init from makeReadyAdapter, new init from changeType, queued seg]
        expect(vsb.appendedPayloads.length).toBe(initCountBefore + 2);
        // changeType only fires once with the new mime.
        expect(vsb.changeTypeCalls).toEqual(['video/mp4; codecs="hvc1.1.6.L93.90"']);
    });

    it('drops stale queued media (old codec) before reconfiguring', async () => {
        const { adapter, vsb } = await makeReadyAdapter();

        // Force the buffer into "updating" so the next appendChunk queues
        // instead of dispatching.
        vsb.updating = true;
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 });
        adapter.appendChunk('video', seg, 'video_avc'); // queued (stale)

        // Resolve the buffer so changeType can drain.
        vsb.updating = false;

        const initCountBefore = vsb.appendedPayloads.length;
        const newInit = makeInit(1, 100);
        await adapter.changeType('video', 'hvc1.1.6.L93.90', newInit);

        // Only the new init was appended; the queued old-codec seg was dropped.
        expect(vsb.appendedPayloads.length).toBe(initCountBefore + 1);
    });

    it('keeps timestampOffset: switching-set tracks share one media timeline', async () => {
        const { adapter, video, vsb } = await makeReadyAdapter();
        // Playback is well under way when the switch happens.
        (video as unknown as { currentTime: number }).currentTime = 12.5;
        vsb.timestampOffset = 0;

        await adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 100));

        // The assembler's shared epoch already continues the old track's
        // decode times; adding currentTime would shift video by 12.5s.
        expect(vsb.timestampOffset).toBe(0);
    });

    it('throws if the SourceBuffer is not initialized', async () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        // No initialize() call — no SourceBuffer for video.

        await expect(
            adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 100)),
        ).rejects.toThrow(/not initialized/);
    });

    it('throws if the browser does not implement SourceBuffer.changeType', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        // Strip changeType from the mock to simulate an old UA.
        (vsb as unknown as { changeType?: unknown }).changeType = undefined;

        await expect(
            adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 100)),
        ).rejects.toThrow(/changeType not supported/);
    });
});

describe.each(['video', 'audio'] as const)('MseMediaSource — %s reconfiguration', (mediaType) => {
    const codec = mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2';
    const otherCodec = mediaType === 'video' ? 'hvc1.1.6.L93.90' : 'mp4a.40.5';
    const handler = mediaType === 'video' ? 'vide' : 'soun';
    const mime = (value: string) => `${mediaType}/mp4; codecs="${value}"`;
    let adapter: MseMediaSource;
    let video: MockVideoElement;
    let sb: MockSourceBuffer;

    beforeEach(async () => {
        video = new MockVideoElement();
        adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.initialize({
            video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: makeInit(1, 100, 'soun') },
        });
        currentMs.open();
        await flush();
        sb = mediaType === 'video' ? currentMs.videoBuffer : currentMs.audioBuffer;
    });
    afterEach(() => adapter.destroy());

    it.each([true, false])('appends each same-MIME target init (native changeType present: %s)', async (native) => {
        if (!native) (sb as unknown as { changeType?: unknown }).changeType = undefined;
        const first = makeInit(7, 200, handler);
        const second = makeInit(9, 300, handler);
        await adapter.changeType(mediaType, codec, first);
        await adapter.changeType(mediaType, codec, second);
        expect(sb.changeTypeCalls).toEqual([]);
        expect(sb.appendedPayloads.slice(1)).toEqual([first, second]);

        const events: unknown[] = [], accepted = {}, replay = {};
        const off = adapter.observeAppends(event => { events.push(event); });
        adapter.appendChunk(mediaType, makeSegment({ trackId: 9, bmd: 0, sampleCount: 1 }), 'target', undefined, accepted);
        await flush();
        adapter.appendChunk(mediaType, makeSegment({ trackId: 9, bmd: 150, defaultDur: 50, sampleCount: 1 }), 'target', undefined, replay);
        off();
        expect(events).toEqual([
            { token: accepted, state: 'appended', reason: null },
            { token: replay, state: 'discarded', reason: 'treated as a replay' },
        ]); // The latest trex duration covers [0, 300), rather than [0, 100).
    });

    it('tracks the last native MIME through repeated reconfigurations and a switch back', async () => {
        await adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        await adapter.changeType(mediaType, otherCodec, makeInit(8, 300, handler));
        await adapter.changeType(mediaType, codec, makeInit(1, 100, handler));
        expect(sb.changeTypeCalls).toEqual([mime(otherCodec), mime(codec)]);
        expect(sb.appendedPayloads).toHaveLength(4);
    });

    it('keeps the old MIME when native changeType throws', async () => {
        const native = vi.spyOn(sb, 'changeType').mockImplementationOnce(() => { throw new Error('unsupported target'); });
        await expect(adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler))).rejects.toThrow('unsupported target');
        expect(sb.appendedPayloads).toHaveLength(1);
        await adapter.changeType(mediaType, codec, makeInit(1, 100, handler));
        expect(native).toHaveBeenCalledTimes(1);
        await adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        expect(native).toHaveBeenCalledTimes(2);
    });

    it('keeps a successful native retype when the init append throws', async () => {
        sb.throwNextAppend = new Error('init rejected');
        await expect(adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler))).rejects.toThrow('init rejected');
        await adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        expect(sb.changeTypeCalls).toEqual([mime(otherCodec)]);
        expect(sb.appendedPayloads).toHaveLength(2);
    });

    it('uses the replacement buffer MIME after reset', async () => {
        await adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        adapter.reset();
        expect(adapter.getTimestampOffset(mediaType)).toBeUndefined();
        adapter.initialize({ [mediaType]: { codec, initData: makeInit(1, 100, handler) } });
        await flush();
        const replacement = mediaType === 'video' ? currentMs.videoBuffer : currentMs.audioBuffer;
        (replacement as unknown as { changeType?: unknown }).changeType = undefined;
        await adapter.changeType(mediaType, codec, makeInit(9, 300, handler));
        expect(replacement.appendedPayloads).toHaveLength(2);
        expect(sb.appendedPayloads).toHaveLength(2);
    });

    it('serializes same-MIME init behind an append and preserves terminal token observations', async () => {
        sb.autoComplete = false;
        const events: unknown[] = [], inFlight = {}, stale = {}, target = {};
        adapter.observeAppends(event => { events.push(event); });
        adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'old', 1n, inFlight);
        adapter.appendChunk(mediaType, makeSegment({ bmd: 100, sampleCount: 1 }), 'old', 2n, stale);
        const init = makeInit(7, 200, handler);
        const changing = adapter.changeType(mediaType, codec, init);
        const segment = makeSegment({ trackId: 7, bmd: 200, sampleCount: 1 });
        adapter.appendChunk(mediaType, segment, 'target', 3n, target);
        expect(events).toEqual([{ token: stale, state: 'discarded', reason: 'retype' }]);
        expect(sb.appendedPayloads).toHaveLength(2);
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await flush();
        expect(sb.appendedPayloads.at(-1)).toEqual(init);
        expect(events).toHaveLength(2);
        sb.autoComplete = true;
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await changing;
        await flush();
        expect(sb.appendedPayloads.at(-1)).toEqual(segment);
        expect(sb.changeTypeCalls).toEqual([]);
        expect(events).toEqual([
            { token: stale, state: 'discarded', reason: 'retype' },
            { token: inFlight, state: 'appended', reason: null },
            { token: target, state: 'appended', reason: null },
        ]);
    });

    it('rejects overlapping reconfigurations while the target init is pending', async () => {
        sb.autoComplete = false;
        const changing = adapter.changeType(mediaType, codec, makeInit(7, 200, handler));
        await expect(adapter.changeType(mediaType, otherCodec, makeInit(8, 300, handler))).rejects.toThrow(/already in changing-type/);
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await changing;
        expect(sb.appendedPayloads).toHaveLength(2);
        expect(sb.changeTypeCalls).toEqual([]);
    });

    it.each(['error', 'abort', 'no update'] as const)('rejects a target init ending with %s without draining queued media', async (outcome) => {
        sb.autoComplete = false;
        const events: unknown[] = [], token = {}, errors: Error[] = [];
        const listenerCounts = ['update', 'updateend', 'error', 'abort'].map(type => sb.listenerCount(type));
        adapter.onError = error => { errors.push(error); };
        adapter.observeAppends(event => { events.push(event); });
        const changing = adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        const rejected = expect(changing).rejects.toThrow(/SourceBuffer.*(error|abort|success)/i);
        let settled = false;
        void changing.then(() => { settled = true; }, () => { settled = true; });
        adapter.appendChunk(mediaType, makeSegment({ trackId: 7, bmd: 0, sampleCount: 1 }), 'target', 1n, token);
        sb.updating = false;
        if (outcome !== 'no update') sb.fire(outcome);
        await flush();
        expect(settled).toBe(false);
        sb.fire('updateend');
        await rejected;
        await flush();
        expect(sb.appendedPayloads).toHaveLength(2); // initial init + failed target init
        expect(events).toEqual([]);
        expect(errors).toHaveLength(outcome === 'error' ? 1 : 0);
        expect(['update', 'updateend', 'error', 'abort'].map(type => sb.listenerCount(type))).toEqual(listenerCounts);
        adapter.reset();
        expect(events).toEqual([{ token, state: 'discarded', reason: 'decoder reset' }]);
    });

    it.each(['reset', 'destroy'] as const)('ignores late completion after %s while waiting for the old append', async (action) => {
        sb.autoComplete = false;
        adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'old');
        const changing = adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        adapter[action]();
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await changing;
        expect(sb.changeTypeCalls).toEqual([]);
        expect(sb.appendedPayloads).toHaveLength(2);
        expect(adapter.getTimestampOffset(mediaType)).toBeUndefined();
    });

    it('does not let a superseded init completion unlock a replacement reconfiguration', async () => {
        sb.autoComplete = false;
        const oldChange = adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        adapter.reset();
        adapter.initialize({ [mediaType]: { codec, initData: makeInit(1, 100, handler) } });
        await flush();
        const replacement = mediaType === 'video' ? currentMs.videoBuffer : currentMs.audioBuffer;
        replacement.autoComplete = false;
        const newChange = adapter.changeType(mediaType, codec, makeInit(9, 300, handler));
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await oldChange;
        await expect(adapter.changeType(mediaType, codec, makeInit(10, 400, handler))).rejects.toThrow(/already in changing-type/);
        replacement.updating = false; replacement.fire('update'); replacement.fire('updateend');
        await newChange;
        expect(replacement.appendedPayloads).toHaveLength(2);
    });

    it.each(['before update', 'after update'])('retains media ownership and delays native retype until its terminal: %s', async (timing) => {
        sb.autoComplete = false;
        const events: unknown[] = [], first = {}, stale = {}, target = {};
        adapter.observeAppends(event => { events.push(event); });
        adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'old', 1n, first);
        sb.updating = false;
        if (timing === 'after update') sb.fire('update');
        adapter.appendChunk(mediaType, makeSegment({ bmd: 100, sampleCount: 1 }), 'old', 2n, stale);
        expect(sb.appendedPayloads).toHaveLength(2);
        const changing = adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        let settled = false;
        void changing.then(() => { settled = true; }, () => { settled = true; });
        adapter.appendChunk(mediaType, makeSegment({ trackId: 7, bmd: 200, sampleCount: 1 }), 'target', 3n, target);
        expect(sb.changeTypeCalls).toEqual([]);
        expect(events).toEqual([{ token: stale, state: 'discarded', reason: 'retype' }]);
        if (timing === 'before update') sb.fire('update');
        sb.fire('updateend');
        await flush();
        expect(settled).toBe(false);
        expect(sb.changeTypeCalls).toEqual([mime(otherCodec)]);
        expect(sb.appendedPayloads).toHaveLength(3);
        expect(adapter.getCommittedGroupFloor(mediaType, 'old')).toBe(1n);
        sb.autoComplete = true;
        sb.updating = false; sb.fire('update'); sb.fire('updateend');
        await changing;
        await flush();
        expect(events).toEqual([
            { token: stale, state: 'discarded', reason: 'retype' },
            { token: first, state: 'appended', reason: null },
            { token: target, state: 'appended', reason: null },
        ]);
        expect(sb.appendedPayloads).toHaveLength(4);
    });

    it.each(['error', 'abort', 'no update'] as const)('preserves an old operation outcome already observed before reconfiguration: %s', async (outcome) => {
        sb.autoComplete = false;
        const events: unknown[] = [], token = {};
        adapter.observeAppends(event => { events.push(event); });
        adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'old', 1n, token);
        sb.updating = false;
        if (outcome !== 'no update') sb.fire(outcome);
        const changing = adapter.changeType(mediaType, otherCodec, makeInit(7, 200, handler));
        const rejected = expect(changing).rejects.toThrow(/SourceBuffer.*(error|abort|success)/i);
        expect(sb.changeTypeCalls).toEqual([]);
        sb.fire('updateend');
        await rejected;
        expect(sb.appendedPayloads).toHaveLength(2);
        expect(sb.changeTypeCalls).toEqual([]);
        expect(events).toEqual([{ token,
            state: outcome === 'no update' ? 'unavailable' : 'discarded',
            reason: outcome === 'error' ? 'append error' : outcome === 'abort' ? 'append aborted' : 'completion unproven' }]);
    });

    it.each([
        { retype: false, offset: 0 }, { retype: true, offset: 0 },
        { retype: false, offset: -2.25 }, { retype: true, offset: 3.75 },
    ])('preserves caller timeline placement through init and media ($retype, offset=$offset)', async ({ retype, offset }) => {
        const peer = mediaType === 'video' ? currentMs.audioBuffer : currentMs.videoBuffer;
        adapter.setTimestampOffset(mediaType, offset);
        peer.timestampOffset = 6.5;
        video.currentTime = 12.5;
        let effectiveOffset = offset;
        const offsetWrite = vi.fn((value: number) => { effectiveOffset = value; });
        Object.defineProperty(sb, 'timestampOffset', {
            configurable: true, get: () => effectiveOffset, set: offsetWrite,
        });
        const init = makeInit(7, 200, handler);
        const change = adapter.changeType(mediaType, retype ? otherCodec : codec, init);
        expect(sb.appendedPayloads.at(-1)).toEqual(init);
        const events: unknown[] = [], token = {};
        adapter.observeAppends(event => { events.push(event); });
        const segment = makeSegment({ trackId: 7, bmd: 12_500, sampleCount: 1 });
        adapter.appendChunk(mediaType, segment, 'target', 1n, token);
        await change;
        await flush();
        expect(sb.appendedPayloads.slice(1)).toEqual([init, segment]);
        expect(events).toEqual([{ token, state: 'appended', reason: null }]);
        expect(adapter.getTimestampOffset(mediaType)).toBe(offset);
        expect(peer.timestampOffset).toBe(6.5);
        expect(offsetWrite).not.toHaveBeenCalled();
        expect(video.currentTime).toBe(12.5);
        expect(sb.changeTypeCalls).toEqual(retype ? [mime(otherCodec)] : []);
    });
});

// ─── Autoplay startup-seek (longest buffered range) ────────────────────

describe('MseMediaSource — autoplay startup seek', () => {
    /**
     * After the first appended segment commits, the adapter calls
     * `video.play()` and (for live tune-ins where leading-RASL stripping
     * leaves a tiny stub range disjoint from the main content) seeks
     * `currentTime` into the LONGEST buffered range. Earlier behavior
     * seeked to `buffered.start(0)`, which marooned playback in 2-frame
     * stubs at the head of the timeline.
     */

    it('seeks into the longest buffered range when there is a stub at t=0', async () => {
        const { adapter, video } = await makeReadyAdapter();
        // Startup positioning is asynchronous — model the real seek lifecycle so
        // play() can follow settlement rather than racing it.
        video.modelSeekLifecycle = true;
        const playSpy = vi.spyOn(video, 'play');

        // Mimic the post-strip Synamedia tune-in shape: tiny stub at
        // [0, 0.07s] (a 2-frame IDR fragment) followed by the main
        // content at [1.5s, 11.5s]. The adapter must seek to 1.5s, not
        // stay at the buffered.start(0) of 0.
        video.buffered = makeTimeRanges([[0, 0.07], [1.5, 11.5]]);

        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('video', seg, 'track1');
        // drainQueue → positioning → seeked → play spans several turns.
        for (let i = 0; i < 40; i++) await Promise.resolve();

        expect(playSpy).toHaveBeenCalledTimes(1);
        expect(video.currentTime).toBe(1.5);
    });

    it('leaves currentTime untouched when it already sits inside the chosen range', async () => {
        const { adapter, video } = await makeReadyAdapter();
        const playSpy = vi.spyOn(video, 'play');

        // Single contiguous range; currentTime is already inside it.
        video.buffered = makeTimeRanges([[0, 10]]);
        video.currentTime = 2;

        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('video', seg, 'track1');
        await flush();
        await flush();

        expect(playSpy).toHaveBeenCalledTimes(1);
        expect(video.currentTime).toBe(2); // unchanged
    });

    it('only triggers once across many video appends', async () => {
        const { adapter, video } = await makeReadyAdapter();
        const playSpy = vi.spyOn(video, 'play');
        video.buffered = makeTimeRanges([[0, 10]]);

        for (let bmd = 0; bmd < 1000; bmd += 100) {
            adapter.appendChunk('video', makeSegment({ bmd, defaultDur: 100, sampleCount: 1 }), 'track1');
            await flush();
            await flush();
        }

        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('does NOT trigger from the audio drain when video is also configured', async () => {
        // On A/V streams, an audio updateend can land before the first
        // video append commits. We must not let it latch playTriggered
        // against whatever stub video.buffered happens to hold.
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const initData = makeInit(1, 100);
        adapter.initialize({
            video: { codec: 'avc1.42c01e', initData },
            audio: { codec: 'mp4a.40.2', initData },
        });
        currentMs.open();
        await flush();
        await flush();

        const playSpy = vi.spyOn(video, 'play');
        // Pretend the video element somehow already has a stub range
        // (e.g., from the init segment itself in some implementations).
        video.buffered = makeTimeRanges([[0, 0.07]]);

        // Append audio only — video append never happens.
        const audioSeg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('audio', audioSeg, 'audioTrack');
        await flush();
        await flush();

        expect(playSpy).not.toHaveBeenCalled();
    });

    it('triggers from the audio drain when the stream is audio-only', async () => {
        // No videoBuffer means there will never be a video updateend,
        // so the audio path must be the trigger or audio-only playback
        // would never start.
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const initData = makeInit(1, 100);
        adapter.initialize({ audio: { codec: 'mp4a.40.2', initData } });
        currentMs.open();
        await flush();
        await flush();

        const playSpy = vi.spyOn(video, 'play');
        video.buffered = makeTimeRanges([[0, 5]]);

        const audioSeg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('audio', audioSeg, 'audioTrack');
        await flush();
        await flush();

        expect(playSpy).toHaveBeenCalledTimes(1);
    });
});

// ─── getBufferAheadUs ────────────────────────────────────────────────

describe('getBufferAheadUs', () => {
    it('returns null when no buffered ranges exist pre-startup', () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        expect(adapter.getBufferAheadUs()).toBeNull();
    });

    it('returns 0 when buffered is empty post-startup (full starvation)', async () => {
        const { adapter } = await makeReadyAdapter();
        const ve = (adapter as any).video as MockVideoElement;

        // Trigger playTriggered by simulating successful play
        ve.buffered = makeTimeRanges([[0, 1.0]]);
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('video', seg, 'track1');
        await flush();
        await flush();

        // Now buffer is completely empty
        ve.buffered = makeTimeRanges([]);
        ve.currentTime = 5.0;
        expect(adapter.getBufferAheadUs()).toBe(0);
    });

    it('returns buffer ahead from range containing currentTime', async () => {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[0, 5.0]]);
        video.currentTime = 2.0;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        expect(adapter.getBufferAheadUs()).toBe(3_000_000); // 3s in µs
    });

    it('returns 0 at boundary: currentTime === range end', async () => {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[0, 5.0]]);
        video.currentTime = 5.0;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        expect(adapter.getBufferAheadUs()).toBe(0);
    });

    it('uses containing range, not end(last) — disjoint ranges', () => {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[0, 0.07], [1.5, 11.5]]);
        video.currentTime = 0;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        // Should use [0, 0.07], NOT end(last)=11.5
        expect(adapter.getBufferAheadUs()).toBe(70_000); // 0.07s
    });

    it('returns null pre-startup when currentTime outside all ranges', () => {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[1.5, 5.0]]);
        video.currentTime = 0;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        // playTriggered is false → null (not 0)
        expect(adapter.getBufferAheadUs()).toBeNull();
    });

    it('returns 0 post-startup when currentTime outside all ranges', async () => {
        const { adapter } = await makeReadyAdapter();


        // Simulate play triggered by appending enough data
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 3 });
        adapter.appendChunk('video', seg, 'track1');
        await flush();

        // Force playTriggered by setting buffered and triggering play
        const ve = (adapter as any).video as MockVideoElement;
        ve.buffered = makeTimeRanges([[0, 1.0]]);
        // Trigger drainQueue to set playTriggered
        adapter.appendChunk('video', makeSegment({ bmd: 300, defaultDur: 100, sampleCount: 1 }), 'track1');
        await flush();

        // Now move currentTime past buffered
        ve.currentTime = 5.0;
        ve.buffered = makeTimeRanges([[0, 1.0]]);

        // playTriggered should be true → return 0 (starvation signal)
        expect(adapter.getBufferAheadUs()).toBe(0);
    });
});

// ─── changeType play resume ──────────────────────────────────────────

describe('changeType play resume', () => {
    it('retries video.play() if paused after changeType()', async () => {
        const { adapter } = await makeReadyAdapter();
        const ve = (adapter as any).video as MockVideoElement;

        // Simulate playTriggered = true (play already succeeded once)
        ve.buffered = makeTimeRanges([[0, 5]]);
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('video', seg, 'track1');
        await flush();
        await flush();

        // Now simulate the browser pausing the video after changeType
        ve.paused = true;
        const playSpy = vi.spyOn(ve, 'play');

        // Perform changeType
        const newInit = makeInit(1, 100);
        await adapter.changeType('video', 'avc1.64001f', newInit);

        // Should have called play() since playTriggered=true and paused=true
        expect(playSpy).toHaveBeenCalled();
    });

    it('does NOT call play() if video is not paused after changeType()', async () => {
        const { adapter } = await makeReadyAdapter();
        const ve = (adapter as any).video as MockVideoElement;

        // Simulate playTriggered = true
        ve.buffered = makeTimeRanges([[0, 5]]);
        const seg = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 });
        adapter.appendChunk('video', seg, 'track1');
        await flush();
        await flush();

        // Video NOT paused
        ve.paused = false;
        const playSpy = vi.spyOn(ve, 'play');

        const newInit = makeInit(1, 100);
        await adapter.changeType('video', 'avc1.64001f', newInit);

        expect(playSpy).not.toHaveBeenCalled();
    });
});

// ─── Live-buffer management: eviction / behind-live cap / quota recovery ───

describe('MseMediaSource — live-buffer management', () => {
    /** Ready adapter that has reached playTriggered (post-startup). */
    async function makePlayingAdapter(): Promise<{
        adapter: MseMediaSource;
        video: MockVideoElement;
        vsb: MockSourceBuffer;
    }> {
        const ctx = await makeReadyAdapter({ reorderWindowMs: 0 });
        // Reaching playTriggered: drainQueue triggers play() once video.buffered
        // is non-empty during an idle drain. Seed a buffered range and append.
        ctx.video.buffered = makeTimeRanges([[0, 1]]);
        ctx.vsb.buffered = makeTimeRanges([[0, 1]]);
        ctx.adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        await flush(); // play().then(() => playTriggered = true)
        return ctx;
    }

    const quotaError = (): Error => {
        const e = new Error('The SourceBuffer is full, and cannot free space to append additional buffers.');
        e.name = 'QuotaExceededError';
        return e;
    };

    it('evicts played-out back-buffer with a finite range before appending, serialized via updateend', async () => {
        const { adapter, video, vsb } = await makePlayingAdapter();
        const appendsBefore = vsb.appendedPayloads.length;

        // 25s played; buffer holds [0, 28]. keepBehind=10 → evict [0, 15).
        video.currentTime = 25;
        vsb.buffered = makeTimeRanges([[0, 28]]);
        adapter.appendChunk('video', makeSegment({ bmd: 28_000, defaultDur: 100, sampleCount: 5 }), 'track1');

        // The remove must be issued FIRST; the append is parked until updateend.
        expect(vsb.removeCalls).toContainEqual([0, 15]);
        expect(vsb.appendedPayloads.length).toBe(appendsBefore); // not yet appended

        await flush(); // remove updateend → drain → append dispatch
        await flush();
        expect(vsb.appendedPayloads.length).toBe(appendsBefore + 1); // serialized, then appended
    });

    it('does not evict or chase before playTriggered (startup exempt)', async () => {
        const { adapter, video, vsb } = await makeReadyAdapter();
        video.rejectPlay = true; // autoplay blocked → playTriggered stays false
        video.currentTime = 1;
        video.buffered = makeTimeRanges([[0, 100]]);
        vsb.buffered = makeTimeRanges([[0, 100]]);

        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        await flush();

        expect(vsb.removeCalls).toEqual([]);      // no startup eviction
        expect(video.currentTime).toBe(1);         // no behind-live jump pre-startup
    });

    it('jumps toward the live edge when buffered-ahead exceeds maxAheadSec (post-startup)', async () => {
        const { adapter, video, vsb } = await makePlayingAdapter();

        // Inside a buffered range with 28s of data ahead (cap 15) → jump to end-2.
        video.currentTime = 2;
        video.buffered = makeTimeRanges([[0, 30]]);
        vsb.buffered = makeTimeRanges([[0, 30]]);
        const resyncs: string[] = [];
        adapter.onLiveEdgeResync = (r) => resyncs.push(r);

        adapter.appendChunk('video', makeSegment({ bmd: 30_000, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        await flush();

        expect(video.currentTime).toBe(28); // 30 - targetAheadSec(2)
        expect(resyncs).toContain('behind-live');
    });

    it('seekToLiveEdge lands targetAheadSec before the end of the newest range', async () => {
        const { adapter, video } = await makePlayingAdapter();
        video.currentTime = 10;
        video.buffered = makeTimeRanges([[0, 30]]);
        const resyncs: string[] = [];
        adapter.onLiveEdgeResync = (r) => resyncs.push(r);

        expect(adapter.seekToLiveEdge()).toBe(true);
        expect(video.currentTime).toBe(28);
        expect(resyncs).toEqual(['request']);
    });

    it('seekToLiveEdge crosses a buffered hole into the newest range', async () => {
        const { adapter, video } = await makePlayingAdapter();
        video.currentTime = 16.55;
        video.buffered = makeTimeRanges([[6.8, 16.6], [21.6, 33.2]]);

        expect(adapter.seekToLiveEdge()).toBe(true);
        expect(video.currentTime).toBeCloseTo(31.2, 5);
    });

    it('seekToLiveEdge lands at the start of a newest range shorter than targetAheadSec', async () => {
        const { adapter, video } = await makePlayingAdapter();
        video.currentTime = 10;
        video.buffered = makeTimeRanges([[0, 20], [25, 26]]);

        expect(adapter.seekToLiveEdge()).toBe(true);
        expect(video.currentTime).toBe(25);
    });

    it('seekToLiveEdge declines at the live edge and with nothing buffered', async () => {
        const { adapter, video } = await makePlayingAdapter();
        video.buffered = makeTimeRanges([[0, 30]]);
        video.currentTime = 27.97;
        expect(adapter.seekToLiveEdge()).toBe(false);
        video.currentTime = 29;
        expect(adapter.seekToLiveEdge()).toBe(false);
        video.buffered = makeTimeRanges([]);
        video.currentTime = 10;
        expect(adapter.seekToLiveEdge()).toBe(false);
        expect(video.currentTime).toBe(10);
    });

    it('seekToLiveEdge declines while paused or failed, before startup and after destroy', async () => {
        const ready = await makeReadyAdapter();
        ready.video.rejectPlay = true;
        ready.video.currentTime = 1;
        ready.video.buffered = makeTimeRanges([[0, 30]]);
        expect(ready.adapter.seekToLiveEdge()).toBe(false);

        const { adapter, video } = await makePlayingAdapter();
        video.currentTime = 10;
        video.buffered = makeTimeRanges([[0, 30]]);
        video.paused = true;
        expect(adapter.seekToLiveEdge()).toBe(false);
        video.paused = false;
        adapter.setPlaybackIntent(false);
        expect(adapter.seekToLiveEdge()).toBe(false);
        adapter.setPlaybackIntent(true);
        video.error = { code: 3, message: 'decode' };
        expect(adapter.seekToLiveEdge()).toBe(false);
        video.error = null;
        adapter.destroy();
        expect(adapter.seekToLiveEdge()).toBe(false);
        expect(video.currentTime).toBe(10);
        expect(ready.video.currentTime).toBe(1);
    });

    it('the behind-live chase still ignores newer ranges', async () => {
        const { adapter, video } = await makePlayingAdapter();
        video.currentTime = 2;
        video.buffered = makeTimeRanges([[0, 10], [12, 40]]);

        (adapter as any).maybeChaseLiveEdge();
        expect(video.currentTime).toBe(2);
    });

    it('QuotaExceededError with played-out media: evicts, retries the SAME chunk once, no error events', async () => {
        const { adapter, video, vsb } = await makePlayingAdapter();
        const errors: Error[] = [];
        adapter.onError = (e) => errors.push(e);
        const appendsBefore = vsb.appendedPayloads.length;

        video.currentTime = 25;
        vsb.buffered = makeTimeRanges([[0, 28]]);
        // currentTime small enough that routine eviction doesn't pre-empt: force
        // the quota throw on the append itself.
        video.currentTime = 9; // keepBehind=10 → no routine evict (9-10 < 0)
        vsb.throwNextAppend = quotaError();

        const seg = makeSegment({ bmd: 28_000, defaultDur: 100, sampleCount: 5 });
        adapter.appendChunk('video', seg, 'track1');
        // Stage 1: emergency evict [0, currentTime-1) and park the chunk.
        expect(vsb.removeCalls).toContainEqual([0, 8]);
        await flush(); // remove updateend → drain retries the chunk
        await flush();

        expect(vsb.appendedPayloads.length).toBe(appendsBefore + 1); // retried + accepted
        expect(errors).toEqual([]); // recovered quota is taxonomy-quiet
    });

    it('QuotaExceededError with NOTHING evictable: flushes finite ranges, drops backlog, rejoins live', async () => {
        const { adapter, video, vsb } = await makePlayingAdapter();
        const errors: Error[] = [];
        const resyncs: string[] = [];
        adapter.onError = (e) => errors.push(e);
        adapter.onLiveEdgeResync = (r) => resyncs.push(r);

        // The reported wedge: everything buffered is AHEAD of the playhead.
        video.currentTime = 5;
        vsb.buffered = makeTimeRanges([[5, 60]]);
        video.buffered = makeTimeRanges([[5, 60]]);
        vsb.throwNextAppend = quotaError();

        adapter.appendChunk('video', makeSegment({ bmd: 60_000, defaultDur: 100, sampleCount: 5 }), 'track1');
        // Flush issued with a FINITE range (not remove(0, Infinity)).
        expect(vsb.removeCalls).toContainEqual([5, 60]);
        await flush(); // flush updateend

        // Fresh live media arrives after the flush; it commits and playback rejoins.
        video.buffered = makeTimeRanges([[50, 60]]);
        vsb.buffered = makeTimeRanges([[50, 60]]);
        adapter.appendChunk('video', makeSegment({ bmd: 50_000, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        await flush();

        expect(video.currentTime).toBe(50);        // jumped to the new (live) range
        expect(resyncs).toContain('quota');
        expect(errors).toEqual([]);                // handled recovery emits no errors
    });
});

// ─── Playhead-wedge watchdog (Safari frozen-element recovery) ─────────
//
// Safari MSE can wedge: currentTime frozen, readyState 4, buffer growing,
// NO waiting event, NO error event. The waiting-based stall detector is
// structurally blind to it. The watchdog detects the frozen playhead and
// runs an escalating recovery ladder: gentle nudge → pause/play pulse →
// live-edge seek → onError (app rebuilds). A nudge/seek WE perform must
// not count as recovery — only the playhead advancing on its own does.

describe('playhead-wedge watchdog', () => {
    function wedgeSetup() {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[5, 25]]);
        video.currentTime = 10;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        (adapter as any).playTriggered = true;
        const wedges: any[] = [];
        const errors: Error[] = [];
        (adapter as any).onWedge = (info: any) => wedges.push(info);
        adapter.onError = (e) => errors.push(e);
        const check = (nowMs: number) => (adapter as any).checkPlayheadWedge(nowMs);
        return { adapter, video, wedges, errors, check };
    }

    it('reports only performed watchdog recoveries after each action, leaving diagnostics intact', () => {
        const { adapter, video, wedges, errors, check } = wedgeSetup();
        const actions: unknown[] = [];
        const positions: number[] = [], playCalls: number[] = [];
        (adapter as any).onPlayheadRecovery = (info: unknown) => {
            actions.push(info); positions.push(video.currentTime); playCalls.push(video.playCalls);
        };
        check(0); check(1_000); check(3_600);
        expect(actions).toEqual([{ rung: 1, method: 'nudge' }]);
        check(4_600); check(6_300);
        expect(actions).toHaveLength(2);
        check(7_300); check(9_000);
        expect(actions).toEqual([
            { rung: 1, method: 'nudge' }, { rung: 2, method: 'pulse' }, { rung: 3, method: 'seek' },
        ]);
        check(10_000); check(11_700);
        expect(positions).toEqual([10.1, 10.1, 23]);
        expect(playCalls).toEqual([0, 1, 1]);
        expect(actions).toHaveLength(3); // fatal rung 4 is not a recovery action
        expect(errors).toHaveLength(1);
        expect(wedges.map(w => w.rung)).toEqual([1, 2, 3, 4]);
        adapter.destroy();
        expect((adapter as any).onPlayheadRecovery).toBeNull();
    });

    it.each([1, 2, 3])('does not report rung %s when diagnostics invalidate recovery', rung => {
        const { adapter, video, wedges, check } = wedgeSetup();
        const action = vi.fn();
        (adapter as any).onPlayheadRecovery = action;
        check(0); check(1_000);
        (adapter as any).wedgeRung = rung - 1;
        adapter.onWedge = info => { wedges.push(info); video.paused = true; };
        check(3_600);
        expect(wedges.map(w => w.rung)).toEqual([rung]);
        expect(action).not.toHaveBeenCalled();
        expect(video.currentTime).toBe(10);
        adapter.destroy();
    });

    it.each([[1, 0.05], [1, 0.01], [3, 1]])('does not report non-acting rung %s with %ss ahead', (rung, ahead) => {
        const { adapter, video, wedges, check } = wedgeSetup();
        const action = vi.fn();
        (adapter as any).onPlayheadRecovery = action;
        check(0); check(1_000);
        const internal = adapter as any;
        internal.wedgeRung = rung - 1;
        // Exercise the final target guard independently of detection's coverage floor.
        internal.fireWedgeRung(3_600, 10, adapter.getVideoPlaybackQuality(), null, false, ahead, false, internal.bufferGen);
        expect(wedges.map(w => w.rung)).toEqual([rung]);
        expect(video.currentTime).toBe(10);
        expect(action).not.toHaveBeenCalled();
        adapter.destroy();
    });

    it('nudges currentTime +0.1 after the playhead is frozen ~2.5s', () => {
        const { video, wedges, check } = wedgeSetup();
        check(0);      // baseline observation
        check(1_000);  // frozen — starts the freeze timer
        check(2_000);  // still under threshold
        expect(video.currentTime).toBe(10);

        check(3_600);  // frozen ≥2.5s → rung 1: gentle nudge
        expect(video.currentTime).toBeCloseTo(10.1, 5);
        expect(wedges).toHaveLength(1);
        expect(wedges[0]).toMatchObject({ rung: 1, readyState: 4, paused: false });
        expect(wedges[0].decodedFrames).toBe(100);
    });

    it.each(['readiness', 'pause', 'seek', 'coverage'])('restarts the freeze after pending work masks %s', (cause) => {
        const { adapter, video, wedges, check } = wedgeSetup();
        let pending = false;
        // Control native work independently of element eligibility.
        (adapter as unknown as { hasPendingNativeWork(): boolean }).hasPendingNativeWork = () => pending;
        try {
            check(0); check(1_000);
            pending = true;
            if (cause === 'readiness') video.readyState = 2;
            if (cause === 'pause') video.paused = true;
            if (cause === 'seek') video.seeking = true;
            if (cause === 'coverage') video.buffered = makeTimeRanges([[5, 10.5]]);
            check(2_000); check(4_000);
            pending = false;
            video.readyState = 4; video.paused = false; video.seeking = false;
            video.buffered = makeTimeRanges([[5, 25]]);
            check(4_100);
            expect(wedges).toHaveLength(0);
            expect(video.currentTime).toBe(10);
            check(6_599);
            expect(wedges).toHaveLength(0);
            check(6_600);
            expect(wedges).toHaveLength(1);
        } finally { adapter.destroy(); }
    });

    it('an append in flight holds the nudge without restarting the freeze timer', () => {
        // Frequent appends hold recovery without erasing a continuous freeze.
        const { adapter, video, wedges, check } = wedgeSetup();
        let pending = false;
        (adapter as any).hasPendingNativeWork = () => pending;
        check(0);
        check(1_000);                       // freeze timer starts
        pending = true;
        check(2_000); check(3_000); check(3_600);
        expect(wedges).toHaveLength(0);     // never acts while work is pending
        expect(video.currentTime).toBe(10);
        pending = false;
        check(3_700);                       // first idle check, frozen 2.7 s
        expect(wedges).toHaveLength(1);
        expect(video.currentTime).toBeCloseTo(10.1, 5);
    });

    it('stays quiet when the playhead is advancing', () => {
        const { video, wedges, check } = wedgeSetup();
        check(0);
        video.currentTime = 10.5;
        check(1_000);
        video.currentTime = 11.0;
        check(3_600);
        expect(wedges).toHaveLength(0);
        expect(video.currentTime).toBe(11.0);
    });

    it('stays quiet when paused, seeking, low readyState, or no buffer ahead', () => {
        const { video, wedges, check } = wedgeSetup();
        video.paused = true;
        check(0); check(1_000); check(3_600);
        expect(wedges).toHaveLength(0);

        video.paused = false;
        video.seeking = true;
        check(4_000); check(5_000); check(7_600);
        expect(wedges).toHaveLength(0);

        video.seeking = false;
        video.readyState = 2;
        check(8_000); check(9_000); check(11_600);
        expect(wedges).toHaveLength(0);

        video.readyState = 4;
        video.currentTime = 24.5; // only 0.5s ahead in [5,25] — below the 1s floor
        check(12_000); check(13_000); check(15_600);
        expect(wedges).toHaveLength(0);
    });

    it('escalates: nudge → pause/play pulse → live-edge seek → onError', () => {
        const { video, wedges, errors, check } = wedgeSetup();
        check(0);
        check(1_000);          // freeze timer starts
        check(3_600);          // rung 1: nudge
        expect(video.currentTime).toBeCloseTo(10.1, 5);

        // Still frozen (our own nudge must NOT count as recovery).
        check(4_600);
        check(6_300);          // rung 2: pause/play pulse
        expect(video.pauseCalls).toBe(1);
        expect(video.playCalls).toBe(1);

        check(7_300);
        check(9_000);          // rung 3: live-edge seek (range end − targetAheadSec 2 → 23)
        expect(video.currentTime).toBeCloseTo(23, 5);

        check(10_000);
        check(11_700);         // rung 4: surface error — app rebuilds
        expect(errors).toHaveLength(1);
        expect(errors[0]!.message).toMatch(/wedge/i);
        // The final rung must be DISTINGUISHABLE from ordinary decode errors
        // so @openmoq/player can escalate it to a fatal (the app rebuild path).
        expect(errors[0]!.name).toBe('PlayheadWedgeError');

        expect(wedges.map((w) => w.rung)).toEqual([1, 2, 3, 4]);
        // Ladder exhausted — no further actions or duplicate errors.
        check(12_700); check(14_400);
        expect(errors).toHaveLength(1);
    });

    it('rung 2 does NOT leave the element playing when intent is withdrawn mid-pulse', async () => {
        // The pulse's play() is pending across turns, so a pause landing in
        // that window must still win — the same hole as startup, on the
        // recovery path.
        const { adapter, video, check } = wedgeSetup();
        let releasePlay: (() => void) | null = null;
        video.deferPlay = () => new Promise<void>((resolve) => { releasePlay = resolve; });
        check(0);
        check(1_000);
        check(3_600);          // rung 1
        check(4_600);
        check(6_300);          // rung 2: pause/play pulse
        expect(video.pauseCalls).toBe(1);
        expect(releasePlay).not.toBeNull();   // play() is pending

        adapter.setPlaybackIntent(false);     // player paused mid-pulse
        releasePlay!();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(video.paused).toBe(true);
    });

    it('rung 2 does NOT leave the element playing after destroy() mid-pulse', async () => {
        const { adapter, video, check } = wedgeSetup();
        let releasePlay: (() => void) | null = null;
        video.deferPlay = () => new Promise<void>((resolve) => { releasePlay = resolve; });
        check(0); check(1_000); check(3_600); check(4_600);
        check(6_300);          // rung 2
        expect(releasePlay).not.toBeNull();

        adapter.destroy();
        releasePlay!();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(video.paused).toBe(true);
    });

    it('organic playhead movement resets the ladder', () => {
        const { video, wedges, check } = wedgeSetup();
        check(0);
        check(1_000);
        check(3_600);          // rung 1: nudge to 10.1
        expect(wedges).toHaveLength(1);

        video.currentTime = 12.0; // playback resumed BY ITSELF
        check(4_600);

        // New wedge episode later starts back at rung 1 (the gentle nudge).
        check(5_600);          // frozen again — freeze timer restarts
        check(8_200);
        expect(wedges).toHaveLength(2);
        expect(wedges[1].rung).toBe(1);
        expect(video.currentTime).toBeCloseTo(12.1, 5);
    });

    it('destroy() stops the watchdog interval', async () => {
        const { adapter } = wedgeSetup();
        adapter.destroy();
        expect((adapter as any).wedgeTimer).toBeNull();
    });

    it('the behind-live chase never seeks a PAUSED element', async () => {
        // Observed in the field: Safari pauses muted background-tab videos;
        // the chase then seek-dragged the paused playhead for minutes
        // (t=97 → t=592) — pure churn in the background, and in the
        // foreground each seek paints one frame: the "slideshow". A paused
        // element must be left alone; the chase catches up after resume.
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges([[5, 40]]);
        video.currentTime = 10; // 30s behind — far over the 15s cap
        video.paused = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        (adapter as any).playTriggered = true;

        (adapter as any).maybeChaseLiveEdge();
        expect(video.currentTime).toBe(10); // untouched while paused

        video.paused = false;
        (adapter as any).maybeChaseLiveEdge();
        expect(video.currentTime).toBeCloseTo(38, 5); // resumes → chase works again
    });

    it('a behind-live chase seek does not reset the ladder (the slideshow tripwire)', () => {
        // This exact interaction caused the original symptom: the chase seek
        // moved currentTime every ~15s, which would read as "organic playhead
        // movement" and restart the ladder forever — nudge, chase, nudge,
        // chase — never reaching the rebuild rung.
        const { adapter, video, wedges, check } = wedgeSetup();
        video.buffered = makeTimeRanges([[5, 40]]); // 30s ahead → chase-eligible (cap 15)
        check(0);
        check(1_000);
        check(3_600);          // rung 1: nudge → 10.1
        expect(wedges.map((w) => w.rung)).toEqual([1]);

        // Burst-fed buffer trips the behind-live chase: seek to end − 2 = 38.
        (adapter as any).maybeChaseLiveEdge();
        expect(video.currentTime).toBeCloseTo(38, 5);

        // Still frozen at the chase landing — the ladder must CONTINUE.
        check(4_600);
        check(6_300);          // rung 2: pause/play pulse (NOT a fresh rung-1 nudge)
        expect(wedges.map((w) => w.rung)).toEqual([1, 2]);
        expect(video.pauseCalls).toBe(1);
    });
});

// ─── CMAF bootstrap hardening (codec support + init contract) ─────────
//
// initialize() must never quietly produce SourceBuffers that cannot work:
// an unsupported codec string or a zero-byte init entry are loud errors,
// not silent black screens.

describe('initialize() bootstrap validation (all-or-nothing)', () => {
    it('rejects an unsupported codec: returns false, named error, NO SourceBuffers created', async () => {
        (globalThis.MediaSource as any).isTypeSupported =
            (mime: string) => !mime.includes('avc1.BAD');
        try {
            const video = new MockVideoElement();
            const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
            const errors: Error[] = [];
            adapter.onError = (e) => errors.push(e);
            const ok = adapter.initialize({ video: { codec: 'avc1.BAD', initData: makeInit(1, 100) } });
            currentMs.open();
            await Promise.resolve(); await Promise.resolve();

            expect(ok).toBe(false);
            expect(errors.length).toBeGreaterThanOrEqual(1);
            expect(errors[0]!.name).toBe('CodecUnsupportedError');
            expect(errors[0]!.message).toContain('avc1.BAD'); // names the exact mime
            expect(currentMs.addSourceBufferCalls).toHaveLength(0); // nothing created
        } finally {
            delete (globalThis.MediaSource as any).isTypeSupported;
        }
    });

    it('rejects a zero-byte init entry: returns false, no SourceBuffers, no appends', async () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const errors: Error[] = [];
        adapter.onError = (e) => errors.push(e);
        const ok = adapter.initialize({ video: { codec: 'avc1.42c01e', initData: new Uint8Array(0) } });
        currentMs.open();
        await Promise.resolve(); await Promise.resolve();

        expect(ok).toBe(false);
        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0]!.message).toMatch(/init/i);
        expect(currentMs.addSourceBufferCalls).toHaveLength(0);
        expect(currentMs.videoBuffer.appendedPayloads).toHaveLength(0);
    });

    it('mixed valid video + invalid audio rejects the WHOLE config — no partial video SourceBuffer', async () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        const errors: Error[] = [];
        adapter.onError = (e) => errors.push(e);
        const ok = adapter.initialize({
            video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: new Uint8Array(0) }, // broken entry
        });
        currentMs.open();
        await Promise.resolve(); await Promise.resolve();

        expect(ok).toBe(false);
        expect(currentMs.addSourceBufferCalls).toHaveLength(0); // not even the valid track
        expect(currentMs.videoBuffer.appendedPayloads).toHaveLength(0);
    });

    it('stays un-latched after rejection: a corrected initialize() then succeeds normally', async () => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.onError = () => { /* swallow the expected rejection error */ };
        const initData = makeInit(1, 100);

        expect(adapter.initialize({ video: { codec: 'avc1.42c01e', initData: new Uint8Array(0) } }))
            .toBe(false);
        // Corrected config on the SAME adapter must succeed (no latch from the failure).
        expect(adapter.initialize({ video: { codec: 'avc1.42c01e', initData } })).toBe(true);
        currentMs.open();
        await Promise.resolve(); await Promise.resolve();

        expect(currentMs.addSourceBufferCalls).toHaveLength(1);
        expect(currentMs.videoBuffer.appendedPayloads[0]).toEqual(initData); // init appended
    });
});

// ─── MediaSource implementation selection ────────────────────────
//
// Safari exposes BOTH ManagedMediaSource and MediaSource on desktop/iPad, and
// only ManagedMediaSource on iPhone. Selection is capability-based (no UA
// sniffing): `auto`/`managed` prefer ManagedMediaSource where both exist, and
// `standard` prefers standard MediaSource. Every preference falls back rather
// than failing, so a device exposing only one implementation still plays.
// The explicit preferences exist for investigation — a desktop-Safari A/V
// problem reproduced under BOTH implementations, so neither is a known-good.

describe('MseMediaSource — MediaSource implementation selection', () => {
    /** Stub both constructors; each returns its own distinguishable instance. */
    function stubBoth(): { managed: MockMediaSource; standard: MockMediaSource } {
        const managed = new MockMediaSource();
        const standard = new MockMediaSource();
        vi.stubGlobal('ManagedMediaSource', class { constructor() { return managed; } });
        vi.stubGlobal('MediaSource', class { constructor() { return standard; } });
        return { managed, standard };
    }
    const makeVideo = () => new MockVideoElement() as unknown as HTMLVideoElement;

    it('reports the rejected codec for the selected language before allocating either buffer', () => {
        const managed = new MockMediaSource();
        vi.stubGlobal('MediaSource', undefined);
        vi.stubGlobal('ManagedMediaSource', class {
            constructor() { return managed; }
            static isTypeSupported(mime: string) { return !mime.includes('opus'); }
        });
        const selected = composeSelection({
            version: 1,
            tracks: [
                { name: 'video', role: 'video', codec: 'avc1.4d401e', packaging: 'cmaf', isLive: true },
                { name: 'nl', role: 'audio', codec: 'opus', lang: 'nl', altGroup: 2, packaging: 'cmaf', isLive: true },
                { name: 'en', role: 'audio', codec: 'mp4a.40.2', lang: 'en', altGroup: 2, packaging: 'cmaf', isLive: true },
            ],
        }, { catalogNamespace: 'live/test', controller: new QualityController(), audioConstraints: { lang: 'nl' } });
        if (!selected.ok || selected.video.state !== 'selected' || selected.audio.state !== 'selected') {
            throw new Error('Expected the declared Dutch track and video');
        }
        const adapter = new MseMediaSource(makeVideo());
        const errors: Error[] = [];
        adapter.onError = error => errors.push(error);
        try {
            expect(adapter.initialize({
                video: { codec: selected.video.track.track.codec!, initData: makeInit(1, 100) },
                audio: { codec: selected.audio.track.track.codec!, initData: makeInit(2, 100) },
            })).toBe(false);
            expect(errors.map(error => error.name)).toEqual(['CodecUnsupportedError']);
            expect(errors[0]!.message).toContain('opus');
            managed.open();
            expect(managed.addSourceBufferCalls).toHaveLength(0);
        } finally {
            adapter.destroy();
        }
    });

    it('checks both codecs on a managed-only iPhone before creating any buffers', () => {
        const managed = new MockMediaSource();
        const calls: string[] = [];
        class Managed {
            constructor() { return managed; }
            static isTypeSupported(mime: string) {
                expect(this).toBe(Managed);
                calls.push(mime);
                return !mime.includes('opus');
            }
        }
        vi.stubGlobal('MediaSource', undefined);
        vi.stubGlobal('ManagedMediaSource', Managed);
        const adapter = new MseMediaSource(makeVideo());
        const errors: Error[] = [];
        adapter.onError = error => errors.push(error);
        const video = { codec: 'av01.0.08M.10', initData: makeInit(1, 100) };
        try {
            expect(adapter.initialize({ video, audio: { codec: 'opus', initData: makeInit(2, 100) } })).toBe(false);
            expect(calls).toEqual(['video/mp4; codecs="av01.0.08M.10"', 'audio/mp4; codecs="opus"']);
            expect(errors.map(error => error.name)).toEqual(['CodecUnsupportedError']);
            managed.open();
            expect(managed.addSourceBufferCalls).toHaveLength(0);
            expect(adapter.initialize({ video, audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100) } })).toBe(true);
            expect(calls).toContain('audio/mp4; codecs="mp4a.40.2"');
            expect(managed.addSourceBufferCalls).toHaveLength(2);
        } finally {
            adapter.destroy();
        }
    });

    it('auto prefers ManagedMediaSource when both exist (srcObject attachment)', () => {
        const { managed } = stubBoth();
        const video = makeVideo();
        const adapter = new MseMediaSource(video);
        expect(adapter.selectedImplementation).toBe('managed');
        expect(adapter.implementationRequested).toBe('auto');
        // MMS attaches via srcObject and requires disableRemotePlayback.
        expect((video as unknown as { srcObject: unknown }).srcObject).toBe(managed);
        expect(video.disableRemotePlayback).toBe(true);
    });

    it('auto falls back to standard MediaSource when MMS is absent (Chrome)', () => {
        vi.stubGlobal('ManagedMediaSource', undefined);
        const video = makeVideo();
        const adapter = new MseMediaSource(video);
        expect(adapter.selectedImplementation).toBe('standard');
        expect(adapter.implementationRequested).toBe('auto');
        expect(video.src).toBe('blob:mock');
    });

    it('standard uses MediaSource when both exist', () => {
        const { standard } = stubBoth();
        const video = makeVideo();
        const adapter = new MseMediaSource(video, { mseImplementation: 'standard' });
        expect(adapter.selectedImplementation).toBe('standard');
        expect(adapter.implementationRequested).toBe('standard');
        // Standard MediaSource attaches via object URL, NOT srcObject.
        expect((video as unknown as { srcObject: unknown }).srcObject).toBeNull();
        expect(video.src).toBe('blob:mock');
        expect(standard).toBeDefined();
    });

    it('managed explicitly prefers ManagedMediaSource when both exist', () => {
        const { managed } = stubBoth();
        const video = makeVideo();
        const adapter = new MseMediaSource(video, { mseImplementation: 'managed' });
        expect(adapter.selectedImplementation).toBe('managed');
        expect(adapter.implementationRequested).toBe('managed'); // recorded as asked, not coerced to auto
        expect((video as unknown as { srcObject: unknown }).srcObject).toBe(managed);
    });

    it('managed falls back to standard MediaSource when MMS is absent (Chrome)', () => {
        vi.stubGlobal('ManagedMediaSource', undefined);
        const adapter = new MseMediaSource(makeVideo(), { mseImplementation: 'managed' });
        expect(adapter.selectedImplementation).toBe('standard');
        expect(adapter.implementationRequested).toBe('managed');
    });

    it('standard falls back to ManagedMediaSource when standard is absent (iPhone)', () => {
        // iPhone Safari ships ManagedMediaSource only — an explicit preference
        // must not make an otherwise-playable device unplayable.
        const managed = new MockMediaSource();
        vi.stubGlobal('ManagedMediaSource', class { constructor() { return managed; } });
        vi.stubGlobal('MediaSource', undefined);
        const adapter = new MseMediaSource(makeVideo(), { mseImplementation: 'standard' });
        expect(adapter.selectedImplementation).toBe('managed');
        expect(adapter.implementationRequested).toBe('standard');
    });

    it('still throws when NEITHER implementation exists (unchanged contract)', () => {
        vi.stubGlobal('ManagedMediaSource', undefined);
        vi.stubGlobal('MediaSource', undefined);
        expect(() => new MseMediaSource(makeVideo())).toThrow(/Neither MediaSource nor ManagedMediaSource/);
        expect(() => new MseMediaSource(makeVideo(), { mseImplementation: 'standard' }))
            .toThrow(/Neither MediaSource nor ManagedMediaSource/);
    });

    // ── Attachment is INDEPENDENT of implementation ──────────────
    //
    // These two were previously coupled (standard→object URL, managed→
    // srcObject), so a standard-vs-managed comparison silently varied both and
    // could not distinguish a ManagedMediaSource problem from an attachment
    // one. Defaults are preserved exactly; explicit modes never fall back.

    it('auto attachment preserves the historical pairing for BOTH implementations', () => {
        const { managed } = stubBoth();
        // standard + auto → object URL
        const v1 = makeVideo();
        const a1 = new MseMediaSource(v1, { mseImplementation: 'standard' });
        expect(a1.selectedAttachment).toBe('object-url');
        expect(a1.attachmentRequested).toBe('auto');
        expect(v1.src).toBe('blob:mock');
        expect((v1 as unknown as { srcObject: unknown }).srcObject).toBeNull();
        // managed + auto → srcObject
        const v2 = makeVideo();
        const a2 = new MseMediaSource(v2, { mseImplementation: 'managed' });
        expect(a2.selectedAttachment).toBe('src-object');
        expect((v2 as unknown as { srcObject: unknown }).srcObject).toBe(managed);
    });

    it('managed + object-url constructs ManagedMediaSource but attaches by object URL', () => {
        const { managed } = stubBoth();
        const video = makeVideo();
        const adapter = new MseMediaSource(video, { mseImplementation: 'managed', mseAttachment: 'object-url' });
        expect(adapter.selectedImplementation).toBe('managed'); // MMS is in use…
        expect(adapter.selectedAttachment).toBe('object-url');  // …via an object URL
        expect(video.src).toBe('blob:mock');
        expect((video as unknown as { srcObject: unknown }).srcObject).toBeNull();
        expect(managed).toBeDefined();
    });

    it('managed + src-object constructs ManagedMediaSource and attaches by srcObject', () => {
        const { managed } = stubBoth();
        const video = makeVideo();
        const adapter = new MseMediaSource(video, { mseImplementation: 'managed', mseAttachment: 'src-object' });
        expect(adapter.selectedImplementation).toBe('managed');
        expect(adapter.selectedAttachment).toBe('src-object');
        expect((video as unknown as { srcObject: unknown }).srcObject).toBe(managed);
        expect(video.src).toBe('');
    });

    it('BOTH managed attachment modes set disableRemotePlayback', () => {
        for (const mode of ['object-url', 'src-object'] as const) {
            stubBoth();
            const video = makeVideo();
            new MseMediaSource(video, { mseImplementation: 'managed', mseAttachment: mode });
            expect(video.disableRemotePlayback, mode).toBe(true);
        }
    });

    it('standard + object-url works with remote playback default AND disabled', () => {
        // Default: the adapter does not touch the flag for standard.
        stubBoth();
        const v1 = makeVideo();
        const a1 = new MseMediaSource(v1, { mseImplementation: 'standard', mseAttachment: 'object-url' });
        expect(a1.selectedAttachment).toBe('object-url');
        expect(v1.disableRemotePlayback).toBe(false);
        // Pre-set by the caller (the ?mseremote=disabled control): preserved.
        stubBoth();
        const v2 = makeVideo();
        v2.disableRemotePlayback = true;
        const a2 = new MseMediaSource(v2, { mseImplementation: 'standard', mseAttachment: 'object-url' });
        expect(a2.selectedAttachment).toBe('object-url');
        expect(v2.disableRemotePlayback).toBe(true);
        expect(v2.src).toBe('blob:mock');
    });

    it('an explicit attachment mode THROWS rather than silently falling back', () => {
        // src-object requested but unsupported by the element.
        stubBoth();
        // An element without srcObject at all (older engines).
        const noSrcObject = new MockVideoElement();
        delete (noSrcObject as unknown as Record<string, unknown>)['srcObject'];
        expect(() => new MseMediaSource(noSrcObject as unknown as HTMLVideoElement, { mseAttachment: 'src-object' }))
            .toThrow(/src-object.*srcObject is unavailable/);
        // object-url requested but createObjectURL unavailable.
        stubBoth();
        vi.stubGlobal('URL', {});
        expect(() => new MseMediaSource(makeVideo(), { mseAttachment: 'object-url' }))
            .toThrow(/object-url.*createObjectURL is unavailable/);
    });

    it('attachment selection does not disturb initialize/sourceopen/init append', async () => {
        // managed + object-url must behave identically through init.
        const { managed } = stubBoth();
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {
            mseImplementation: 'managed', mseAttachment: 'object-url',
        });
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        managed.open();
        await flush();
        expect(managed.addSourceBufferCalls).toEqual(['video/mp4; codecs="avc1.42c01e"']);
        expect(managed.videoBuffer.appendedPayloads.length).toBe(1); // init segment appended
    });

    it('selection does not disturb init/sourceopen behavior', async () => {
        // Same initialize() + sourceopen flow as the default harness, but with
        // the standard implementation forced: SourceBuffer creation and the init
        // append must be identical.
        const { standard } = stubBoth();
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, { mseImplementation: 'standard' });
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        standard.open();
        await flush();
        expect(standard.addSourceBufferCalls).toEqual(['video/mp4; codecs="avc1.42c01e"']);
        expect(standard.videoBuffer.appendedPayloads.length).toBe(1); // init segment appended
    });
});

// ─── Startup lifecycle: position, THEN play ──────────────────────
//
// Assigning currentTime begins an asynchronous seek. Playing before it settles
// races the element's own positioning — a race that only became the normal
// startup path once a nonzero start position became normal. These pin the
// owned, cancellable transaction: at most one seek and one play, no play into
// an unresolved seek, and nothing survives cancellation.

describe('MseMediaSource — startup positioning lifecycle', () => {
    /** Ready adapter whose next append triggers startup at `ranges`. */
    async function startupHarness(
        ranges: readonly [number, number][],
        opts: MseMediaSourceOptions = {},
    ) {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true; // startup tests need the real seek lifecycle
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, opts);
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        video.buffered = makeTimeRanges(ranges);
        const playSpy = vi.spyOn(video, 'play');
        let nextBmd = 0;
        const append = (bmd?: number) => {
            const b = bmd ?? nextBmd;
            nextBmd = b + 100;
            adapter.appendChunk(
                'video', makeSegment({ bmd: b, defaultDur: 100, sampleCount: 1 }), 'track1');
        };
        return { adapter, video, playSpy, append };
    }
    /** Mirrors the module-private STARTUP_SEEK_TIMEOUT_MS in mse-adapter.ts. */
    const STARTUP_SEEK_TIMEOUT_MS = 2000;
    /** Several microtask turns — the startup chain awaits seek then play. */
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

    it('does NOT call play() before the startup seek settles', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            video.autoFireSeeked = false; // seek issued, never settles
            append();
            await settle();
            expect(video.currentTime).toBe(2.73); // positioned…
            expect(video.seeking).toBe(true);     // …still seeking…
            expect(playSpy).not.toHaveBeenCalled(); // …so NOT played
            adapter.destroy(); // cancel before the timer can fire (no leaked timer)
        } finally { vi.useRealTimers(); }
    });

    it('plays once the seek settles', async () => {
        const { video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        append();
        await settle();
        expect(video.currentTime).toBe(2.73);
        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('repeated drains DURING an outstanding seek produce ONE seek and ONE play', async () => {
        const { video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        // Hold the seek open so the interleaving is real: startup is parked in
        // `positioning` while further drains arrive. (Appending alone would
        // serialize through the SourceBuffer queue and finish before the seek,
        // which is why the earlier version of this test proved nothing.)
        video.autoFireSeeked = false;
        append();
        await settle();
        expect(video.seekCount).toBe(1);          // positioning started
        expect(playSpy).not.toHaveBeenCalled();   // parked, not played

        // Now drive several more drains while the seek is STILL pending.
        append(); await settle();
        append(); await settle();
        video.fire('updateend');
        await settle();
        expect(video.seekCount).toBe(1);          // no second seek
        expect(playSpy).not.toHaveBeenCalled();   // still parked

        // Settle the original seek — exactly one play results.
        video.seeking = false;
        video.fire('seeked');
        await settle();
        expect(video.seekCount).toBe(1);
        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('a timed-out UNRESOLVED seek must not play on a later drain', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            adapter.onError = () => { /* swallow the timeout report */ };
            video.autoFireSeeked = false; // seek never resolves; `seeking` stays true
            append();
            await settle();
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(playSpy).not.toHaveBeenCalled(); // timed out → no play

            // The retry trap: currentTime already EQUALS the target, so a naive
            // needsSeek check is false and startup would sail straight to play()
            // while the element is still seeking. It must re-await settlement.
            expect(video.currentTime).toBe(2.73);
            expect(video.seeking).toBe(true);
            append();
            await settle();
            expect(playSpy).not.toHaveBeenCalled(); // STILL no play

            // Only a genuine settlement may release startup.
            video.seeking = false;
            video.fire('seeked');
            await settle();
            expect(playSpy).toHaveBeenCalledTimes(1);
            adapter.destroy();
        } finally { vi.useRealTimers(); }
    });

    it('cancellation SETTLES the pending positioning promise (no orphan)', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, append } = await startupHarness([[2.73, 12.73]]);
            video.autoFireSeeked = false;
            append();
            await settle();
            expect(video.listenerCount('seeked')).toBe(1); // positioning in flight
            adapter.reset();
            await settle();
            // Listener + timer released, and the awaiting chain unwound rather
            // than hanging on a promise nobody will ever resolve.
            expect(video.listenerCount('seeked')).toBe(0);
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });

    it('a throwing onError cannot produce an unhandled rejection', async () => {
        vi.useFakeTimers();
        const unhandled: unknown[] = [];
        const onUnhandled = (e: PromiseRejectionEvent | unknown) => unhandled.push(e);
        process.on('unhandledRejection', onUnhandled);
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            adapter.onError = () => { throw new Error('consumer exploded'); };
            video.autoFireSeeked = false;
            append();
            await settle();
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(playSpy).not.toHaveBeenCalled();
            expect(unhandled).toEqual([]); // contained
            adapter.destroy();
        } finally {
            process.off('unhandledRejection', onUnhandled);
            vi.useRealTimers();
        }
    });

    it('a throwing currentTime setter leaks nothing and stays retryable', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            const errors: Error[] = [];
            adapter.onError = (e) => errors.push(e);
            video.throwOnSeek = new Error('seek refused by element');
            append();
            await settle();

            // Rejected — but nothing armed is left behind.
            expect(playSpy).not.toHaveBeenCalled();
            expect(video.listenerCount('seeked')).toBe(0);
            expect(vi.getTimerCount()).toBe(0);
            expect(errors.length).toBe(1); // exactly one report
            expect(errors[0]!.message).toMatch(/seek refused/);

            // …and a later valid attempt still starts.
            video.throwOnSeek = null;
            append();
            await settle();
            expect(playSpy).toHaveBeenCalledTimes(1);
            adapter.destroy();
        } finally { vi.useRealTimers(); }
    });

    it('a seeked that landed at the WRONG position does not release startup', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            adapter.onError = () => {};
            video.autoFireSeeked = false; // we drive `seeked` by hand
            append();
            await settle();
            expect(video.seekCount).toBe(1);

            // A superseding seek elsewhere (user scrub / recovery jump) settles
            // far from our target. It must NOT be mistaken for our positioning.
            video.seeking = false;
            (video as unknown as { _currentTime: number })._currentTime = 9.0;
            video.fire('seeked');
            await settle();
            expect(playSpy).not.toHaveBeenCalled();

            // Landing at the owned target does release it.
            (video as unknown as { _currentTime: number })._currentTime = 2.73;
            video.fire('seeked');
            await settle();
            expect(playSpy).toHaveBeenCalledTimes(1);
            adapter.destroy();
        } finally { vi.useRealTimers(); }
    });

    it('a throwing buffered accessor reports once and never rejects', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (e: unknown) => unhandled.push(e);
        process.on('unhandledRejection', onUnhandled);
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            const errors: Error[] = [];
            adapter.onError = (e) => { errors.push(e); throw new Error('consumer exploded too'); };
            Object.defineProperty(video, 'buffered', {
                configurable: true,
                get() { throw new Error('buffered accessor failed'); },
            });
            append();
            await settle();
            expect(playSpy).not.toHaveBeenCalled();
            expect(errors.length).toBe(1); // reported exactly once…
            expect(errors[0]!.message).toMatch(/buffered accessor failed/);
            expect(unhandled).toEqual([]); // …and the throwing consumer stayed contained
            adapter.destroy();
        } finally { process.off('unhandledRejection', onUnhandled); }
    });

    it('releases the seek listener and timer on timeout, reset, and destroy', async () => {
        vi.useFakeTimers();
        try {
            // timeout
            const a = await startupHarness([[2.73, 12.73]]);
            a.adapter.onError = () => {};
            a.video.autoFireSeeked = false;
            a.append();
            await settle();
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(a.video.listenerCount('seeked')).toBe(0);
            expect(vi.getTimerCount()).toBe(0);
            a.adapter.destroy();

            // destroy while positioning
            const b = await startupHarness([[2.73, 12.73]]);
            b.video.autoFireSeeked = false;
            b.append();
            await settle();
            b.adapter.destroy();
            await settle();
            expect(b.video.listenerCount('seeked')).toBe(0);
            expect(vi.getTimerCount()).toBe(0);
        } finally { vi.useRealTimers(); }
    });

    it('the zero-seek path plays WITHOUT waiting for seeked', async () => {
        // currentTime 0 already inside [0, 10] — no seek needed, so a browser
        // that never fires `seeked` must still start.
        const { video, playSpy, append } = await startupHarness([[0, 10]]);
        video.autoFireSeeked = false;
        append();
        await settle();
        expect(video.seekCount).toBe(0);
        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('a late seeked after reset() cannot start playback', async () => {
        const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        video.autoFireSeeked = false;
        append();
        await Promise.resolve(); // positioning in flight
        adapter.reset();
        video.fire('seeked'); // the superseded generation settles late
        await settle();
        expect(playSpy).not.toHaveBeenCalled();
    });

    it('a late seeked after destroy() cannot start playback', async () => {
        const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        video.autoFireSeeked = false;
        append();
        await Promise.resolve();
        adapter.destroy();
        video.fire('seeked');
        await settle();
        expect(playSpy).not.toHaveBeenCalled();
    });

    it('seek timeout PROCEEDS when the element settled at the target anyway', async () => {
        vi.useFakeTimers();
        try {
            const { video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            video.autoFireSeeked = false; // no event…
            append();
            await settle();
            video.seeking = false; // …but the element is idle at the target
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(playSpy).toHaveBeenCalledTimes(1);
        } finally { vi.useRealTimers(); }
    });

    it('seek timeout while STILL SEEKING reports an error and does not play', async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
            const errors: Error[] = [];
            adapter.onError = (e) => errors.push(e);
            video.autoFireSeeked = false; // seek never resolves — `seeking` stays true
            append();
            await settle();
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 100);
            for (let i = 0; i < 40; i++) await Promise.resolve();
            expect(playSpy).not.toHaveBeenCalled();
            expect(errors.length).toBe(1);
            expect(errors[0]!.message).toMatch(/did not settle/i);
        } finally { vi.useRealTimers(); }
    });

    it('preserves the autoplay ladder: unmuted rejected → muted retry succeeds', async () => {
        const { video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        video.rejectPlay = true; // first (unmuted) attempt rejects
        playSpy.mockImplementationOnce(async () => { throw new Error('autoplay blocked'); });
        append();
        await settle();
        expect(video.muted).toBe(true);
        expect(playSpy).toHaveBeenCalledTimes(2); // unmuted, then muted
    });

    it('a fully blocked autoplay stays retryable on a later drain', async () => {
        const { video, playSpy, append } = await startupHarness([[2.73, 12.73]]);
        video.rejectPlay = true; // both attempts reject
        append();
        await settle();
        const afterFirst = playSpy.mock.calls.length;
        expect(afterFirst).toBeGreaterThanOrEqual(2);
        // Next drain retries rather than latching a failed startup.
        video.rejectPlay = false;
        append();
        await settle();
        expect(playSpy.mock.calls.length).toBeGreaterThan(afterFirst);
    });

    it('removes the seek listener and timer on every outcome (no leaks)', async () => {
        const { video, append } = await startupHarness([[2.73, 12.73]]);
        const before = video.listenerCount('seeked');
        append();
        await settle();
        expect(video.listenerCount('seeked')).toBe(before); // settled → detached
    });
});

// ─── ManagedSourceBuffer observation (chronology only) ───────────
//
// `bufferedchange` and `updateend` are queued separately by MSE with NO
// guaranteed relative order. So the diagnostics record an append-only
// chronology — mutation-start, sync-failure, updateend, bufferedchange, each
// with a monotonic sequence number — and never assert which operation owns a
// buffered change. These tests drive both orderings to prove the log stays
// truthful either way. Playa has no eviction-triggered retrieval path, so no
// reconciliation policy is implemented until redelivery is evidenced.

describe('MseMediaSource — buffer-change chronology', () => {
    /** Collect every diagnostic line (format string + args joined). */
    function captureDiag(): { lines: string[]; restore: () => void } {
        const lines: string[] = [];
        // Interpolate as a console would: logDebug passes (format, ...args), so
        // joining raw args would leave %d/%s placeholders unsubstituted.
        const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
            lines.push(format(...(a as [unknown, ...unknown[]])));
        });
        return { lines, restore: () => spy.mockRestore() };
    }

    /** One parsed chronology record: its #seq and the fields we assert on. */
    interface Rec { seq: number; kind: string; op?: number; cause?: string; inflight?: string; lastDone?: string }
    /** Parse `[MSE] #<seq> <kind> …` records, ignoring other adapter logs. */
    function parse(lines: readonly string[]): Rec[] {
        const out: Rec[] = [];
        for (const l of lines) {
            const m = /\[MSE\] #(\d+) (\S+)/.exec(l);
            if (!m) continue;
            const rec: Rec = { seq: Number(m[1]), kind: m[2]! };
            const op = /\bop=(\d+)/.exec(l);
            if (op) rec.op = Number(op[1]);
            const cause = /mutation-start op=\d+ \S+ (\S+)/.exec(l);
            if (cause) rec.cause = cause[1]!;
            const inf = /\binflight=(\S+)/.exec(l);
            if (inf) rec.inflight = inf[1]!;
            const ld = /\blastDone=(\S+)/.exec(l);
            if (ld) rec.lastDone = ld[1]!;
            out.push(rec);
        }
        return out;
    }
    const seg = (bmd: number) => makeSegment({ bmd, defaultDur: 100, sampleCount: 5 });

    it('records bufferedchange BEFORE updateend without claiming ownership', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            adapter.appendChunk('video', seg(0), 'track1');
            vsb.dispatch(Object.assign(new Event('bufferedchange'), {
                addedRanges: makeTimeRanges([[0, 2]]), removedRanges: makeTimeRanges([]),
            }));
            await flush();
            const recs = parse(cap.lines);
            // The harness's init-append already ran, so take the LAST start.
            const start = recs.filter((r) => r.kind === 'mutation-start').pop()!;
            const bc = recs.find((r) => r.kind === 'bufferedchange')!;
            const ue = recs.filter((r) => r.kind === 'updateend' && r.op === start.op).pop()!;
            expect(start).toBeDefined();
            // EXACT ids: the change saw that operation still in flight, and the
            // completion that followed is the SAME operation.
            expect(bc.inflight).toBe(`${start.op}/append`);
            // The in-flight op has NOT completed, so it cannot be lastDone.
            expect(bc.lastDone).not.toBe(String(start.op));
            expect(ue.op).toBe(start.op);
            // Monotonic, and in the order this test drove them.
            expect(start.seq).toBeLessThan(bc.seq);
            expect(bc.seq).toBeLessThan(ue.seq);
        } finally { cap.restore(); }
    });

    it('records updateend BEFORE bufferedchange without mis-crediting the next op', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            adapter.appendChunk('video', seg(0), 'track1');
            await flush(); // updateend lands FIRST
            // The delayed change arrives after the next append has begun.
            adapter.appendChunk('video', seg(500), 'track1');
            vsb.dispatch(Object.assign(new Event('bufferedchange'), {
                addedRanges: makeTimeRanges([[0, 2]]), removedRanges: makeTimeRanges([]),
            }));
            await flush();
            const recs = parse(cap.lines);
            const starts = recs.filter((r) => r.kind === 'mutation-start');
            const oldOp = starts[0]!.op!;
            const newOp = starts[1]!.op!;
            expect(newOp).toBeGreaterThan(oldOp);
            const firstUe = recs.find((r) => r.kind === 'updateend')!;
            const bc = recs.filter((r) => r.kind === 'bufferedchange').pop()!;
            expect(firstUe.op).toBe(oldOp);            // the OLD op completed first
            // The delayed change straddles two operations: the NEW one is still
            // running and the OLD one has finished. Reported as context — the log
            // does not claim either caused it.
            expect(bc.inflight).toBe(`${newOp}/append`);
            expect(bc.lastDone).toBe(String(oldOp));
            expect(firstUe.seq).toBeLessThan(bc.seq); // ordering as driven
        } finally { cap.restore(); }
    });

    it('records a synchronous append failure so no operation dangles', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            vsb.throwNextAppend = new Error('append refused');
            adapter.appendChunk('video', seg(0), 'track1');
            await flush();
            const start = cap.lines.find((l) => l.includes('mutation-start'));
            const fail = cap.lines.find((l) => l.includes('mutation-sync-failure'));
            expect(start).toBeDefined();
            expect(fail).toBeDefined();
            expect(fail).toContain('append refused');
        } finally { cap.restore(); }
    });

    it('marks a late event from a SUPERSEDED buffer after reset()', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            adapter.reset();
            vsb.dispatch(Object.assign(new Event('bufferedchange'), {
                addedRanges: makeTimeRanges([]), removedRanges: makeTimeRanges([[0, 2]]),
            }));
            await flush();
            expect(cap.lines.find((l) => l.includes('reset (buffer generation'))).toBeDefined();
            const bc = cap.lines.find((l) => l.includes('bufferedchange'))!;
            expect(bc).toContain('SUPERSEDED'); // not read as current state
        } finally { cap.restore(); }
    });

    it('a superseded buffer\'s late updateend must not touch the replacement', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            // An append is in flight when reset() replaces the buffer set.
            adapter.appendChunk('video', seg(0), 'track1');
            adapter.reset();
            // Re-initialize: a NEW SourceBuffer becomes current.
            adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
            currentMs.open();
            await flush();
            const fresh = currentMs.videoBuffer;
            const appendsBefore = fresh.appendedPayloads.length;

            // The OLD buffer now completes. It must be ignored: completing an
            // operation on, committing ranges into, or draining the queue of the
            // replacement buffer would corrupt it.
            cap.lines.length = 0;
            vsb.fire('updateend');
            await flush();
            const recs = parse(cap.lines);
            expect(recs.some((r) => r.kind === 'updateend')).toBe(true);
            expect(cap.lines.some((l) => l.includes('SUPERSEDED'))).toBe(true);
            expect(fresh.appendedPayloads.length).toBe(appendsBefore); // queue untouched
        } finally { cap.restore(); }
    });

    it('records a synchronous FAILURE for a throwing remove (back-buffer evict)', async () => {
        const { adapter, video, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            // The back-buffer evict only runs after startup has played, so drive
            // startup to completion first (currentTime 0 is already inside the
            // range, so no seek is needed).
            video.modelSeekLifecycle = true;
            // Startup reads the ELEMENT's buffered; the evict reads the
            // SourceBuffer's. Both are needed here.
            video.buffered = makeTimeRanges([[0, 60]]);
            vsb.buffered = makeTimeRanges([[0, 60]]);
            adapter.appendChunk('video', seg(0), 'track1');
            for (let i = 0; i < 40; i++) await Promise.resolve();

            // Now the playhead is far enough ahead to trigger the evict, which throws.
            cap.lines.length = 0;
            video.currentTime = 50;
            vsb.throwNextRemove = new Error('remove refused');
            adapter.appendChunk('video', seg(500), 'track1');
            await flush();
            const recs = parse(cap.lines);
            // The throwing remove is its OWN operation; the append that follows
            // it is a separate one, so match on cause rather than recency.
            const evict = recs.find((r) => r.kind === 'mutation-start' && r.cause === 'back-buffer-remove');
            const fail = recs.find((r) => r.kind === 'mutation-sync-failure');
            expect(evict).toBeDefined();
            expect(fail).toBeDefined();
            // Every stamped operation ends in updateend OR sync-failure.
            expect(fail!.op).toBe(evict!.op);
            expect(cap.lines.some((l) => l.includes('remove refused'))).toBe(true);
        } finally { cap.restore(); }
    });

    it('a failed append records mutation-start < error < updateend, all op N', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        adapter.onError = () => { /* expected */ };
        const cap = captureDiag();
        try {
            vsb.errorNextAppend = true; // MSE §5.5.3: error, then updateend
            adapter.appendChunk('video', seg(0), 'track1');
            await flush();
            const recs = parse(cap.lines);
            const start = recs.filter((r) => r.kind === 'mutation-start' && r.cause === 'append').pop()!;
            const err = recs.find((r) => r.kind === 'sourcebuffer-error')!;
            const ue = recs.filter((r) => r.kind === 'updateend').pop()!;
            expect(start).toBeDefined();
            expect(err).toBeDefined();
            expect(ue).toBeDefined();
            // The SAME operation id runs through all three records…
            expect(err.op).toBe(start.op);
            expect(ue.op).toBe(start.op);
            // …in order, with updateend terminal and marked as an error outcome.
            expect(start.seq).toBeLessThan(err.seq);
            expect(err.seq).toBeLessThan(ue.seq);
            expect(cap.lines.some((l) => /updateend video op=\d+ error/.test(l))).toBe(true);
        } finally { cap.restore(); }
    });

    /** Replacement buffer holding REAL in-flight state: pending append + queued payload. */
    async function replacementWithPendingWork() {
        const { adapter, vsb: oldSb } = await makeReadyAdapter({ reorderWindowMs: 0 });
        adapter.debug = true;
        adapter.appendChunk('video', seg(0), 'track1'); // in flight on the OLD buffer
        adapter.reset();
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        const fresh = currentMs.videoBuffer;
        // A media append on the FRESH buffer, HELD in flight (updating stays
        // true), with a second payload queued behind it.
        fresh.autoComplete = false;
        adapter.appendChunk('video', seg(1000), 'trackNew', 7n);
        adapter.appendChunk('video', seg(2000), 'trackNew', 8n);
        const appendsBefore = fresh.appendedPayloads.length;
        expect(fresh.updating).toBe(true);              // genuinely in flight
        expect(fresh).not.toBe(oldSb);                  // distinct instances
        return { adapter, oldSb, fresh, appendsBefore };
    }

    it('a superseded updateend cannot commit, clear, or drain the replacement', async () => {
        const { adapter, oldSb, fresh, appendsBefore } = await replacementWithPendingWork();
        const cap = captureDiag();
        try {
            // The OLD buffer completes late. It must change nothing here.
            oldSb.fire('updateend');
            await flush();
            expect(cap.lines.some((l) => l.includes('SUPERSEDED'))).toBe(true);
            // The queued payload has NOT been drained into the fresh buffer…
            expect(fresh.appendedPayloads.length).toBe(appendsBefore);
            expect(fresh.updating).toBe(true);
            // …and crucially NOTHING was committed: without the guard the old
            // event would advance the replacement's group floor to 7.
            expect(adapter.getCommittedGroupFloor('video', 'trackNew')).toBeUndefined();

            // The FRESH buffer completes its FIRST append: group 7 commits and
            // the queued second payload drains (and is held in flight in turn).
            fresh.updating = false;
            fresh.fire('update');
            fresh.fire('updateend');
            await flush();
            expect(adapter.getCommittedGroupFloor('video', 'trackNew')).toBe(7n);
            expect(fresh.appendedPayloads.length).toBe(appendsBefore + 1);

            // Completing the second append commits group 8.
            fresh.autoComplete = true;
            fresh.updating = false;
            fresh.fire('update');
            fresh.fire('updateend');
            await flush();
            expect(adapter.getCommittedGroupFloor('video', 'trackNew')).toBe(8n);
        } finally { cap.restore(); }
    });

    it('a superseded ERROR cannot mark the replacement errored or surface onError', async () => {
        const { adapter, oldSb, fresh, appendsBefore } = await replacementWithPendingWork();
        const errors: Error[] = [];
        adapter.onError = (e) => errors.push(e);
        const cap = captureDiag();
        try {
            oldSb.fire('error');
            await flush();
            expect(cap.lines.some((l) => l.includes('sourcebuffer-error') && l.includes('SUPERSEDED'))).toBe(true);
            expect(errors).toEqual([]);                              // no error surfaced
            expect(fresh.appendedPayloads.length).toBe(appendsBefore); // nothing drained

            // The replacement is NOT marked errored: its own completion still
            // commits and drains normally.
            fresh.autoComplete = true;
            fresh.updating = false;
            fresh.fire('update');
            fresh.fire('updateend');
            await flush();
            expect(fresh.appendedPayloads.length).toBeGreaterThan(appendsBefore);
        } finally { cap.restore(); }
    });

    it('reset records mutation-cancelled for an in-flight operation', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            vsb.autoComplete = false; // hold the append in flight
            adapter.appendChunk('video', seg(0), 'track1');
            const started = parse(cap.lines).filter((r) => r.kind === 'mutation-start').pop()!;
            adapter.reset();
            const recs = parse(cap.lines);
            const cancelled = recs.find((r) => r.kind === 'mutation-cancelled')!;
            // Cancellation is the THIRD terminal outcome — the operation ends
            // with its id recorded, not by silently disappearing.
            expect(cancelled).toBeDefined();
            expect(cancelled.op).toBe(started.op);
            expect(cap.lines.some((l) => l.includes('reason=reset'))).toBe(true);
            expect(started.seq).toBeLessThan(cancelled.seq);
        } finally { cap.restore(); }
    });

    it('records endOfStream', async () => {
        const { adapter } = await makeReadyAdapter();
        adapter.debug = true;
        const cap = captureDiag();
        try {
            adapter.endOfStream();
            expect(cap.lines.find((l) => l.includes('endOfStream'))).toBeDefined();
        } finally { cap.restore(); }
    });

    it('reports added/removed/resulting ranges in the EXACT argument positions', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        const calls: unknown[][] = [];
        const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { calls.push(a); });
        try {
            vsb.buffered = makeTimeRanges([[4, 10]]);
            // A removal AND a larger addition in one event — the case an
            // aggregate would hide behind net growth.
            vsb.dispatch(Object.assign(new Event('bufferedchange'), {
                addedRanges: makeTimeRanges([[4, 10]]),
                removedRanges: makeTimeRanges([[0, 2]]),
            }));
            await flush();
            const c = calls.find((x) => typeof x[0] === 'string' && (x[0] as string).includes('bufferedchange'))!;
            expect(c).toBeDefined();
            // [0]=format [1]=seq [2]=mediaType [3]=superseded [4]=inflight
            // [5]=lastDone [6]=added [7]=removed [8]=buffered — positional, so
            // swapping added/removed in the format string FAILS.
            expect(c[2]).toBe('video');
            expect(c[6]).toBe('4.00-10.00'); // addedRanges
            expect(c[7]).toBe('0.00-2.00');  // removedRanges — not hidden
            expect(c[8]).toBe('4.00-10.00'); // resulting buffered
        } finally { spy.mockRestore(); }
    });

    it('eviction does NOT weaken duplicate protection (behavior unchanged)', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        vsb.buffered = makeTimeRanges([[0, 0.5]]);
        adapter.appendChunk('video', seg(0), 'track1');
        await flush();
        const n = vsb.appendedPayloads.length;
        vsb.buffered = makeTimeRanges([]);
        vsb.fire('bufferedchange');
        await flush();
        // Deliberately unchanged: no reconciliation policy without evidence.
        adapter.appendChunk('video', seg(0), 'track1');
        await flush();
        expect(vsb.appendedPayloads.length).toBe(n);
    });

    it('a transient buffered-read failure neither throws nor changes behavior', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = true;
        vsb.buffered = makeTimeRanges([[0, 0.5]]);
        adapter.appendChunk('video', seg(0), 'track1');
        await flush();
        const n = vsb.appendedPayloads.length;
        const original = Object.getOwnPropertyDescriptor(vsb, 'buffered');
        Object.defineProperty(vsb, 'buffered', {
            configurable: true,
            get() { throw new Error('buffered temporarily unreadable'); },
        });
        expect(() => vsb.fire('bufferedchange')).not.toThrow();
        adapter.appendChunk('video', seg(0), 'track1');
        await flush();
        expect(vsb.appendedPayloads.length).toBe(n);
        if (original) Object.defineProperty(vsb, 'buffered', original);
    });
});

// ─── Playback intent: one owner of startup ──────────────────────────
//
// Arrival of media is not a request to play. Without an explicit intent
// contract the adapter is a SECOND owner of startup alongside the player and
// can begin playing while the player is still LOADING or has been paused.
// Buffering is unaffected — only the positioning/play transaction waits.

describe('MseMediaSource — playback intent owns startup', () => {
    /** Adapter with intent withheld; media can arrive freely. */
    async function intentHarness(ranges: readonly [number, number][]) {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.setPlaybackIntent(false); // player is LOADING, not playing
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        const playSpy = vi.spyOn(video, 'play');
        let nextBmd = 0;
        // Ranges appear only when media is appended — as in a real element,
        // where `buffered` is empty until something has been buffered.
        const append = (bmd?: number) => {
            const b = bmd ?? nextBmd;
            nextBmd = b + 100;
            video.buffered = makeTimeRanges(ranges);
            adapter.appendChunk(
                'video', makeSegment({ bmd: b, defaultDur: 100, sampleCount: 1 }), 'track1');
        };
        return { adapter, video, playSpy, append };
    }
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    /** Settle a held-open seek the way a real element does: clear, then event. */
    const settleSeek = (video: MockVideoElement) => { video.seeking = false; video.fire('seeked'); };

    it('buffers media that arrives BEFORE play intent without seeking or playing', async () => {
        const { video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        append();
        append();
        await settle();
        // init + 2 media appends: buffering is unaffected by intent.
        expect(currentMs.videoBuffer.appendedPayloads.length).toBe(3);
        expect(video.seekCount).toBe(0);        // …not positioned
        expect(playSpy).not.toHaveBeenCalled(); // …not played
        expect(video.currentTime).toBe(0);
    });

    it('starts once play intent arrives after media is already buffered', async () => {
        const { adapter, video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        append();
        await settle();
        expect(playSpy).not.toHaveBeenCalled();
        adapter.setPlaybackIntent(true);
        await settle();
        expect(video.currentTime).toBe(2.73); // positioned…
        expect(playSpy).toHaveBeenCalledTimes(1); // …then played
    });

    it('starts when media arrives after play intent', async () => {
        const { adapter, video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        adapter.setPlaybackIntent(true);
        await settle();
        expect(playSpy).not.toHaveBeenCalled(); // nothing to play into yet
        append();
        await settle();
        expect(video.currentTime).toBe(2.73);
        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('withdrawing intent DURING positioning prevents the late play', async () => {
        const { adapter, video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        video.autoFireSeeked = false; // park startup in `positioning`
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        expect(video.seeking).toBe(true);
        expect(playSpy).not.toHaveBeenCalled();
        adapter.setPlaybackIntent(false); // player paused mid-startup
        settleSeek(video);
        await settle();
        expect(playSpy).not.toHaveBeenCalled(); // cancelled, not deferred
    });

    it('destroy() during positioning prevents the late play', async () => {
        const { adapter, video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        video.autoFireSeeked = false;
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        adapter.destroy();
        settleSeek(video);
        await settle();
        expect(playSpy).not.toHaveBeenCalled();
    });

    it('repeated intent + drains yield ONE positioning transaction', async () => {
        const { adapter, video, playSpy, append } = await intentHarness([[2.73, 12.73]]);
        video.autoFireSeeked = false;
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        adapter.setPlaybackIntent(true); // idempotent — no second transaction
        append();
        append();
        await settle();
        expect(video.seekCount).toBe(1);
        settleSeek(video);
        await settle();
        expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('an adapter never told about intent keeps the previous behavior', async () => {
        // Backward compatibility: embedders predating the contract must still start.
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        video.buffered = makeTimeRanges([[2.73, 12.73]]);
        const playSpy = vi.spyOn(video, 'play');
        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'track1');
        await settle();
        expect(playSpy).toHaveBeenCalledTimes(1);
    });
});

// ─── Intent governs ESTABLISHED playback, not just startup ─────────
//
// Withdrawing intent is a pause: the documented contract is that the player
// owns playback, so an adapter that only cancelled startup would leave an
// already-playing element running after pause().

describe('MseMediaSource — intent pauses and resumes established playback', () => {
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    /** Adapter already past startup: intent granted, media appended, playing. */
    async function startedHarness() {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        adapter.setPlaybackIntent(true);
        video.buffered = makeTimeRanges([[2.73, 12.73]]);
        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'track1');
        await settle();
        expect(video.paused).toBe(false); // established playback
        return { adapter, video };
    }

    it('withdrawing intent pauses playback that has already started', async () => {
        const { adapter, video } = await startedHarness();
        adapter.setPlaybackIntent(false);
        expect(video.pauseCalls).toBe(1);
        expect(video.paused).toBe(true);
    });

    it('re-granting intent resumes established playback', async () => {
        const { adapter, video } = await startedHarness();
        adapter.setPlaybackIntent(false);
        const playsBefore = video.playCalls;
        adapter.setPlaybackIntent(true);
        await settle();
        expect(video.playCalls).toBe(playsBefore + 1);
        expect(video.paused).toBe(false);
    });

    it('a real changeType() does NOT restart playback while intent is withdrawn', async () => {
        const { adapter, video } = await startedHarness();
        video.paused = true;                 // browser paused the element
        adapter.setPlaybackIntent(false);    // …and the player is paused too
        const playsBefore = video.playCalls;
        // The REAL codec-switch path, not a re-initialize() (which returns
        // early on an already-initialized adapter and would prove nothing).
        await adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
        await settle();
        expect(currentMs.videoBuffer.changeTypeCalls.length).toBe(1); // path really ran
        expect(video.playCalls).toBe(playsBefore);
        expect(video.paused).toBe(true);
    });

    it('intent withdrawn WHILE changeType() is in flight leaves the element paused', async () => {
        const { adapter, video } = await startedHarness();
        video.paused = true;
        const changing = adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
        adapter.setPlaybackIntent(false);     // pause races the in-flight switch
        await changing;
        await settle();
        expect(currentMs.videoBuffer.changeTypeCalls.length).toBe(1);
        expect(video.paused).toBe(true);
    });

    it('destroy() WHILE changeType() is in flight leaves the element paused', async () => {
        const { adapter, video } = await startedHarness();
        video.paused = true;
        const changing = adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
        adapter.destroy();
        await changing;
        await settle();
        expect(video.paused).toBe(true);
    });

    it('a play() that RESOLVES after intent is withdrawn does not leave the element playing', async () => {
        // The hole a generation check alone cannot close: video.play() resolves
        // asynchronously and the element is playing by then, so the pause must
        // be applied on resolution.
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        let releasePlay: (() => void) | null = null;
        video.deferPlay = () => new Promise<void>((resolve) => { releasePlay = resolve; });
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        adapter.setPlaybackIntent(true);
        video.buffered = makeTimeRanges([[2.73, 12.73]]);
        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'track1');
        await settle();
        expect(releasePlay).not.toBeNull();   // play() is pending

        adapter.setPlaybackIntent(false);     // pause while it is pending
        releasePlay!();                       // …and the element starts anyway
        await settle();
        expect(video.paused).toBe(true);      // undone on resolution
        expect(video.pauseCalls).toBeGreaterThan(0);
    });

    it('destroy() while play() is pending does not leave the element playing', async () => {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        let releasePlay: (() => void) | null = null;
        video.deferPlay = () => new Promise<void>((resolve) => { releasePlay = resolve; });
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        adapter.setPlaybackIntent(true);
        video.buffered = makeTimeRanges([[2.73, 12.73]]);
        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'track1');
        await settle();
        adapter.destroy();
        releasePlay!();
        await settle();
        expect(video.paused).toBe(true);
    });
});

// ─── Terminal startup report (the adapter half of the joined summary) ──
//
// The summary is only meaningful once positioning AND play have settled.
// Sampling the facts earlier reports whatever the adapter happened to know at
// that instant, which during startup is nothing.

describe('MseMediaSource — terminal startup report', () => {
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    /** Mirrors the module-private STARTUP_SEEK_TIMEOUT_MS in mse-adapter.ts. */
    const STARTUP_SEEK_TIMEOUT_MS = 2000;
    async function reportHarness() {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.setPlaybackIntent(false);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        const reports: MseStartupReport[] = [];
        adapter.onStartupReport = (r) => reports.push(r);
        let bmd = 0;
        const append = () => {
            video.buffered = makeTimeRanges([[2.73, 12.73]]);
            adapter.appendChunk(
                'video', makeSegment({ bmd, defaultDur: 100, sampleCount: 1 }), 'track1');
            bmd += 100;
        };
        return { adapter, video, reports, append };
    }

    it('does not report before startup settles, then reports complete facts once', async () => {
        const { adapter, reports, append } = await reportHarness();
        append();
        await settle();
        expect(reports).toHaveLength(0); // media alone proves nothing about startup
        adapter.setPlaybackIntent(true);
        await settle();
        expect(reports).toHaveLength(1);
        const r = reports[0]!;
        expect(r.startPosition).toBeCloseTo(2.73, 5);
        expect(r.seekOutcome).not.toBeNull();
        expect(r.playTimeSec).not.toBeNull();
        expect(r.implementation).toBeTruthy();
    });

    it('reports exactly once even as playback continues', async () => {
        const { adapter, reports, append } = await reportHarness();
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        append();
        await settle();
        expect(reports).toHaveLength(1);
    });

    it('reset() clears the facts and stamps a new session', async () => {
        const { adapter, reports, append } = await reportHarness();
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        const first = reports[0]!;
        adapter.reset();
        // After a reset the adapter must not still be advertising the old
        // session's start position — a reconnect that reused it would join new
        // geometry to stale startup facts.
        const after = adapter.startupReport;
        expect(after.session).not.toBe(first.session);
        expect(after.startPosition).toBeNull();
        expect(after.seekOutcome).toBeNull();
        expect(after.playTimeSec).toBeNull();
    });

    it("reports 'no-seek-needed' when the element is already in range", async () => {
        const video = new MockVideoElement();
        video.modelSeekLifecycle = true;
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {});
        adapter.debug = false;
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        currentMs.open();
        await flush();
        const reports: MseStartupReport[] = [];
        adapter.onStartupReport = (r) => reports.push(r);
        video.buffered = makeTimeRanges([[0, 10]]); // currentTime 0 is inside
        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'track1');
        await settle();
        expect(video.seekCount).toBe(0);
        expect(reports[0]?.seekOutcome).toBe('no-seek-needed');
    });

    it("reports 'seek-settled' when the seek completes normally", async () => {
        const { adapter, reports, append } = await reportHarness();
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        expect(reports[0]?.seekOutcome).toBe('seek-settled');
    });

    it("reports 'seek-timeout-accepted' when the seeked event never arrives but the element landed", async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, reports, append } = await reportHarness();
            video.autoFireSeeked = false; // no `seeked` — only the timeout fires
            adapter.setPlaybackIntent(true);
            append();
            await settle();
            video.seeking = false;        // element is idle AT the target
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 1);
            await settle();
            expect(reports[0]?.seekOutcome).toBe('seek-timeout-accepted');
        } finally { vi.useRealTimers(); }
    });

    it("records 'seek-timeout-unsettled' WITHOUT emitting — the attempt is retriable", async () => {
        vi.useFakeTimers();
        try {
            const { adapter, video, reports, append } = await reportHarness();
            video.autoFireSeeked = false; // never settles, stays seeking
            adapter.setPlaybackIntent(true);
            append();
            await settle();
            await vi.advanceTimersByTimeAsync(STARTUP_SEEK_TIMEOUT_MS + 1);
            await settle();
            // Recorded for inspection…
            expect(adapter.startupReport.seekOutcome).toBe('seek-timeout-unsettled');
            // …but NOT emitted: a once-only report carrying a retriable failure
            // would be permanently wrong the moment a later attempt succeeds.
            expect(reports).toHaveLength(0);

            // And a later successful attempt is what actually emits. The
            // element finally goes idle at the target, so the retry needs no
            // second seek — exactly the path the timeout left it in.
            video.seeking = false;
            append();
            await settle();
            expect(reports).toHaveLength(1);
            expect(reports[0]?.seekOutcome).toBe('no-seek-needed');
        } finally { vi.useRealTimers(); }
    });

    it("records 'cancelled' WITHOUT emitting when intent is withdrawn mid-seek", async () => {
        const { adapter, video, reports, append } = await reportHarness();
        video.autoFireSeeked = false;
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        adapter.setPlaybackIntent(false);
        await settle();
        expect(adapter.startupReport.seekOutcome).toBe('cancelled');
        expect(reports).toHaveLength(0);
    });

    it("records 'autoplay-blocked' WITHOUT emitting when play() is refused", async () => {
        const { adapter, video, reports, append } = await reportHarness();
        video.rejectPlay = true; // both ladder rungs refused
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        expect(adapter.startupReport.seekOutcome).toBe('autoplay-blocked');
        expect(reports).toHaveLength(0);
    });

    it('a startup cancelled by reset() cannot write into the NEW session facts', async () => {
        const { adapter, video, reports, append } = await reportHarness();
        video.autoFireSeeked = false;   // park startup in `positioning`
        adapter.setPlaybackIntent(true);
        append();
        await settle();
        expect(adapter.startupReport.startPosition).toBeCloseTo(2.73, 5);

        const oldSession = adapter.startupReport.session;
        adapter.reset();                // installs fresh facts for a new session
        await settle();                 // …and the old continuation resumes here

        const after = adapter.startupReport;
        expect(after.session).not.toBe(oldSession);
        // The superseded attempt must not have written its `cancelled` outcome
        // (or anything else) into the replacement.
        expect(after.seekOutcome).toBeNull();
        expect(after.startPosition).toBeNull();
        expect(after.playTimeSec).toBeNull();
        expect(reports).toHaveLength(0);
    });

    it('a throwing report consumer never breaks playback', async () => {
        const { adapter, video, append } = await reportHarness();
        adapter.onStartupReport = () => { throw new Error('diagnostic consumer exploded'); };
        adapter.setPlaybackIntent(true);
        expect(() => append()).not.toThrow();
        await settle();
        expect(video.currentTime).toBeCloseTo(2.73, 5);
        // Media keeps flowing after the throw.
        expect(() => append()).not.toThrow();
        await settle();
        expect(currentMs.videoBuffer.appendedPayloads.length).toBe(3); // init + 2
    });
});

// ─── Buffered-hole gap-jump (defensive recovery for source holes) ──────
//
// Real live chains deliver streams with HOLES: media time missing either
// from the content (packager/ingest loss) or from delivery (relay drop).
// Nothing else crosses a buffered hole: the wedge ladder computes ahead
// only within the containing range, the live-edge chase never seeks
// across gaps, and the stall detector reports only when the playhead
// moves again. The gap-jump monitor arms when the playhead is frozen at
// a containing range's end with a bounded hole and another range ahead,
// waits gapJumpMs, then seeks just past the hole — committing state
// before publishing diagnostics. Holes wider than the bound never jump;
// if one persists, the adapter escalates exactly once through onError
// with name 'MediaGapUnrecoverableError' (the same name-based fatal
// channel as the wedge ladder's final rung).

describe('buffered-hole gap-jump', () => {
    function gapSetup(opts?: { gapJumpMs?: number; ranges?: [number, number][]; ct?: number }) {
        const video = new MockVideoElement();
        video.buffered = makeTimeRanges(opts?.ranges ?? [[5, 19.27], [19.78, 25]]);
        video.currentTime = opts?.ct ?? 19.25;
        const adapter = new MseMediaSource(
            video as unknown as HTMLVideoElement,
            opts?.gapJumpMs !== undefined ? { gapJumpMs: opts.gapJumpMs } : undefined,
        );
        (adapter as any).playTriggered = true;
        adapter.debug = true;  // gap diagnostics route through logWarn
        const jumps: any[] = [];
        const stalls: Array<{ durationMs: number; cause?: string }> = [];
        const errors: Error[] = [];
        (adapter as any).onGapJump = (info: any) => jumps.push(info);
        adapter.onStall = (durationMs: number, cause?: 'media-gap') => stalls.push({ durationMs, ...(cause ? { cause } : {}) });
        adapter.onError = (e) => errors.push(e);
        const check = (nowMs: number) => (adapter as any).checkGapJump(nowMs);
        video.seekCount = 0;   // ignore the harness's own setup assignment
        return { adapter, video, jumps, stalls, errors, check };
    }

    it('jumps across a bounded hole after gapJumpMs, landing just inside the next range', () => {
        const { video, jumps, stalls, check } = gapSetup();
        check(0);          // arms (frozen at 19.25, range end 19.27, hole to 19.78)
        check(1_000);      // still waiting
        expect(video.seekCount).toBe(0);

        check(2_100);      // wait (2000ms default) elapsed → jump
        expect(video.seekCount).toBe(1);
        expect(video.currentTime).toBeCloseTo(19.79, 5); // 19.78 + 0.01
        expect(jumps).toHaveLength(1);
        expect(jumps[0].from).toBeCloseTo(19.25, 5);
        expect(jumps[0].to).toBeCloseTo(19.79, 5);
        expect(jumps[0].holeSec).toBeCloseTo(0.51, 2);
        expect(jumps[0].waitedMs).toBeGreaterThanOrEqual(2_000);
        // Exactly one stall record, adapter-emitted, cause-tagged.
        expect(stalls).toHaveLength(1);
        expect(stalls[0]!.cause).toBe('media-gap');
        expect(stalls[0]!.durationMs).toBeGreaterThanOrEqual(2_000);
    });

    it('a requested live-edge seek disarms a waiting candidate through its seeking event', () => {
        const { adapter, video, jumps, check } = gapSetup();
        check(0);
        expect(adapter.seekToLiveEdge()).toBe(true);
        expect(video.currentTime).toBe(23);
        video.fire('seeking');
        video.currentTime = 19.25;
        video.seekCount = 0;
        check(2_100);
        expect(video.seekCount).toBe(0);
        expect(jumps).toHaveLength(0);
    });

    it('commit-before-publish: a throwing onStall listener does not prevent the seek or onGapJump', () => {
        const { adapter, video, jumps, check } = gapSetup();
        adapter.onStall = () => { throw new Error('listener bug'); };
        check(0);
        expect(() => check(2_100)).not.toThrow();
        expect(video.seekCount).toBe(1);
        expect(jumps).toHaveLength(1);
        // Re-entrancy: armed state was cleared before publish — a re-check
        // in the same tick window cannot double-jump.
        check(2_100);
        expect(video.seekCount).toBe(1);
    });

    it('episode: post-jump waiting/timeupdate churn cannot double-count the stall', () => {
        const { adapter, video, stalls, check } = gapSetup();
        check(0);
        check(2_100);
        expect(stalls).toHaveLength(1);
        // The jump's own churn:
        (adapter as any).handleWaiting();
        (adapter as any).handleTimeUpdate();
        expect(stalls).toHaveLength(1);
        // First real progress past the landing clears the episode…
        video.currentTime = 20.0;
        (adapter as any).handleTimeUpdate();
        // …after which a genuine stall reports normally. Detection is the
        // explicit threshold now; a `timeupdate` is not a stall signal.
        vi.useFakeTimers();
        try {
          (adapter as any).handleWaiting();
          vi.advanceTimersByTime(300);
          expect(stalls).toHaveLength(2);
          expect(stalls[1]!.cause).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
    });

    it('a growing next range does not restart the wait (nextRangeEnd excluded from identity)', () => {
        const { video, check } = gapSetup();
        check(0);
        video.buffered = makeTimeRanges([[5, 19.27], [19.78, 26]]);   // tail grew
        check(1_000);
        video.buffered = makeTimeRanges([[5, 19.27], [19.78, 27.5]]); // and again
        check(2_100);
        expect(video.seekCount).toBe(1);
    });

    it('candidate drift (nextRangeStart moves) restarts the wait', () => {
        const { video, check } = gapSetup();
        check(0);
        video.buffered = makeTimeRanges([[5, 19.27], [19.60, 25]]);   // hole shrank: new candidate
        check(1_500);
        check(2_600);                                                  // only 1.1s since drift
        expect(video.seekCount).toBe(0);
        check(3_600);                                                  // 2.1s since drift
        expect(video.seekCount).toBe(1);
        expect(video.currentTime).toBeCloseTo(19.61, 5);
    });

    it('movement disarms; a filled hole disarms', () => {
        const { video, check } = gapSetup();
        check(0);
        video.currentTime = 19.6;                                      // moved (well past tolerance)
        check(1_000);
        video.currentTime = 19.25;
        video.seekCount = 0;                                           // manual moves aren't adapter seeks
        check(2_100);                                                  // re-armed only at 1_000+… not elapsed
        expect(video.seekCount).toBe(0);

        // Filled hole: single continuous range → disarm, never jump.
        video.buffered = makeTimeRanges([[5, 25]]);
        check(3_200); check(4_300); check(5_400);
        expect(video.seekCount).toBe(0);
    });

    it('paused, seeking, element error, or intent-pause disarms synchronously', () => {
        const { adapter, video, check } = gapSetup();
        check(0);
        video.paused = true;
        check(2_100);
        expect(video.seekCount).toBe(0);
        video.paused = false;

        check(3_000);                                                  // re-arm
        adapter.setPlaybackIntent(false);                              // synchronous disarm
        adapter.setPlaybackIntent(true);
        check(5_200);                                                  // 2.2s after re-arm but state was cleared
        expect(video.seekCount).toBe(0);

        check(6_000);
        video.setError(3, 'decode');
        check(8_200);
        expect(video.seekCount).toBe(0);
    });

    it('never arms when the playhead is outside every buffered range (this slice)', () => {
        const { video, check } = gapSetup({ ranges: [[5, 15], [19.78, 25]], ct: 17 });
        check(0); check(1_000); check(2_100); check(3_200);
        expect(video.seekCount).toBe(0);
    });

    describe('a playhead inside an unrecognised hole', () => {
        const shallow: [number, number][] = [[20, 30.75], [32.085, 59.4]];
        function entered(ranges = shallow, ct = 30.822, readyState = 2, gapJumpMs = 2_000) {
            const f = gapSetup({ ranges, ct, gapJumpMs });
            f.video.readyState = readyState;
            const verify = (time: number, count = 0) => {
                f.check(time);
                expect(f.video.seekCount).toBe(0);
                expect(f.jumps).toEqual([]);
                expect(f.errors.map(e => e.name)).toEqual(count ? ['MediaGapUnrecoverableError'] : []);
            };
            return { ...f, verify };
        }

        it.each([
            [shallow, 30.822, 2, false],
            [[[24, 34.25], [35.093, 37]], 34.821, 2, false],
            [[[33, 34], [44, 45]], 36.978, 2, true],
            [shallow, 30.822, 1, false],
        ] as [[number, number][], number, number, boolean][])(
            'warns once and escalates once at ten seconds for %j at %s with readiness %s',
            (ranges, ct, readiness, wide) => {
                const { verify } = entered(ranges, ct, readiness);
                const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
                try {
                    for (let t = 0; t <= 9_000; t += 1_000) verify(t);
                    verify(9_999);
                    expect(warn).toHaveBeenCalledTimes(1);
                    if (wide) expect(warn.mock.calls[0]![0]).toContain('gap-too-wide');
                    else expect(warn.mock.calls[0]![0]).not.toContain('exceeds');
                    verify(10_000, 1);
                    verify(25_000, 1);
                    expect(warn).toHaveBeenCalledTimes(1);
                } finally { warn.mockRestore(); }
            },
        );

        it.each([0, 3, 4])('ignores readiness %s', readiness => {
            const { verify } = entered(shallow, 30.822, readiness);
            verify(0); verify(15_000);
        });

        it.each([
            ['no successor', [[20, 30.75]], 2_000],
            ['no predecessor', [[32.085, 59.4]], 2_000],
            ['disabled detection', shallow, 0],
            ['a five millisecond hole', [[20, 30.82], [30.825, 59.4]], 2_000],
        ] as [string, [number, number][], number][])('ignores %s', (_, ranges, wait) => {
            const { verify } = entered(ranges, 30.822, 2, wait);
            verify(0); verify(15_000);
        });

        it.each([32.085 + 0.01, 40])('requires a landing before finite duration %s', duration => {
            const { video, verify } = entered();
            Object.assign(video, { duration });
            verify(0); verify(15_000, duration === 40 ? 1 : 0);
        });

        it.each(['paused', 'seeking', 'error', 'withdrawn intent'] as const)(
            'starts a full wait after clearing %s', veto => {
                const { adapter, video, verify } = entered();
                const set = (active: boolean) => {
                    if (veto === 'withdrawn intent') adapter.setPlaybackIntent(!active);
                    else if (veto === 'error') video.error = active ? { code: 3, message: 'decode' } : null;
                    else video[veto] = active;
                };
                verify(0); verify(4_000);
                set(true); verify(5_000); verify(10_000);
                set(false); verify(11_000); verify(20_999); verify(21_000, 1);
            },
        );

        it.each(['fill', 'drift'])('retires the old wait on %s', change => {
            const { video, verify } = entered();
            verify(0); verify(8_000);
            video.buffered = makeTimeRanges(change === 'fill' ? [[20, 59.4]] : [[20, 30.75], [32.285, 59.4]]);
            verify(9_000); verify(10_000); verify(18_999);
            verify(19_000, change === 'fill' ? 0 : 1);
            verify(20_000, change === 'fill' ? 0 : 1);
        });
    });

    it('wide hole: no jump, one gap-too-wide warn, exactly one MediaGapUnrecoverableError after 10s', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { video, errors, check } = gapSetup({ ranges: [[5, 19.27], [21.29, 25]] }); // hole 2.02
        for (let t = 0; t <= 9_000; t += 1_000) check(t);
        expect(video.seekCount).toBe(0);
        expect(errors).toHaveLength(0);
        const wideWarns = warn.mock.calls.filter((c) => String(c[0]).includes('gap-too-wide'));
        expect(wideWarns).toHaveLength(1);

        check(10_100);
        expect(errors).toHaveLength(1);
        expect(errors[0]!.name).toBe('MediaGapUnrecoverableError');
        check(11_200); check(12_300);
        expect(errors).toHaveLength(1);                                // spent — never re-emits
        warn.mockRestore();
    });

    it('a throwing onError listener still yields exactly one escalation (spent before publish)', () => {
        const { adapter, errors, check } = gapSetup({ ranges: [[5, 19.27], [21.29, 25]] });
        let thrown = 0;
        adapter.onError = (e) => { errors.push(e); thrown++; throw new Error('listener bug'); };
        for (let t = 0; t <= 10_100; t += 1_000) expect(() => check(t)).not.toThrow();
        check(11_200);
        expect(errors).toHaveLength(1);
        expect(thrown).toBe(1);
    });

    it('boundary: hole of exactly 2.000s still jumps', () => {
        const { video, check } = gapSetup({ ranges: [[5, 19], [21, 25]], ct: 18.95 });
        check(0);
        check(2_100);
        expect(video.seekCount).toBe(1);
        expect(video.currentTime).toBeCloseTo(21.01, 5);
    });

    it('boundary: a hole of 2.001s is refused (identity tolerance must not widen the policy bound)', () => {
        const { video, errors, check } = gapSetup({ ranges: [[5, 19], [21.001, 25]], ct: 18.95 });
        for (let t = 0; t <= 9_000; t += 1_000) check(t);
        expect(video.seekCount).toBe(0);
        check(10_100);                                                 // wide-hole escalation applies
        expect(errors).toHaveLength(1);
        expect(errors[0]!.name).toBe('MediaGapUnrecoverableError');
    });

    it('suppressed-waiting evidence survives the episode fallback (no second waiting required)', () => {
        const { adapter, video, stalls, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump; episode armed
        expect(stalls).toHaveLength(1);
        (adapter as any).handleWaiting();                              // the ONLY waiting (seek-generated)
        check(3_100);
        check(4_100);                                                  // fallback expiry restores the evidence
        // No further waiting ever fires. The single suppressed waiting still
        // owns an episode, so the explicit threshold reports it as a genuine
        // stall without needing a second waiting.
        video.currentTime = 19.9;
        video.seekCount = 1;                                           // manual move isn't an adapter seek
        vi.useFakeTimers();
        try {
          (adapter as any).armStallDetection();
          vi.advanceTimersByTime(300);
          expect(stalls).toHaveLength(2);
          expect(stalls[1]!.cause).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
    });

    it('a failed landing with a single suppressed waiting reaches a bounded fatal (no wedge eligibility needed)', () => {
        const { adapter, video, stalls, errors, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump to 19.79
        (adapter as any).handleWaiting();                              // seek-generated waiting; suppressed
        // Landing never decodes: no playing, no timeupdate, no second
        // waiting, readyState low — the wedge ladder would decline this
        // state forever. The landing watchdog must not.
        video.readyState = 2;
        for (let t = 3_100; t <= 11_900; t += 1_000) check(t);
        expect(errors).toHaveLength(0);                                // still inside the bound
        check(12_200);                                                 // ≥10s after the jump
        expect(errors).toHaveLength(1);
        expect(errors[0]!.name).toBe('MediaGapUnrecoverableError');
        check(13_300); check(14_400);
        expect(errors).toHaveLength(1);                                // spent — never re-emits
        expect(stalls.filter((st) => st.cause === 'media-gap')).toHaveLength(1);
    });

    it('intent-pause retires the landing watch; resume does not resurrect the old deadline', () => {
        const { adapter, errors, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump; landing armed
        (adapter as any).handleWaiting();                              // suppressed waiting recorded
        adapter.setPlaybackIntent(false);                              // user pause BEFORE any progress
        adapter.setPlaybackIntent(true);                               // and resume, between ticks
        for (let t = 3_100; t <= 15_400; t += 1_000) check(t);         // far past the 10s deadline
        expect(errors).toHaveLength(0);                                // no fatal for an intentional pause
    });

    it('element paused or user-seeking retires the landing watch (no fatal against a paused player)', () => {
        for (const put of [
            (v: MockVideoElement) => { v.paused = true; },
            // A USER seek moves the playhead away from the landing target;
            // bare `seeking` at the target is the adapter's own pending
            // seek and must keep the landing watched (see the dedicated
            // self-seek discriminator above).
            (v: MockVideoElement) => { v.seeking = true; (v as any)._currentTime = 5; },
        ]) {
            const { adapter, video, errors, check } = gapSetup();
            check(0);
            check(2_100);                                              // jump; landing armed
            put(video);                                                // user pause / user seek
            for (let t = 3_100; t <= 15_400; t += 1_000) check(t);
            expect(errors).toHaveLength(0);
            adapter.destroy();
        }
    });

    describe('pending landing', () => {
        const ranges: [number, number][] = [[20, 30.25], [31, 31.083], [32, 32.25], [33, 36]];

        function jump(buffered = ranges, ct = 30.24) {
            const h = gapSetup({ ranges: buffered, ct });
            const { video, check } = h;
            video.modelSeekLifecycle = true;
            video.autoFireSeeked = false;
            // Ownership, transferred evidence and rate-limit history have no public counters.
            const state = h.adapter as unknown as {
                gapLanding: { awaitingSeeking: boolean } | null;
                gapStallFromLanding: boolean;
                lastGapJumpAtMs: number;
                handleWaiting(): void;
                handleTimeUpdate(): void;
            };
            check(0);
            check(2_100);
            expect(video.seekCount).toBe(1);
            expect(video.currentTime).toBeCloseTo(buffered[1]![0] + 0.01, 5);
            expect(video.seeking).toBe(true);
            video.fire('seeking');
            expect(state.gapLanding).not.toBeNull();
            return { ...h, state };
        }

        function settle(video: MockVideoElement) {
            video.seeking = false;
            video.fire('seeked');
            video.advancePlayback(0.1);
        }

        it('moves past a short range only after the jump spacing elapses', () => {
            const { video, check, errors, stalls } = jump();
            check(3_100);
            check(6_100);
            expect(video.seekCount).toBe(1);
            check(7_100);
            expect(video.seekCount).toBe(2);
            expect(video.currentTime).toBeCloseTo(32.01, 5);
            video.fire('seeking');
            settle(video);
            video.buffered = makeTimeRanges([[32, 46]]);
            for (let t = 8_000; t <= 20_000; t += 1_000) {
                video.advancePlayback(1);
                check(t);
            }
            expect(errors).toEqual([]);
            expect(video.seekCount).toBe(2);
            expect(stalls.map(s => s.cause)).toEqual(['media-gap', 'media-gap']);
        });

        it('gives each successive landing its own deadline', () => {
            const { video, check, errors } = jump([[20, 30.25], [31, 31.083], [32, 32.075], [33, 36]]);
            check(3_100);
            check(7_100);
            expect(video.currentTime).toBeCloseTo(32.01, 5);
            video.fire('seeking');
            check(8_100);
            check(12_100);
            expect(errors).toEqual([]);
            expect(video.seekCount).toBe(3);
            expect(video.currentTime).toBeCloseTo(33.01, 5);
            video.fire('seeking');
            settle(video);
            check(13_100);
            check(23_100);
            expect(errors).toEqual([]);
        });

        it.each([
            { kind: 'long range', buffered: [[5, 19.27], [19.78, 25], [25.5, 30]], ct: 19.25 },
            { kind: 'wide hole ahead', buffered: [[20, 30.25], [31, 31.083], [33.5, 36]], ct: 30.24 },
        ] satisfies { kind: string; buffered: [number, number][]; ct: number }[])(
            'fails once at the landing deadline with a $kind', ({ buffered, ct }) => {
                const { video, check, errors } = jump(buffered, ct);
                for (let t = 3_100; t < 12_100; t += 1_000) check(t);
                expect(errors).toEqual([]);
                check(12_100);
                expect(errors.map(e => e.name)).toEqual(['MediaGapUnrecoverableError']);
                check(13_100);
                check(14_000);
                expect(errors).toHaveLength(1);
                expect(video.seekCount).toBe(1);
            });

        it.each([30.24, 32.24])('retires the landing for a user seek to %s', target => {
            const { video, state, check, errors } = jump();
            if (target > video.currentTime) check(3_100);
            video.currentTime = target;
            video.fire('seeking');
            for (let t = 4_100; t <= 14_100; t += 1_000) check(t);
            expect(state.gapLanding).toBeNull();
            expect(video.seekCount).toBe(2);
            expect(errors).toEqual([]);
        });

        it('clears the landing and jump history when a player seek begins', () => {
            const { adapter, video, state, check, errors } = jump();
            expect(state.lastGapJumpAtMs).toBe(2_100);
            video.removeAttribute = name => { if (name === 'src') video.src = ''; };
            adapter.beginSeek({});
            expect(state.gapLanding).toBeNull();
            expect(state.lastGapJumpAtMs).toBe(Number.NEGATIVE_INFINITY);
            for (let t = 3_100; t <= 14_100; t += 1_000) check(t);
            expect(video.seekCount).toBe(1);
            expect(errors).toEqual([]);
            adapter.destroy();
        });

        it.each(['event before the check', 'event after the check', 'assignment during the quality read'])(
            'respects a nearby user seek (%s)', order => {
                const { adapter, video, state, check, errors } = jump();
                expect.soft(state.gapLanding?.awaitingSeeking).toBe(false);
                check(3_100);
                check(6_100);
                let readBuffered = false;
                if (order === 'assignment during the quality read') {
                    const ranges = video.buffered;
                    Object.defineProperty(video, 'buffered', { get() {
                        readBuffered = true;
                        return ranges;
                    } });
                    vi.spyOn(adapter, 'getVideoPlaybackQuality').mockImplementationOnce(() => {
                        video.currentTime = 31.04;
                        return null;
                    });
                } else {
                    video.currentTime = 31.04;
                    if (order === 'event before the check') video.fire('seeking');
                }
                check(7_100);
                expect(readBuffered).toBe(false);
                expect(video.seekCount).toBe(2);
                expect(video.currentTime).toBe(31.04);
                if (order !== 'event before the check') video.fire('seeking');
                expect.soft(state.gapLanding).toBeNull();
                for (let t = 8_100; t <= 14_100; t += 1_000) check(t);
                expect(video.seekCount).toBe(2);
                expect(errors).toEqual([]);
            });

        it('discards transferred waiting evidence when the next jump commits', () => {
            const { video, adapter, state, check, stalls } = jump();
            state.handleWaiting();
            check(3_100);
            check(4_100);
            expect(state.gapStallFromLanding).toBe(true);
            check(7_100);
            expect(video.seekCount).toBe(2);
            expect(state.gapStallFromLanding).toBe(false);
            video.fire('seeking');
            settle(video);
            adapter.setPlaybackIntent(false);
            adapter.setPlaybackIntent(true);
            state.handleTimeUpdate();
            expect(stalls.map(s => s.cause)).toEqual(['media-gap', 'media-gap']);
        });

        it('preserves a user seek during the buffered read', () => {
            const { video, check } = jump();
            check(3_100);
            check(6_100);
            const ranges = video.buffered;
            let requested = false;
            Object.defineProperty(video, 'buffered', { configurable: true, get() {
                if (!requested) {
                    requested = true;
                    video.currentTime = 31.04;
                }
                return ranges;
            } });
            check(7_100);
            void video.buffered; // Trigger the same request if the check skipped the read.
            expect(requested).toBe(true);
            expect(video.seekCount).toBe(2);
            video.seeking = false; // The seek settles before its queued event is delivered.
            check(8_100);
            video.fire('seeking');
            expect(video.seekCount).toBe(2);
            expect(video.currentTime).toBe(31.04);
        });

        it('bounds a second landing with no successor', () => {
            const { video, check, errors } = jump([[20, 30.25], [31, 31.083], [32, 36]]);
            check(3_100);
            check(7_100);
            expect(video.seekCount).toBe(2);
            video.fire('seeking');
            check(12_100);
            check(17_099);
            expect(errors).toEqual([]);
            check(17_100);
            expect(errors.map(e => e.name)).toEqual(['MediaGapUnrecoverableError']);
        });

        it('retries from the position reported after a rounded seek', () => {
            const { video, check, errors } = gapSetup({
                ranges: [[20, 31.25], [32, 32.083], [33, 36]], ct: 31.24,
            });
            video.modelSeekLifecycle = true;
            video.autoFireSeeked = false;
            const time = Object.getOwnPropertyDescriptor(MockVideoElement.prototype, 'currentTime')!;
            Object.defineProperty(video, 'currentTime', {
                get: time.get!,
                set(value: number) {
                    time.set!.call(video, value === 32.01 ? 32.009999 : value);
                },
            });
            check(0);
            check(2_100);
            expect(video.currentTime).toBe(32.009999);
            expect(video.seeking).toBe(true);
            video.fire('seeking');
            check(3_100);
            check(7_100);
            expect(video.seekCount).toBe(2);
            expect(video.currentTime).toBeCloseTo(33.01, 5);
            video.fire('seeking');
            expect(errors).toEqual([]);
        });

        it('preserves a user seek during the final native work check', async () => {
            const { adapter, video, check } = gapSetup({ ranges, ct: 30.24 });
            adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
            currentMs.open();
            await flush();
            video.modelSeekLifecycle = true;
            video.autoFireSeeked = false;
            check(0);
            check(2_100);
            expect(video.seekCount).toBe(1);
            video.fire('seeking');
            check(3_100);
            check(6_100);
            let reads = 0;
            Object.defineProperty(currentMs.videoBuffer, 'updating', { configurable: true, get() {
                if (++reads === 2) video.currentTime = 31.04;
                return false;
            } });
            check(7_100);
            if (reads < 2) video.currentTime = 31.04; // Same request if the check stopped early.
            expect(video.seekCount).toBe(2);
            video.seeking = false;
            check(8_100);
            video.fire('seeking');
            expect(video.seekCount).toBe(2);
            expect(video.currentTime).toBe(31.04);
        });
    });

    it("the adapter's own unsettled landing seek keeps the landing watched (bounded fatal still fires)", () => {
        const { video, errors, check } = gapSetup();
        video.modelSeekLifecycle = true;                               // real element: assignment latches seeking
        video.autoFireSeeked = false;                                  // …and this seek NEVER settles
        check(0);
        check(2_100);                                                  // jump → our own seek pending
        expect(video.seeking).toBe(true);                              // latched by the jump itself
        for (let t = 3_100; t <= 11_900; t += 1_000) check(t);
        expect(errors).toHaveLength(0);
        check(12_200);                                                 // ≥10s after the jump
        expect(errors).toHaveLength(1);                                // exactly one landing fatal
        expect(errors[0]!.name).toBe('MediaGapUnrecoverableError');
        check(13_300);
        expect(errors).toHaveLength(1);
    });

    it('a USER seek to a different position retires the landing (no fatal)', () => {
        const { adapter, video, errors, check } = gapSetup();
        video.modelSeekLifecycle = true;
        video.autoFireSeeked = false;
        check(0);
        check(2_100);                                                  // jump; landing armed at ~19.79
        video.currentTime = 5;                                         // user seeks elsewhere (still seeking)
        for (let t = 3_100; t <= 15_400; t += 1_000) check(t);
        expect(errors).toHaveLength(0);                                // user intent wins; no fatal
        adapter.destroy();
    });

    it('retiring a landing also retires its transferred waiting evidence (no phantom bandwidth stall)', () => {
        const { adapter, video, stalls, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump
        (adapter as any).handleWaiting();                              // the one suppressed waiting
        check(3_100);
        check(4_100);                                                  // fallback transfers the evidence
        adapter.setPlaybackIntent(false);                              // user pauses
        adapter.setPlaybackIntent(true);                               // and resumes
        video.currentTime = 20.5;                                      // playback proceeds
        video.seekCount = 1;
        (adapter as any).handleTimeUpdate();
        // The paused span must NOT report as an ordinary bandwidth stall.
        expect(stalls).toHaveLength(1);
        expect(stalls[0]!.cause).toBe('media-gap');
    });

    it('cancellation during the fallback window prevents the evidence transfer entirely', () => {
        const { adapter, video, stalls, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump
        (adapter as any).handleWaiting();
        check(3_100);                                                  // one fallback tick
        video.paused = true;                                           // pause BEFORE the transfer tick
        check(4_100);                                                  // cancellation must run before transfer
        video.paused = false;
        video.currentTime = 20.5;
        video.seekCount = 1;
        (adapter as any).handleTimeUpdate();
        expect(stalls).toHaveLength(1);
        expect(stalls[0]!.cause).toBe('media-gap');
    });

    it('a user seek that SETTLES between ticks still retires the landing (no fatal on user intent)', async () => {
        const { adapter, video, errors, check } = gapSetup();
        video.modelSeekLifecycle = true;                               // real element lifecycle,
        video.autoFireSeeked = true;                                   // …seeks settle promptly
        check(0);
        check(2_100);                                                  // jump; landing armed at ~19.79
        video.currentTime = 5;                                         // user scrubs backward…
        await Promise.resolve();                                       // …and the seek completes
        await Promise.resolve();
        expect(video.seeking).toBe(false);                             // settled before the next tick
        for (let t = 3_100; t <= 15_400; t += 1_000) check(t);
        expect(errors).toHaveLength(0);                                // user intent wins
        adapter.destroy();
    });

    it('a successful landing clears the landing watchdog (no delayed fatal)', () => {
        const { adapter, video, errors, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump
        video.currentTime = 20.4;                                      // organic progress past the landing
        video.seekCount = 1;
        (adapter as any).handleTimeUpdate();
        for (let t = 3_100; t <= 14_400; t += 1_000) check(t);
        expect(errors).toHaveLength(0);
    });

    it('degenerate next range at jump time aborts the jump and disarms', () => {
        const { video, check } = gapSetup();
        check(0);
        check(1_000);
        // Next range collapses to a point before the deadline tick.
        video.buffered = makeTimeRanges([[5, 19.27], [19.78, 19.78]]);
        check(2_100);
        expect(video.seekCount).toBe(0);
    });

    it('pre-jump freeze time does not carry into the wedge ladder (self-seek restamps)', () => {
        const { adapter, video, check } = gapSetup();
        const wedges: any[] = [];
        (adapter as any).onWedge = (info: any) => wedges.push(info);
        (adapter as any).checkPlayheadWedge(0);                        // baseline
        check(0);
        (adapter as any).checkPlayheadWedge(1_000);                    // frozen 1.0s pre-jump
        check(1_000);
        (adapter as any).checkPlayheadWedge(2_000);                    // frozen 2.0s pre-jump (no rung yet)
        check(2_100);                                                  // jump (noteSelfSeek restamps)
        expect(video.seekCount).toBe(1);
        // If the pre-jump 2.1s of freeze carried over, rung 1 would fire
        // at 2.6s total; the restamp means the ladder starts over at the
        // landing, so 2.0s post-jump is still quiet.
        (adapter as any).checkPlayheadWedge(2_100);
        (adapter as any).checkPlayheadWedge(3_100);
        (adapter as any).checkPlayheadWedge(4_100);
        expect(wedges).toHaveLength(0);
        // A landing that STAYS frozen is then the wedge ladder's business —
        // by 2.5s+ post-jump it fires normally (division of labor pinned).
        (adapter as any).checkPlayheadWedge(4_700);
        expect(wedges).toHaveLength(1);
    });

    it('rate limit: consecutive holes jump at least GAP_JUMP_MIN_INTERVAL_MS apart', () => {
        const { video, check } = gapSetup();
        check(0);
        check(2_100);                                                  // jump #1 at 2.1s
        expect(video.seekCount).toBe(1);
        // Immediately a new hole at the landing.
        video.currentTime = 19.79;
        video.seekCount = 1;                                           // manual move isn't an adapter seek
        video.buffered = makeTimeRanges([[5, 19.80], [20.31, 30]]);
        check(3_100);                                                  // arms
        check(5_200);                                                  // wait elapsed but rate limit (2.1+5=7.1s) not
        expect(video.seekCount).toBe(1);
        check(7_300);                                                  // past both → jump #2
        expect(video.seekCount).toBe(2);
        expect(video.currentTime).toBeCloseTo(20.32, 5);
    });

    it('gapJumpMs: 0 disables; constructor rejects NaN, Infinity, and negatives', () => {
        const { video, check } = gapSetup({ gapJumpMs: 0 });
        for (let t = 0; t <= 8_000; t += 1_000) check(t);
        expect(video.seekCount).toBe(0);

        const el = new MockVideoElement() as unknown as HTMLVideoElement;
        expect(() => new MseMediaSource(el, { gapJumpMs: Number.NaN })).toThrow(/gapJumpMs/);
        expect(() => new MseMediaSource(el, { gapJumpMs: Number.POSITIVE_INFINITY })).toThrow(/gapJumpMs/);
        expect(() => new MseMediaSource(el, { gapJumpMs: -1 })).toThrow(/gapJumpMs/);
    });

    it('reset() clears armed candidate, episode, and rate-limit state; destroy() nulls onGapJump', () => {
        const { adapter, video, check } = gapSetup();
        check(0);
        check(1_000);
        adapter.reset();
        check(2_100);                                                  // old deadline dead
        expect(video.seekCount).toBe(0);
        check(3_200); check(4_300);                                    // fresh arm at 2_100 → jump at 4_300
        expect(video.seekCount).toBe(1);

        adapter.destroy();
        expect((adapter as any).onGapJump).toBeNull();
    });
});

describe('MseMediaSource DRM lifecycle', () => {
    class KeySession extends MockEventTarget {
        finishClose!: () => void;
        closed = new Promise<void>((resolve) => { this.finishClose = resolve; });
        generateRequest = vi.fn(async (_type: string, _data: BufferSource) => {});
        update = vi.fn(async (_data: BufferSource) => {});
        close = vi.fn(async () => { this.finishClose(); });
    }

    const adapters: MseMediaSource[] = [];
    afterEach(() => {
        for (const adapter of adapters.splice(0)) adapter.destroy();
    });

    async function settle() {
        for (let i = 0; i < 12; i++) await flush();
    }

    function deferred<T>() {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((done) => { resolve = done; });
        return { promise, resolve };
    }

    function setup(serverCertificate?: Uint8Array, deferAccess?: Promise<unknown>) {
        const sessions: KeySession[] = [];
        const keys = {
            createSession: vi.fn(() => {
                const session = new KeySession();
                sessions.push(session);
                return session;
            }),
            setServerCertificate: vi.fn(async (_bytes: ArrayBuffer) => true),
        };
        const access = { createMediaKeys: vi.fn(async () => keys) };
        const requestAccess = vi.fn(async (_keySystem: string) => {
            if (deferAccess) await deferAccess;
            return access;
        });
        vi.stubGlobal('navigator', { requestMediaKeySystemAccess: requestAccess });
        const video = Object.assign(new MockVideoElement(), {
            mediaKeys: null as unknown,
            setMediaKeys: vi.fn(async (value: unknown) => { video.mediaKeys = value; }),
        });
        const reconnect = (overrides: Partial<DrmConfig> = {}) => {
            const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, {
                drmConfig: { licenseUrl: 'https://license.example.invalid/', ...(serverCertificate === undefined ? {} : { serverCertificate }), ...overrides },
            });
            adapters.push(adapter);
            return adapter;
        };
        const adapter = reconnect();
        const encrypted = async (id: number, initDataType = 'cenc') => {
            video.dispatch({
                type: 'encrypted', initDataType, initData: Uint8Array.of(id).buffer,
            } as unknown as Event);
            await settle();
        };
        const message = (session: KeySession, byte = 1) => session.dispatch({
            type: 'message', message: Uint8Array.of(byte).buffer, target: session,
        } as unknown as Event);
        return { adapter, video, keys, access, requestAccess, sessions, encrypted, reconnect, message };
    }

    it('repeated identical initialization does not duplicate the request', async () => {
        const { encrypted, sessions } = setup();
        await encrypted(1);
        await encrypted(1);
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.generateRequest).toHaveBeenCalledTimes(1);
    });

    it('processes distinct initialization data instead of discarding the second key request', async () => {
        const { encrypted, sessions } = setup();
        await encrypted(1);
        await encrypted(2);
        expect(sessions.flatMap((session) => session.generateRequest.mock.calls)).toHaveLength(2);
    });

    it('does not attach keys or create a session when setup completes after destruction', async () => {
        const pending = deferred<void>();
        const { adapter, video, keys, access, encrypted } = setup(undefined, pending.promise);
        await encrypted(1);
        adapter.destroy();
        pending.resolve();
        await settle();
        expect(access.createMediaKeys).not.toHaveBeenCalled();
        expect(video.setMediaKeys).not.toHaveBeenCalled();
        expect(keys.createSession).not.toHaveBeenCalled();
    });

    it('stops license requests from the old session after destruction', async () => {
        const { adapter, encrypted, sessions, message } = setup();
        const fetchLicense = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) }));
        vi.stubGlobal('fetch', fetchLicense);
        await encrypted(1);
        adapter.destroy();
        message(sessions[0]!);
        await settle();
        expect(fetchLicense).not.toHaveBeenCalled();
        expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
    });

    it('passes only the selected certificate bytes to the CDM', async () => {
        const bytes = Uint8Array.of(99, 1, 2, 3, 88).subarray(1, 4);
        const { keys, encrypted } = setup(bytes);
        await encrypted(1);
        expect([...new Uint8Array(keys.setServerCertificate.mock.calls[0]![0])]).toEqual([1, 2, 3]);
    });

    it('snapshots the certificate before asynchronous key setup', async () => {
        const certificate = Uint8Array.of(1, 2, 3);
        const pending = deferred<void>();
        const { keys, encrypted } = setup(certificate, pending.promise);
        await encrypted(1);
        certificate.fill(9);
        pending.resolve();
        await settle();
        expect([...new Uint8Array(keys.setServerCertificate.mock.calls[0]![0])]).toEqual([1, 2, 3]);
    });

    it('does not request EME access when DRM is not configured', async () => {
        const requestAccess = vi.fn();
        vi.stubGlobal('navigator', { requestMediaKeySystemAccess: requestAccess });
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapters.push(adapter);
        video.dispatch({ type: 'encrypted', initDataType: 'cenc', initData: Uint8Array.of(1).buffer } as unknown as Event);
        await settle();
        expect(requestAccess).not.toHaveBeenCalled();
    });

    it('deduplicates identical initialization while key setup is pending', async () => {
        const pending = deferred<void>();
        const { encrypted, sessions } = setup(undefined, pending.promise);
        await encrypted(1);
        await encrypted(1);
        pending.resolve();
        await settle();
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.generateRequest).toHaveBeenCalledTimes(1);
    });

    it('does not conflate initialization data types', async () => {
        const { encrypted, sessions } = setup();
        await encrypted(1, 'cenc');
        await encrypted(1, 'keyids');
        expect(sessions).toHaveLength(2);
    });

    it('closes every session on destruction, without detaching compatible MediaKeys', async () => {
        const { adapter, video, encrypted, sessions, keys } = setup();
        await encrypted(1);
        await encrypted(2);
        adapter.destroy();
        adapter.destroy();
        expect(sessions).toHaveLength(2);
        for (const session of sessions) expect(session.close).toHaveBeenCalledTimes(1);
        expect(video.mediaKeys).toBe(keys);
        expect(video.setMediaKeys).toHaveBeenCalledTimes(1);
    });

    it('reuses compatible keys on reconnect but creates fresh owned sessions', async () => {
        const { adapter, encrypted, sessions, reconnect, requestAccess, video } = setup();
        await encrypted(1);
        adapter.destroy();
        reconnect();
        await encrypted(1);
        expect(requestAccess).toHaveBeenCalledTimes(1);
        expect(video.setMediaKeys).toHaveBeenCalledTimes(1);
        expect(sessions).toHaveLength(2);
        expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
        expect(sessions[1]!.close).not.toHaveBeenCalled();
    });

    it('does not reuse keys when the configured key system changes', async () => {
        const { adapter, encrypted, reconnect, requestAccess, video } = setup();
        await encrypted(1);
        adapter.destroy();
        reconnect({ keySystem: 'org.w3.clearkey' });
        await encrypted(1);
        expect(requestAccess).toHaveBeenCalledTimes(2);
        expect(requestAccess.mock.calls[1]![0]).toBe('org.w3.clearkey');
        expect(video.setMediaKeys).toHaveBeenCalledTimes(2);
    });

    it('does not reuse keys when the configured server certificate changes', async () => {
        const { adapter, encrypted, reconnect, keys } = setup(Uint8Array.of(1));
        await encrypted(1);
        adapter.destroy();
        reconnect({ serverCertificate: Uint8Array.of(2) });
        await encrypted(1);
        expect(keys.setServerCertificate).toHaveBeenCalledTimes(2);
        expect([...new Uint8Array(keys.setServerCertificate.mock.calls[1]![0])]).toEqual([2]);
    });

    it('serializes a replacement setup behind an in-flight setMediaKeys', async () => {
        const { adapter, video, encrypted, sessions, reconnect, requestAccess } = setup();
        const pending = deferred<void>();
        const attach = video.setMediaKeys.getMockImplementation()!;
        video.setMediaKeys.mockImplementationOnce(async (keys) => {
            await pending.promise;
            await attach(keys);
        });
        await encrypted(1);
        expect(video.setMediaKeys).toHaveBeenCalledTimes(1);
        adapter.destroy();
        reconnect({ keySystem: 'org.w3.clearkey' });
        await encrypted(2);
        expect(requestAccess).toHaveBeenCalledTimes(1);
        expect(video.setMediaKeys).toHaveBeenCalledTimes(1);
        pending.resolve();
        await settle();
        expect(requestAccess).toHaveBeenCalledTimes(2);
        expect(video.setMediaKeys).toHaveBeenCalledTimes(2);
        expect(sessions).toHaveLength(1);
        expect(new Uint8Array(sessions[0]!.generateRequest.mock.calls[0]![1] as ArrayBuffer)).toEqual(Uint8Array.of(2));
    });

    it('a retired permission request does not block the replacement adapter', async () => {
        const pending = deferred<void>();
        const { adapter, access, encrypted, sessions, reconnect, requestAccess } = setup(undefined, pending.promise);
        await encrypted(1);
        adapter.destroy();
        requestAccess.mockResolvedValueOnce(access);
        reconnect();
        try {
            await encrypted(2);
            expect(requestAccess).toHaveBeenCalledTimes(2);
            expect(sessions).toHaveLength(1);
        } finally {
            pending.resolve();
            await settle();
        }
        expect(sessions).toHaveLength(1);
    });

    it.each(['create', 'certificate'] as const)('stops setup after destruction during %s', async (stage) => {
        const { adapter, video, access, keys, encrypted } = setup(Uint8Array.of(1));
        const pending = deferred<void>();
        if (stage === 'create') access.createMediaKeys.mockImplementationOnce(async () => {
            await pending.promise;
            return keys;
        });
        else keys.setServerCertificate.mockImplementationOnce(async () => {
            await pending.promise;
            return true;
        });
        await encrypted(1);
        adapter.destroy();
        pending.resolve();
        await settle();
        if (stage === 'create') expect(keys.setServerCertificate).not.toHaveBeenCalled();
        expect(video.setMediaKeys).not.toHaveBeenCalled();
        expect(keys.createSession).not.toHaveBeenCalled();
    });

    it('does not create sessions if key attachment failed', async () => {
        const { adapter, video, encrypted, keys } = setup();
        const error = new Error('attachment failed');
        video.setMediaKeys.mockRejectedValueOnce(error);
        const onError = vi.fn();
        adapter.onError = onError;
        await encrypted(1);
        expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        expect(keys.createSession).not.toHaveBeenCalled();
    });

    it('a failed attachment and throwing error listener do not block a reconnect', async () => {
        const { adapter, video, encrypted, sessions, reconnect } = setup();
        video.setMediaKeys.mockRejectedValueOnce(new Error('attachment failed'));
        adapter.onError = () => { throw new Error('consumer error'); };
        await encrypted(1);
        expect(sessions).toHaveLength(0);
        adapter.destroy();
        reconnect();
        await encrypted(1);
        expect(sessions).toHaveLength(1);
    });

    it.each(['throw', 'reject'] as const)('contains a %s from session close without stranding other sessions', async (mode) => {
        const { adapter, encrypted, sessions } = setup();
        await encrypted(1);
        await encrypted(2);
        if (mode === 'throw') sessions[0]!.close.mockImplementationOnce(() => { throw new Error('close failed'); });
        else sessions[0]!.close.mockRejectedValueOnce(new Error('close failed'));
        expect(() => adapter.destroy()).not.toThrow();
        await settle();
        for (const session of sessions) expect(session.close).toHaveBeenCalledTimes(1);
    });

    it('releases a failed session so a repeated initialization can retry', async () => {
        const { adapter, keys, encrypted, sessions } = setup();
        const error = new Error('generate failed');
        const create = keys.createSession.getMockImplementation()!;
        keys.createSession.mockImplementationOnce(() => {
            const session = create();
            session.generateRequest.mockRejectedValueOnce(error);
            return session;
        });
        const onError = vi.fn();
        adapter.onError = onError;
        await encrypted(1);
        expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
        await encrypted(1);
        expect(sessions).toHaveLength(2);
    });

    it('forgets a session closed by the CDM so initialization can retry', async () => {
        const { encrypted, sessions } = setup();
        await encrypted(1);
        sessions[0]!.finishClose();
        await settle();
        await encrypted(1);
        expect(sessions).toHaveLength(2);
    });

    it('ignores a late generation failure from a session the CDM already closed', async () => {
        const { adapter, encrypted, sessions, keys } = setup();
        let reject!: (error: Error) => void;
        const pending = new Promise<void>((_resolve, fail) => { reject = fail; });
        const create = keys.createSession.getMockImplementation()!;
        keys.createSession.mockImplementationOnce(() => {
            const session = create();
            session.generateRequest.mockReturnValueOnce(pending);
            return session;
        });
        const onError = vi.fn();
        adapter.onError = onError;
        await encrypted(1);
        sessions[0]!.finishClose();
        await settle();
        await encrypted(1);
        reject(new Error('closed'));
        await settle();
        expect(sessions).toHaveLength(2);
        expect(onError).not.toHaveBeenCalled();
    });

    it('delivers license replies and renewal replies to their own sessions', async () => {
        const { encrypted, sessions, message } = setup();
        const fetchLicense = vi.fn(async (_url: string, init: RequestInit) => ({
            ok: true, arrayBuffer: async () => init.body as ArrayBuffer,
        }));
        vi.stubGlobal('fetch', fetchLicense);
        await encrypted(1);
        await encrypted(2);
        message(sessions[0]!, 3);
        message(sessions[1]!, 4);
        await settle();
        message(sessions[0]!, 5);
        await settle();
        expect(sessions[0]!.update.mock.calls.map(([data]) => [...new Uint8Array(data as ArrayBuffer)])).toEqual([[3], [5]]);
        expect(sessions[1]!.update.mock.calls.map(([data]) => [...new Uint8Array(data as ArrayBuffer)])).toEqual([[4]]);
    });

    it.each(['response', 'body'] as const)('cancels an in-flight license %s and never updates a retired session', async (stage) => {
        const { adapter, encrypted, sessions, message } = setup();
        const pending = deferred<void>();
        const fetchLicense = vi.fn(async (_url: string, _init: RequestInit) => {
            if (stage === 'response') await pending.promise;
            return { ok: true, arrayBuffer: async () => {
                if (stage === 'body') await pending.promise;
                return new ArrayBuffer(1);
            } };
        });
        vi.stubGlobal('fetch', fetchLicense);
        await encrypted(1);
        message(sessions[0]!);
        await settle();
        expect(fetchLicense).toHaveBeenCalledTimes(1);
        const signal = fetchLicense.mock.calls[0]![1].signal;
        adapter.destroy();
        pending.resolve();
        await settle();
        expect(sessions[0]!.update).not.toHaveBeenCalled();
        expect(signal?.aborted).toBe(true);
    });

    it('surfaces license failures and releases the failed session', async () => {
        const { adapter, encrypted, sessions, message } = setup();
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403, statusText: 'Forbidden' })));
        const onError = vi.fn();
        adapter.onError = onError;
        await encrypted(1);
        message(sessions[0]!);
        await settle();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]![0].message).toContain('403');
        expect(sessions[0]!.update).not.toHaveBeenCalled();
        expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
    });
});

describe('seam-overlap default visibility (non-silent accountability)', () => {
    it('the first seam per track is surfaced even with debug DISABLED', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        adapter.debug = false;                                          // default consumer configuration
        const initCount = vsb.appendedPayloads.length;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        adapter.appendChunk('video', makeSegment({ bmd: 497, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();
        adapter.appendChunk('video', makeSegment({ bmd: 995, defaultDur: 100, sampleCount: 5 }), 'track1');
        await flush();

        expect(vsb.appendedPayloads.length).toBe(initCount + 3);        // all appended
        const seamWarns = warn.mock.calls.filter((c) => String(c[0]).includes('seam overlap on track'));
        expect(seamWarns).toHaveLength(1);                              // first is unconditional; later are debug-only
        warn.mockRestore();
    });
});

describe('MSE append observations', () => {
    it('reports each queued token only at its own successful updateend', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], first = {}, second = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            vsb.autoComplete = false;
            adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, first);
            adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, second);
            expect(events).toEqual([]);
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
            expect(events).toEqual([{ token: first, state: 'appended', reason: null }]);
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
            expect(events).toEqual([{ token: first, state: 'appended', reason: null }, { token: second, state: 'appended', reason: null }]);
        } finally { off(); adapter.destroy(); }
    });

    it.each(['sync', 'async'] as const)('reports %s append failure without ever claiming appended', async mode => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], token = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            if (mode === 'sync') vsb.throwNextAppend = new Error('append rejected');
            else vsb.errorNextAppend = true;
            adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, token);
            await flush();
            expect(events).toEqual([{ token, state: 'discarded', reason: 'append error' }]);
        } finally { off(); adapter.destroy(); }
    });

    it('reports a contained replay synchronously on its own token', async () => {
        const { adapter } = await makeReadyAdapter(), events: unknown[] = [], token = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            const data = makeSegment({ bmd: 0, sampleCount: 1 });
            adapter.appendChunk('video', data, 'video', 1n); await flush();
            adapter.appendChunk('video', data, 'video', 1n, token);
            expect(events).toEqual([{ token, state: 'discarded', reason: 'treated as a replay' }]);
        } finally { off(); adapter.destroy(); }
    });

    it.each(['reset', 'destroy'] as const)('terminates queued and in-flight tokens at %s, ignoring late old-buffer completion', async action => {
        const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], first = {}, second = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            vsb.autoComplete = false;
            adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, first);
            adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, second);
            adapter[action]();
            expect(events).toEqual([
                { token: first, state: 'discarded', reason: action === 'reset' ? 'decoder reset' : 'destroyed' },
                { token: second, state: 'discarded', reason: action === 'reset' ? 'decoder reset' : 'destroyed' },
            ]);
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend'); expect(events).toHaveLength(2);
        } finally { off(); adapter.destroy(); }
    });

    it('preserves the token across a quota eviction retry with only one terminal', async () => {
        const { adapter, vsb, video } = await makeReadyAdapter(), events: unknown[] = [], token = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            video.currentTime = 10; vsb.buffered = makeTimeRanges([[0, 10]]);
            vsb.throwNextAppend = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
            adapter.appendChunk('video', makeSegment({ bmd: 1000, sampleCount: 1 }), 'video', 1n, token);
            expect(events).toEqual([]); expect(vsb.removeCalls).toEqual([[0, 9]]);
            await flush(); await flush();
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
        } finally { off(); adapter.destroy(); }
    });

    it('reports the current chunk discarded when quota recovery flushes it', async () => {
        const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], token = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const off = adapter.observeAppends(event => { events.push(event); });
        try {
            vsb.throwNextAppend = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
            adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, token);
            await flush();
            expect(events).toEqual([{ token, state: 'discarded', reason: 'flushed' }]);
        } finally { off(); adapter.destroy(); }
    });

    it('contains listener faults and a reentrant destroy without draining the next chunk', async () => {
        const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], first = {}, second = {};
        expect(adapter.observeAppends).toBeTypeOf('function');
        const bad = adapter.observeAppends(async () => { throw new Error('observer rejected'); });
        const off = adapter.observeAppends(event => { events.push(event); if (event.state === 'appended') adapter.destroy(); });
        try {
            vsb.autoComplete = false;
            adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, first);
            adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, second);
            const before = vsb.appendedPayloads.length;
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend'); await flush();
            expect(events).toEqual([{ token: first, state: 'appended', reason: null }, { token: second, state: 'discarded', reason: 'destroyed' }]);
            expect(vsb.appendedPayloads).toHaveLength(before);
        } finally { bad(); off(); adapter.destroy(); }
    });
});

it('reports not-attached and destroyed append calls without changing media behavior', () => {
    const adapter = new MseMediaSource(new MockVideoElement() as unknown as HTMLVideoElement), events: unknown[] = [], a = {}, b = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, a);
        adapter.destroy();
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, b);
        expect(events).toEqual([{ token: a, state: 'discarded', reason: 'not attached' }, { token: b, state: 'discarded', reason: 'destroyed' }]);
    } finally { off(); adapter.destroy(); }
});

it('reports a queued stale group after the earlier append commits its floor', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], first = {}, stale = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 1000, sampleCount: 1 }), 'video', 20n, first);
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 10n, stale);
        vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        expect(events).toEqual([{ token: first, state: 'appended', reason: null }, { token: stale, state: 'discarded', reason: 'stale group' }]);
        expect(vsb.appendedPayloads).toHaveLength(2); // init + first, never the queued stale chunk
    } finally { off(); adapter.destroy(); }
});

it('discards old-codec queued tokens at retype while the actual in-flight append completes', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], first = {}, queued = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, first);
        adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, queued);
        const changing = adapter.changeType('video', 'avc1.42c01f', makeInit(1, 100));
        expect(events).toEqual([{ token: queued, state: 'discarded', reason: 'retype' }]);
        vsb.autoComplete = true; vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        await changing;
        expect(events).toEqual([{ token: queued, state: 'discarded', reason: 'retype' }, { token: first, state: 'appended', reason: null }]);
    } finally { off(); adapter.destroy(); }
});

it('copies a queued retry token only once when quota eviction itself throws and recovery flushes', async () => {
    const { adapter, vsb, video } = await makeReadyAdapter(), events: unknown[] = [], token = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        video.currentTime = 10; vsb.buffered = makeTimeRanges([[0, 10]]);
        vsb.throwNextAppend = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
        vsb.throwNextRemove = new Error('eviction failed');
        adapter.appendChunk('video', makeSegment({ bmd: 1000, sampleCount: 1 }), 'video', 1n, token);
        await flush();
        expect(events).toEqual([{ token, state: 'discarded', reason: 'flushed' }]);
    } finally { off(); adapter.destroy(); }
});

it('does not reconstruct unobserved append history and stops deliveries to detached listeners', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), detached = vi.fn(), current = vi.fn(), old = {}, next = {};
    const off = adapter.observeAppends(detached);
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, old);
        off(); vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, next);
        const stop = adapter.observeAppends(current);
        vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        expect(detached).not.toHaveBeenCalled(); expect(current).not.toHaveBeenCalled();
        stop();
    } finally { off(); adapter.destroy(); }
});

it('keeps other observers valid and gives each a separate event record', async () => {
    const { adapter } = await makeReadyAdapter(), kept = vi.fn(), removed = vi.fn(), token = {};
    const first = adapter.observeAppends(event => { Reflect.set(event, 'state', 'changed'); throw new Error('observer threw'); });
    const off = adapter.observeAppends(removed), last = adapter.observeAppends(kept);
    try {
        off(); adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, token); await flush();
        expect(removed).not.toHaveBeenCalled(); expect(kept).toHaveBeenCalledExactlyOnceWith({ token, state: 'appended', reason: null });
    } finally { first(); off(); last(); adapter.destroy(); }
});

it('keeps ownership of a quota retry still queued after recovery fails, instead of reporting two terminals', async () => {
    const { adapter, vsb, video } = await makeReadyAdapter(), events: unknown[] = [], flushed = {}, retry = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        vsb.throwNextAppend = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, flushed);
        expect(events).toEqual([{ token: flushed, state: 'discarded', reason: 'flushed' }]);
        video.currentTime = 10; vsb.buffered = makeTimeRanges([[0, 10]]);
        vsb.throwNextAppend = Object.assign(new Error('quota again'), { name: 'QuotaExceededError' });
        vsb.throwNextRemove = new Error('remove failed');
        adapter.appendChunk('video', makeSegment({ bmd: 1000, sampleCount: 1 }), 'video', 2n, retry);
        // The old recovery path still owns this retry in its queue. No terminal
        // can be asserted until it really appends or that queue is discarded.
        expect(events).toHaveLength(1);
        adapter.reset();
        expect(events).toEqual([{ token: flushed, state: 'discarded', reason: 'flushed' }, { token: retry, state: 'discarded', reason: 'decoder reset' }]);
    } finally { off(); adapter.destroy(); }
});

it('does not retype a superseded buffer after an observation resets it', async () => {
    const { adapter, vsb } = await makeReadyAdapter();
    const off = adapter.observeAppends(event => { if (event.reason === 'retype') adapter.reset(); });
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, {});
        adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'video', 2n, {});
        const changing = adapter.changeType('video', 'avc1.42c01f', makeInit(1, 100));
        vsb.autoComplete = true; vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        await changing;
        expect(vsb.changeTypeCalls).toEqual([]);
    } finally { off(); adapter.destroy(); }
});

it('does not drain a replacement generation into the old buffer after a stale-drop observer resets it', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), fresh = {};
    const off = adapter.observeAppends(event => {
        if (event.reason !== 'stale group') return;
        adapter.reset(); adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
        adapter.appendChunk('video', makeSegment({ bmd: 2000, sampleCount: 1 }), 'video', 30n, fresh);
    });
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 1000, sampleCount: 1 }), 'video', 20n, {});
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 10n, {});
        vsb.updating = false; vsb.fire('update'); vsb.fire('updateend'); await flush(); await flush();
        expect(vsb.appendedPayloads).toHaveLength(2); // old init + old media only
        expect(currentMs.videoBuffer).not.toBe(vsb);
        expect(currentMs.videoBuffer.appendedPayloads).toHaveLength(2); // new init + fresh media
    } finally { off(); adapter.destroy(); }
});


it('owns the append token before a synchronous updateend and forgets it after completion', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], token = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    vi.spyOn(vsb, 'appendBuffer').mockImplementation(data => {
        vsb.appendedPayloads.push(new Uint8Array(data as ArrayBuffer));
        vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
    });
    try {
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, token);
        expect(events).toEqual([{ token, state: 'appended', reason: null }]);
        vsb.fire('updateend'); expect(events).toHaveLength(1);
    } finally { off(); adapter.destroy(); }
});

it('attributes interleaved audio and video completions by token rather than append order', async () => {
    const adapter = new MseMediaSource(new MockVideoElement() as unknown as HTMLVideoElement), events: unknown[] = [], video = {}, audio = {};
    adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) }, audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
    currentMs.open(); await flush(); await flush();
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        currentMs.videoBuffer.autoComplete = false; currentMs.audioBuffer.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, video);
        adapter.appendChunk('audio', makeSegment({ bmd: 0, sampleCount: 1, trackId: 2 }), 'audio', 1n, audio);
        currentMs.audioBuffer.updating = false; currentMs.audioBuffer.fire('update'); currentMs.audioBuffer.fire('updateend');
        expect(events).toEqual([{ token: audio, state: 'appended', reason: null }]);
        currentMs.videoBuffer.updating = false; currentMs.videoBuffer.fire('update'); currentMs.videoBuffer.fire('updateend');
        expect(events).toEqual([{ token: audio, state: 'appended', reason: null }, { token: video, state: 'appended', reason: null }]);
    } finally { off(); adapter.destroy(); }
});

it('does not call an aborted append successful or commit its timeline as replay knowledge', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], aborted = {}, retry = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        vsb.autoComplete = false;
        const bytes = makeSegment({ bmd: 0, sampleCount: 1 });
        adapter.appendChunk('video', bytes, 'video', 1n, aborted);
        vsb.updating = false; vsb.fire('abort'); vsb.fire('updateend');
        expect(events).toEqual([{ token: aborted, state: 'discarded', reason: 'append aborted' }]);
        vsb.autoComplete = true;
        adapter.appendChunk('video', bytes, 'video', 1n, retry); await flush();
        expect(events).toEqual([{ token: aborted, state: 'discarded', reason: 'append aborted' }, { token: retry, state: 'appended', reason: null }]);
    } finally { off(); adapter.destroy(); }
});

it('refuses to infer append success from an updateend without a positive or negative witness', async () => {
    const { adapter, vsb } = await makeReadyAdapter(), events: unknown[] = [], token = {};
    const off = adapter.observeAppends(event => { events.push(event); });
    try {
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'video', 1n, token);
        vsb.updating = false; vsb.fire('updateend');
        expect(events).toEqual([{ token, state: 'unavailable', reason: 'completion unproven' }]);
    } finally { off(); adapter.destroy(); }
});

it('does not create replay-suppression knowledge from an unproven completion even without diagnostics', async () => {
    const { adapter, vsb } = await makeReadyAdapter();
    try {
        const bytes = makeSegment({ bmd: 0, sampleCount: 1 });
        vsb.autoComplete = false; adapter.appendChunk('video', bytes, 'video', 1n);
        vsb.updating = false; vsb.fire('updateend'); // deliberately missing update/error/abort
        vsb.autoComplete = true; adapter.appendChunk('video', bytes, 'video', 1n); await flush();
        expect(vsb.appendedPayloads).toHaveLength(3); // init + first attempt + real retry
    } finally { adapter.destroy(); }
});

describe('SourceBuffer mutation terminal ownership', () => {
  it.each(['before update', 'after update'])('does not use the old append terminal for the new init: %s', async timing => {
    const { adapter, vsb } = await makeReadyAdapter();
    try {
      vsb.autoComplete = false;
      adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'old', 1n);
      // MSE buffer-append sets updating=false, then queues update and updateend
      // as distinct tasks. A new selection can run before either queued task,
      // or after update and before updateend. No failure occurred.
      vsb.updating = false;
      if (timing === 'after update') vsb.fire('update');
      let state = 'pending';
      const changing = adapter.changeType('video', 'avc1.42c01e', makeInit(7, 200));
      void changing.then(() => { state = 'resolved'; }, e => { state = 'rejected:' + e.message; });
      if (timing === 'before update') vsb.fire('update');
      vsb.fire('updateend'); // old append's queued terminal, new init still updating
      await flush();
      await flush();
      console.log(JSON.stringify({ timing, state, newInitStillUpdating: vsb.updating }));
      expect.soft(state, 'the old terminal cannot settle the new init').toBe('pending');
      vsb.updating = false;
      vsb.fire('update');
      vsb.fire('updateend');
      await expect(changing).resolves.toBeUndefined();
    } finally { adapter.destroy(); }
  });
});

describe.each(['audio', 'video'] as const)('MSE %s append scheduling', mediaType => {
    const ready = async (options: ConstructorParameters<typeof MseMediaSource>[1] = {}, timescale?: number) => {
        const video = new MockVideoElement();
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement, options);
        adapter.setPlaybackIntent(false);
        adapter.initialize({ [mediaType]: { codec: mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2',
            initData: makeInit(1, 100, mediaType === 'video' ? 'vide' : 'soun', timescale) } });
        currentMs.open(); await flush();
        const buffer = mediaType === 'video' ? currentMs.videoBuffer : currentMs.audioBuffer;
        return { adapter, video, buffer, initial: buffer.appendedPayloads.length };
    };
    it('forgets old sparse refusals while preserving recent refused holes', async () => {
        vi.useFakeTimers(); const h = await ready({ maxQueuedChunks: 1 });
        const frame = (bmd: number) => makeSegment({ bmd, sampleCount: 1 });
        const last = 400 + 4095 * 200;
        try {
            h.adapter.appendChunk(mediaType, frame(0), 'track'); await flush();
            h.buffer.autoComplete = false;
            h.adapter.appendChunk(mediaType, frame(100), 'track');
            h.adapter.appendChunk(mediaType, frame(200), 'track');
            for (let bmd = 400; bmd <= last; bmd += 200) h.adapter.appendChunk(mediaType, frame(bmd), 'track');
            h.buffer.autoComplete = true; h.buffer.updating = false;
            h.buffer.fire('update'); h.buffer.fire('updateend'); await flush();
            h.adapter.appendChunk(mediaType, frame(300), 'track'); await flush();
            h.adapter.appendChunk(mediaType, frame(500), 'track'); await flush();
            await vi.advanceTimersByTimeAsync(249);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(300));
            await vi.advanceTimersByTimeAsync(1);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(500));
            h.adapter.appendChunk(mediaType, frame(last - 100), 'track');
            await vi.advanceTimersByTimeAsync(250);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(last - 100));
            h.adapter.appendChunk(mediaType, frame(last + 100), 'track'); await flush();
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(last + 100));
            // Obsolete metadata cannot affect playback, so inspect only its retained size.
            const state = h.adapter as unknown as Record<'audioTimelines' | 'videoTimelines',
                Map<string, { refused?: { size: number } }>>;
            expect([...state[`${mediaType}Timelines`].values()].map(t => t.refused?.size ?? 0)).toEqual([0]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each(['maxQueuedChunks', 'maxQueuedBytes'] as const)('warns once per track when %s refuses media', async bound => {
        const frame = (bmd: number) => makeSegment({ bmd, sampleCount: 1 });
        const h = await ready({ [bound]: bound === 'maxQueuedChunks' ? 1 : frame(0).length });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            h.adapter.appendChunk(mediaType, frame(0), 'track'); await flush();
            h.adapter.appendChunk(mediaType, frame(200), 'track');
            for (const name of ['track', 'other']) {
                h.adapter.appendChunk(mediaType, frame(300), name);
                h.adapter.appendChunk(mediaType, frame(400), name);
            }
            expect(warn.mock.calls.map(call => format(...call))).toEqual(['track', 'other'].map(name =>
                expect.stringMatching(new RegExp(`${mediaType}.*${name}.*${bound}`))));
            expect(log.mock.calls.map(call => format(...call)).filter(line => line.includes('queue capacity'))).toEqual([]);
            h.adapter.debug = true;
            h.adapter.appendChunk(mediaType, frame(500), 'track');
            expect(warn).toHaveBeenCalledTimes(2);
            expect(log.mock.calls.map(call => format(...call)).filter(line => line.includes('queue capacity')))
                .toEqual([expect.stringContaining(bound)]);
        } finally { h.adapter.destroy(); warn.mockRestore(); log.mockRestore(); }
    });
    it.each(['chunks', 'bytes'] as const)('skips only holes wholly covered by refused %s', async bound => {
        vi.useFakeTimers();
        const frame = (bmd: number) => makeSegment({ bmd, sampleCount: 1 });
        const h = await ready(bound === 'chunks' ? { maxQueuedChunks: 4 } : { maxQueuedBytes: frame(0).length * 4 });
        const events: Array<{ reason: string | null }> = [];
        h.adapter.observeAppends(event => { events.push(event); });
        try {
            h.adapter.appendChunk(mediaType, frame(0), 'track'); await flush();
            for (let i = 2; i < 8; i++) h.adapter.appendChunk(mediaType, frame(i * 100), 'track', undefined, {});
            expect(events.map(event => event.reason)).toEqual(['queue capacity', 'queue capacity']);
            await vi.advanceTimersByTimeAsync(250);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([0, 200, 300, 400, 500].map(frame));
            h.adapter.appendChunk(mediaType, frame(800), 'track'); await flush();
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(800));
            // An equally large span never offered to the adapter still waits.
            h.adapter.appendChunk(mediaType, frame(1100), 'track'); await flush();
            await vi.advanceTimersByTimeAsync(249);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(800));
            await vi.advanceTimersByTimeAsync(1);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(1100));
            // A refused span cannot excuse an adjacent unoffered frame.
            for (let i = 13; i < 19; i++) h.adapter.appendChunk(mediaType, frame(i * 100), 'track');
            await vi.advanceTimersByTimeAsync(250);
            h.adapter.appendChunk(mediaType, frame(2000), 'track'); await flush();
            await vi.advanceTimersByTimeAsync(249);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(1600));
            await vi.advanceTimersByTimeAsync(1);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(2000));
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each(['clear', 'retype', 'reset', 'seek'] as const)('retires refused ranges with the timeline on %s', async action => {
        vi.useFakeTimers(); const h = await ready({ maxQueuedChunks: 4 });
        const frame = (bmd: number) => makeSegment({ bmd, sampleCount: 1 });
        const config = { [mediaType]: { codec: mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2',
            initData: makeInit(1, 100, mediaType === 'video' ? 'vide' : 'soun') } };
        try {
            h.adapter.appendChunk(mediaType, frame(0), 'track'); await flush();
            for (let i = 2; i < 8; i++) h.adapter.appendChunk(mediaType, frame(i * 100), 'track');
            await vi.advanceTimersByTimeAsync(250);
            h.adapter.appendChunk(mediaType, frame(800), 'track'); await flush();
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(frame(800));
            for (let i = 10; i < 16; i++) h.adapter.appendChunk(mediaType, frame(i * 100), 'track');
            await vi.advanceTimersByTimeAsync(250);
            if (action === 'clear') h.adapter.clearTimeline(mediaType, 'track');
            else if (action === 'retype') await h.adapter.changeType(mediaType, config[mediaType]!.codec, config[mediaType]!.initData);
            else if (action === 'reset') { h.adapter.reset(); h.adapter.initialize(config); }
            else {
                h.video.removeAttribute = name => { if (name === 'src') h.video.src = ''; };
                currentMs = new MockMediaSource(); h.adapter.beginSeek({}).initialize(config); currentMs.open();
            }
            await flush();
            const buffer = mediaType === 'video' ? currentMs.videoBuffer : currentMs.audioBuffer;
            h.adapter.appendChunk(mediaType, frame(1300), 'track'); await flush();
            h.adapter.appendChunk(mediaType, frame(1600), 'track'); await flush();
            await vi.advanceTimersByTimeAsync(249);
            expect(buffer.appendedPayloads.at(-1)).toEqual(frame(1300));
            await vi.advanceTimersByTimeAsync(1);
            expect(buffer.appendedPayloads.at(-1)).toEqual(frame(1600));
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each([118, 940])('retains a whole burst of %i frames behind a hole with default limits', async count => {
        vi.useFakeTimers(); const h = await ready({}, 48000);
        const events: Array<{ state: string }> = [];
        h.adapter.observeAppends(event => { events.push(event); });
        const frame = (bmd: number) => makeSegment({ bmd, defaultDur: 1024, sampleCount: 1 });
        const prefix = frame(0), burst = Array.from({ length: count }, (_, i) => frame((i + 2) * 1024));
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            for (const chunk of burst) h.adapter.appendChunk(mediaType, chunk, 'track', 2n, {});
            expect(events).toEqual([]);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            await vi.advanceTimersByTimeAsync(250);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, ...burst]);
            expect(events).toHaveLength(count);
            expect(events.every(event => event.state === 'appended')).toBe(true);
            const next = frame((count + 2) * 1024);
            h.adapter.appendChunk(mediaType, next, 'track', 3n); await flush();
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(next);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each([[90000, 3000, 1], [90000, 3000, 90], [48000, 960, 48], [1000, 33, 1]])(
        'appends and coalesces 1 ms drift at %i Hz, duration %i, drift %i', async (scale, dur, drift) => {
        vi.useFakeTimers(); const h = await ready({}, scale);
        try {
            const timers = vi.getTimerCount();
            const segments = Array.from({ length: 30 }, (_, i) =>
                makeSegment({ bmd: i * (dur + drift), defaultDur: dur, sampleCount: 1 }));
            for (const [i, segment] of segments.entries()) {
                h.adapter.appendChunk(mediaType, segment, 'track', BigInt(i)); await flush();
            }
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual(segments);
            expect(vi.getTimerCount()).toBe(timers);
            // The private index has no public size; inspect only its fragmentation.
            const indexes = (h.adapter as unknown as Record<'audioTimelines' | 'videoTimelines',
                Map<string, { index: { size: number } }>>)[`${mediaType}Timelines`];
            const index = [...indexes.values()][0]!.index;
            expect(index.size).toBe(1);
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 29 * (dur + drift) + dur + 91,
                defaultDur: dur, sampleCount: 1 }), 'track'); await flush();
            vi.advanceTimersByTime(250); await flush();
            expect(index.size).toBe(2);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it('still holds a one-frame hole when fragments carry tick drift', async () => {
        vi.useFakeTimers(); const h = await ready({}, 90000);
        const prefix = makeSegment({ bmd: 0, defaultDur: 3000, sampleCount: 1 });
        const tail = makeSegment({ bmd: 3001, defaultDur: 3000, sampleCount: 1 });
        const head = makeSegment({ bmd: 6002, defaultDur: 3000, sampleCount: 1 });
        try {
            const timers = vi.getTimerCount();
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            vi.advanceTimersByTime(100);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
            expect(vi.getTimerCount()).toBe(timers);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each([[90000, 90], [44100, 44], [1000, 1]])(
        'accepts the 1 ms boundary at %i Hz (%i ticks) but holds larger and unknown-clock gaps', async (scale, slack) => {
        for (const [clock, gap, passes] of [[scale, slack, true], [scale, slack + 1, false],
            [600, 1, false], [30, 1, false], [undefined, 1, false]] as const) {
            const h = await ready({}, clock);
            try {
                h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
                h.adapter.appendChunk(mediaType, makeSegment({ bmd: 100 + gap, sampleCount: 1 }), 'track'); await flush();
                expect(h.buffer.appendedPayloads).toHaveLength(h.initial + (passes ? 2 : 1));
            } finally { h.adapter.destroy(); }
        }
    });
    // Evaluation counterexample: the incoming duration must not hide a complete missing sample.
    it.each([[90000, 100, 100, 200], [48000, 960, 960, 1920],
        [90000, 3000, 1500, 3000], [90000, 3000, 91, 3000]])(
        'preserves a shorter missing tail at %i Hz (%i/%i/%i)', async (scale, first, missing, next) => {
        vi.useFakeTimers(); const h = await ready({}, scale); const token = {}, events: unknown[] = [];
        h.adapter.observeAppends(event => { events.push(event); });
        const prefix = makeSegment({ bmd: 0, defaultDur: first, sampleCount: 1 });
        const tail = makeSegment({ bmd: first, defaultDur: missing, sampleCount: 1 });
        const head = makeSegment({ bmd: first + missing, defaultDur: next, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            vi.advanceTimersByTime(100);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n, token); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it('tolerates variable-duration drift while preserving a missing 750-tick sample', async () => {
        const h = await ready({}, 90000);
        const variable = (bmd: number) => cat(box('moof', box('traf', cat(tfhd(1), tfdt(bmd),
            fullBox('trun', 0, 0x100, cat(u32(2), u32(1500), u32(4500)))))), box('mdat', new Uint8Array(16)));
        const prefix = variable(0), drifted = variable(6001), head = variable(12751);
        const tail = makeSegment({ bmd: 12001, defaultDur: 750, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, drifted, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, drifted]);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, drifted, tail, head]);
        } finally { h.adapter.destroy(); }
    });
    it.each([[0, 100], [1, 0]])('keeps exact waiting for sample count %i and duration %i', async (sampleCount, defaultDur) => {
        for (const gap of [91, 1, 0]) {
            const h = await ready({}, 90000);
            try {
                h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
                const empty = makeSegment({ bmd: 100 + gap, sampleCount, defaultDur });
                h.adapter.appendChunk(mediaType, empty, 'track'); await flush();
                expect(h.buffer.appendedPayloads).toHaveLength(h.initial + (gap === 0 ? 2 : 1));
            } finally { h.adapter.destroy(); }
        }
    });
    it.each(['empty', 'zero-duration', 'empty-leading-moof', 'short-leading-moof'] as const)(
        'preserves a delayed 33 ms tail behind a %s payload', async shape => {
        vi.useFakeTimers(); const h = await ready({}, 90000); const token = {}, events: unknown[] = [];
        h.adapter.observeAppends(event => { events.push(event); });
        const prefix = makeSegment({ bmd: 0, defaultDur: 3000, sampleCount: 1 });
        const tail = makeSegment({ bmd: 3000, defaultDur: 3000, sampleCount: 1 });
        const first = makeSegment({ bmd: 3001, defaultDur: shape === 'short-leading-moof' ? 1 : 0,
            sampleCount: shape === 'empty' || shape === 'empty-leading-moof' ? 0 : 1 });
        const head = shape.endsWith('leading-moof')
            ? cat(first, makeSegment({ bmd: 6000, defaultDur: 3000, sampleCount: 1 })) : first;
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect.soft(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            vi.advanceTimersByTime(100);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n, token); await flush(); await flush();
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each([[90000, 3000, 3000, 33], [48000, 960, 120, 2]])(
        'preserves a tail at %i Hz (prefix %i, tail %i) behind %i degenerate moofs', async (scale, pre, tailDur, empties) => {
        for (const sampleCount of [0, 1]) {
            vi.useFakeTimers(); const h = await ready({}, scale); const token = {}, events: unknown[] = [];
            h.adapter.observeAppends(event => { events.push(event); });
            const prefix = makeSegment({ bmd: 0, defaultDur: pre, sampleCount: 1 });
            const tail = makeSegment({ bmd: pre, defaultDur: tailDur, sampleCount: 1 });
            const parts = [makeSegment({ bmd: pre + 1, defaultDur: 1, sampleCount: 1 })];
            for (let k = 1; k <= empties; k++) parts.push(makeSegment({
                bmd: pre + 2 + k * Math.floor(scale / 1000), defaultDur: 0, sampleCount }));
            parts.push(makeSegment({ bmd: pre + tailDur, defaultDur: pre, sampleCount: 1 }));
            const head = cat(...parts);
            try {
                h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
                h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
                expect.soft(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
                vi.advanceTimersByTime(100);
                h.adapter.appendChunk(mediaType, tail, 'track', 1n, token); await flush(); await flush();
                expect(events).toEqual([{ token, state: 'appended', reason: null }]);
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        }
    });
    it.each([1n, 2n])('documents the 1 ms overlap-loss band with head group %s', async headGroup => {
        // Accepted receiver-policy residual: a head overlapping almost the whole tail can hide it.
        for (const gap of [0, 90, 91]) {
            vi.useFakeTimers(); const h = await ready({}, 90000); const token = {}, events: unknown[] = [];
            h.adapter.observeAppends(event => { events.push(event); });
            const prefix = makeSegment({ bmd: 0, defaultDur: 3000, sampleCount: 1 });
            const tail = makeSegment({ bmd: 3000, defaultDur: 3000, sampleCount: 1 });
            const head = makeSegment({ bmd: 3000 + gap, defaultDur: 3000, sampleCount: 1 });
            try {
                h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
                h.adapter.appendChunk(mediaType, head, 'track', headGroup); await flush();
                vi.advanceTimersByTime(100);
                h.adapter.appendChunk(mediaType, tail, 'track', 1n, token); await flush(); await flush();
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual(gap > 90 ? [prefix, tail, head] : [prefix, head]);
                // Audio group 1 stays appendable while playback has not reached group 2,
                // so its hidden tail meets the replay check, as with head group 1.
                expect(events).toEqual([{ token, state: gap > 90 ? 'appended' : 'discarded',
                    reason: gap > 90 ? null : headGroup === 2n && mediaType === 'video' ? 'stale group' : 'treated as a replay' }]);
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        }
    });
    describe('a group older than the committed floor', () => {
        const second = 90000;
        const group = (index: number) => makeSegment({ bmd: index * second, defaultDur: second, sampleCount: 1 });
        const commitAround = async (h: Awaited<ReturnType<typeof ready>>) => {
            h.adapter.appendChunk(mediaType, group(0), 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, group(2), 'track', 3n); await flush();
            await vi.advanceTimersByTimeAsync(3_000);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([group(0), group(2)]);
            expect(h.adapter.getCommittedGroupFloor(mediaType, 'track')).toBe(3n);
        };
        it(`is ${mediaType === 'audio' ? 'appended' : 'stale'} while playback has not reached the later group`, async () => {
            vi.useFakeTimers(); const h = await ready({}, second); const token = {}, events: unknown[] = [];
            h.adapter.observeAppends(event => { events.push(event); });
            try {
                await commitAround(h);
                h.video.currentTime = 0.5;
                expect(h.adapter.isStaleGroup(mediaType, 'track', 2n)).toBe(mediaType === 'video');
                h.adapter.appendChunk(mediaType, group(1), 'track', 2n, token); await flush(); await flush();
                expect(events.at(-1)).toEqual(mediaType === 'audio'
                    ? { token, state: 'appended', reason: null } : { token, state: 'discarded', reason: 'stale group' });
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual(
                    mediaType === 'audio' ? [group(0), group(2), group(1)] : [group(0), group(2)]);
                expect(h.adapter.getCommittedGroupFloor(mediaType, 'track')).toBe(3n);
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        });
        it('is stale once playback reaches a later committed group', async () => {
            vi.useFakeTimers(); const h = await ready({}, second); const token = {}, events: unknown[] = [];
            h.adapter.observeAppends(event => { events.push(event); });
            try {
                await commitAround(h);
                h.video.currentTime = 2;
                expect(h.adapter.isStaleGroup(mediaType, 'track', 2n)).toBe(true);
                expect(h.adapter.isStaleGroup(mediaType, 'track', 3n)).toBe(false);
                h.adapter.appendChunk(mediaType, group(1), 'track', 2n, token); await flush(); await flush();
                expect(events.at(-1)).toEqual({ token, state: 'discarded', reason: 'stale group' });
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([group(0), group(2)]);
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        });
        it.each([0.5, 2.5])('treats a late segment inside a skipped gap of one group with the playhead at %s', async position => {
            vi.useFakeTimers(); const h = await ready({}, second); const token = {}, events: unknown[] = [];
            h.adapter.observeAppends(event => { events.push(event); });
            try {
                h.adapter.appendChunk(mediaType, group(0), 'track', 1n); await flush();
                h.adapter.appendChunk(mediaType, group(2), 'track', 1n); await flush();
                await vi.advanceTimersByTimeAsync(3_000);
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([group(0), group(2)]);
                h.video.currentTime = position;
                h.adapter.appendChunk(mediaType, group(1), 'track', 1n, token); await flush(); await flush();
                const kept = mediaType === 'audio' && position < 2;
                expect(events.at(-1)).toEqual(kept
                    ? { token, state: 'appended', reason: null } : { token, state: 'discarded', reason: 'late segment' });
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        });
        it('is stale for another track or after the timeline is cleared', async () => {
            vi.useFakeTimers(); const h = await ready({}, second);
            try {
                await commitAround(h);
                h.video.currentTime = 0.5;
                expect(h.adapter.isStaleGroup(mediaType, 'other', 2n)).toBe(false);
                h.adapter.clearTimeline(mediaType, 'track');
                expect(h.adapter.isStaleGroup(mediaType, 'track', 2n)).toBe(true);
            } finally { h.adapter.destroy(); vi.useRealTimers(); }
        });
    });
    if (mediaType === 'audio') describe('late audio start evidence', () => {
        const frame = (bmd: number) => makeSegment({ bmd, defaultDur: 100, sampleCount: 1 });
        const expectStale = async (h: Awaited<ReturnType<typeof ready>>, group: bigint, bmd: number) => {
            const token = {}, events: unknown[] = [], before = h.buffer.appendedPayloads.length;
            const stop = h.adapter.observeAppends(event => { events.push(event); });
            try {
                h.adapter.appendChunk('audio', frame(bmd), 'track', group, token); await flush();
                expect(events).toEqual([{ token, state: 'discarded', reason: 'stale group' }]);
                expect(h.buffer.appendedPayloads).toHaveLength(before);
            } finally { stop(); }
        };
        it('keeps the boundary of an evicted start after 65 commits', async () => {
            const h = await ready({}, 1000);
            try {
                for (let i = 1; i <= 65; i++) {
                    h.adapter.appendChunk('audio', frame(i * 100), 'track', BigInt(i + 1)); await flush();
                }
                expect(h.adapter.getCommittedGroupFloor('audio', 'track')).toBe(66n);
                h.video.currentTime = 0.15;
                await expectStale(h, 1n, 0);
                expect(h.adapter.isStaleGroup('audio', 'track', 2n)).toBe(false);
            } finally { h.adapter.destroy(); }
        });
        it.each([2n, 3n])('keeps an unknown start in group 2 after a scored chunk in group %s', async group => {
            const h = await ready({}, 1000);
            try {
                h.adapter.appendChunk('audio', box('mdat', new Uint8Array(32)), 'track', 2n); await flush();
                expect(h.adapter.getCommittedGroupFloor('audio', 'track')).toBe(2n);
                h.adapter.appendChunk('audio', frame(3000), 'track', group); await flush();
                h.video.currentTime = 2.5;
                await expectStale(h, 1n, 1000);
            } finally { h.adapter.destroy(); }
        });
        it.each(['clear', 'retype', 'discard', 'quota'])('retires timing across %s even after a new commit', async action => {
            const h = await ready({}, 1000);
            const initData = makeInit(1, 100, 'soun', 1000);
            const resyncs: string[] = [];
            h.adapter.onLiveEdgeResync = reason => resyncs.push(reason);
            try {
                h.video.currentTime = 0.5;
                h.adapter.appendChunk('audio', frame(2000), 'track', 2n); await flush();
                if (action === 'clear') {
                    h.adapter.appendChunk('audio', frame(2000), 'other', 2n); await flush();
                    h.adapter.clearTimeline('audio', 'track');
                    expect(h.adapter.isStaleGroup('audio', 'other', 1n)).toBe(false);
                } else if (action === 'quota') {
                    h.buffer.buffered = makeTimeRanges([[2, 2.1]]);
                    h.buffer.throwNextAppend = new DOMException('quota', 'QuotaExceededError');
                    h.adapter.appendChunk('audio', frame(2100), 'track', 3n); await flush();
                    expect(h.buffer.removeCalls).toContainEqual([2, 2.1]);
                    h.video.buffered = makeTimeRanges([[1, 1.1]]);
                } else {
                    const hold = action === 'discard' ? h.adapter.holdQueuedAppends(['audio']) : undefined;
                    await h.adapter.changeType('audio', 'mp4a.40.2', initData);
                    hold?.discard();
                }
                expect(h.adapter.getCommittedGroupFloor('audio', 'track')).toBe(2n);
                expect(h.adapter.isStaleGroup('audio', 'track', 2n)).toBe(false);
                await expectStale(h, 1n, 1000);
                expect(resyncs).toEqual([]);
                if (action === 'quota') h.video.buffered = makeTimeRanges([[3, 3.1]]);
                h.adapter.appendChunk('audio', frame(3000), 'track', 3n); await flush();
                expect(h.adapter.getCommittedGroupFloor('audio', 'track')).toBe(3n);
                if (action === 'quota') {
                    expect(resyncs).toEqual(['quota']);
                    expect(h.video.currentTime).toBe(3);
                    h.video.currentTime = 0.5;
                }
                await expectStale(h, 1n, 1000);
                await expectStale(h, 2n, 2100);
                h.adapter.appendChunk('audio', frame(3100), 'track', 4n); await flush();
                expect(h.adapter.isStaleGroup('audio', 'track', 3n)).toBe(false);
                h.adapter.reset();
                h.adapter.initialize({ audio: { codec: 'mp4a.40.2', initData } }); await flush();
                h.adapter.appendChunk('audio', frame(2000), 'track', 2n); await flush();
                expect(h.adapter.getCommittedGroupFloor('audio', 'track')).toBe(2n);
                expect(h.adapter.isStaleGroup('audio', 'track', 1n)).toBe(false);
            } finally { h.adapter.destroy(); }
        });
        it('preserves timing when a held audio reconfiguration rolls back', async () => {
            const h = await ready({}, 1000);
            try {
                h.adapter.appendChunk('audio', frame(2000), 'track', 2n); await flush();
                const hold = h.adapter.holdQueuedAppends(['audio']);
                await h.adapter.changeType('audio', 'mp4a.40.2', makeInit(1, 100, 'soun', 1000));
                hold.resume();
                expect(h.adapter.isStaleGroup('audio', 'track', 1n)).toBe(false);
            } finally { h.adapter.destroy(); }
        });
        it('logs late audio eligibility only on submission, suppressing consecutive repeats', async () => {
            const h = await ready({}, 1000);
            const log = vi.spyOn(console, 'log').mockImplementation(() => {});
            const messages = () => log.mock.calls.map(([format]) => String(format)).filter(msg => msg.includes('late audio group'));
            try {
                h.adapter.debug = true;
                h.adapter.appendChunk('audio', frame(3000), 'track', 3n); await flush();
                h.video.currentTime = 0.5;
                expect(h.adapter.isStaleGroup('audio', 'track', 1n)).toBe(false);
                expect(h.adapter.isStaleGroup('audio', 'track', 1n)).toBe(false);
                expect(messages()).toEqual([]);
                h.adapter.appendChunk('audio', frame(1000), 'track', 1n); await flush();
                expect(messages()).toEqual([expect.stringContaining('eligible')]);
            } finally { h.adapter.destroy(); log.mockRestore(); }
        });
        it('accepts an earlier group when the intervening group never committed', async () => {
            const h = await ready({}, 1000);
            try {
                h.adapter.appendChunk('audio', frame(3000), 'track', 3n); await flush();
                h.video.currentTime = 0.5;
                h.adapter.appendChunk('audio', frame(1000), 'track', 1n); await flush();
                expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([frame(3000), frame(1000)]);
            } finally { h.adapter.destroy(); }
        });
    });
    it('follows the latest init timescale across same-codec changes', async () => {
        const h = await ready();
        try {
            for (const scale of [undefined, 90000, undefined, 90000]) {
                await h.adapter.changeType(mediaType, mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2',
                    makeInit(1, 100, mediaType === 'video' ? 'vide' : 'soun', scale));
                const initial = h.buffer.appendedPayloads.length;
                h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
                h.adapter.appendChunk(mediaType, makeSegment({ bmd: 101, sampleCount: 1 }), 'track'); await flush();
                expect(h.buffer.appendedPayloads).toHaveLength(initial + (scale === undefined ? 1 : 2));
            }
        } finally { h.adapter.destroy(); }
    });
    it('retains the restart SAP when the real assembler clears its prior timeline', async () => {
        const h = await ready();
        const assembler = new CmafAssembler({
            onSegment: (type, bytes, name, group) => h.adapter.appendChunk(type, bytes, name, group),
            onDiscontinuity: (type, name) => h.adapter.clearTimeline(type, name),
        });
        assembler.setInitSegment(mediaType, makeInit(1, 100, mediaType === 'video' ? 'vide' : 'soun'));
        try {
            h.buffer.autoComplete = false;
            assembler.push(mediaType, 'track', 1n, makeSegment({ bmd: 100000, sampleCount: 1 }));
            assembler.push(mediaType, 'track', 2n, makeSegment({ bmd: 0, sampleCount: 1 }));
            h.buffer.autoComplete = true; h.buffer.updating = false;
            h.buffer.fire('update'); h.buffer.fire('updateend'); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toHaveLength(2);
            expect(h.adapter.getCommittedGroupFloor(mediaType, 'track')).toBe(2n);
        } finally { assembler.destroy(); h.adapter.destroy(); }
    });
    it('holds a timestamp hole until its older group tail fills it', async () => {
        const h = await ready();
        const prefix = makeSegment({ bmd: 0, sampleCount: 1 });
        const tail = makeSegment({ bmd: 100, sampleCount: 1 });
        const head = makeSegment({ bmd: 200, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect.soft(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
            expect(h.adapter.getCommittedGroupFloor(mediaType, 'track')).toBe(2n);
        } finally { h.adapter.destroy(); }
    });
    it('chooses the older queued tail when the previous native append finishes', async () => {
        const h = await ready();
        const prefix = makeSegment({ bmd: 0, sampleCount: 1 });
        const tail = makeSegment({ bmd: 100, sampleCount: 1 });
        const head = makeSegment({ bmd: 200, sampleCount: 1 });
        try {
            h.buffer.autoComplete = false;
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n);
            h.adapter.appendChunk(mediaType, head, 'track', 2n);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n);
            h.buffer.updating = false; h.buffer.fire('update'); h.buffer.fire('updateend');
            expect.soft(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail]);
            h.buffer.updating = false; h.buffer.fire('update'); h.buffer.fire('updateend');
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, tail, head]);
            h.buffer.updating = false; h.buffer.fire('update'); h.buffer.fire('updateend');
        } finally { h.adapter.destroy(); }
    });
    it('expires a missing tail without later appending it backwards', async () => {
        vi.useFakeTimers(); const h = await ready();
        const prefix = makeSegment({ bmd: 0, sampleCount: 1 });
        const tail = makeSegment({ bmd: 100, sampleCount: 1 });
        const head = makeSegment({ bmd: 200, sampleCount: 1 });
        const events: unknown[] = []; const token = {};
        h.adapter.observeAppends(event => { events.push(event); });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            vi.advanceTimersByTime(249); await flush();
            expect.soft(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            vi.advanceTimersByTime(1); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, head]);
            h.adapter.appendChunk(mediaType, tail, 'track', 1n, token); await flush();
            expect(events).toEqual([{ token, state: 'discarded', reason: 'stale group' }]);
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, head]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it('adds no wait to timestamp-contiguous groups', async () => {
        const h = await ready();
        const prefix = makeSegment({ bmd: 0, sampleCount: 1 });
        const head = makeSegment({ bmd: 100, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', 2n); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix, head]);
        } finally { h.adapter.destroy(); }
    });
    it.each([undefined, 1n])('rejects an expired repair even without a different group id: %s', async group => {
        vi.useFakeTimers(); const h = await ready(); const events: unknown[] = []; const token = {};
        h.adapter.observeAppends(event => { events.push(event); });
        const prefix = makeSegment({ bmd: 0, sampleCount: 1 });
        const head = makeSegment({ bmd: 300, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, prefix, 'track', group); await flush();
            h.adapter.appendChunk(mediaType, head, 'track', group); await flush();
            vi.advanceTimersByTime(100);
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track', group); await flush();
            vi.advanceTimersByTime(149); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([prefix]);
            vi.advanceTimersByTime(1); await flush(); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toHaveLength(3);
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 100, sampleCount: 1 }), 'track', group, token); await flush();
            expect(events).toEqual([{ token, state: 'discarded', reason: 'late segment' }]);
            // Extending seam overlaps are still accepted after an expired gap.
            const seam = makeSegment({ bmd: 350, sampleCount: 2 });
            h.adapter.appendChunk(mediaType, seam, 'track', group); await flush();
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(seam);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each(['retype', 'reset', 'destroy'] as const)('retires a held append once on %s', async action => {
        vi.useFakeTimers(); const h = await ready(); const token = {}; const events: unknown[] = [];
        h.adapter.observeAppends(event => { events.push(event); });
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track', 1n); await flush();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track', 2n, token); await flush();
            expect(events).toEqual([]);
            const timersWithHold = vi.getTimerCount();
            if (action === 'retype') await h.adapter.changeType(mediaType,
                mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2', makeInit(1, 200, mediaType === 'video' ? 'vide' : 'soun'));
            else h.adapter[action]();
            expect(vi.getTimerCount()).toBeLessThan(timersWithHold);
            const count = h.buffer.appendedPayloads.length;
            vi.advanceTimersByTime(1000); await flush();
            expect(h.buffer.appendedPayloads).toHaveLength(count);
            expect(events).toEqual([{ token, state: 'discarded', reason: action === 'destroy' ? 'destroyed'
                : action === 'retype' ? 'retype' : 'decoder reset' }]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it('clears a gap wait without discarding accepted rebased media', async () => {
        vi.useFakeTimers(); const h = await ready(); const token = {}, events: unknown[] = [];
        h.adapter.observeAppends(event => { events.push(event); });
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track', 1n); await flush();
            const head = makeSegment({ bmd: 200, sampleCount: 1 });
            h.adapter.appendChunk(mediaType, head, 'track', 2n, token); await flush();
            const count = vi.getTimerCount();
            h.adapter.clearTimeline(mediaType, 'track'); await flush();
            expect(vi.getTimerCount()).toBeLessThan(count);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(head);
            vi.advanceTimersByTime(1000); await flush();
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
            expect(h.adapter.getCommittedGroupFloor(mediaType, 'track')).toBe(2n);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each(['chunks','bytes'] as const)('bounds queued %s with one refusal outcome', async bound => {
        const segment = makeSegment({ bmd: 100, sampleCount: 1 });
        const h = await ready(bound === 'chunks' ? { maxQueuedChunks: 2 } : { maxQueuedBytes: 2 * segment.byteLength });
        const events: unknown[] = [], token = {}; h.adapter.observeAppends(event => { events.push(event); });
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.buffer.autoComplete = false;
            h.adapter.appendChunk(mediaType, segment, 'track');
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track');
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 300, sampleCount: 1 }), 'track');
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 400, sampleCount: 1 }), 'track', undefined, token);
            expect(events).toEqual([{ token, state: 'discarded', reason: 'queue capacity' }]);
            expect(h.buffer.appendedPayloads).toHaveLength(h.initial + 2);
        } finally { h.adapter.destroy(); }
    });
    it('keeps a partial view within its retained bytes and native append', async () => {
        const h = await ready(); const segment = makeSegment({ bmd: 0, sampleCount: 1 });
        const backing = new Uint8Array(segment.length + 1024); backing.fill(0x5a); backing.set(segment, 512);
        try {
            h.adapter.appendChunk(mediaType, backing.subarray(512, 512 + segment.length), 'track'); await flush();
            expect(h.buffer.appendedPayloads.slice(h.initial)).toEqual([segment]);
        } finally { h.adapter.destroy(); }
    });
    it('ends native media only after accepted gap-held data drains', async () => {
        const h = await ready(); const end = vi.spyOn(currentMs, 'endOfStream');
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track'); await flush();
            h.adapter.endOfStream(); expect(end).not.toHaveBeenCalled();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 100, sampleCount: 1 }), 'track'); await flush(); await flush();
            expect(end).toHaveBeenCalledTimes(1);
        } finally { h.adapter.destroy(); }
    });

    it('does not extend the reorder deadline when the wall clock moves backwards', async () => {
        vi.useFakeTimers(); const h = await ready();
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track'); await flush();
            vi.setSystemTime(Date.now() - 100000);
            vi.advanceTimersByTime(250); await flush();
            expect(h.buffer.appendedPayloads).toHaveLength(h.initial + 2);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });

    it('rearms an early timer wake until the monotonic deadline', async () => {
        vi.useFakeTimers(); let clock = 0;
        const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
        const h = await ready();
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track'); await flush();
            vi.advanceTimersByTime(250); await flush();
            expect(h.buffer.appendedPayloads).toHaveLength(h.initial + 1);
            clock = 250; vi.advanceTimersByTime(250); await flush();
            expect(h.buffer.appendedPayloads).toHaveLength(h.initial + 2);
        } finally { h.adapter.destroy(); now.mockRestore(); vi.useRealTimers(); }
    });

    it('does not renew an expired gap when native quota eviction retries its append', async () => {
        vi.useFakeTimers(); const h = await ready(); const token = {}, events: unknown[] = [];
        h.adapter.observeAppends(event => { events.push(event); });
        const head = makeSegment({ bmd: 200, sampleCount: 1 });
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.video.currentTime = 10; h.buffer.buffered = makeTimeRanges([[0, 20]]);
            const quota = new Error('full'); quota.name = 'QuotaExceededError'; h.buffer.throwNextAppend = quota;
            h.adapter.appendChunk(mediaType, head, 'track', undefined, token); await flush();
            vi.advanceTimersByTime(250); await flush(); await flush();
            expect(h.buffer.removeCalls).toContainEqual([0, 9]);
            expect(h.buffer.appendedPayloads.at(-1)).toEqual(head);
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
        } finally { h.adapter.destroy(); vi.useRealTimers(); }
    });
    it.each(['clear', 'retype'] as const)('cancels an old pending end on %s', async action => {
        const h = await ready(); const end = vi.spyOn(currentMs, 'endOfStream');
        try {
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 0, sampleCount: 1 }), 'track'); await flush();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: 200, sampleCount: 1 }), 'track'); await flush();
            h.adapter.endOfStream(); expect(end).not.toHaveBeenCalled();
            if (action === 'clear') h.adapter.clearTimeline(mediaType, 'track');
            else await h.adapter.changeType(mediaType, mediaType === 'video' ? 'avc1.42c01e' : 'mp4a.40.2',
                makeInit(1, 100, mediaType === 'video' ? 'vide' : 'soun'));
            await flush();
            expect(end).not.toHaveBeenCalled();
            h.adapter.appendChunk(mediaType, makeSegment({ bmd: action === 'clear' ? 300 : 500, sampleCount: 1 }), 'track'); await flush();
            h.adapter.endOfStream(); expect(end).toHaveBeenCalledTimes(1);
        } finally { h.adapter.destroy(); }
    });

});


describe('MSE append scheduling options', () => {
    it.each([
        ['reorderWindowMs', -1], ['reorderWindowMs', NaN], ['reorderWindowMs', Infinity],
        ['reorderWindowMs', 1.5], ['reorderWindowMs', 0x80000000],
        ['maxQueuedChunks', 0], ['maxQueuedChunks', NaN], ['maxQueuedChunks', Infinity],
        ['maxQueuedChunks', 1.5], ['maxQueuedBytes', 0], ['maxQueuedBytes', -1],
        ['maxQueuedBytes', NaN], ['maxQueuedBytes', Infinity], ['maxQueuedBytes', 1.5],
    ])('refuses invalid %s=%s before creating native media', (name, value) => {
        const previous = currentMs;
        expect(() => new MseMediaSource(new MockVideoElement() as unknown as HTMLVideoElement,
            { [name as string]: value })).toThrow();
        expect(currentMs).toBe(previous);
    });
});


it('waits for the in-flight main range before positioning startup', async () => {
    const { adapter, video, vsb } = await makeReadyAdapter();
    try {
        video.modelSeekLifecycle = true;
        const play = vi.spyOn(video, 'play');
        video.buffered = makeTimeRanges([[0, 0.07]]);
        vsb.autoComplete = false;
        adapter.appendChunk('video', makeSegment({ bmd: 0, sampleCount: 1 }), 'track');
        adapter.appendChunk('video', makeSegment({ bmd: 100, sampleCount: 1 }), 'track');
        await flush();
        expect.soft(play).not.toHaveBeenCalled();
        video.buffered = makeTimeRanges([[0, 0.07], [1.5, 11.6]]);
        vsb.autoComplete = true; vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
        for (let i = 0; i < 40; i++) await Promise.resolve();
        expect(play).toHaveBeenCalledTimes(1);
        expect(video.currentTime).toBe(1.5);
    } finally { adapter.destroy(); }
});


describe('MSE video playback quality semantics', () => {
    it('reports element-load totals and derived displayed frames, including observed zero', async () => {
        const { adapter, video } = await makeReadyAdapter();
        try {
            let quality = { totalVideoFrames: 300, droppedVideoFrames: 3, creationTime: 12.5 };
            Object.assign(video, { getVideoPlaybackQuality() { expect(this).toBe(video); return quality; } });
            expect(adapter.getVideoPlaybackQuality()).toEqual({ totalVideoFrames: 300, droppedVideoFrames: 3, displayedVideoFrames: 297, creationTimeMs: 12.5 });
            quality = { totalVideoFrames: 0, droppedVideoFrames: 0, creationTime: 13 };
            expect(adapter.getVideoPlaybackQuality()).toEqual({ totalVideoFrames: 0, droppedVideoFrames: 0, displayedVideoFrames: 0, creationTimeMs: 13 });
            adapter.reset();
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
        } finally { adapter.destroy(); }
    });

    it('returns null for unsupported getters or a throwing getter', async () => {
        const { adapter, video } = await makeReadyAdapter();
        const inheritedGetter = vi.spyOn(video, 'getVideoPlaybackQuality');
        const otherNativeCalls = [vi.spyOn(video, 'play'), vi.spyOn(video, 'pause'), vi.spyOn(video, 'load')];
        try {
            Object.assign(video, { getVideoPlaybackQuality: undefined });
            expect(video.getVideoPlaybackQuality).toBeUndefined();
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
            expect(inheritedGetter).not.toHaveBeenCalled();
            const throwingGetter = vi.fn(() => { throw new Error('native getter unavailable'); });
            Object.assign(video, { getVideoPlaybackQuality: throwingGetter });
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
            expect(throwingGetter).toHaveBeenCalledTimes(1);
            for (const call of otherNativeCalls) expect(call).not.toHaveBeenCalled();
        } finally {
            inheritedGetter.mockRestore();
            for (const call of otherNativeCalls) call.mockRestore();
            adapter.destroy();
        }
    });

    it('returns null for audio-only MSE without sampling unrelated element video', async () => {
        const video = new MockVideoElement();
        const getter = vi.fn(() => ({ totalVideoFrames: 300, droppedVideoFrames: 3, creationTime: 12.5 }));
        Object.assign(video, { getVideoPlaybackQuality: getter });
        const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        try {
            adapter.initialize({ audio: { codec: 'mp4a.40.2', initData: makeInit(1, 1024, 'soun') } });
            currentMs.open(); await flush();
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
            expect(getter).not.toHaveBeenCalled();
        } finally { adapter.destroy(); }
    });

    it.each([
        { totalVideoFrames: -1, droppedVideoFrames: 0, creationTime: 0 },
        { totalVideoFrames: 1.5, droppedVideoFrames: 0, creationTime: 0 },
        { totalVideoFrames: Infinity, droppedVideoFrames: 0, creationTime: 0 },
        { totalVideoFrames: 1, droppedVideoFrames: 2, creationTime: 0 },
        { totalVideoFrames: 1, droppedVideoFrames: -1, creationTime: 0 },
        { totalVideoFrames: 1, droppedVideoFrames: 0, creationTime: NaN },
        { totalVideoFrames: 1, droppedVideoFrames: 0, creationTime: -1 },
    ])('does not invent counters from invalid native values: %j', async quality => {
        const { adapter, video } = await makeReadyAdapter();
        try {
            Object.assign(video, { getVideoPlaybackQuality: () => quality });
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
        } finally { adapter.destroy(); }
    });
});


describe('MSE playback-quality attachment ownership', () => {
    it.each(['src', 'srcObject', 'detached', 'buffer removed', 'different currentSrc'] as const)('does not attribute foreign element counts after %s', async transition => {
        const { adapter, video, vsb } = await makeReadyAdapter();
        const getter = vi.fn(() => ({ totalVideoFrames: 300, droppedVideoFrames: 3, creationTime: 10 }));
        Object.assign(video, { getVideoPlaybackQuality: getter });
        try {
            expect(adapter.getVideoPlaybackQuality()?.totalVideoFrames).toBe(300); getter.mockClear();
            if (transition === 'src') video.src = 'https://other.example/movie.mp4';
            else if (transition === 'srcObject') video.srcObject = {};
            else if (transition === 'detached') currentMs.readyState = 'closed';
            else if (transition === 'buffer removed') currentMs.removeSourceBuffer(vsb);
            else Object.assign(video, { currentSrc: 'https://other.example/movie.mp4' });
            expect(adapter.getVideoPlaybackQuality()).toBeNull();
            expect(getter).not.toHaveBeenCalled();
        } finally { adapter.destroy(); }
    });
    it.each(['object-url', 'src-object'] as const)('keeps owned ended counters with %s attachment', async attachment => {
        const { adapter, video } = await makeReadyAdapter({ mseAttachment: attachment });
        Object.assign(video, { getVideoPlaybackQuality: () => ({ totalVideoFrames: 300, droppedVideoFrames: 3, creationTime: 10 }) });
        try {
            currentMs.endOfStream();
            expect(adapter.getVideoPlaybackQuality()).toEqual({ totalVideoFrames: 300, droppedVideoFrames: 3, displayedVideoFrames: 297, creationTimeMs: 10 });
            if (attachment === 'src-object') {
                video.srcObject = null;
                expect(adapter.getVideoPlaybackQuality()).toBeNull();
            }
        } finally { adapter.destroy(); }
    });
});

describe('MseMediaSource — queued media leases', () => {
    it.each([false, true])('never appends old media under a temporary init after quota invalidation: %s', async quota => {
        const video = new MockVideoElement(), adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
        currentMs.open(); await flush();
        const ab = currentMs.audioBuffer, vb = currentMs.videoBuffer;
        const events: unknown[] = [], old = {}, late = {};
        adapter.observeAppends(event => { events.push(event); });
        const lateBytes = makeSegment({ bmd: 100, trackId: 2, defaultDur: 100, sampleCount: 1 });
        try {
            ab.updating = true;
            adapter.appendChunk('audio', makeSegment({ bmd: 0, trackId: 2, defaultDur: 100, sampleCount: 1 }), 'old', 7n, old);
            const lease = adapter.holdQueuedAppends(['audio']);
            ab.updating = false; ab.autoComplete = false;
            const changing = adapter.changeType('audio', 'mp4a.40.2', makeInit(2, 200, 'soun'));
            expect(ab.updating).toBe(true);
            if (quota) {
                vb.throwNextAppend = new DOMException('quota', 'QuotaExceededError');
                adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'v');
                expect(lease.current).toBe(false);
            } else expect(lease.current).toBe(true);
            adapter.appendChunk('audio', lateBytes, 'old', 8n, late);
            ab.autoComplete = true; ab.updating = false; ab.fire('update'); ab.fire('updateend');
            await changing; await flush();
            expect(ab.appendedPayloads.filter(bytes => Buffer.from(bytes).equals(lateBytes)), JSON.stringify(events)).toHaveLength(0);
            lease.discard();
            if (quota) {
                expect(() => adapter.holdQueuedAppends(['audio'])).toThrow(/reset/i);
                adapter.appendChunk('audio', lateBytes, 'old', 9n, {});
                await flush();
                expect(ab.appendedPayloads.filter(bytes => Buffer.from(bytes).equals(lateBytes))).toHaveLength(0);
                adapter.reset();
                adapter.initialize({ audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
                await flush();
                const successor = adapter.holdQueuedAppends(['audio']);
                lease.resume(); lease.discard();
                expect(successor.current).toBe(true);
                successor.discard();
            }
        } finally { adapter.destroy(); }
    });

    it('preserves context committed by an old append that finishes after acquisition', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], first = {}, duplicate = {};
        adapter.observeAppends(event => { events.push(event); });
        const old = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 2 });
        try {
            vsb.autoComplete = false;
            adapter.appendChunk('video', old, 'old', 7n, first);
            adapter.appendChunk('video', old.slice(), 'old', 7n, duplicate);
            const lease = adapter.holdQueuedAppends(['video']);
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
            vsb.autoComplete = true;
            await adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
            await adapter.changeType('video', 'avc1.42c01e', makeInit(1, 100));
            lease.resume(); await flush();
            expect(events).toEqual([{ token: first, state: 'appended', reason: null },
                { token: duplicate, state: 'discarded', reason: 'treated as a replay' }]);
            expect(vsb.appendedPayloads.filter(bytes => Buffer.from(bytes).equals(old))).toHaveLength(1);
        } finally { adapter.destroy(); }
    });

    it('keeps unheld audio draining while video is held', async () => {
        const video = new MockVideoElement(), adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
        currentMs.open(); await flush();
        const events: unknown[] = [], held = {}, audible = {};
        adapter.observeAppends(event => { events.push(event); });
        try {
            currentMs.videoBuffer.updating = true;
            adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'v', 7n, held);
            const lease = adapter.holdQueuedAppends(['video']);
            currentMs.videoBuffer.updating = false;
            adapter.appendChunk('audio', makeSegment({ bmd: 0, trackId: 2, defaultDur: 100, sampleCount: 1 }), 'a', 7n, audible);
            await flush();
            expect(events).toEqual([{ token: audible, state: 'appended', reason: null }]);
            lease.resume(); await flush();
            expect(events).toEqual([{ token: audible, state: 'appended', reason: null },
                { token: held, state: 'appended', reason: null }]);
        } finally { adapter.destroy(); }
    });

    it('clears all held queues before a discard observer can acquire a successor', async () => {
        const video = new MockVideoElement(), adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
        currentMs.open(); await flush();
        const events: unknown[] = [], first = {}, second = {};
        let successor: ReturnType<MseMediaSource['holdQueuedAppends']> | undefined;
        adapter.observeAppends(event => {
            events.push(event);
            if (event.token === first) successor = adapter.holdQueuedAppends(['video', 'audio']);
        });
        try {
            currentMs.videoBuffer.updating = true; currentMs.audioBuffer.updating = true;
            adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'v', 7n, first);
            adapter.appendChunk('audio', makeSegment({ bmd: 0, trackId: 2, defaultDur: 100, sampleCount: 1 }), 'a', 7n, second);
            const lease = adapter.holdQueuedAppends(['video', 'audio']);
            currentMs.videoBuffer.updating = false; currentMs.audioBuffer.updating = false;
            lease.discard();
            expect(events).toEqual([{ token: first, state: 'discarded', reason: 'retype' },
                { token: second, state: 'discarded', reason: 'retype' }]);
            expect(successor?.current).toBe(true);
            expect(currentMs.videoBuffer.appendedPayloads).toHaveLength(1);
            expect(currentMs.audioBuffer.appendedPayloads).toHaveLength(1);
            lease.resume(); lease.discard();
            expect(successor?.current).toBe(true);
            successor?.resume(); await flush();
            expect(events).toHaveLength(2);
        } finally { adapter.destroy(); }
    });

    it('invalidates a hold when unrelated-output quota recovery flushes both queues', async () => {
        const video = new MockVideoElement(), adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
        adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) },
            audio: { codec: 'mp4a.40.2', initData: makeInit(2, 100, 'soun') } });
        currentMs.open(); await flush();
        const events: unknown[] = [], token = {};
        adapter.observeAppends(event => { events.push(event); });
        try {
            currentMs.audioBuffer.updating = true;
            adapter.appendChunk('audio', makeSegment({ bmd: 0, trackId: 2, defaultDur: 100, sampleCount: 1 }), 'a', 7n, token);
            const lease = adapter.holdQueuedAppends(['audio']);
            currentMs.audioBuffer.updating = false;
            currentMs.videoBuffer.throwNextAppend = new DOMException('quota', 'QuotaExceededError');
            adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'v');
            expect(lease.current).toBe(false);
            expect(events).toEqual([{ token, state: 'discarded', reason: 'flushed' }]);
            lease.resume(); lease.discard(); await flush();
            expect(events).toHaveLength(1);
        } finally { adapter.destroy(); }
    });

    it('retains queued media across target init and undo until the caller resumes', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], token = {};
        adapter.observeAppends(event => { events.push(event); });
        const old = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 2 });
        try {
            vsb.updating = true;
            adapter.appendChunk('video', old, 'old', 7n, token);
            const lease = adapter.holdQueuedAppends(['video']);
            vsb.updating = false;
            await adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
            expect(vsb.appendedPayloads.some(bytes => bytes === old || Buffer.from(bytes).equals(old))).toBe(false);
            expect(events).toEqual([]);
            await adapter.changeType('video', 'avc1.42c01e', makeInit(1, 100));
            expect(events).toEqual([]);
            expect(lease.current).toBe(true);
            lease.resume();
            await flush();
            expect(vsb.appendedPayloads.filter(bytes => Buffer.from(bytes).equals(old))).toHaveLength(1);
            expect(events).toEqual([{ token, state: 'appended', reason: null }]);
            expect(lease.current).toBe(false);
            lease.discard(); lease.resume();
            expect(events).toHaveLength(1);
        } finally { adapter.destroy(); }
    });

    it('discards the retained queue once without appending it under the target init', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], token = {}, late = {};
        adapter.observeAppends(event => { events.push(event); });
        const old = makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 2 });
        try {
            vsb.updating = true;
            adapter.appendChunk('video', old, 'old', 7n, token);
            const lease = adapter.holdQueuedAppends(['video']);
            vsb.updating = false;
            await adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
            adapter.appendChunk('video', old, 'ambiguous', 8n, late);
            expect(events).toEqual([{ token: late, state: 'discarded', reason: 'retype' }]);
            lease.discard(); lease.discard(); lease.resume();
            await flush();
            expect(events).toEqual([{ token: late, state: 'discarded', reason: 'retype' },
                { token, state: 'discarded', reason: 'retype' }]);
            expect(vsb.appendedPayloads.filter(bytes => Buffer.from(bytes).equals(old))).toHaveLength(0);
        } finally { adapter.destroy(); }
    });

    it('allows an in-flight append to finish while keeping its queued successor held', async () => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], first = {}, second = {};
        adapter.observeAppends(event => { events.push(event); });
        try {
            vsb.autoComplete = false;
            adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'old', 7n, first);
            adapter.appendChunk('video', makeSegment({ bmd: 100, defaultDur: 100, sampleCount: 1 }), 'old', 8n, second);
            const lease = adapter.holdQueuedAppends(['video']);
            vsb.updating = false; vsb.fire('update'); vsb.fire('updateend');
            expect(events).toEqual([{ token: first, state: 'appended', reason: null }]);
            expect(vsb.appendedPayloads).toHaveLength(2); // init + first media
            vsb.autoComplete = true;
            lease.resume(); await flush();
            expect(events).toEqual([{ token: first, state: 'appended', reason: null },
                { token: second, state: 'appended', reason: null }]);
        } finally { adapter.destroy(); }
    });

    it.each(['reset', 'destroy'] as const)('invalidates a lease on %s without affecting a successor', async method => {
        const { adapter, vsb } = await makeReadyAdapter();
        const events: unknown[] = [], token = {};
        adapter.observeAppends(event => { events.push(event); });
        try {
            vsb.updating = true;
            adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: 100, sampleCount: 1 }), 'old', 7n, token);
            const old = adapter.holdQueuedAppends(['video']);
            vsb.updating = false;
            adapter[method]();
            expect(old.current).toBe(false);
            expect(events).toEqual([{ token, state: 'discarded', reason: method === 'reset' ? 'decoder reset' : 'destroyed' }]);
            if (method === 'reset') {
                adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 100) } });
                await flush();
                const next = adapter.holdQueuedAppends(['video']);
                old.resume(); old.discard();
                expect(next.current).toBe(true);
                next.discard();
            } else { old.resume(); old.discard(); }
            expect(events).toHaveLength(1);
        } finally { adapter.destroy(); }
    });

    it('rejects release during an owned type change without consuming the lease', async () => {
        const { adapter } = await makeReadyAdapter();
        try {
            const lease = adapter.holdQueuedAppends(['video']);
            const changing = adapter.changeType('video', 'hvc1.1.6.L93.90', makeInit(1, 200));
            expect(() => lease.resume()).toThrow(/reconfiguration/i);
            expect(() => lease.discard()).toThrow(/reconfiguration/i);
            expect(lease.current).toBe(true);
            await changing;
            lease.discard();
            expect(lease.current).toBe(false);
        } finally { adapter.destroy(); }
    });

    it('keeps end-of-stream pending until an empty lease is released', async () => {
        const { adapter } = await makeReadyAdapter();
        try {
            const lease = adapter.holdQueuedAppends(['video']);
            adapter.endOfStream();
            expect(currentMs.readyState).toBe('open');
            lease.resume();
            expect(currentMs.readyState).toBe('ended');
        } finally { adapter.destroy(); }
    });

    it('validates the entire requested cohort before taking any queue', async () => {
        const { adapter } = await makeReadyAdapter();
        try {
            expect(() => adapter.holdQueuedAppends([])).toThrow();
            expect(() => adapter.holdQueuedAppends(['video', 'video'])).toThrow();
            expect(() => adapter.holdQueuedAppends(['video', 'audio'])).toThrow(/audio/i);
            const lease = adapter.holdQueuedAppends(['video']);
            expect(() => adapter.holdQueuedAppends(['video'])).toThrow(/owned|held/i);
            expect(lease.current).toBe(true);
            lease.discard();
        } finally { adapter.destroy(); }
    });

});

describe('MseMediaSource — playback rate', () => {
 it('changes the shared media-element rate, preserves pitch, and restores normal speed', () => {
    const video = new MockVideoElement() as MockVideoElement & { playbackRate: number; preservesPitch: boolean };
    video.playbackRate = 1; video.preservesPitch = false;
    const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
    try {
        adapter.setPlaybackRate(1.05);
        expect(video.playbackRate).toBe(1.05); expect(video.preservesPitch).toBe(true);
        adapter.setPlaybackRate(1); expect(video.playbackRate).toBe(1); expect(video.preservesPitch).toBe(false);
    } finally { adapter.destroy(); }
});
});


describe('live startup cushion with modeled native buffers', () => {
    it.each([[500_000, 500], [1_250_000, 500], [500_000, 250]])('waits for %i us plus a %i ms Object, with an immediate finite control', async (cushionUs, durationMs) => {
        for (const live of [false, true]) {
            const video = new MockVideoElement();
            const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
            // Optional call lets the parent demonstrate premature play, not a missing-method error.
            (adapter as { setLiveStartupCushion?: (us: number | null) => void })
                .setLiveStartupCushion?.(live ? cushionUs : null);
            adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, durationMs, 'vide', 1000) } });
            currentMs.open(); await flush();
            try {
                video.buffered = makeTimeRanges([[0, durationMs / 1000]]);
                adapter.appendChunk('video', makeSegment({ bmd: 0, defaultDur: durationMs, sampleCount: 1 }), 'video');
                await flush();
                expect(video.playCalls).toBe(live ? 0 : 1);
                if (!live) continue;
                expect(adapter.startupReport.playTimeSec).toBeNull();
                const threshold = durationMs / 1000 + cushionUs / 1_000_000;
                // Separate runs cannot be summed, and the actual currentTime matters.
                video.currentTime = 0.25;
                video.buffered = makeTimeRanges([[0, threshold], [10, 10.5]]);
                adapter.resumePlayback(); await flush();
                expect(video.playCalls).toBe(0);
                video.buffered = makeTimeRanges([[0, threshold + 0.25 - 0.002]]);
                adapter.resumePlayback(); await flush();
                expect(video.playCalls).toBe(0);
                video.buffered = makeTimeRanges([[0, threshold + 0.25]]);
                adapter.resumePlayback(); await flush();
                expect(video.playCalls).toBe(1);
                expect(adapter.startupReport.playTimeSec).toBe(0.25);
            } finally { adapter.destroy(); }
        }
    });
});


it.each(['AbsoluteRange', 'AbsoluteStart'] as const)('starts one Object from caller %s on a live track without a first-frame timeout', async type => {
    vi.useFakeTimers();
    const video = new MockVideoElement();
    const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
    const { a, b } = createLoopback();
    const client = new MoqtConnection(18), server = new MoqtConnection(18, { role: 'server' });
    const requests = new Map<string, bigint>(), errors: string[] = [];
    server.onSubscribe = (id, _namespace, name) => { requests.set(new TextDecoder().decode(name), id); };
    const player = new MoqtPlayer({ url: 'https://startup.invalid/moq', namespace: ['test'], draftVersion: 18,
        catalogBootstrap: 'subscribe', disableAudio: true, cmafBootstrapTimeoutMs: 100, logLevel: 'none',
        subscriptionFilter: type === 'AbsoluteRange' ? { type, startGroup: 0, endGroup: 1 } : { type, startGroup: 0 },
        createConnection: () => client, createTransport: async () => a, createMediaSource: () => adapter,
        createCmafAssembler: callbacks => new CmafAssembler(callbacks) });
    player.on('error', event => { errors.push(event.error.message); });
    // The modeled element presents only after play was actually requested.
    const play = video.play.bind(video);
    vi.spyOn(video, 'play').mockImplementation(async () => { await play(); video.fire('playing'); });
    try {
        const connected = server.connect(b);
        await player.load(); await connected; await flushWire(256);
        await server.acceptSubscribe(requests.get('catalog')!, 100n);
        const catalog = await server.openSubgroup(100n, 0n, 0n, { publisherPriority: 128 });
        await server.sendObject(catalog, 0n, new TextEncoder().encode(JSON.stringify({ version: '1', tracks: [{
            name: 'video', packaging: 'cmaf', role: 'video', isLive: true, codec: 'avc1.42c01e',
            initData: Buffer.from(makeInit(1, 500, 'vide', 1000)).toString('base64'),
        }] })));
        await flushWire(256); currentMs.open(); await flushWire(256);
        await server.acceptSubscribe(requests.get('video')!, 200n); player.play();
        video.buffered = makeTimeRanges([[0, 0.5]]);
        const stream = await server.openSubgroup(200n, 0n, 0n, { publisherPriority: 128 });
        await server.sendObject(stream, 0n, makeSegment({ bmd: 0, defaultDur: 500, sampleCount: 1 }));
        await server.closeSubgroup(stream); await flushWire(256);
        await server.publishDone(requests.get('video')!, varint(0), 'Range complete'); await flushWire(256);
        expect(video.playCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(150);
        expect(errors.filter(error => /no frame rendered/.test(error))).toEqual([]);
    } finally { await player.destroy(); await server.close(); vi.useRealTimers(); }
});


it.each([[126, 0, 0], [0, 0.064, 0.000001]])('starts two complete Objects at bmd=%i with native offset=%f and end loss=%f', async (bmd, offset, endLoss) => {
    const video = new MockVideoElement();
    const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
    adapter.setLiveStartupCushion(500_000);
    adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 500, 'vide', 1000) } });
    currentMs.open(); await flush();
    const start = bmd / 1000;
    video.currentTime = start + offset;
    try {
        video.buffered = makeTimeRanges([[start + offset, start + 0.5 - endLoss]]);
        adapter.appendChunk('video', makeSegment({ bmd, defaultDur: 500, sampleCount: 1 }), 'video');
        await flush(); expect(video.playCalls).toBe(0);
        // Even two appended Objects do not justify playing over a shortened native tail.
        video.buffered = makeTimeRanges([[start + offset, start + 0.95]]);
        adapter.appendChunk('video', makeSegment({ bmd: bmd + 500, defaultDur: 500, sampleCount: 1 }), 'video');
        await flush(); expect(video.playCalls).toBe(0);
        video.buffered = makeTimeRanges([[start + offset, start + 1 - endLoss]]);
        adapter.resumePlayback(); await flush();
        expect(video.playCalls).toBe(1);
    } finally { adapter.destroy(); }
});


it('fails open only after a successful append with unknown fragment timing', async () => {
    const video = new MockVideoElement();
    const adapter = new MseMediaSource(video as unknown as HTMLVideoElement);
    adapter.setLiveStartupCushion(500_000);
    adapter.initialize({ video: { codec: 'avc1.42c01e', initData: makeInit(1, 500, 'vide', 1000) } });
    currentMs.open(); await flush();
    try {
        video.buffered = makeTimeRanges([[0, 2]]);
        adapter.resumePlayback(); await flush();
        expect(video.playCalls).toBe(0); // No media append yet, not an unknown duration.
        const chunk = cat(box('moof', box('traf', cat(tfhd(1, 500), trun(1)))), box('mdat', new Uint8Array(16)));
        currentMs.videoBuffer.errorNextAppend = true;
        adapter.appendChunk('video', chunk, 'video'); await flush();
        expect(video.playCalls).toBe(0); // A failed append cannot release startup either.
        adapter.appendChunk('video', chunk, 'video'); await flush();
        expect(video.playCalls).toBe(1);
    } finally { adapter.destroy(); }
});
