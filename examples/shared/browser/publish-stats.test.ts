import { afterEach, expect, it, vi } from 'vitest';
import { WebCodecsVideoEncoder } from './webcodecs-video-encoder.js';
import { WebCodecsAudioEncoder } from './webcodecs-audio-encoder.js';
import { MediaCapture } from './media-capture.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['video', 'audio'] as const)('counts %s encoder callbacks and reads current gauges with modeled encoders', (kind) => {
  let callbacks: VideoEncoderInit;
  class Encoder {
    state = 'configured';
    encodeQueueSize = 0;
    constructor(init: VideoEncoderInit) { callbacks = init; }
    configure() {}
    encode() { this.encodeQueueSize++; }
    close() {}
  }
  vi.stubGlobal('VideoEncoder', Encoder);
  vi.stubGlobal('AudioEncoder', Encoder);
  const owner = kind === 'video' ? new WebCodecsVideoEncoder() : new WebCodecsAudioEncoder();
  expect(owner.getStats()).not.toHaveProperty('targetBitrate');
  owner.configure('codec', 640, 480, { bitrate: 1234 });
  const before = owner.getStats();
  owner.encode({} as VideoFrame & AudioData);
  for (const type of ['key', 'delta'] as const) callbacks!.output({ type, byteLength: 5, timestamp: 0, copyTo() {} } as unknown as EncodedVideoChunk);
  callbacks!.error(new DOMException('encode failed'));
  expect(owner.getStats()).toMatchObject({ framesSubmitted: 1, framesEncoded: 2, bytesEncoded: 10, encodeErrorCount: 1, encodeQueueSize: 1, targetBitrate: 1234 });
  expect(before).toMatchObject({ framesSubmitted: 0, framesEncoded: 0, bytesEncoded: 0, encodeErrorCount: 0, encodeQueueSize: 0 });
  if (kind === 'video') expect(owner.getStats()).toMatchObject({ keyFramesEncoded: 1, frameWidth: 640, frameHeight: 480 });
  else for (const name of ['keyFramesEncoded', 'frameWidth', 'frameHeight']) expect(owner.getStats()).not.toHaveProperty(name);
  owner.configure('codec', 320, 240, { bitrate: 4567 });
  expect(owner.getStats()).toMatchObject({ framesSubmitted: 1, framesEncoded: 2, targetBitrate: 4567, encodeQueueSize: 0 });
  if (kind === 'video') expect(owner.getStats()).toMatchObject({ frameWidth: 320, frameHeight: 240 });
  owner.destroy();
  expect(owner.getStats()).not.toHaveProperty('encodeQueueSize');
});

it('counts only observed capture frames and sample duration with modeled tracks', async () => {
  const streams = new Map<string, ReadableStreamDefaultController<VideoFrame | AudioData>>();
  let settings = { width: 640, height: 480 };
  const tracks = ['video', 'audio'].map(kind => ({ kind, id: `${kind}-track`, stop() {}, getSettings: () => settings }));
  const stream = { getTracks: () => tracks, getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]] };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal('MediaStreamTrackProcessor', class {
    readable: ReadableStream<VideoFrame | AudioData>;
    constructor({ track }: { track: { kind: string } }) {
      this.readable = new ReadableStream({ start: controller => { streams.set(track.kind, controller); } });
    }
  });
  const capture = new MediaCapture();
  await capture.startCamera();
  const before = capture.getStats();
  streams.get('video')!.enqueue({ close() {} } as VideoFrame);
  streams.get('audio')!.enqueue({ numberOfFrames: 960, sampleRate: 48000, close() {} } as AudioData);
  await Promise.resolve();
  expect(capture.getStats()).toEqual([
    { kind: 'video', trackIdentifier: 'video-track', width: 640, height: 480, frames: 1 },
    { kind: 'audio', trackIdentifier: 'audio-track', totalSamplesDuration: 0.02 },
  ]);
  expect(before[0]).toMatchObject({ frames: 0 });
  settings = { width: 320, height: 240 };
  expect(capture.getStats()[0]).toMatchObject(settings);
  capture.stop();
  for (const controller of streams.values()) controller.close();
  await capture.startCamera();
  expect(capture.getStats()[0]).toMatchObject({ frames: 1 });
  expect(capture.getStats()[1]).toMatchObject({ totalSamplesDuration: 0.02 });
  capture.stop();
  for (const controller of streams.values()) controller.close();
});

it('omits capture counts when track processors are unavailable', async () => {
  vi.stubGlobal('MediaStreamTrackProcessor', undefined);
  const tracks = ['video', 'audio'].map(kind => ({ kind, id: kind, stop() {}, getSettings: () => ({}) }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({
    getTracks: () => tracks, getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]],
  }) } });
  const capture = new MediaCapture();
  await capture.startCamera();
  expect(capture.getStats()).toEqual([{ kind: 'video', trackIdentifier: 'video' }, { kind: 'audio', trackIdentifier: 'audio' }]);
  capture.stop();
});

it('retains detached capture entries at stop before the final report is frozen', async () => {
  const controllers = new Map<string, ReadableStreamDefaultController<VideoFrame | AudioData>>();
  let settings = { width: 640, height: 480 };
  const tracks = ['video', 'audio'].map(kind => ({ kind, id: kind, stop() {}, getSettings: () => settings }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({
    getTracks: () => tracks, getVideoTracks: () => [tracks[0]], getAudioTracks: () => [tracks[1]],
  }) } });
  vi.stubGlobal('MediaStreamTrackProcessor', class {
    readable: ReadableStream<VideoFrame | AudioData>;
    constructor({ track }: { track: { kind: string } }) {
      this.readable = new ReadableStream({ start: controller => { controllers.set(track.kind, controller); } });
    }
  });
  const capture = new MediaCapture();
  expect(capture.getStats()).toEqual([]);
  await capture.startCamera();
  controllers.get('video')!.enqueue({ close() {} } as VideoFrame);
  controllers.get('audio')!.enqueue({ numberOfFrames: 960, sampleRate: 48000, close() {} } as AudioData);
  await Promise.resolve();
  settings = { width: 320, height: 240 };
  capture.stop();
  settings = { width: 0, height: 0 };
  const final = [
    { kind: 'video', trackIdentifier: 'video', frames: 1, width: 320, height: 240 },
    { kind: 'audio', trackIdentifier: 'audio', totalSamplesDuration: 0.02 },
  ];
  expect(capture.getStats()).toEqual(final);
  Object.assign(capture.getStats()[0]!, { frames: 99 });
  capture.stop();
  expect(capture.getStats()).toEqual(final);
  for (const controller of controllers.values()) controller.close();
  await Promise.resolve();
  expect(capture.getStats()).toEqual(final);
});
