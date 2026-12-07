/**
 * Maps MSF catalog tracks to UI-friendly Level and AudioTrack arrays.
 *
 * @see draft-ietf-moq-msf-00 §5.1 (Track fields)
 * @module
 */

import type { CatalogNamespaceContext, CatalogState, CatalogTrack } from '@openmoq/msf';
import { contextFields, identityKey, isTrackPackagingSupported, namespaceFieldsOf, selectVideoAltGroup } from '@openmoq/msf';
import type { Level, AudioTrack } from './types.js';

type MenuCatalog = Omit<CatalogState, 'tracks'> & { readonly tracks: readonly CatalogTrack[] };

function menuIdentity(track: CatalogTrack, context: CatalogNamespaceContext): Pick<Level, 'id' | 'namespace'> {
  const fields = namespaceFieldsOf(track) ?? contextFields(context);
  return fields === undefined ? {} : { id: identityKey(fields, track.name), namespace: [...fields] };
}

/**
 * Generate a human-readable resolution label from track metadata.
 */
function resolutionLabel(track: { height?: number; bitrate?: number; name: string }): string {
  if (track.height) {
    const h = track.height;
    if (h >= 2160) return '4K';
    if (h >= 1440) return '1440p';
    if (h >= 1080) return '1080p';
    if (h >= 720) return '720p';
    if (h >= 480) return '480p';
    if (h >= 360) return '360p';
    return `${h}p`;
  }
  if (track.bitrate) return `${Math.round(track.bitrate / 1000)}kbps`;
  return track.name;
}

/**
 * Map MSF catalog video tracks to a sorted Level array for UI display.
 *
 * Sorted by bitrate descending (highest quality first, index 0 = best).
 * Uses the requested video altGroup, or the first group when omitted.
 * Otherwise, uses all video tracks.
 *
 * @see draft-ietf-moq-msf-01 §5.2.12 (altGroup)
 */
export function mapLevels(catalog: MenuCatalog, videoAltGroup?: number, namespace?: CatalogNamespaceContext): Level[] {
  const videoTracks = catalog.tracks.filter(
    t => isTrackPackagingSupported(t) && t.codec && (
      t.codec.startsWith('avc1') ||
      t.codec.startsWith('hev1') ||
      t.codec.startsWith('hvc1') ||
      t.codec.startsWith('av01') ||
      t.codec.startsWith('vp09') ||
      t.codec.startsWith('vp8')
    ),
  );

  // Sort by bitrate descending (highest first)
  const sorted = selectVideoAltGroup(videoTracks, videoAltGroup)
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

  const ratesByLabel = new Map<string, Set<number | undefined>>();
  for (const track of sorted) {
    const label = resolutionLabel(track);
    const rates = ratesByLabel.get(label) ?? new Set<number | undefined>();
    rates.add(track.framerate);
    ratesByLabel.set(label, rates);
  }

  return sorted.map((track, index) => ({
    index,
    trackName: track.name,
    label: ratesByLabel.get(resolutionLabel(track))!.size > 1 && track.framerate !== undefined
      ? `${resolutionLabel(track)}${track.framerate}` : resolutionLabel(track),
    codec: track.codec ?? 'unknown',
    width: track.width ?? 0,
    height: track.height ?? 0,
    bitrate: track.bitrate ?? 0,
    ...(track.framerate === undefined ? {} : { framerate: track.framerate }),
    ...menuIdentity(track, namespace),
  }));
}

/**
 * Map MSF catalog audio tracks to an AudioTrack array for UI display.
 *
 * @see draft-ietf-moq-msf-00 §5.1.35 (language)
 */
export function mapAudioTracks(catalog: MenuCatalog, namespace?: CatalogNamespaceContext): AudioTrack[] {
  const audioTracks = catalog.tracks.filter(
    t => t.codec && (
      t.codec.startsWith('mp4a') ||
      t.codec.startsWith('opus') ||
      t.codec.startsWith('flac') ||
      t.codec === 'ac-3' ||
      t.codec === 'ec-3'
    ),
  );

  return audioTracks.map((track, index) => {
    const lang = track.lang;
    const identity = menuIdentity(track, namespace);
    return {
      index,
      label: track.label ?? lang ?? `Audio ${index + 1}`,
      language: lang,
      codec: track.codec ?? 'unknown',
      ...(identity.id === undefined ? {} : { ...identity, trackName: track.name }),
    };
  });
}
