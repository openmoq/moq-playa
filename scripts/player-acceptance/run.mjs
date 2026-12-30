import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { randomUUID, X509Certificate, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { assessPlayback, assessPlaybackQuality } from './assessment.mjs';
import { assessVideoPresentation } from './presentation.mjs';
import { prepareFixture } from './fixture.mjs';
import { stopProcess as stop } from './shutdown.mjs';
import { checkExampleViews } from './view-ui.mjs';
import { seekCases, checkLiveSeek } from './live-seek.mjs';
import { checkHandover } from './handover.mjs';
import { assessWarmStart } from './warm-start.mjs';
import { checkRenditionSwitch } from './rendition-switch.mjs';
import { checkAudioLanguageSwitch } from './audio-switch.mjs';
import { prepareAudioSwitchVariant } from './audio-switch.fixture.mjs';
import { checkProgramSwitch } from './program-switch.mjs';
import { prepareProgramSwitchVariant } from './program-switch.fixture.mjs';
import { mseProgramSwitchCases, checkMseProgramSwitch } from './mse-program-switch.mjs';
import { checkGroupTail, assessTailDiagnostics } from './group-tail-check.mjs';
import { isTailHarnessFile, isTailSupportFile } from './group-tail-cli.mjs';
import { netShapeOption, shapedUrl, summarizeAbrTrace, observeShapedAbr, assessAudioContinuity } from './net-shape.mjs';
import { classifyCaseResult, classifyRunResult, formatCaseResult } from './case-result.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
const artifacts = resolve(process.env.PLAYER_TEST_ARTIFACTS ?? join(root, 'reports/player-acceptance'), runId);
const namespace = process.env.PLAYER_TAIL_NAMESPACE ?? `acceptance-${randomUUID().slice(0, 8)}`;
const children = new Set();
const logs = [];
const abort = new AbortController();
const caseArg = process.argv.indexOf('--case');
// Opt-in only: a shaped run without `--case` selects the ABR calibration case.
const netShape = await netShapeOption(process.argv, process.env);
const selectedCase = caseArg < 0 ? netShape ? 'abr-net-shape' : null : process.argv[caseArg + 1];
const cmafAudioSwitches = [
  { name: 'cmaf-audio-language-switch-same-set', fixture: 'audioSwitchSameSet', audioSwitchMode: 'same-set', audioHz: 880 },
  { name: 'cmaf-audio-language-switch-reference-map', fixture: 'audioSwitchMapped', audioSwitchMode: 'reference-map', audioHz: 880 },
].filter(scenario => selectedCase === null || scenario.name === selectedCase);
const seekCase = seekCases.find(item => item.name === selectedCase);
const tailCase = ['cmaf-group-tail-ordinary', 'cmaf-group-tail-held'].includes(selectedCase);
const tailExpectedLoss = tailCase && selectedCase.endsWith('-held') && process.env.PLAYER_TAIL_EXPECT_LOSS === '1';
const onInterrupt = () => abort.abort(new Error('Playback test interrupted'));
process.once('SIGINT', onInterrupt);
process.once('SIGTERM', onInterrupt);

function bounded(promise, ms, label, interruptible = true) {
  return new Promise((res, rej) => {
    const settle = (callback, value) => { cleanup(); callback(value); };
    const timer = setTimeout(() => settle(rej, new Error(`${label} did not settle within ${ms}ms`)), ms);
    const cancelled = () => settle(rej, abort.signal.reason);
    if (interruptible) abort.signal.addEventListener('abort', cancelled, { once: true });
    const cleanup = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', cancelled); };
    if (interruptible && abort.signal.aborted) cancelled();
    promise.then((value) => settle(res, value), (error) => settle(rej, error));
  });
}

/**
 * Per-track first emitted decode time, parsed from a publisher's own output.
 * Empty when the publisher reports none (a non-CMAF fixture).
 */
function mediaOrigins(publisher) {
  return [...publisher.text.matchAll(
    /\[publisher\] (\S+): first group (\d+) tfdt (\d+) ticks @(\d+) Hz \(([\d.]+)s\)/g)]
    .map(([, track, group, ticks, timescale, seconds]) => ({
      track, group: Number(group), tfdtTicks: Number(ticks),
      timescale: Number(timescale), seconds: Number(seconds),
    }));
}

function launch(name, command, args, env = {}, cwd = root) {
  const log = createWriteStream(join(artifacts, `${name}.log`));
  logs.push(log);
  const child = spawn(command, args, {
    cwd, env: { ...process.env, ...env }, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { child, text: '', exited: false, exitCode: null, exitSignal: null, failure: null, log };
  children.add(state);
  for (const output of [child.stdout, child.stderr]) output.on('data', (bytes) => {
    log.write(bytes);
    state.text = (state.text + bytes.toString()).slice(-65536);
  });
  state.done = new Promise((res) => {
    child.once('error', (error) => { state.failure = error.message; state.exited = true; res(-1); });
    child.once('close', (code, signal) => {
      state.exitCode = code;
      state.exitSignal = signal;
      state.exited = true;
      res(code);
    });
  });
  return state;
}

async function command(name, executable, args) {
  const state = launch(name, executable, args);
  const code = await bounded(state.done, 120000, name);
  if (code !== 0) throw new Error(`${name}: exit=${code} ${state.failure ?? ''}\n${state.text.slice(-4000)}`);
  return state.text.trim();
}

async function recordSource() {
  const git = (args) => promisify(execFile)('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  const { stdout: listed } = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const files = [];
  for (const path of [...new Set(listed.split('\0').filter(Boolean))].sort()) {
    try {
      files.push({ path, sha256: createHash('sha256').update(await readFile(join(root, path))).digest('hex') });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      files.push({ path, deleted: true });
    }
  }
  const manifest = `${JSON.stringify(files, null, 2)}\n`;
  await writeFile(join(artifacts, 'source-files.json'), manifest);
  const { stdout: patch } = await git(['diff', 'HEAD', '--binary']);
  await writeFile(join(artifacts, 'source.patch'), patch);
  const identity = { manifestSha256: createHash('sha256').update(manifest).digest('hex'), files: files.length };
  if (tailCase) {
    for (const [kind, selected] of [['harness', files.filter(file => isTailHarnessFile(file.path))],
      ['support', files.filter(file => isTailSupportFile(file.path))],
      ['production', files.filter(file => !isTailHarnessFile(file.path) && !isTailSupportFile(file.path))]]) {
      const content = `${JSON.stringify(selected, null, 2)}\n`;
      await writeFile(join(artifacts, `${kind}-files.json`), content);
      identity[`${kind}ManifestSha256`] = createHash('sha256').update(content).digest('hex');
    }
  }
  return identity;
}

async function waitForLine(state, pattern) {
  let timer;
  try {
    return await bounded(new Promise((res, rej) => {
      timer = setInterval(() => {
        const match = pattern.exec(state.text);
        if (match) res(match[1]);
        else if (state.exited) rej(new Error(`Server exited: ${state.failure}\n${state.text}`));
      }, 50);
    }), 20000, 'server startup');
  } finally { clearInterval(timer); }
}

let browser;
const result = { runId, source: {}, platform: { os: process.platform, arch: process.arch, node: process.version },
  transport: { kind: 'WebTransport over local QUIC', draft: 18, namespace },
  media: { catalog: 'MSF/CMSF-01', packaging: ['cmaf', 'loc', 'locmaf'], video: 'H.264', audio: ['AAC', 'Opus'], paths: ['MSE', 'canvas/Web Audio'] },
  audioEvidence: '440/880 Hz post-gain PCM in the browser output graph; physical speakers not measured',
  fixtures: {}, cases: [], passed: false, errors: [] };
await mkdir(artifacts, { recursive: true });
console.log(`Playback evidence: ${artifacts}`);

try {
  result.source.sha = await command('source', 'git', ['rev-parse', 'HEAD']);
  result.source.dirty = (await command('status', 'git', ['status', '--porcelain'])).length > 0;
  Object.assign(result.source, await recordSource());
  if (!process.argv.includes('--skip-build')) {
    await command('build', 'pnpm', ['--filter', '@openmoq/playa...', '--filter', '@moqt/example-node-publisher...', 'build']);
  }
  const certDir = join(artifacts, 'certs');
  await command('certificate', process.execPath, ['examples/node-relay/scripts/gen-cert.mjs', '--out-dir', certDir]);
  const relayCert = join(certDir, 'cert.pem');
  const relayKey = join(certDir, 'key.pem');
  const cert = new X509Certificate(await readFile(relayCert));
  const pin = cert.fingerprint256.replaceAll(':', '').toLowerCase();
  result.transport.serverCertificateSha256 = pin;
  if (seekCase) {
    result.audioEvidence = 'Post-gain PCM swept tone, 400 Hz + 160 Hz per media second';
    result.fixtures.seek = await prepareFixture(join(artifacts, 'seek'), namespace, false, abort.signal, false,
      seekCase.version ? 'opus' : 'aac', false, { seek: seekCase.seek, durationS: seekCase.durationS });
  } else if (tailCase) {
    const fixtureDirectory = process.env.PLAYER_TAIL_FIXTURE ?? join(artifacts, 'moving');
    if (process.env.PLAYER_TAIL_FIXTURE) {
      result.fixtures.moving = JSON.parse(await readFile(join(fixtureDirectory, 'provenance.json'), 'utf8'));
      const manifest = JSON.parse(await readFile(join(fixtureDirectory, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest.namespace, [namespace], 'Campaign namespace differs from fixed fixture');
      for (const [path, digest] of Object.entries(result.fixtures.moving.sha256)) {
        assert.equal(createHash('sha256').update(await readFile(join(fixtureDirectory, path))).digest('hex'), digest, `Fixture bytes changed: ${path}`);
      }
    } else result.fixtures.moving = await prepareFixture(fixtureDirectory, namespace, false, abort.signal);
    const fixtureManifest = JSON.parse(await readFile(join(fixtureDirectory, 'manifest.json'), 'utf8'));
    assert.equal(fixtureManifest.tracks.find(track => track.name === 'video-360').chunks.length, 12, 'Tail case needs exactly 12 video objects per group');
    result.tailFixtureDirectory = fixtureDirectory;
    result.tailScope = 'CMAF receiving-stream and accepted-transform tail retention; native freeze recovery is not qualified by this case.';
  } else {
    for (const frozen of [false, true]) {
      const name = frozen ? 'frozen' : 'moving';
      result.fixtures[name] = await prepareFixture(join(artifacts, name), namespace, frozen, abort.signal);
    }
    result.fixtures.alternatives = await prepareFixture(join(artifacts, 'alternatives'), namespace, false, abort.signal, true);
    if (selectedCase === 'example-programs-cmaf') {
      const input = join(artifacts, 'alternatives'), output = join(artifacts, 'examplePrograms');
      await cp(input, output, { recursive: true });
      const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
      for (const track of manifest.tracks) {
        track.renderGroup = ['video-1080', 'audio-es'].includes(track.name) ? 2 : 1;
        if (track.name === 'video-720') track.altGroup = 4;
      }
      await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
      for (const [file, expected] of Object.entries(result.fixtures.alternatives.sha256)) {
        assert.equal(createHash('sha256').update(await readFile(join(output, file))).digest('hex'), expected,
          `${file}: program menu fixture must not rewrite media`);
      }
      result.fixtures.examplePrograms = { kind: 'metadata-only', source: result.fixtures.alternatives,
        tracks: manifest.tracks.map(({ name, renderGroup, altGroup }) => ({ name, renderGroup, altGroup })) };
    }
    for (const { fixture, audioSwitchMode } of cmafAudioSwitches) {
      result.fixtures[fixture] = await prepareAudioSwitchVariant(join(artifacts, 'alternatives'), join(artifacts, fixture),
        result.fixtures.alternatives, audioSwitchMode === 'same-set');
    }
    result.fixtures.views = await prepareFixture(join(artifacts, 'views'), namespace, false, abort.signal, false, 'aac', true);
    result.fixtures.loc = await prepareFixture(join(artifacts, 'loc'), namespace, false, abort.signal, false, 'opus');
    result.fixtures.locViews = await prepareFixture(join(artifacts, 'locViews'), namespace, false, abort.signal, false, 'opus', true);
    result.fixtures.locFrozen = await prepareFixture(join(artifacts, 'locFrozen'), namespace, true, abort.signal, false, 'opus');
    if (selectedCase === 'loc-audio-language-switch-same-set' || selectedCase === 'abr-net-shape-loc') {
      result.fixtures.locAlternatives = await prepareFixture(join(artifacts, 'locAlternatives'), namespace, false, abort.signal, true, 'opus');
      result.fixtures.locAudioSwitchSameSet = await prepareAudioSwitchVariant(join(artifacts, 'locAlternatives'),
        join(artifacts, 'locAudioSwitchSameSet'), result.fixtures.locAlternatives, true);
    }
    if (selectedCase === 'loc-program-switch-reference-map' || selectedCase === 'loc-view-switch-reference-map'
        || mseProgramSwitchCases.some(item => item.name === selectedCase)) {
      const selected = mseProgramSwitchCases.find(item => item.name === selectedCase);
      const reinit = selected?.reinit ? selected.mode : undefined;
      const mux = reinit ? { tracks: {
        'video-360': { trackId: 1, videoTimescale: 12288, videoLevel: reinit === 'view' ? '4.0' : '3.0',
          expectedCodec: reinit === 'view' ? 'avc1.42c028' : 'avc1.42c01e' },
        'video-720': { trackId: 3, videoTimescale: 60000, videoLevel: '4.0', expectedCodec: 'avc1.42c028' },
        'video-1080': { trackId: 4, videoTimescale: 90000, videoLevel: '4.0', expectedCodec: 'avc1.42c028' },
        ...(reinit === 'program' && { 'audio-es': { trackId: 5 } }),
      } } : {};
      result.fixtures.locProgramAlternatives = await prepareFixture(join(artifacts, 'locProgramAlternatives'), namespace,
        false, abort.signal, true, 'opus', false, mux);
      result.fixtures.locProgramSwitch = await prepareProgramSwitchVariant(join(artifacts, 'locProgramAlternatives'),
        join(artifacts, 'locProgramSwitch'), result.fixtures.locProgramAlternatives, reinit);
    }
    result.fixtures.retimed = await prepareFixture(join(artifacts, 'retimed'), namespace, false, abort.signal, false, 'aac', false,
      { videoTimescale: 60000 });
    assert.notEqual(result.fixtures.moving.timing['video-360'].timescale, result.fixtures.retimed.timing['video-360'].timescale,
      'Replacement video must exercise a different initialization timescale');
    for (const [name, caseName, lowLevel, lowCodec] of [
      ['switching', 'cmaf-manual-rendition-switch', '4.0', 'avc1.42c028'],
      ['retyping', 'cmaf-manual-avc-level-switch', '3.0', 'avc1.42c01e'],
    ]) {
      if (selectedCase !== null && selectedCase !== caseName) continue;
      result.fixtures[name] = await prepareFixture(join(artifacts, name), namespace, false, abort.signal, true, 'aac', false,
        { tracks: { 'video-360': { trackId: 1, videoTimescale: 12288, videoLevel: lowLevel, expectedCodec: lowCodec },
          'video-720': { trackId: 3, videoTimescale: 60000, videoLevel: '4.0', expectedCodec: 'avc1.42c028' },
          'video-1080': { trackId: 4, videoTimescale: 90000, videoLevel: '4.0', expectedCodec: 'avc1.42c028' } } });
      const fixture = result.fixtures[name];
      assert.deepEqual(['video-360', 'video-720', 'video-1080'].map(name => fixture.headers[name]), [
        { trackId: 1, timescale: 12288, codecFourcc: 'avc1', codec: lowCodec },
        { trackId: 3, timescale: 60000, codecFourcc: 'avc1', codec: 'avc1.42c028' },
        { trackId: 4, timescale: 90000, codecFourcc: 'avc1', codec: 'avc1.42c028' },
      ]);
      assert.equal(new Set(['video-360', 'video-720', 'video-1080'].map(name => fixture.sha256[`${name}/init.mp4`])).size, 3,
        'Renditions must have distinct actual initialization bytes');
      assert.deepEqual(fixture.expected.videos.map(track => track.altGroup), [1, 1, 1]);
    }
  }
  browser = await chromium.launch({ channel: process.env.PLAYER_TEST_BROWSER ?? 'chrome',
    ...(tailCase ? { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false } : {}) });
  result.platform.browser = browser.version();
  const vite = launch('vite', process.execPath, ['_tests/player-acceptance/serve.mjs'], {}, join(root, 'examples'));
  const webUrl = await waitForLine(vite, /Acceptance page: (http:\/\/127\.0\.0\.1:\d+\/)/);
  const explicitAudioSwitches = [
    { name: 'cmaf-audio-language-switch', fixture: 'alternatives', audioSwitchMode: 'unmapped-refusal', audioHz: 440 },
    { name: 'cmaf-audio-language-switch-live-resync', fixture: 'alternatives', audioSwitchMode: 'live-resync', audioHz: 880 },
    { name: 'loc-audio-language-switch-same-set', fixture: 'locAudioSwitchSameSet', audioSwitchMode: 'same-set', audioHz: 880,
      version: 4, mode: 'media' },
  ].filter(scenario => scenario.name === selectedCase);
  const scenarios = [
    ...(seekCase ? [{ ...seekCase, fixture: 'seek' }] : []),
    ...['ordinary', 'held'].map(mode => ({ name: `cmaf-group-tail-${mode}`, fixture: 'moving', tailMode: mode,
      silent: false, expectedFailure: mode === 'held' && tailExpectedLoss ? 'tail-loss-control' : null }))
      .filter(scenario => scenario.name === selectedCase),
    { name: 'cmaf-wait-for-play', fixture: 'moving', waitForPlay: true, silent: false, expectedFailure: null },
    { name: 'moving-video-and-audio', fixture: 'moving', silent: false, expectedFailure: null },
    // ABR over the shaped link, starting wherever ABR chooses on the three-rung ladder.
    // The LOC arm carries wall-clock capture timestamps, so delivery lag is observable.
    ...(netShape ? [{ name: 'abr-net-shape', fixture: 'alternatives', abrTrace: true, lang: 'en',
      silent: false, expectedFailure: null },
    { name: 'abr-net-shape-loc', fixture: 'locAlternatives', abrTrace: true, lang: 'en', version: 4, mode: 'wall-clock',
      silent: false, expectedFailure: null,
      expected: { videoWidth: 1920, videoHeight: 1080, audioHz: 440, videoFps: 24, outputKind: 'canvas' } }]
      : []).filter(scenario => scenario.name === selectedCase),
    ...[...cmafAudioSwitches, ...explicitAudioSwitches].map(scenario => ({ ...scenario,
      audioSwitch: true, alternatives: true, level: 2, lang: 'en', silent: false, expectedFailure: null,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: scenario.audioHz, videoFps: 24,
        outputKind: scenario.version ? 'canvas' : 'video' },
    })),
    ...mseProgramSwitchCases.filter(item => item.name === selectedCase).map(({ name, mode, outcome, reinit }) => ({
      name, mseProgramSwitch: mode, mseOutcome: outcome, fixture: 'locProgramSwitch', silent: false, expectedFailure: null,
      expected: { videoWidth: reinit && outcome === 'adopt' ? mode === 'view' ? 1280 : 1920 : 640,
        videoHeight: reinit && outcome === 'adopt' ? mode === 'view' ? 720 : 1080 : 360, audioHz: outcome === 'adopt' && mode === 'program' ? 880 : 440,
        videoFps: 24, outputKind: 'video' },
    })),
    // These cases run only when explicitly selected.
    ...[
      { name: 'loc-program-switch-reference-map', programSwitch: 'program', audioHz: 880 },
      { name: 'loc-view-switch-reference-map', programSwitch: 'view', audioHz: 440 },
    ].filter(scenario => scenario.name === selectedCase).map(scenario => ({ ...scenario, fixture: 'locProgramSwitch',
      version: 4, mode: 'media', silent: false, expectedFailure: null,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: scenario.audioHz, videoFps: 24, outputKind: 'canvas' },
    })),
    ...[
      { name: 'warm-start-cmaf', fixture: 'moving' },
      { name: 'warm-start-loc', fixture: 'loc', version: 4, mode: 'media',
        expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: 'canvas' } },
      ...['mse', 'frame'].map(locmaf => ({ name: `warm-start-locmaf-${locmaf}`, fixture: 'moving', locmaf,
        expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: locmaf === 'frame' ? 'canvas' : 'video' } })),
    ].map(scenario => ({ ...scenario, warm: true, silent: false, expectedFailure: null })),
    { name: 'warm-start-disabled', fixture: 'moving', warm: false, silent: false, expectedFailure: null },
    { name: 'cmaf-manual-rendition-switch', fixture: 'switching', startLoop: 3, manualSwitch: true,
      silent: false, expectedFailure: null },
    { name: 'cmaf-manual-avc-level-switch', fixture: 'retyping', startLoop: 3, manualSwitch: true, nativeRetypes: true,
      silent: false, expectedFailure: null },
    { name: 'frozen-picture-control', fixture: 'frozen', silent: false, expectedFailure: 'picture-frozen' },
    { name: 'missing-audio-control', fixture: 'moving', silent: true, expectedFailure: 'audio-missing' },
    { name: 'cmaf-handover', fixture: 'moving', handover: 'accept', silent: false, expectedFailure: null },
    { name: 'cmaf-handover-reconfigured', fixture: 'moving', replacementFixture: 'retimed', handover: 'accept', silent: false, expectedFailure: null },
    { name: 'cmaf-handover-nonzero-epoch', fixture: 'moving', replacementFixture: 'retimed', startLoop: 3,
      handover: 'accept', silent: false, expectedFailure: null },
    { name: 'cmaf-handover-refused', fixture: 'moving', handover: 'reject', silent: false, expectedFailure: null },
    { name: 'cmaf-handover-catalog-timeout', fixture: 'moving', handover: 'catalog-timeout', silent: false, expectedFailure: null },
    { name: 'loc-handover', fixture: 'loc', handover: 'accept', version: 4, mode: 'media', silent: false, expectedFailure: null,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: 'canvas' } },
    { name: 'default-video-view', fixture: 'views', view: 1, silent: false, expectedFailure: null,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24 } },
    { name: 'portrait-video-view', fixture: 'views', view: 0, altGroup: 0, silent: false, expectedFailure: null,
      expected: { videoWidth: 360, videoHeight: 640, audioHz: 440, videoFps: 24 } },
    { name: 'portrait-loc-video-view', fixture: 'locViews', view: 0, altGroup: 0, version: 4, mode: 'media', silent: false, expectedFailure: null,
      expected: { videoWidth: 360, videoHeight: 640, audioHz: 440, videoFps: 24, outputKind: 'canvas' } },
    { name: 'example-views-cmaf', fixture: 'views', exampleViews: true, silent: false, expectedFailure: null },
    { name: 'example-views-loc', fixture: 'locViews', exampleViews: true, version: 4, mode: 'media', silent: false, expectedFailure: null },
    ...[ { name: 'example-programs-cmaf', fixture: 'examplePrograms', exampleViews: true, examplePrograms: true,
      silent: false, expectedFailure: null } ].filter(scenario => scenario.name === selectedCase),
    ...['video', 'audio'].map(cmafRole => ({
      name: `mixed-cmaf-${cmafRole}`, fixture: 'moving', mixed: cmafRole, silent: false, expectedFailure: null,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: cmafRole === 'video' ? 'video' : 'canvas' },
    })),
    ...[360, 720, 1080].flatMap((height, index) => ['en', 'es'].map((lang) => ({
      name: `${height}p-${lang}-selection`, fixture: 'alternatives', silent: false, expectedFailure: null,
      level: 2 - index, lang, alternatives: true,
      expected: { videoWidth: height * 16 / 9, videoHeight: height, audioHz: lang === 'en' ? 440 : 880, videoFps: 24 },
    }))),
    ...[{ version: 1, mode: 'wall-clock' }, { version: 4, mode: 'wall-clock' }, { version: 4, mode: 'media' }].map(({ version, mode }) => ({
      name: `loc-${version}-${mode}`, fixture: 'loc', silent: false, expectedFailure: null, version, mode,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: 'canvas' },
    })),
    { name: 'loc-frozen-picture-control', fixture: 'locFrozen', silent: false, expectedFailure: 'picture-frozen', version: 4, mode: 'media',
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: 'canvas' } },
    { name: 'loc-missing-audio-control', fixture: 'loc', silent: true, expectedFailure: 'audio-missing', version: 4, mode: 'media',
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: 'canvas' } },
    ...['mse', 'frame'].flatMap((decoding) => [
      { name: `locmaf-${decoding}`, fixture: 'moving', silent: false, expectedFailure: null },
      { name: `locmaf-${decoding}-frozen-picture-control`, fixture: 'frozen', silent: false, expectedFailure: 'picture-frozen' },
      { name: `locmaf-${decoding}-missing-audio-control`, fixture: 'moving', silent: true, expectedFailure: 'audio-missing' },
    ].map((scenario) => ({ ...scenario, locmaf: decoding,
      expected: { videoWidth: 640, videoHeight: 360, audioHz: 440, videoFps: 24, outputKind: decoding === 'frame' ? 'canvas' : 'video' },
    }))),
  ];
  if (caseArg >= 0 && !scenarios.some((s) => s.name === selectedCase)) throw new Error(`Unknown playback case: ${selectedCase}`);
  result.selectedCase = selectedCase;
  if (netShape) result.netShape = { preset: netShape.preset, params: netShape.params, seed: netShape.seed,
    durationMs: netShape.durationMs, relayLimits: { objects: 4096, bytes: 32 * 1024 * 1024 } };
  for (const scenario of scenarios.filter((s) => selectedCase === null || s.name === selectedCase)) {
    if (netShape && (scenario.handover || scenario.warm !== undefined)) {
      throw new Error('Net shaping does not cover special warm/handover relay launchers');
    }
    const relay = launch(`${scenario.name}-relay`, 'pnpm', scenario.handover
      ? ['--filter', '@moqt/example-node-relay', 'exec', 'tsx', '../../scripts/player-acceptance/handover-relays.ts',
          ...(scenario.handover === 'reject' ? ['--reject-audio'] : []),
          ...(scenario.handover === 'catalog-timeout' ? ['--hold-catalog'] : [])]
      : scenario.warm !== undefined
        ? ['--filter', '@moqt/example-node-relay', 'exec', 'tsx', '../../scripts/player-acceptance/warm-start-relay.ts']
        : ['--filter', '@moqt/example-node-relay', 'relay-server'],
      { HOST: '127.0.0.1', PORT: '0', DEMO_NAMESPACE: namespace, RELAY_CERT: relayCert, RELAY_KEY: relayKey,
        ...(scenario.seek ? { DEMO_TRACK: 'audio-timeline', RELAY_HISTORY_GROUPS: scenario.historyGroups ?? '1600',
          RELAY_HISTORY_OBJECTS: scenario.historyObjects ?? '2048', RELAY_HISTORY_BYTES: '16777216' } : {}),
        ...(scenario.view !== undefined || scenario.exampleViews ? { DEMO_TRACK: 'video-portrait' } : {}),
        // A shaped link queues seconds of media at the relay by design. The
        // default backlog (256 objects) sheds the session within ~5 s of audio,
        // before ABR has had the chance it is being tested on.
        ...(netShape ? { RELAY_HISTORY_GROUPS: '4', RELAY_MAX_PENDING_OBJECTS: '4096', RELAY_MAX_PENDING_BYTES: String(32 * 1024 * 1024) } : {}) });
    const handover = scenario.handover ? JSON.parse(await waitForLine(relay, /handover-ready: (.+)/)) : null;
    const warmPeer = scenario.warm !== undefined ? JSON.parse(await waitForLine(relay, /warm-start-ready: (.+)/)) : null;
    const relayUrl = warmPeer?.source ?? handover?.source ?? await waitForLine(relay, /listening on (https:\/\/127\.0\.0\.1:\d+\/moq)/);
    // The shaper is a separate process so its timers do not share this
    // runner's event loop. Publishers keep dialing the relay directly.
    if (netShape && handover) throw new Error('Net shaping does not cover the handover target relay');
    const shaperStats = netShape ? join(artifacts, `${scenario.name}-net-shaper.json`) : null;
    const shaper = netShape ? launch(`${scenario.name}-net-shaper`, process.execPath, ['scripts/net-shaper/cli.mjs',
      '--preset', netShape.preset, '--seed', String(netShape.seed), '--stats-out', shaperStats,
      '--upstream', `127.0.0.1:${new URL(relayUrl).port}`]) : null;
    const browserUrl = shaper ? shapedUrl(relayUrl, Number(await waitForLine(shaper, /net-shaper listening on 127\.0\.0\.1:(\d+)/)))
      : relayUrl;
    // `startLoop` applies to BOTH publishers: a later media origin is a
    // property of the presentation, not of one relay. Offsetting only the
    // source would also put the replacement's live point 18 s behind, which
    // is a second condition and would stop the case isolating anything.
    const startLoopArgs = scenario.startLoop ? ['--start-loop', String(scenario.startLoop)] : [];
    const startPublisher = (name, relayUrl, fixture = scenario.fixture) => scenario.mixed ? launch(name, process.execPath, [
      'scripts/player-acceptance/mixed-publisher.mjs', relayUrl, join(artifacts, 'moving'), join(artifacts, 'loc'), scenario.mixed,
    ], { RELAY_CERT: relayCert }) : launch(name, 'pnpm', scenario.seek ? [
      '--filter', '@moqt/example-node-publisher', 'exec', 'tsx', '../../scripts/player-acceptance/seek-publisher.ts',
      relayUrl, join(artifacts, fixture),
    ] : scenario.version ? [
      '--filter', '@moqt/example-node-publisher', 'exec', 'tsx', 'src/publish-loc.ts',
      relayUrl, tailCase ? result.tailFixtureDirectory : join(artifacts, fixture), String(scenario.version), scenario.mode,
    ] : [
      '--filter', '@moqt/example-node-publisher', 'publish-fixture', '--loop', '--pace-media', '--catalog-format', 'cmsf-01',
      ...(scenario.locmaf ? ['--packaging', 'locmaf'] : []), ...startLoopArgs,
      relayUrl, tailCase ? result.tailFixtureDirectory : join(artifacts, fixture),
    ], { RELAY_CERT: relayCert });
    const publisher = startPublisher(`${scenario.name}-publisher`, relayUrl);
    const replacementPublisher = handover
      ? startPublisher(`${scenario.name}-replacement-publisher`, handover.target, scenario.replacementFixture ?? scenario.fixture) : null;
    if (scenario.seek) scenario.publisherEpochMs = Number(await waitForLine(publisher, /seek: 2 tracks established; epoch_ms=(\d+)/));
    else await waitForLine(publisher, /loop mode: (\d+ tracks established)/);
    if (replacementPublisher) await waitForLine(replacementPublisher, scenario.seek ? /seek: (2 tracks established)/ : /loop mode: (\d+ tracks established)/);
    if (warmPeer) {
      // Observe publication before dialing; never spend the player's warm
      // deadline waiting for this test's setup to manufacture a longer prefix.
      const deadline = performance.now() + 5000;
      for (;;) {
        const response = await bounded(fetch(warmPeer.control), 3000, 'warm publisher status');
        assert.ok(response.ok, 'Warm publisher status response');
        const status = await bounded(response.json(), 3000, 'warm publisher status body');
        if (performance.now() >= deadline) throw new Error('Warm publisher readiness deadline');
        if (status.videoPublished) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    if (!scenario.seek && (scenario.version || scenario.mixed === 'audio') && scenario.expected) {
      const epochUs = await waitForLine(publisher, /epoch_us=(\d+)/);
      scenario.expected.timestampDomain = scenario.mode ?? 'media';
      scenario.expected.publisherEpochMs = Number(epochUs) / 1000;
    }
    if (scenario.locmaf === 'frame') {
      scenario.expected.timestampDomain = 'media';
      scenario.expected.publisherEpochMs = Number(await waitForLine(publisher, /media epoch_ms=(\d+)/));
    }
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleLines = [];
    const httpErrors = [];
    let httpErrorCount = 0;
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => consoleLines.push({ type: message.type(), text: message.text(), location: message.location() }));
    page.on('response', (response) => {
      if (response.status() < 400) return;
      httpErrorCount++;
      if (httpErrors.length < 32) httpErrors.push({ url: response.url(), status: response.status() });
    });
    const caseResult = { name: scenario.name, expectedFailure: scenario.expectedFailure, relayUrl, passed: false,
      ...(shaper ? { netShape: { preset: netShape.preset, browserUrl } } : {}) };
    // The decode time each publisher actually emits FIRST, read back from the
    // bytes it is about to send. A relay's group-replay log identifies the
    // iteration; this is the media timing that goes with it, which is what a
    // nonzero-origin case has to establish.
    if (scenario.startLoop !== undefined) {
      caseResult.startLoop = scenario.startLoop;
      caseResult.mediaOrigin = {
        source: mediaOrigins(publisher),
        ...(replacementPublisher ? { replacement: mediaOrigins(replacementPublisher) } : {}),
      };
    }
    caseResult.media = scenario.version ? { packaging: 'loc', version: scenario.version, timestamps: scenario.mode,
      video: 'H.264', audio: 'Opus', output: 'canvas/Web Audio', properties: 'd18-delta-vi64' }
      : { packaging: scenario.locmaf ? 'locmaf' : 'cmaf', video: 'H.264', audio: 'AAC',
          output: scenario.locmaf === 'frame' ? 'canvas/Web Audio' : 'MSE',
          ...(scenario.locmaf ? { locmafVersion: result.fixtures[scenario.fixture].locmaf[0].version, decoding: scenario.locmaf } : {}) };
    result.cases.push(caseResult);
    try {
      if (scenario.manualSwitch) {
        const origins = caseResult.mediaOrigin.source;
        for (const track of ['video-360', 'video-720', 'video-1080', 'audio-en']) {
          const origin = origins.find(origin => origin.track === track);
          assert.ok(origin?.seconds >= 18 && origin.group === 3, `${track}: missing nonzero emitted media origin`);
          assert.equal(origin.timescale, result.fixtures[scenario.fixture].headers[track].timescale, `${track}: published timescale changed`);
        }
      }
      const query = new URLSearchParams({ url: browserUrl, ns: namespace, hash: pin });
      if (scenario.abrTrace) { query.set('abr', '1'); query.set('lang', scenario.lang); }
      if (scenario.seek) query.set('seek', '1');
      if (scenario.waitForPlay) query.set('waitForPlay', '1');
      if (scenario.tailMode) query.set('groupTail', scenario.tailMode);
      if (scenario.warm !== undefined) query.set('warm', scenario.warm ? '1' : '0');
      if (scenario.manualSwitch) {
        query.set('nativeMse', '1');
        if (process.argv.includes('--debug')) query.set('debug', 'mse');
      }
      if (scenario.handover) query.set('debug', 'handover');
      if (scenario.version) { query.set('output', 'canvas'); query.set('debug', 'render'); }
      if (scenario.mixed) {
        query.set('audio', scenario.mixed === 'video' ? 'webcodecs' : 'mse');
        query.set('gestureAudio', '1');
        if (scenario.mixed === 'audio') query.set('output', 'canvas');
        caseResult.media = { video: scenario.mixed === 'video' ? 'CMAF/H.264' : 'LOC-04/H.264',
          audio: scenario.mixed === 'video' ? 'LOC-04/Opus' : 'CMAF/AAC', audioActivation: 'gesture' };
      }
      if (scenario.locmaf) {
        query.set('locmaf', scenario.locmaf);
        if (scenario.locmaf === 'frame') query.set('output', 'canvas');
      }
      if (scenario.expected) {
        caseResult.expected = scenario.expected;
      }
      if (scenario.alternatives) { query.set('level', String(scenario.level)); query.set('lang', scenario.lang); }
      if (scenario.audioSwitch) query.set('runtimeAudio', '1');
      if (scenario.programSwitch) query.set('runtimeMedia', '1');
      if (scenario.mseProgramSwitch) {
        query.set('runtimeMedia', '1'); query.set('nativeMse', '1'); query.set('mseProgram', '1');
        caseResult.media = { packaging: 'cmaf', video: 'H.264', audio: 'Opus', output: 'MSE' };
      }
      if (scenario.altGroup !== undefined) query.set('altGroup', String(scenario.altGroup));
      if (scenario.exampleViews) {
        caseResult.observed = await checkExampleViews(page, webUrl, query, artifacts, scenario.name, Boolean(scenario.version), Boolean(scenario.examplePrograms));
        caseResult.assessment = { passed: true, failures: [] };
      } else {
        await page.goto(`${webUrl}_tests/player-acceptance/?${query}`, { waitUntil: 'domcontentloaded' });
        await page.locator('#start').click();
        if (scenario.waitForPlay) {
          // Wait through back-buffer eviction with the audio analyser running.
          const waiting = await page.waitForFunction(started => {
            const state = window.playerAcceptance;
            if (state.startupError) throw new Error(state.startupError);
            const video = document.querySelector('video');
            if (!video.paused || video.muted || state.audioRms !== 0) {
              throw new Error(`Before play: paused=${video.paused} muted=${video.muted} RMS=${state.audioRms}`);
            }
            const ranges = video.buffered;
            if (performance.now() - started < 15000 || !ranges.length || ranges.end(ranges.length - 1) < 18) return false;
            return { start: ranges.start(0), end: ranges.end(ranges.length - 1), audioRms: state.audioRms };
          }, await page.evaluate(() => performance.now()), { timeout: 30000 });
          caseResult.waiting = await waiting.jsonValue();
          await waiting.dispose();
          assert.ok(caseResult.waiting.start > 0, 'Expected old live media to be evicted');
          await page.getByRole('button', { name: 'Play', exact: true }).click();
        }
        if (scenario.warm) {
          let accepted;
          const deadline = performance.now() + 5000;
          while (!accepted) {
            const response = await bounded(fetch(warmPeer.control), 1000, 'warm video acceptance');
            const status = await bounded(response.json(), 1000, 'warm video acceptance body');
            if (performance.now() >= deadline) throw new Error('Warm video acceptance deadline');
            accepted = status.events.find(event => event.type === 'accepted' && event.name === 'video-360');
            if (!accepted) await new Promise(resolve => setTimeout(resolve, 10));
          }
          const handle = await page.waitForFunction(alias => window.playerAcceptance.warmReceipts.find(
            receipt => receipt.source === 'live' && receipt.alias === alias), accepted.alias, { polling: 10, timeout: 1000 });
          const witness = await handle.jsonValue(); await handle.dispose();
          caseResult.warmReleaseWitness = witness;
          const release = new URL('/release-prefix', warmPeer.control);
          for (const [key, value] of Object.entries({ alias: witness.alias, group: witness.group, object: witness.object, receiptSeq: witness.seq })) {
            release.searchParams.set(key, String(value));
          }
          const response = await bounded(fetch(release, { method: 'POST' }), 1000, 'warm prefix release');
          assert.ok(response.ok, 'Peer refused the browser receipt witness');
          const acknowledged = await bounded(response.json(), 1000, 'warm prefix release body');
          assert.equal(acknowledged.receiverAcknowledged, true);
        }
        const startupStart = performance.now();
        await page.waitForFunction(() => {
          const state = window.playerAcceptance;
          if (state?.startupError) throw new Error(state.startupError);
          return state?.presentedFrames >= 8 && state.currentTime > 0.1 && state.audioRms > 0.015;
        }, null, { timeout: 20000 });
        caseResult.outputReadyAfterMs = performance.now() - startupStart;
        if (scenario.waitForPlay) {
          caseResult.behindLiveSec = await page.locator('video').evaluate(video =>
            video.buffered.end(video.buffered.length - 1) - video.currentTime);
          assert.ok(caseResult.behindLiveSec >= 0 && caseResult.behindLiveSec < 4, 'Expected playback near live');
        }
        if (scenario.warm && scenario.locmaf) {
          const liveGroupsStart = performance.now();
          await page.waitForFunction(() => window.playerAcceptance.snapshot().locmafFailures.length === 0,
            null, { polling: 100, timeout: 20000 });
          caseResult.locmafLiveGroupsReadyAfterMs = performance.now() - liveGroupsStart;
          assert.ok(caseResult.locmafLiveGroupsReadyAfterMs < 20000, 'LOCMAF live-group readiness deadline');
        }
        let observed;
        if (scenario.seek) {
          caseResult.seek = { publisherEpochMs: scenario.publisherEpochMs };
          const remaining = (result.fixtures.seek.durationS - 6) * 1000 - (Date.now() - scenario.publisherEpochMs);
          observed = await bounded(checkLiveSeek(page, caseResult.seek, scenario.seek, result.fixtures.seek,
            scenario.afterSeek, handover?.control), remaining, 'live seek');
          const { failures, samples, startMs, targetMs } = caseResult.seek.history;
          if (scenario.expectedFailure) {
            assert.ok(samples.every(s => Math.abs(s.frameCode * 1000 / 24 - targetMs - (s.wallMs - startMs) - 2000) <= 300),
              'Control must display the substituted pictures two seconds ahead');
          }
          caseResult.assessment = { passed: failures.length === 0, failures };
        } else if (scenario.tailMode) {
          caseResult.groupTail = {};
          observed = await bounded(checkGroupTail(page, caseResult.groupTail, scenario.tailMode), 40000, 'tail observation');
          caseResult.assessment = tailExpectedLoss && caseResult.groupTail.retention.causalLoss
            ? { passed: false, failures: ['tail-loss-control'] } : caseResult.groupTail.retention;
        } else if (scenario.manualSwitch) {
          caseResult.renditionSwitch = {};
          observed = await checkRenditionSwitch(page, caseResult.renditionSwitch, bounded, Boolean(scenario.nativeRetypes));
        } else if (scenario.mseProgramSwitch) {
          caseResult.mseProgramSwitch = {};
          caseResult.programFixture = result.fixtures[scenario.fixture].programSelectionVariant;
          observed = await checkMseProgramSwitch(page, caseResult.mseProgramSwitch, bounded, {
            mode: scenario.mseProgramSwitch, outcome: scenario.mseOutcome, namespace, relayUrl,
            expected: scenario.expected, variant: caseResult.programFixture });
        } else if (scenario.programSwitch) {
          caseResult.programSwitch = {};
          caseResult.programFixture = result.fixtures[scenario.fixture].programSelectionVariant;
          observed = await checkProgramSwitch(page, caseResult.programSwitch, bounded, { mode: scenario.programSwitch,
            namespace, expected: scenario.expected, variant: caseResult.programFixture });
        } else if (scenario.audioSwitch) {
          caseResult.audioSwitch = {};
          const variant = result.fixtures[scenario.fixture].audioSelectionVariant;
          caseResult.audioFixture = variant ?? { originalDistinctSets: true };
          observed = await checkAudioLanguageSwitch(page, caseResult.audioSwitch, bounded, {
            mode: scenario.audioSwitchMode,
            expected: scenario.expected,
            ...(scenario.audioSwitchMode === 'reference-map' ? variant.referenceMap : {}),
          });
        } else if (scenario.abrTrace) {
          caseResult.abr = {};
          observed = await observeShapedAbr(page, caseResult.abr, netShape.durationMs);
          // Preserve the real adaptation measurement; completion is not a playback PASS.
          caseResult.assessment = assessPlayback(observed.samples, {
            ...scenario.expected, videoWidth: 1920, videoHeight: 1080, audioHz: 440, videoFps: 24,
            videoSizes: [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }, { width: 640, height: 360 }] });
          caseResult.audioContinuity = assessAudioContinuity(observed.samples, observed.audioObservation);
          assert.ok(caseResult.audioContinuity.passed,
            `Audio observation failed: ${caseResult.audioContinuity.failures.join(', ')}`);
        } else if (handover) {
          caseResult.handover = {};
          await checkHandover(page, handover.control, scenario.expected, scenario.handover, caseResult.handover,
            { timelineContinuity: scenario.startLoop !== undefined });
          observed = caseResult.handover.after;
        } else {
          await page.evaluate((silent) => window.playerAcceptance.begin(silent), scenario.silent);
          await page.waitForTimeout(7250);
          observed = await page.evaluate(() => window.playerAcceptance.finish());
        }
        caseResult.observed = observed;
        if (warmPeer) {
          const response = await bounded(fetch(warmPeer.control), 3000, 'warm peer status');
          assert.ok(response.ok, 'Warm peer status response');
          caseResult.warmPeer = await bounded(response.json(), 3000, 'warm peer status body');
          caseResult.warmStart = assessWarmStart(observed.warmStart, caseResult.warmPeer, scenario.warm);
          assert.deepEqual(caseResult.warmStart.failures, [], 'Warm prefix processing and overtaking receipt evidence');
        }
        caseResult.playbackQuality = assessPlaybackQuality(observed.playbackQuality, scenario.expected?.outputKind !== 'canvas');
        assert.deepEqual(caseResult.playbackQuality.failures, [], 'Public playback quality must match its owned native video source');
        caseResult.assessment ??= scenario.manualSwitch ? caseResult.renditionSwitch.continuity
          : scenario.mseProgramSwitch ? caseResult.mseProgramSwitch.assessment
          : scenario.programSwitch ? caseResult.programSwitch.assessment
            : scenario.audioSwitch ? caseResult.audioSwitch.assessment : assessPlayback(observed.samples, scenario.expected);
        // Frame output is replaced during seek. Compare draws only while
        // the corresponding renderer owns the picture.
        const windows = ['baseline', 'history'];
        if (scenario.afterSeek !== 'expire-history') windows.push('live');
        if (scenario.afterSeek) windows.push('recovery');
        const presented = scenario.seek ? windows.flatMap(key => caseResult.seek[key].samples) : observed.samples;
        caseResult.presentationFailures = assessVideoPresentation(presented);
        assert.deepEqual(caseResult.presentationFailures, [], 'Public video draw observation');
        if (scenario.seek) {
          assert.equal(observed.decodedSource, null, 'Seek needs the built-in output factory');
        } else if (scenario.expected?.outputKind === 'canvas') {
          assert.ok(observed.decodedSource?.matched > 0, 'No decoded source timestamp evidence');
          assert.deepEqual(observed.decodedSource.failures, [], 'Decoded source timestamp correlation');
        } else assert.equal(observed.decodedSource, null, 'MSE must not claim WebCodecs output evidence');
        if (scenario.locmaf) assert.deepEqual(observed.locmafFailures, [], 'Browser did not receive the required LOCMAF catalog/full/delta/group mapping');
        if (scenario.view !== undefined) {
          assert.deepEqual(observed.videoGroups.map(g => g.altGroup), [1, 0]);
          assert.deepEqual(observed.levels.map(level => level.trackName), [scenario.view === 0 ? 'video-portrait' : 'video-360']);
          const otherView = { ...scenario.expected,
            videoWidth: scenario.view === 0 ? 640 : 360, videoHeight: scenario.view === 0 ? 360 : 640 };
          caseResult.identityControls = { otherView: assessPlayback(observed.samples, otherView) };
          assert.deepEqual(caseResult.identityControls.otherView.failures, ['video-identity']);
        }
        if (scenario.alternatives) {
          assert.deepEqual(observed.levels.map((level) => level.trackName), ['video-1080', 'video-720', 'video-360']);
          assert.deepEqual(observed.audioTracks.map((track) => track.language), ['en', 'es']);
          const identitySamples = scenario.audioSwitch
            ? observed.samples.filter(sample => sample.wallMs >= caseResult.audioSwitch.targetWindow.fromMs
              && sample.wallMs <= caseResult.audioSwitch.targetWindow.untilMs) : observed.samples;
          const wrongVideo = { ...scenario.expected, videoHeight: scenario.expected.videoHeight === 360 ? 720 : 360,
            videoWidth: scenario.expected.videoHeight === 360 ? 1280 : 640 };
          const wrongAudio = { ...scenario.expected, audioHz: scenario.expected.audioHz === 440 ? 880 : 440 };
          caseResult.identityControls = {
            wrongVideo: assessPlayback(identitySamples, wrongVideo),
            wrongAudio: assessPlayback(identitySamples, wrongAudio),
          };
          assert.deepEqual(caseResult.identityControls.wrongVideo.failures, ['video-identity']);
          assert.deepEqual(caseResult.identityControls.wrongAudio.failures, ['audio-identity']);
        }
        if (scenario.mixed) {
          const rms = async () => {
            await page.waitForTimeout(250);
            const values = [];
            for (let i = 0; i < 8; i++) {
              values.push(await page.evaluate(() => window.playerAcceptance.audioRms));
              await page.waitForTimeout(100);
            }
            return values.reduce((sum, value) => sum + value, 0) / values.length;
          };
          const full = await rms();
          await page.evaluate(() => window.playerAcceptance.setVolume(0.25));
          const quarter = await rms();
          await page.evaluate(() => window.playerAcceptance.setMuted(true));
          const duringMute = () => page.evaluate(() => {
            const video = document.querySelector('#video');
            return { frames: window.playerAcceptance.presentedFrames, audioTime: video.currentTime, audioPaused: video.paused };
          });
          const beforeMute = await duringMute();
          const muted = await rms();
          const afterMute = await duringMute();
          await page.evaluate(() => window.playerAcceptance.setMuted(false));
          const unmuted = await rms();
          caseResult.volume = { full, quarter, muted, unmuted,
            framesDuringMute: afterMute.frames - beforeMute.frames, beforeMute, afterMute };
          assert.ok(full > 0.015 && quarter / full > 0.15 && quarter / full < 0.35, 'Player volume must attenuate the actual audio output');
          assert.ok(muted < 0.001 && unmuted > 0.005, 'Mute/unmute must affect the actual audio output');
          assert.ok(unmuted / quarter > 0.8 && unmuted / quarter < 1.2, 'Unmute must preserve the selected volume');
          assert.ok(afterMute.frames - beforeMute.frames >= 16, 'Video must keep advancing while muted');
          if (scenario.mixed === 'audio') {
            assert.ok(!beforeMute.audioPaused && !afterMute.audioPaused
              && afterMute.audioTime - beforeMute.audioTime > 0.75, 'MSE audio must keep advancing while muted');
          }
          const locRole = scenario.mixed === 'video' ? 'audio' : 'video';
          // MSE buffered ahead minus LOC received ahead: a proxy for the A/V offset, not a lip-sync measurement.
          const halvesGapMs = async () => {
            const gaps = [];
            for (let i = 0; i < 8; i++) {
              const { mseAheadMs, locAheadMs } = await page.evaluate(role => window.playerAcceptance.mixedAhead(role), locRole);
              if (mseAheadMs !== null && locAheadMs !== null) gaps.push(mseAheadMs - locAheadMs);
              await page.waitForTimeout(250);
            }
            return gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? null;
          };
          const { chunkDurationMs } = JSON.parse(await readFile(join(artifacts, scenario.fixture, 'manifest.json'), 'utf8'));
          const startupGapMs = await halvesGapMs();
          const pause = await page.evaluate(() => window.playerAcceptance.pausePlayback());
          assert.equal(pause.state, 'paused', 'Public pause must enter paused state');
          await page.waitForTimeout(10000);
          const resume = await page.evaluate(async () => {
            const video = document.querySelector('#video'), events = [];
            const record = event => events.push({ type: event.type, timeMs: performance.now() });
            for (const type of ['waiting', 'playing']) video.addEventListener(type, record);
            const point = window.playerAcceptance.resumePlayback();
            await new Promise(resolve => setTimeout(resolve, 5000));
            if (events.at(-1)?.type === 'waiting') await new Promise(resolve => {
              video.addEventListener('playing', resolve, { once: true }); setTimeout(resolve, 15000);
            });
            for (const type of ['waiting', 'playing']) video.removeEventListener(type, record);
            return { point, events, untilMs: performance.now() };
          });
          let waitingMs = 0, waitingFrom = null;
          for (const event of resume.events) {
            if (event.type === 'waiting') waitingFrom ??= event.timeMs;
            else if (waitingFrom !== null) { waitingMs += event.timeMs - waitingFrom; waitingFrom = null; }
          }
          if (waitingFrom !== null) waitingMs += resume.untilMs - waitingFrom;
          const resumedGapMs = await halvesGapMs();
          caseResult.pauseResume = { pausedMs: 10000, chunkDurationMs, startupGapMs, resumedGapMs, waitingMs, pause, resume };
          assert.ok(waitingMs <= 1000, `Mixed resume stalled ${Math.round(waitingMs)} ms`);
          assert.ok(startupGapMs !== null && resumedGapMs !== null, 'Missing mixed halves offset');
          assert.ok(Math.abs(resumedGapMs) <= Math.abs(startupGapMs) + chunkDurationMs,
            `Mixed halves ${Math.round(resumedGapMs)} ms apart after resume, ${Math.round(startupGapMs)} ms at startup`);
        }
        await page.screenshot({ path: join(artifacts, `${scenario.name}.png`) });
        caseResult.teardown = await bounded(page.evaluate(() => window.playerAcceptance.destroy()), 5000, 'player teardown');
        assert.equal(caseResult.teardown.transports, handover ? 2 : 1, 'Unexpected established transport count');
        assert.equal(caseResult.teardown.transportOutcomes.length, caseResult.teardown.transports, 'Missing caller-held closed outcome');
        assert.ok(caseResult.teardown.transportOutcomes.every((outcome) => outcome.status === 'closed'), 'Transport did not close cleanly');
        assert.equal(caseResult.teardown.audioState, 'closed', 'Observer AudioContext leaked');
        assert.ok(!caseResult.teardown.videoSource, 'MediaSource URL remained attached');
        assert.equal(caseResult.teardown.state, 'idle', 'Player did not return to idle');
        if (scenario.tailMode) assert.deepEqual(assessTailDiagnostics(caseResult.teardown.groupTail, 'before-player-destroy').failures, [], 'Loss-free diagnostics through teardown');
      }
      assert.deepEqual(pageErrors, [], 'Uncaught browser error');
      if (scenario.manualSwitch || scenario.tailMode || scenario.seek) {
        assert.deepEqual(consoleLines.filter(line => line.type === 'error'), [], 'Native Chrome console error');
        assert.equal(httpErrorCount, 0, `HTTP errors: ${JSON.stringify(httpErrors)}`);
      }
      if (!scenario.exampleViews) {
        const errors = caseResult.teardown.events.filter(event => event.type === 'error');
        if (scenario.afterSeek?.startsWith('expire')) {
          assert.deepEqual(errors, caseResult.seek.resumeErrors, 'Additional error during teardown');
        } else if (scenario.handover && scenario.handover !== 'accept') {
          assert.deepEqual(errors, caseResult.handover.after.events.filter(event => event.type === 'error'), 'Additional error during teardown');
        } else assert.deepEqual(errors, [], 'Player emitted an error, including during teardown');
      }
      assert.ok(!relay.exited && !publisher.exited && !replacementPublisher?.exited, 'Media process exited before test teardown');
      if (scenario.expectedFailure) {
        assert.deepEqual(caseResult.assessment.failures, [scenario.expectedFailure], 'Control must fail only its intended output check');
      } else if (!scenario.abrTrace) assert.equal(caseResult.assessment.passed, true, `Playback failed: ${caseResult.assessment.failures.join(', ')}`);
    } catch (error) {
      caseResult.error = error.message;
      await page.screenshot({ path: join(artifacts, `${scenario.name}-failure.png`) }).catch(() => {});
      caseResult.observed ??= await page.evaluate(() => window.playerAcceptance?.finish()).catch(() => null);
      throw error;
    } finally {
      caseResult.pageErrors = pageErrors;
      if (scenario.tailMode && !caseResult.teardown) {
        try {
          caseResult.teardown = await bounded(page.evaluate(() => window.playerAcceptance.destroy()), 5000, 'tail failure cleanup', false);
          assert.equal(caseResult.teardown.transportOutcomes.length, caseResult.teardown.transports, 'Missing closed outcome during failure cleanup');
          assert.ok(caseResult.teardown.transportOutcomes.every(outcome => outcome.status === 'closed'), 'Tail failure transport did not close cleanly');
          assert.equal(caseResult.teardown.state, 'idle');
          assert.ok(!caseResult.teardown.videoSource);
          if (caseResult.teardown.audioState !== undefined) assert.equal(caseResult.teardown.audioState, 'closed');
          assert.deepEqual(caseResult.teardown.events.filter(event => event.type === 'error'), [], 'Player error during tail cleanup');
          assert.deepEqual(assessTailDiagnostics(caseResult.teardown.groupTail, 'before-player-destroy').failures, [], 'Diagnostic loss during tail cleanup');
        } catch (error) { caseResult.cleanupError = error.message; result.errors.push(`Tail cleanup: ${error.message}`); process.exitCode = 1; }
      }
      caseResult.httpErrors = { total: httpErrorCount, responses: httpErrors, truncated: Math.max(0, httpErrorCount - httpErrors.length) };
      await writeFile(join(artifacts, `${scenario.name}-console.json`), JSON.stringify(consoleLines, null, 2));
      const abrTrace = shaper ? await bounded(page.evaluate(() => window.playerAcceptance?.abrTrace ?? null), 5000,
        'ABR trace', false).catch(error => { caseResult.abrTraceError = String(error); return null; }) : null;
      try {
        await bounded(context.close(), 5000, 'browser context close', false);
        assert.deepEqual(pageErrors, [], 'Uncaught browser error during context shutdown');
        if (shaper) {
          // The shaper writes its stats on SIGTERM; one file per run joins both sides.
          await stop(shaper);
          const stats = JSON.parse(await readFile(shaperStats, 'utf8'));
          const trace = { preset: netShape.preset, params: netShape.params, browserUrl, relayUrl,
            summary: abrTrace ? summarizeAbrTrace(abrTrace, stats) : null,
            relayBackpressure: [...relay.text.matchAll(/^\[relay\] .*cannot keep up.*$/gm)].map(match => match[0]),
            abrTrace, shaper: stats };
          caseResult.netShape.summary = trace.summary;
          await writeFile(join(artifacts, `${scenario.name}-abr-trace.json`), `${JSON.stringify(trace, null, 2)}\n`);
          // The calibration's principal capture is mandatory, independently of its playback assessment.
          if (scenario.abrTrace) assert.ok(abrTrace && Number.isFinite(abrTrace.timeOrigin) && Array.isArray(abrTrace.events),
            'Required ABR trace capture is missing or invalid');
        }
        await stop(publisher);
        if (replacementPublisher) await stop(replacementPublisher);
        await stop(relay);
      } catch (error) {
        caseResult.error ??= error.message;
        throw error;
      }
    }
    delete caseResult.passed;
    Object.assign(caseResult, classifyCaseResult(caseResult.assessment, !!scenario.abrTrace, scenario.expectedFailure ?? null));
    console.log(formatCaseResult(scenario.name, caseResult));
  }
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  process.exitCode = 1;
} finally {
  if (browser) await bounded(browser.close(), 5000, 'browser close', false)
    .catch((error) => { result.errors.push(error.message); process.exitCode = 1; });
  for (const child of children) {
    try { await stop(child); } catch (error) { result.errors.push(error.message); process.exitCode = 1; }
  }
  for (const log of logs) { log.end(); await once(log, 'finish'); }
  delete result.passed;
  Object.assign(result, classifyRunResult(result.cases, result.errors));
  if (result.status === 'fail') process.exitCode = 1;
  await writeFile(join(artifacts, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onInterrupt);
}
if (result.status === 'fail') console.error(result.errors.join('\n'));
