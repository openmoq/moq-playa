import type { ConnectionStatsOptions, ConnectionStatsReport } from '@openmoq/webtransport/stats';
import type { MediaPublisher } from '../broadcast/media-publisher.js';
import type { MediaCapture } from './browser/media-capture.js';
import type { WebCodecsVideoEncoder } from './browser/webcodecs-video-encoder.js';
import type { WebCodecsAudioEncoder } from './browser/webcodecs-audio-encoder.js';

/** Application entries use owner snapshots; the catalog is the payload successfully sent. */
export function broadcastStatsOptions(namespace: readonly string[], owners: {
  catalog: () => Uint8Array | undefined; publisher: MediaPublisher; capture: MediaCapture;
  video: WebCodecsVideoEncoder; audio: WebCodecsAudioEncoder | null;
}): ConnectionStatsOptions {
  const tracks = () => {
    const payload = owners.catalog();
    return payload ? (JSON.parse(new TextDecoder().decode(payload)) as {
      tracks: { name: string; codec?: string; role?: string; packaging?: string }[];
    }).tracks : [];
  };
  return {
    entries: () => {
      const timestamp = performance.timeOrigin + performance.now();
      return [
        ...tracks().map(t => ({ id: `publisher-codec-${t.name}`, type: 'moq-codec', timestamp, codec: t.codec, mediaType: t.role, packaging: t.packaging })),
        ...(['video', 'audio'] as const).flatMap(kind => owners[kind] ? [
          { id: `publisher-encoder-${kind}`, type: `${kind}-encoder`, timestamp, ...owners[kind]!.getStats() },
          { id: `publisher-queue-${kind}`, type: 'publish-queue', timestamp, kind, ...owners.publisher.getStats(kind) },
        ] : []),
        ...owners.capture.getStats().map(s => ({ id: `publisher-source-${s.kind}`, type: 'media-source', timestamp, ...s })),
      ];
    },
    publicationMetadata: identity => {
      const track = tracks().find(t => t.name === identity.name);
      return track && JSON.stringify(identity.namespace) === JSON.stringify(namespace)
        ? { codecId: `publisher-codec-${track.name}`, ...((track.name === 'video' || track.name === 'audio') && owners[track.name]
          ? { encoderId: `publisher-encoder-${track.name}` } : {}) } : {};
    },
  };
}

export function formatPublisherStats(report: ConnectionStatsReport): string {
  const entries = [...report.values()];
  const sum = (type: string, member: string) => {
    const values = entries.filter(e => e.type === type).map(e => e[member]).filter((v): v is number => typeof v === 'number');
    return values.length ? values.reduce((a, b) => a + b, 0) : '—';
  };
  const encoders = entries.filter(e => e.type === 'video-encoder' || e.type === 'audio-encoder');
  const queues = entries.filter(e => e.type === 'publish-queue');
  return [
    ['Objects sent (objects)', sum('moq-session', 'objectsSent')], ['Payload sent (bytes)', sum('moq-session', 'payloadBytesSent')],
    ['Open subgroups (streams)', sum('moq-session', 'openSubgroupStreams')], ['In flight (objects)', sum('moq-session', 'objectsInFlight')],
    ...['framesSubmitted', 'framesEncoded'].map((key, i) => [i ? 'Encoded (frames)' : 'Submitted (frames)', encoders.length ? encoders.reduce((n, e) => n + Number(e[key]), 0) : '—']),
    ['Queue drops (objects)', queues.length ? queues.reduce((n, e) => n + Object.values(e.objectsDroppedByReason as Record<string, number>).reduce((a, b) => a + b, 0) + Number(e.objectsDroppedByReasonOverflow), 0) : '—'],
    ['Estimated send rate (bits/s)', sum('moq-transport', 'estimatedSendRate')],
  ].map(([label, value]) => `${label}: ${value}`).join('\n');
}
