/**
 * UI-friendly event map for @openmoq/playa.
 *
 * Event names mirror HTMLMediaElement conventions where possible
 * (timeupdate, volumechange, durationchange) for familiarity.
 * Protocol-level events from @openmoq/player are absorbed and re-emitted
 * as higher-level UI events.
 *
 * @module
 */

import type { PlayerErrorCodeValue } from '@openmoq/player';
import type { Level, AudioTrack, PlayerStats, PlayerState, Program, View } from './types.js';

/** Event map for Player.on() / Player.off(). */
export interface PlayerEventMap {
  /** Catalog loaded, tracks available, ready for play(). */
  'ready': ReadyEvent;
  /** play() was called. */
  'play': Record<string, never>;
  /** pause() was called. */
  'pause': Record<string, never>;
  /** First frame rendered — media is actually playing. */
  'playing': Record<string, never>;
  /** Stream ended (PUBLISH_DONE). */
  'ended': Record<string, never>;

  /** Periodic current time update (~4Hz). Wire to seek bar. */
  'timeupdate': TimeupdateEvent;
  /** Duration became available or changed. */
  'durationchange': DurationchangeEvent;
  /** Selected liveness changed after ready; unchanged catalog or quality updates emit nothing. */
  'livechange': LivechangeEvent;
  /** Seek started. */
  'seeking': SeekingEvent;
  /** Seek completed. */
  'seeked': SeekedEvent;

  /** Volume or mute state changed. */
  'volumechange': VolumechangeEvent;

  /** Quality levels available from catalog. */
  'levelsloaded': LevelsloadedEvent;
  /** Ordered quality list contents changed after ready. */
  'levelschange': LevelschangeEvent;
  /** Ordered program, view or track contents changed after ready. */
  'programschange': { readonly programs: readonly Program[] };
  /** Ordered audio list contents changed after ready. */
  'audiotrackschange': AudiotrackschangeEvent;
  /** Quality level switched (ABR or manual). */
  'qualitychange': QualitychangeEvent;
  /** Final quality abandonment after ready; existing error notifications are unchanged. */
  'qualitychangefailed': QualitychangefailedEvent;
  /** Audio output selection was adopted. */
  'audiochange': AudiochangeEvent;
  /** Audio selection rejected. An unrecoverable restore also reports a fatal playback error. */
  'audiochangefailed': AudiochangefailedEvent;
  /** Program selection was adopted; no optimistic change is reported. */
  'programchange': { readonly program: Program | null };
  'programchangefailed': { readonly programId: string; readonly code: PlayerErrorCodeValue; readonly message: string };
  /** Video alternate-set selection was adopted. */
  'viewchange': { readonly view: View | null };
  'viewchangefailed': { readonly viewId: string; readonly code: PlayerErrorCodeValue; readonly message: string };

  /** Playback stalled (buffering). */
  'stall': StallEvent;
  /** Playback resumed after a stall. Not sent when the stall ends because of pause, seek,
   * destroy, the end of the stream, or a media gap that was already skipped. After a live
   * jump or late-audio slip, LOC reports recovery when the next frame draws. */
  'unstall': UnstallEvent;

  /** Periodic stats update (~1Hz). Wire to stats overlay. */
  'stats': PlayerStats;

  /** Error occurred. Check severity for recovery. */
  'error': ErrorEvent;

  /** Player state changed. */
  'statechange': StatechangeEvent;
}

export interface ReadyEvent {
  /** Whether the planned video or audio selection is live at catalog acceptance. */
  readonly isLive: boolean;
  readonly levels: Level[];
  readonly audioTracks: AudioTrack[];
  readonly duration?: number | undefined;
}

export interface TimeupdateEvent {
  readonly currentTime: number;
}

export interface DurationchangeEvent {
  readonly duration: number;
}

export interface LivechangeEvent {
  readonly isLive: boolean;
}

export interface SeekingEvent {
  readonly targetTime: number;
}

export interface SeekedEvent {
  readonly currentTime: number;
}

export interface VolumechangeEvent {
  readonly volume: number;
  readonly muted: boolean;
}

export interface LevelsloadedEvent {
  readonly levels: Level[];
}

export interface LevelschangeEvent {
  readonly levels: Level[];
}

export interface AudiotrackschangeEvent {
  readonly audioTracks: AudioTrack[];
}

export interface QualitychangeEvent {
  readonly level: Level;
  readonly auto: boolean;
}

export interface QualitychangefailedEvent {
  readonly level: Level | null;
  /** True for automatic switches, including recovery; false for manual selection. */
  readonly auto: boolean;
  readonly message: string;
}

export interface AudiochangeEvent {
  readonly track: AudioTrack;
}

export interface AudiochangefailedEvent {
  readonly code: PlayerErrorCodeValue;
  readonly trackId: string;
  readonly message: string;
}

export interface StallEvent {
  readonly durationMs: number;
}

export interface UnstallEvent {
  /** Full outage length, from stall onset to recovery. */
  readonly durationMs: number;
}

export interface ErrorEvent {
  readonly severity: 'fatal' | 'recoverable';
  readonly code: number;
  readonly message: string;
}

export interface StatechangeEvent {
  readonly state: PlayerState;
}
