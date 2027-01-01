/**
 * Player audio lifecycle tests.
 *
 * Scoped to the audio activation surface: audioActivation, prepareAudio(),
 * unmute(), mute(), toggleMute(), and their interaction with the deferred
 * audio output.
 *
 * Not using jsdom — the interesting logic here is the AudioContext lifecycle
 * and the deferred output wiring, neither of which jsdom implements. Pulling
 * jsdom in just to satisfy `document.createElement` for the canvas/video is
 * bloat for what we actually need to verify. We mock the DOM primitives and
 * the engine directly — the tests stay fast and focused on the contract
 * that matters: "no AudioContext until user gesture, no dropped audio after".
 *
 * @module
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FrameOutput, MoqtPlayerConfig } from '@openmoq/player';
import { CanvasRenderer, DeferredAudioOutput } from '@openmoq/browser';

// ─── Mocks ────────────────────────────────────────────────────────────

// Controllable resume() behavior — test can override before creating player
let resumeBehavior: () => Promise<void> = async () => {};

class MockAudioContext {
  state: AudioContextState = 'suspended';
  currentTime = 0;
  outputLatency = 0.005;
  destination = { maxChannelCount: 2 } as unknown as AudioDestinationNode;
  resume = vi.fn(async () => {
    await resumeBehavior();
    this.state = 'running';
  });
  close = vi.fn(async () => { this.state = 'closed'; });
  createGain = vi.fn(() => ({
    gain: { value: 1, setTargetAtTime: vi.fn() },
    connect: vi.fn(),
  }));
  getOutputTimestamp = vi.fn(() => ({ contextTime: 0, performanceTime: 0 }));
}

// Capture constructor count so we can assert NO AudioContext is created before user gesture
let audioContextConstructorCalls = 0;
(globalThis as any).AudioContext = class extends MockAudioContext {
  constructor() {
    super();
    audioContextConstructorCalls++;
  }
};

// Minimal DOM shims — just enough to let the Player constructor run
function mockElement(): any {
  const style: Record<string, string> = {};
  return {
    style: new Proxy(style, { set: (t, k, v) => { t[k as string] = v; return true; } }),
    appendChild: vi.fn(),
    removeChild: vi.fn(),
    addEventListener: vi.fn(),
    getContext: vi.fn(() => ({ drawImage: vi.fn() })),
    width: 0, height: 0,
    hidden: false, muted: false, volume: 1, playsInline: false,
    parentNode: null as any,
    play: vi.fn(async () => {}),
    pause: vi.fn(),
  };
}

(globalThis as any).document = {
  createElement: (_tag: string) => mockElement(),
  hidden: false,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
};

(globalThis as any).HTMLElement = class {};
(globalThis as any).HTMLCanvasElement = class {};
(globalThis as any).HTMLVideoElement = class {};
(globalThis as any).requestAnimationFrame = vi.fn(() => 0);
(globalThis as any).cancelAnimationFrame = vi.fn();

// Engine stub — captures the audioOutput factory so we can assert what was passed
let capturedAudioOutputFactory: (() => unknown) | undefined;
let capturedCatalogTrackName: string | undefined;
let capturedFrameOutputFactory: MoqtPlayerConfig['createFrameOutput'];
let capturedRendererFactory: MoqtPlayerConfig['createRenderer'];

vi.mock('@openmoq/player', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openmoq/player')>();
  class MockEngine {
    constructor(config: any) {
      capturedAudioOutputFactory = config.createAudioOutput;
      capturedCatalogTrackName = config.catalogTrackName;
      capturedFrameOutputFactory = config.createFrameOutput;
      capturedRendererFactory = config.createRenderer;
    }
    async load(): Promise<void> {}
    play(): void {}
    pause(): void {}
    async destroy(): Promise<void> {}
    seekable = false;
    duration = undefined;
    currentTime = 0;
    stats = {};
    on = vi.fn(() => () => {});
    off = vi.fn();
    emit = vi.fn();
  }
  return { ...actual, MoqtPlayer: MockEngine };
});

// ─── Tests ────────────────────────────────────────────────────────────

// Import AFTER mocks are set up
const { Player } = await import('./player.js');

describe('Player catalog track name', () => {
  it.each([undefined, '.catalog'])('passes the optional name %s to the engine', async catalogTrackName => {
    const player = new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', ...(catalogTrackName === undefined ? {} : { catalogTrackName }),
    });
    expect(capturedCatalogTrackName).toBe(catalogTrackName ?? 'catalog');
    await player.destroy();
  });
});

describe('Player — audio activation', () => {
  beforeEach(() => {
    audioContextConstructorCalls = 0;
    capturedAudioOutputFactory = undefined;
  });

  describe("audioActivation: 'gesture'", () => {
    it('does not create AudioContext on construction', () => {
      new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      expect(audioContextConstructorCalls).toBe(0);
    });

    it('does not create AudioContext on play()', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      await p.load();
      p.play();
      expect(audioContextConstructorCalls).toBe(0);
    });

    it('does not create AudioContext on setVolume()', () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      p.setVolume(0.5);
      expect(audioContextConstructorCalls).toBe(0);
    });

    it('does not create AudioContext on mute()', () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      p.mute();
      expect(audioContextConstructorCalls).toBe(0);
    });

    it('prepareAudio() creates AudioContext and resumes it', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      await p.prepareAudio();
      expect(audioContextConstructorCalls).toBe(1);
    });

    it('concurrent prepareAudio() calls share the same promise', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      await Promise.all([
        p.prepareAudio(),
        p.prepareAudio(),
        p.prepareAudio(),
      ]);
      expect(audioContextConstructorCalls).toBe(1);
    });

    it('prepareAudio() retries after rejection', async () => {
      // First resume() rejects, second succeeds
      let resumeCalls = 0;
      resumeBehavior = async () => {
        resumeCalls++;
        if (resumeCalls === 1) throw new Error('nope');
      };

      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });

      await expect(p.prepareAudio()).rejects.toThrow('nope');
      // Second call should retry — not stuck with the rejected promise
      await p.prepareAudio();
      expect(resumeCalls).toBe(2);

      resumeBehavior = async () => {}; // restore
    });

    it('createAudioOutput factory returns DeferredAudioOutput', () => {
      new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      const output = capturedAudioOutputFactory?.() as any;
      expect(output).toBeDefined();
      expect(output.isActive).toBe(false); // deferred, not yet activated
      expect(typeof output.activate).toBe('function');
    });

    it('unmute() activates the deferred output', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture', muted: true,
      });
      const output = capturedAudioOutputFactory?.() as any;
      expect(output.isActive).toBe(false);

      await p.unmute();
      expect(output.isActive).toBe(true);
      expect(p.muted).toBe(false);
    });
  });

  describe('CMAF/MSE path (video element owns audio)', () => {
    it('prepareAudio() is a no-op when active sink is video element', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture',
      });
      // Simulate CMAF catalog: player wires video sink via catalog_received
      (p as any)._activeMediaType = 'video';

      await p.prepareAudio();
      expect(audioContextConstructorCalls).toBe(0);
    });

    it('unmute() does not create AudioContext on CMAF path', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture', muted: true,
      });
      (p as any)._activeMediaType = 'video';

      await p.unmute();
      expect(audioContextConstructorCalls).toBe(0);
      expect(p.muted).toBe(false);
    });
  });

  describe("audioActivation: 'auto' (default)", () => {
    it('creates AudioContext eagerly on play()', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y',
      });
      await p.load();
      p.play();
      expect(audioContextConstructorCalls).toBe(1);
    });
  });

  describe('toggleMute()', () => {
    it('returns a promise (may be async on first unmute in gesture mode)', async () => {
      const p = new Player(mockElement() as HTMLElement, {
        url: 'x', namespace: 'y', audioActivation: 'gesture', muted: true,
      });
      const result = p.toggleMute();
      expect(result).toBeInstanceOf(Promise);
      await result;
      expect(p.muted).toBe(false);
    });
  });
});

describe('Player — play()', () => {
  it('is a no-op while already playing', async () => {
    const p = new Player(mockElement() as HTMLElement, { url: 'x', namespace: 'y' });
    await p.load();
    const plays: unknown[] = [];
    p.on('play', (e) => plays.push(e));
    p.play();
    p.play();
    expect(plays).toHaveLength(1);
    expect(p.state).toBe('playing');
  });
});


describe('Player stats measurement mapping', () => {
  it.each([250, 0, -5])('forwards legacy age and nullable observations without changing frame semantics: %s', age => {
    const player = new Player(mockElement() as HTMLElement, { url: 'x', namespace: 'y' });
    const quality = { totalVideoFrames: 300, droppedVideoFrames: 3, displayedVideoFrames: 297, creationTimeMs: 10 };
    const presented = { location: { groupId: '1', objectId: '0' }, encodeToPresentationMs: age };
    (player as unknown as { engine: { stats: object } }).engine.stats = {
      currentLatencyMs: age, captureTimestampAgeMs: age, videoPlaybackQuality: quality, videoPresentationObservation: presented,
      framesDecoded: 7, framesRendered: 4, framesDropped: 1,
    };
    expect(player.stats).toMatchObject({ latencyMs: age, captureTimestampAgeMs: age, videoPlaybackQuality: quality,
      videoPresentationObservation: presented, framesDecoded: 7, framesRendered: 4, framesDropped: 1 });
  });

  it('maps absent optional observations to null rather than measured zero', () => {
    const player = new Player(mockElement() as HTMLElement, { url: 'x', namespace: 'y' });
    (player as unknown as { engine: { stats: object } }).engine.stats = { currentLatencyMs: 0 };
    expect(player.stats).toMatchObject({ latencyMs: 0, captureTimestampAgeMs: null, videoPlaybackQuality: null, videoPresentationObservation: null });
  });
});

describe('Player fresh frame output ownership', () => {
  const clock = { now: () => 1_000_000 };
  function createPlayer() {
    return new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', audioActivation: 'gesture',
    });
  }
  function acquire(video = true, audio = true): FrameOutput {
    expect(capturedFrameOutputFactory).toBeTypeOf('function');
    return capturedFrameOutputFactory!({ video, audio, clock });
  }
  function retire(output: FrameOutput): void {
    output.videoDecoder?.destroy(); output.renderer?.destroy(); output.audioDecoder?.destroy(); output.audioOutput?.destroy();
    output.onRetire?.();
  }
  it.each([false, true])('replaces only video while preserving audio (activated=%s)', async activated => {
    const player = createPlayer(), first = acquire();
    first.onAdopt?.({ playing: false });
    if (activated) await player.unmute();
    const before = audioContextConstructorCalls;
    const state = player as unknown as { renderer: unknown; deferredAudio: unknown; webAudioRequired: boolean };
    const next = capturedFrameOutputFactory!(Object.assign({ video: true, audio: false, clock }, { scope: 'video' as const }));
    expect(Reflect.get(next, 'scope')).toBe('video');
    next.onAdopt?.({ playing: false });
    expect(state.renderer).toBe(next.renderer);
    expect(state.deferredAudio).toBe(first.audioOutput);
    expect(state.webAudioRequired).toBe(true);
    expect((first.audioOutput as DeferredAudioOutput).isActive).toBe(activated);
    expect(audioContextConstructorCalls).toBe(before);
    retire(next);
    expect(state.deferredAudio).toBe(first.audioOutput);
    expect(state.webAudioRequired).toBe(true);
    retire(first); await player.destroy();
  });
  it('rechecks video ownership after renderer start and never retires the new owner', async () => {
    const player = createPlayer(), first = acquire(); first.onAdopt?.({ playing: false });
    const next = capturedFrameOutputFactory!(Object.assign({ video: true, audio: false, clock }, { scope: 'video' as const }));
    const successor = acquire();
    vi.spyOn(next.renderer as CanvasRenderer, 'start').mockImplementation(() => successor.onAdopt?.({ playing: false }));
    expect(() => next.onAdopt?.({ playing: true })).toThrow(/retired/);
    retire(next);
    const state = player as unknown as { renderer: unknown; deferredAudio: unknown };
    expect(state.renderer).toBe(successor.renderer);
    expect(state.deferredAudio).toBe(successor.audioOutput);
    retire(first); retire(successor); await player.destroy();
  });
  it('refuses a stale video-only candidate without displacing its successor', async () => {
    const player = createPlayer(), first = acquire(); first.onAdopt?.({ playing: false });
    const next = capturedFrameOutputFactory!(Object.assign({ video: true, audio: false, clock }, { scope: 'video' as const }));
    const successor = acquire(); successor.onAdopt?.({ playing: false });
    expect(() => next.onAdopt?.({ playing: false })).toThrow(/displaced/);
    expect((player as unknown as { renderer: unknown }).renderer).toBe(successor.renderer);
    retire(next); retire(first); retire(successor); await player.destroy();
  });
  it('prepares independent inactive adapters without allocating an AudioContext or changing current output', async () => {
    const player = createPlayer(), before = audioContextConstructorCalls;
    const current = capturedRendererFactory!();
    const first = acquire(), next = acquire();
    expect(first.renderer).not.toBe(current); expect(next.renderer).not.toBe(first.renderer);
    expect(next.videoDecoder).not.toBe(first.videoDecoder); expect(next.audioDecoder).not.toBe(first.audioDecoder);
    expect(first.audioOutput).toBeInstanceOf(DeferredAudioOutput);
    expect((first.audioOutput as DeferredAudioOutput).isActive).toBe(false);
    expect(audioContextConstructorCalls).toBe(before);
    expect((player as unknown as { renderer: unknown }).renderer).toBe(current);
    retire(first); retire(next); await player.destroy(); current.destroy();
  });
  it('adopts a fresh deferred output and activates that current graph on the later user gesture', async () => {
    const player = createPlayer(), before = audioContextConstructorCalls, output = acquire();
    output.onAdopt?.({ playing: false });
    expect(audioContextConstructorCalls).toBe(before);
    expect((player as unknown as { deferredAudio: unknown }).deferredAudio).toBe(output.audioOutput);
    player.setVolume(0.25); player.mute();
    await player.unmute();
    expect(audioContextConstructorCalls).toBe(before + 1); expect(player.volume).toBe(0.25); expect(player.muted).toBe(false);
    expect((output.audioOutput as DeferredAudioOutput).isActive).toBe(true);
    retire(output); await player.destroy();
  });
  it('reuses gesture activation when live audio replaces a retired seek output', async () => {
    const player = createPlayer();
    await player.prepareAudio();
    const output = acquire();
    output.onAdopt?.({ playing: true });
    retire(output);
    const live = capturedAudioOutputFactory!() as DeferredAudioOutput;
    expect(live.isActive).toBe(true);
    live.destroy();
    await player.destroy();
  });
  it('does not let retiring a displaced graph clear its adopted successor', async () => {
    const player = createPlayer(), first = acquire(), next = acquire();
    first.onAdopt?.({ playing: false }); next.onAdopt?.({ playing: false }); retire(first);
    expect((player as unknown as { renderer: unknown }).renderer).toBe(next.renderer);
    expect((player as unknown as { deferredAudio: unknown }).deferredAudio).toBe(next.audioOutput);
    retire(next); await player.destroy();
  });
  it('keeps a paused graph stopped and leaves its explicit preview tick to the engine', async () => {
    const player = createPlayer(); player.pause();
    const output = acquire(true, false), renderer = output.renderer as CanvasRenderer;
    const tick = vi.spyOn(renderer, 'renderTick');
    const start = vi.spyOn(renderer, 'start');
    output.onAdopt?.({ playing: false }); await Promise.resolve();
    expect(tick).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
    expect(output.renderer?.renderTick).toBeTypeOf('function');
    retire(output);
    const abandoned = acquire(true, false), abandonedRenderer = abandoned.renderer as CanvasRenderer;
    const lateTick = vi.spyOn(abandonedRenderer, 'renderTick'); abandoned.onAdopt?.({ playing: false });
    await player.destroy(); await Promise.resolve(); expect(lateTick).not.toHaveBeenCalled(); retire(abandoned);
  });
  it('stops rendering immediately but leaves native destruction to the engine owner', async () => {
    const player = createPlayer(), renderer = capturedRendererFactory!() as CanvasRenderer;
    const stop = vi.spyOn(renderer, 'stop'), destroy = vi.spyOn(renderer, 'destroy');
    await player.destroy(); expect(stop).toHaveBeenCalled(); expect(destroy).not.toHaveBeenCalled();
    // The engine is a stub in this suite; discharge its native ownership here.
    renderer.destroy();
  });
  it('does not silently use browser preparation when startup adapters were replaced', async () => {
    const player = new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', audioActivation: 'gesture',
      moqtPlayerConfig: { createRenderer: () => new CanvasRenderer(mockElement() as HTMLCanvasElement) },
    });
    expect(capturedFrameOutputFactory).toBeUndefined(); await player.destroy();
  });
  it('preserves an explicit custom preparation factory alongside startup overrides', async () => {
    const onAdopt = vi.fn(), onRetire = vi.fn();
    const output = { onAdopt, onRetire };
    const createFrameOutput = vi.fn(() => output);
    const player = new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', audioActivation: 'gesture',
      moqtPlayerConfig: { createRenderer: () => new CanvasRenderer(mockElement() as HTMLCanvasElement), createFrameOutput },
    });
    const context = { video: true, audio: false, clock: { now: () => 0 } };
    const prepared = capturedFrameOutputFactory!(context);
    expect(createFrameOutput).toHaveBeenCalledExactlyOnceWith(context);
    prepared.onAdopt?.({ playing: false }); prepared.onRetire?.();
    expect(onAdopt).toHaveBeenCalledExactlyOnceWith({ playing: false });
    expect(onAdopt.mock.contexts).toEqual([output]);
    expect(onRetire).toHaveBeenCalledOnce(); expect(onRetire.mock.contexts).toEqual([output]);
    await player.destroy();
  });
  it('does not restart a renderer when volume application destroys the embedding during adoption', async () => {
    const video = mockElement(); let armed = false, destroying: Promise<void> | undefined;
    const player = new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', video: video as HTMLVideoElement, audioActivation: 'gesture',
    });
    Object.defineProperty(video, 'volume', { get: () => 1, set() {
      if (armed) { armed = false; destroying = player.destroy(); }
    } });
    const output = acquire(true, false), start = vi.spyOn(output.renderer as CanvasRenderer, 'start');
    armed = true;
    expect(() => output.onAdopt?.({ playing: true })).toThrow(/retired/);
    expect(start).not.toHaveBeenCalled(); await destroying; retire(output);
  });
});

// Modeled browser outputs with explicitly released resume promises.
describe('mute intent with stubbed outputs', () => {
  afterEach(() => { resumeBehavior = async () => {}; });

  function pendingResume() {
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    resumeBehavior = () => promise;
    return resolve;
  }

  function setup(elementAudio: boolean) {
    const video = mockElement() as HTMLVideoElement;
    const player = new Player(mockElement() as HTMLElement, {
      url: 'x', namespace: 'y', audioActivation: 'gesture', muted: true, video,
    });
    // Select the modeled audio path without a transport or catalog exchange.
    const state = player as unknown as {
      _activeMediaType: 'video' | 'canvas';
      strategy: 'mse' | 'webcodecs';
      audioCtx: MockAudioContext | null;
    };
    state._activeMediaType = elementAudio ? 'video' : 'canvas';
    state.strategy = elementAudio ? 'mse' : 'webcodecs';
    const output = capturedAudioOutputFactory!() as DeferredAudioOutput;
    const events: boolean[] = [];
    player.on('volumechange', event => events.push(event.muted));
    const gain = () => state.audioCtx!.createGain.mock.results[0]!.value.gain.value;
    return { player, video, state, output, events, gain };
  }

  describe.each([true, false])('element audio: %s', elementAudio => {
    it('keeps a later mute after pending unmute completes', async () => {
      const resume = pendingResume(), f = setup(elementAudio);
      const pending = f.player.unmute();
      f.player.mute();
      resume(); await pending;
      expect(f.player.muted).toBe(true);
      expect(f.video.muted).toBe(true);
      expect(f.events).toEqual([false, true]);
      if (!elementAudio) expect(f.gain()).toBe(0);
      await f.player.destroy();
    });

    it('toggles the latest intent twice and reports the final mute', async () => {
      const resume = pendingResume(), f = setup(elementAudio);
      const first = f.player.toggleMute(), second = f.player.toggleMute();
      resume(); await Promise.all([first, second]);
      expect(f.player.muted).toBe(true);
      expect(f.video.muted).toBe(true);
      expect(f.events).toEqual([false, true]);
      if (!elementAudio) expect(f.gain()).toBe(0);
      await f.player.destroy();
    });

    it('exposes and emits unmute intent before preparation settles', async () => {
      const resume = pendingResume(), f = setup(elementAudio);
      const pending = f.player.unmute();
      expect(f.player.muted).toBe(false);
      expect(f.video.muted).toBe(false);
      expect(f.events).toEqual([false]);
      resume(); await pending;
      expect(f.events).toEqual([false]);
      await f.player.destroy();
    });

    it('keeps the last intent and emits nothing after retirement', async () => {
      const resume = pendingResume(), f = setup(elementAudio);
      const pending = f.player.unmute();
      const destroying = f.player.destroy();
      const muted = f.player.muted, events = [...f.events];
      f.player.mute();
      const toggled = f.player.toggleMute(), unmuted = f.player.unmute();
      resume(); await Promise.all([pending, destroying, toggled, unmuted]);
      expect(f.player.muted).toBe(muted);
      expect(f.events).toEqual(events);
      expect(f.output.isActive).toBe(false);
    });
  });

  it.each(['unmute', 'prepareAudio'] as const)('retries a pending resume within %s without duplicating activation', async method => {
    const resume = pendingResume(), f = setup(false);
    const activate = vi.spyOn(f.output, 'activate');
    const first = f.player.unmute();
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(1);
    const second = f.player[method]();
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(2);
    expect(activate).not.toHaveBeenCalled();
    f.player.mute();
    // A successful resume settles all pending resume promises on the context.
    resume(); await Promise.all([first, second]);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(f.gain()).toBe(0);
    expect(f.player.muted).toBe(true);
    expect(f.events.at(-1)).toBe(true);
    await f.player.destroy();
  });

  it('activates audio and resolves an overtaken unmute while keeping output muted', async () => {
    const resume = pendingResume(), f = setup(false);
    const pending = f.player.unmute();
    f.player.mute();
    resume(); await expect(pending).resolves.toBeUndefined();
    expect(f.output.isActive).toBe(true);
    expect(f.gain()).toBe(0);
    expect(f.player.muted).toBe(true);
    await f.player.destroy();
  });

  it('retains immediate intent after rejection and prepares again on retry', async () => {
    resumeBehavior = async () => { throw new Error('denied'); };
    const f = setup(false);
    await expect(f.player.unmute()).rejects.toThrow('denied');
    expect(f.player.muted).toBe(false);
    expect(f.events).toEqual([false]);
    expect(f.output.isActive).toBe(false);
    resumeBehavior = async () => {};
    await f.player.unmute();
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(2);
    expect(f.output.isActive).toBe(true);
    expect(f.gain()).toBe(1);
    expect(f.events).toEqual([false, false]);
    await f.player.destroy();
  });

  function controlledResume() {
    let resolve!: () => void, reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  it('retains the shared rejection when a joined resume succeeds later', async () => {
    const original = controlledResume(), retry = controlledResume(), f = setup(false);
    resumeBehavior = vi.fn().mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
    const error = new Error('preparation denied');
    const first = f.player.prepareAudio(), second = f.player.prepareAudio();
    const firstResult = expect(first).rejects.toBe(error);
    const secondResult = expect(second).rejects.toBe(error);
    original.reject(error);
    await firstResult;
    retry.resolve();
    await secondResult;
    expect(f.output.isActive).toBe(false);
    await f.player.destroy();
  });

  it('keeps the original preparation pending after a retry rejects and retries again', async () => {
    const original = controlledResume(), retry = controlledResume(), third = controlledResume();
    const f = setup(false), error = new Error('retry denied');
    resumeBehavior = vi.fn().mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(retry.promise).mockReturnValueOnce(third.promise);
    const first = f.player.prepareAudio(), second = f.player.prepareAudio();
    const rejected = expect(second).rejects.toBe(error);
    retry.reject(error); await rejected;
    expect(f.output.isActive).toBe(false);
    const last = f.player.prepareAudio();
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(3);
    original.resolve(); third.resolve();
    await Promise.all([first, last]);
    expect(f.output.isActive).toBe(true);
    await f.player.destroy();
  });

  it('shares a constructor failure with a same-tick caller', async () => {
    const f = setup(false), error = new Error('context unavailable');
    const constructor = globalThis.AudioContext;
    vi.stubGlobal('AudioContext', class { constructor() { throw error; } });
    try {
      const first = f.player.prepareAudio(), second = f.player.prepareAudio();
      await Promise.all([expect(first).rejects.toBe(error), expect(second).rejects.toBe(error)]);
      expect(f.output.isActive).toBe(false);
    } finally {
      vi.stubGlobal('AudioContext', constructor);
      await f.player.destroy();
    }
  });

  it('prepares audio despite a throwing immediate volume observer', async () => {
    const resume = pendingResume(), f = setup(false), error = new Error('observer failed');
    f.player.on('volumechange', () => { throw error; });
    const pending = f.player.unmute();
    const rejected = expect(pending).rejects.toBe(error);
    expect(f.player.muted).toBe(false);
    expect(f.events).toEqual([false]);
    resume(); await rejected;
    expect(f.output.isActive).toBe(true);
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(1);
    await f.player.destroy();
  });

  it.each(['unmute', 'prepareAudio'] as const)('keeps completed readiness cached on later %s', async method => {
    const f = setup(false);
    await f.player.prepareAudio();
    await f.player[method]();
    expect(f.state.audioCtx!.resume).toHaveBeenCalledTimes(1);
    expect(f.output.isActive).toBe(true);
    await f.player.destroy();
  });

});
