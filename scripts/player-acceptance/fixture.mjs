import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const exec = promisify(execFile);

// Ten complementary black/white pairs survive 10:1 downsampling in the page probe.
function frameCode() {
  const boxes = ['drawbox=x=0:y=100:w=600:h=100:color=black:t=fill'];
  for (let bit = 0; bit < 10; bit++) {
    const on = `mod(floor(n/${2 ** bit}),2)`;
    const box = `drawbox=x=${60 * bit}:w=60:h=50:color=white:t=fill`;
    boxes.push(`${box}:y=100:enable='${on}'`, `${box}:y=150:enable='not(${on})'`);
  }
  return boxes.join(',');
}

export async function prepareFixture(directory, namespace, frozen = false, signal, alternatives = false, audioCodec = 'aac', views = false, mux = {}) {
  const commands = [];
  const timing = {};
  const headers = {};
  const tracks = [];
  const fractional = mux.seek === 'fractional';
  const rate = fractional ? '30000/1001' : '24';
  const fps = fractional ? 30000 / 1001 : 24;
  const gop = mux.seek === 'long' ? 144 : fractional ? 16 : 12;
  const segment = String(gop / fps);
  const duration = mux.seek ? (mux.durationS ?? 30) : 6;
  const videoDefinitions = alternatives
    ? [[640, 360, 800000], [1280, 720, 1800000], [1920, 1080, 3500000]]
    : [[640, 360, 800000]];
  const { tsImport } = createRequire(new URL('../../examples/node-publisher/package.json', import.meta.url))('tsx/esm/api');
  const { fixtureVideoConfig, validateFixtureAvc } = await tsImport('./video-config.ts', import.meta.url);
  const definitions = videoDefinitions.map(([width, height, bitrate]) => {
    const config = fixtureVideoConfig(alternatives, mux.tracks?.[`video-${height}`]);
    return {
      name: `video-${height}`, role: 'video', codec: config.codec,
      source: frozen
        ? 'testsrc2=size=640x360:rate=24,trim=end_frame=1,loop=loop=-1:size=1:start=0,setpts=N/(24*TB)'
        : `testsrc2=size=${alternatives ? '1920x1080' : '640x360'}:rate=${rate}`,
      encoding: ['-an', '-vf', mux.seek ? frameCode() : `drawbox=x=0:y=0:w=${alternatives ? 144 : 48}:h=${alternatives ? 144 : 48}:color=0x00ff00:t=fill,scale=${width}:${height}`,
        '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', config.level, '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast', '-b:v', String(bitrate), '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-bf', '0'],
      metadata: { width, height, framerate: fps, bitrate, altGroup: 1, label: `${height}p synthetic video` },
    };
  });
  if (views) definitions.push({
    name: 'video-portrait', role: 'video', codec: 'avc1.42c01e',
    source: 'testsrc2=size=360x640:rate=24',
    encoding: ['-an', '-vf', 'drawbox=x=0:y=0:w=27:h=48:color=0x00ff00:t=fill',
      '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', '3.0', '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast', '-b:v', '800000', '-g', '12', '-keyint_min', '12', '-sc_threshold', '0', '-bf', '0'],
    metadata: { width: 360, height: 640, framerate: 24, bitrate: 800000, altGroup: 0, label: 'Portrait' },
  });
  for (const [lang, frequency] of (alternatives ? [['en', 440], ['es', 880]] : [['en', 440]])) {
    definitions.push({
      name: `audio-${lang}`, role: 'audio', codec: audioCodec === 'opus' ? 'opus' : 'mp4a.40.2',
      source: mux.seek ? 'aevalsrc=0.15*sin(2*PI*(400*t+80*t*t)):s=48000' : `sine=frequency=${frequency}:sample_rate=48000`,
      encoding: ['-vn', '-c:a', audioCodec === 'opus' ? 'libopus' : 'aac',
        ...(audioCodec === 'opus' ? ['-frame_duration', '20'] : []), '-b:a', '128k', '-ar', '48000', '-ac', '2'],
      // Different language signals are distinct content, not a CMAF switching set.
      metadata: { samplerate: 48000, channelConfig: '2', bitrate: 128000, lang,
        altGroup: lang === 'en' ? 2 : 3, label: mux.seek ? 'Time signal' : `${lang}: ${frequency} Hz test signal (not speech)` },
    });
  }
  const hashes = {};
  const loaded = [];
  const { inspectAlternatives, provenanceTiming } = await tsImport('./alignment.ts', import.meta.url);
  const { inspectLocmafTrack } = await tsImport('./locmaf.ts', import.meta.url);
  const { rewriteTrackIds } = await tsImport('./track-ids.ts', import.meta.url);
  const { parseLocmafTrackContext } = await tsImport('../../packages/locmaf/src/index.ts', import.meta.url);
  for (const name of Object.keys(mux.tracks ?? {})) {
    if (!definitions.some(track => track.name === name)) throw new Error(`Unknown fixture mux track: ${name}`);
  }
  for (const track of definitions) {
    const options = mux.tracks?.[track.name] ?? {};
    const videoTimescale = options.videoTimescale ?? mux.videoTimescale;
    if (videoTimescale !== undefined && (!Number.isInteger(videoTimescale) || videoTimescale <= 0 || videoTimescale > 0xffffffff)) {
      throw new Error(`${track.name}: invalid video timescale`);
    }
    const trackDir = join(directory, track.name);
    await mkdir(trackDir, { recursive: true });
    const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', track.source, '-t', String(duration),
      ...track.encoding, '-f', 'dash', '-dash_segment_type', 'mp4', '-seg_duration', segment,
      ...(track.role === 'video' && videoTimescale ? ['-format_options', `video_track_timescale=${videoTimescale}`] : []),
      '-frag_duration', segment, '-use_template', '1', '-use_timeline', '0',
      '-init_seg_name', 'init.mp4', '-media_seg_name', 'chunk-$Number%03d$.m4s', join(trackDir, 'manifest.mpd')];
    await exec('ffmpeg', args, { timeout: 60000, signal });
    commands.push({ tool: 'ffmpeg', args });
    const chunks = (await readdir(trackDir)).filter((name) => /^chunk-\d+\.m4s$/.test(name)).sort();
    if (chunks.length < 4) throw new Error(`${track.name}: insufficient generated chunks`);
    if (mux.seek === 'wrong-picture' && track.role === 'video') {
      // Substitute pictures two seconds ahead only in history. Preserve the
      // target decode times, timeline, audio and both live observations.
      const { rebaseTfdtCopy } = await tsImport('../../examples/node-publisher/src/cmaf-loop-rebase.ts', import.meta.url);
      const original = await Promise.all(chunks.map(name => readFile(join(trackDir, name))));
      const { timescale } = provenanceTiming(await readFile(join(trackDir, 'init.mp4')), original);
      for (let i = 2; i < 8; i++) {
        await writeFile(join(trackDir, chunks[i]), rebaseTfdtCopy(original[i + 4], -2n * BigInt(timescale)));
      }
    }
    if (options.trackId !== undefined) {
      const rewritten = rewriteTrackIds(await readFile(join(trackDir, 'init.mp4')),
        await Promise.all(chunks.map(name => readFile(join(trackDir, name)))), options.trackId);
      await writeFile(join(trackDir, 'init.mp4'), rewritten.initData);
      await Promise.all(chunks.map((name, i) => writeFile(join(trackDir, name), rewritten.chunks[i])));
    }
    for (const file of ['init.mp4', ...chunks]) {
      hashes[`${track.name}/${file}`] = createHash('sha256').update(await readFile(join(trackDir, file))).digest('hex');
    }
    const initData = await readFile(join(trackDir, 'init.mp4'));
    const chunkBytes = await Promise.all(chunks.map((name) => readFile(join(trackDir, name))));
    const context = parseLocmafTrackContext(initData);
    headers[track.name] = { trackId: context.trackId, timescale: context.timescale, codecFourcc: context.codecFourcc };
    if (track.role === 'video' && context.codecFourcc === 'avc1') {
      headers[track.name].codec = validateFixtureAvc(initData, track.codec);
    }
    if ((track.role === 'video' && videoTimescale !== undefined && context.timescale !== videoTimescale)
      || (options.trackId !== undefined && context.trackId !== options.trackId)) {
      throw new Error(`${track.name}: muxed header read-back differs from requested timing/ID`);
    }
    timing[track.name] = provenanceTiming(initData, chunkBytes);
    if (!timing[track.name]) throw new Error(`${track.name}: missing CMAF timing`);
    tracks.push({ name: track.name, packaging: 'cmaf', role: track.role, codec: track.codec,
      init: 'init.mp4', chunks, ...track.metadata });
    loaded.push({ meta: tracks.at(-1), initData, chunks: chunkBytes });
  }
  const fixture = { namespace: [namespace], renderGroup: 1, chunkDurationMs: Math.round(1000 * gop / fps), tracks };
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(fixture, null, 2)}\n`);
  const ffmpeg = (await exec('ffmpeg', ['-version'], { timeout: 10000, signal })).stdout.split('\n')[0];
  const alignment = inspectAlternatives(loaded);
  const locmaf = audioCodec === 'aac' ? loaded.map((track) => inspectLocmafTrack(track)) : undefined;
  let elementaryLoc;
  if (audioCodec === 'opus') {
    const { prepareLocTrack } = await tsImport('../../examples/node-publisher/src/loc-fixture.ts', import.meta.url);
    elementaryLoc = loaded.map((track) => {
      const prepared = prepareLocTrack(track);
      return { name: prepared.name, timescale: prepared.timescale, spanTicks: String(prepared.spanTicks),
        packets: prepared.groups.reduce((count, group) => count + group.frames.length, 0),
        groups: prepared.groups.length, videoConfigSha256: prepared.videoConfig
          ? createHash('sha256').update(prepared.videoConfig).digest('hex') : null };
    });
  }
  const provenance = { generator: 'player-acceptance', source: 'FFmpeg synthetic testsrc2 and sine signals',
    sourceRights: 'Synthetic test signals; no third-party media', ffmpeg, durationS: duration,
    frozen, alternatives, views, audioCodec, mux, commands, sha256: hashes, headers, timing, alignment,
    ...(locmaf ? { locmaf, locmafProof: 'local encoder/decoder equality, not an independent conformance oracle' } : {}),
    ...(elementaryLoc ? { elementaryLoc, opusTiming: 'single-frame 20ms packets; MP4 final trim not carried into LOC' } : {}),
    expected: { videoMarker: mux.seek ? '10-bit frame number, low bit left, white over black means one' : 'green top-left square covering 7.5% of width', videoFps: fps,
      videos: definitions.filter(track => track.role === 'video')
        .map(track => ({ name: track.name, width: track.metadata.width, height: track.metadata.height, altGroup: track.metadata.altGroup })),
      audio: mux.seek ? '400 + 160 Hz per second' : alternatives ? { 'audio-en': 440, 'audio-es': 880 } : { 'audio-en': 440 } } };
  await writeFile(join(directory, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}
