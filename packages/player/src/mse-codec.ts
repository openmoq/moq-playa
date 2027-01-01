import { selectTrack, type CatalogTrack, type TrackConstraints } from '@openmoq/msf';

type MediaKind = 'video' | 'audio';
type CodecProbe = { isTypeSupported?: (mime: string) => boolean };

/** Only an explicit rejection of a declared CMAF codec changes selection. */
export function canPlayCmaf(track: CatalogTrack, kind: MediaKind): boolean {
  if (track.packaging !== 'cmaf' || !track.codec) return true;
  const { MediaSource, ManagedMediaSource } = globalThis as {
    MediaSource?: CodecProbe;
    ManagedMediaSource?: CodecProbe;
  };
  // iPhone browsers may expose only the managed API. Keep the static receiver.
  const source = typeof MediaSource?.isTypeSupported === 'function' ? MediaSource : ManagedMediaSource;
  if (typeof source?.isTypeSupported !== 'function') return true;
  return source.isTypeSupported(`${kind}/mp4; codecs="${track.codec}"`);
}

/**
 * Preserve an explicit choice and report failures through the adapter if
 * the browser rejects every alternative. Never widen the caller's set.
 */
export function preferPlayable(
  tracks: readonly CatalogTrack[], kind: MediaKind, pin?: CatalogTrack,
): CatalogTrack[] {
  const playable = tracks.filter(t => t === pin || canPlayCmaf(t, kind));
  return playable.length ? playable : [...tracks];
}

/** A playable track outside the requested audio set cannot replace an exact match.
 * Keep rejected matches for the adapter when none of them can be played. */
export function eligibleAudio(tracks: readonly CatalogTrack[], constraints?: TrackConstraints): CatalogTrack[] {
  const matches = constraints
    ? tracks.filter(track => selectTrack([track], constraints) !== undefined)
    : tracks;
  return preferPlayable(matches, 'audio');
}
