import { expect, it } from 'vitest';
import { createConnectionStatsSource } from '../../packages/webtransport/src/stats.js';
import { connectedPair, ns, nm } from '../../packages/webtransport/src/testkit/pair.js';
import { flush } from '../../packages/webtransport/src/testkit/loopback.js';
import { BroadcastSession } from '../broadcast/broadcast-session.js';
import { WebCodecsVideoEncoder } from './browser/webcodecs-video-encoder.js';
import { WebCodecsAudioEncoder } from './browser/webcodecs-audio-encoder.js';
import { MediaCapture } from './browser/media-capture.js';
import { broadcastStatsOptions, formatPublisherStats } from './publisher-stats.js';

it('assembles catalog and owner entries and links publications over loopback', async () => {
  const pair = await connectedPair(16);
  const session = new BroadcastSession(pair.server, {
    catalog: { videoCodec: 'avc1.42001f', width: 640, height: 480, fps: 30, videoBitrate: 1234, audio: { sampleRate: 48000, channels: 1 } },
    publisher: { wrapInt: n => n, draft: 16 }, log() {},
  });
  const capture = new MediaCapture();
  // Modeled capture provider; the capture loop itself is exercised separately.
  capture.getStats = () => [
    { kind: 'video', trackIdentifier: 'track', frames: 7, width: 640, height: 480 },
    { kind: 'audio', trackIdentifier: 'mic', totalSamplesDuration: 0.02 },
  ];
  const options = broadcastStatsOptions(['live'], {
    catalog: () => session.publishedCatalog, publisher: session.publisher, capture,
    video: new WebCodecsVideoEncoder(), audio: new WebCodecsAudioEncoder(),
  });
  const source = createConnectionStatsSource(pair.server, { ...options,
    entries: () => [...options.entries!(), { id: 'connection-1-session', type: 'fake', timestamp: 0 }],
  });
  try {
    expect([...await source.getStats()].some(([, e]) => e.type === 'moq-codec')).toBe(false);
    pair.server.onSubscribe = (id, _namespace, name) => session.handleSubscribe(id, new TextDecoder().decode(name));
    for (const track of ['catalog', 'video', 'audio']) { await pair.client.subscribe(ns('live'), nm(track)); await flush(128); }
    const report = await source.getStats();
    expect(report.get('publisher-codec-video')).toMatchObject({ type: 'moq-codec', codec: 'avc1.42001f', mediaType: 'video', packaging: 'loc' });
    expect(report.get('publisher-codec-audio')).toMatchObject({ codec: 'opus', mediaType: 'audio', packaging: 'loc' });
    for (const kind of ['video', 'audio']) {
      expect(report.get(`publisher-encoder-${kind}`)).toMatchObject({ type: `${kind}-encoder`, framesSubmitted: 0 });
      expect(report.get(`publisher-queue-${kind}`)).toMatchObject({ type: 'publish-queue', objectsQueued: 0 });
      const pub = [...report.values()].find(e => e.type === 'moq-publication' && e.name === kind);
      expect(pub).toMatchObject({ codecId: `publisher-codec-${kind}`, encoderId: `publisher-encoder-${kind}` });
    }
    expect(report.get('publisher-source-video')).toMatchObject({ type: 'media-source', frames: 7 });
    expect(report.get('publisher-source-audio')).toMatchObject({ type: 'media-source', totalSamplesDuration: 0.02 });
    expect(report.get('connection-1-session')?.type).toBe('moq-session');
    expect(options.publicationMetadata!({ sessionId: '', requestId: 0n, initiatedBy: 'subscribe', namespace: ['other'], name: 'video' })).toEqual({});
    const catalog = [...report.values()].find(e => e.type === 'moq-publication' && e.name === 'catalog');
    expect(catalog).not.toHaveProperty('encoderId');
  } finally { await session.shutdown(); await pair.client.close(); }
});

it('labels readout values with units and preserves absent measurements', () => {
  expect(formatPublisherStats(new Map())).toContain('Objects sent (objects): —');
  const report = new Map([
    ['s', { id: 's', type: 'moq-session', timestamp: 0, objectsSent: 2, payloadBytesSent: 10, openSubgroupStreams: 1, objectsInFlight: 3 }],
    ['v', { id: 'v', type: 'video-encoder', timestamp: 0, framesSubmitted: 4, framesEncoded: 2 }],
    ['q', { id: 'q', type: 'publish-queue', timestamp: 0, objectsDroppedByReason: { overflow: 5 }, objectsDroppedByReasonOverflow: 2 }],
    ['t', { id: 't', type: 'moq-transport', timestamp: 0, estimatedSendRate: 1234 }],
  ]);
  expect(formatPublisherStats(report)).toBe('Objects sent (objects): 2\nPayload sent (bytes): 10\nOpen subgroups (streams): 1\nIn flight (objects): 3\nSubmitted (frames): 4\nEncoded (frames): 2\nQueue drops (objects): 7\nEstimated send rate (bits/s): 1234');
});
