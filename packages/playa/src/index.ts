/**
 * @openmoq/playa — Batteries-included MoQ media player.
 *
 * ```ts
 * import { Player } from '@openmoq/playa';
 * const player = new Player(container, { url, namespace });
 * await player.load();
 * player.play();
 * ```
 *
 * @module
 */

export { Player } from './player.js';
export { catToken, AuthorizationError, PlayerErrorCode } from '@openmoq/player';
export type { PlayerAuthorization, AuthorizationToken, AuthorizationProvider, AuthorizationContext, AuthorizationOperation, VideoPresentation, VideoPlaybackQualityStats, VideoPresentationObservation, AudioSelectionOptions, AudioTimelineReference, MediaSelectionOptions, MediaTimelineAnchor, MediaTimelineReference, SelectionError, PlayerErrorCodeValue } from '@openmoq/player';
export type { PlayerOptions, Level, AudioTrack, PlayerStats, PlayerState, Program, ProgramSelectionOptions, View } from './types.js';
export type {
  PlayerEventMap,
  ReadyEvent,
  TimeupdateEvent,
  DurationchangeEvent,
  LivechangeEvent,
  SeekingEvent,
  SeekedEvent,
  EventtimelineEvent,
  VolumechangeEvent,
  LevelsloadedEvent,
  LevelschangeEvent,
  AudiotrackschangeEvent,
  QualitychangeEvent,
  QualitychangefailedEvent,
  AudiochangeEvent,
  AudiochangefailedEvent,
  StallEvent,
  UnstallEvent,
  ErrorEvent,
  StatechangeEvent,
} from './events.js';
export type { EventIndex, EventTimelineRecord } from '@openmoq/msf';
export { detectStrategy } from './auto-detect.js';
export type { DecoderStrategy } from './auto-detect.js';
