import { afterEach, expect, it, vi } from 'vitest';
import type { PlayerEventMap, TypedEmitter } from '@openmoq/player';
import { Player } from './player.js';

afterEach(() => { vi.unstubAllGlobals(); });

async function observe(run: (events: unknown[], engine: TypedEmitter<PlayerEventMap>) => void) {
  vi.stubGlobal('document', { hidden: false, removeEventListener() {} });
  const player = new Player(null, { url: 'https://unused.invalid', namespace: 'stall' });
  const events: unknown[] = [];
  player.on('stall', event => events.push(['stall', event]));
  player.on('unstall', event => events.push(['unstall', event]));
  // Inject notifications at the engine boundary without media or a connection.
  const { engine } = player as unknown as { engine: { emitter: TypedEmitter<PlayerEventMap> } };
  try { run(events, engine.emitter); } finally { await player.destroy(); }
}

it('forwards stall and recovery once each in order with the full outage duration', async () => {
  await observe((events, engine) => {
    engine.emit('stall', { type: 'stall', durationMs: 250 });
    expect(events).toEqual([['stall', { durationMs: 250 }]]);
    engine.emit('stall_recovered', { type: 'stall_recovered', durationMs: 7250 });
    expect(events).toEqual([['stall', { durationMs: 250 }], ['unstall', { durationMs: 7250 }]]);
  });
});

it('forwards two consecutive stall and recovery episodes in order', async () => {
  await observe((events, engine) => {
    for (const [durationMs, recoveryDurationMs] of [[250, 750], [500, 1750]] as const) {
      engine.emit('stall', { type: 'stall', durationMs });
      engine.emit('stall_recovered', { type: 'stall_recovered', durationMs: recoveryDurationMs });
    }
    expect(events).toEqual([
      ['stall', { durationMs: 250 }], ['unstall', { durationMs: 750 }],
      ['stall', { durationMs: 500 }], ['unstall', { durationMs: 1750 }],
    ]);
  });
});

it.each(['stall', 'unstall'] as const)('suppresses %s while destruction waits for audio shutdown', async event => {
  vi.stubGlobal('document', { hidden: false, removeEventListener() {} });
  const player = new Player(null, { url: 'https://unused.invalid', namespace: 'stall' });
  // Model slow native audio shutdown while keeping the real facade and engine.
  const internal = player as unknown as {
    audioCtx: { state: string; close(): Promise<void> };
    engine: { emitter: TypedEmitter<PlayerEventMap> };
  };
  let release!: () => void;
  internal.audioCtx = { state: 'running', close: () => new Promise<void>(resolve => { release = resolve; }) };
  internal.engine.emitter.emit('stall', { type: 'stall', durationMs: 250 });
  const listener = vi.fn();
  player.on(event, listener);
  const work = player.destroy();
  try {
    if (event === 'stall') internal.engine.emitter.emit('stall', { type: 'stall', durationMs: 500 });
    else internal.engine.emitter.emit('stall_recovered', { type: 'stall_recovered', durationMs: 500 });
    expect(listener).not.toHaveBeenCalled();
  } finally { release(); await work; }
});
