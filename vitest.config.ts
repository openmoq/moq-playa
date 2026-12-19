import { defineConfig, configDefaults } from 'vitest/config';
import { resolve } from 'path';

const nativeCorrectnessFiles = ['scripts/net-shaper/startup.loopback.test.ts'];
const performanceFiles = ['scripts/net-shaper/shaper.performance.test.ts'];
const testIncludes = [
  'packages/*/src/**/*.test.ts',
  'tools/devtools-extension/src/**/*.test.ts',
  'conformance/media/runner/src/**/*.test.ts',
  'examples/node-relay/src/**/*.test.ts',
  'examples/node-publisher/src/**/*.test.ts',
  'examples/broadcast/**/*.test.ts',
  'examples/player/**/*.test.ts',
  'examples/shared/**/*.test.ts',
  'scripts/**/*.test.ts',
];
// External probe differential tests are opt-in and remain outside both projects.
const testExcludes = [...configDefaults.exclude, '**/*.diff.test.ts'];

export default defineConfig({
  resolve: {
    // Unit and simulation suites must exercise WORKSPACE SOURCE, not the
    // published `dist`. Each package's `exports` map points at `dist/index.js`,
    // so without these aliases a local `pnpm test` silently tests stale
    // generated code — a real-class composition ran against a prebuilt bundle
    // and made a production fix look like a no-op. CI's build-before-test order
    // masked it rather than preventing it. The published export surface stays
    // covered separately by `smoke:exports`.
    // Mirrors the list in `examples/vite.config.ts`.
    alias: {
      '@openmoq/devtools-probe': resolve(__dirname, 'packages/devtools-probe/src/index.ts'),
      '@openmoq/devtools-protocol/fixtures': resolve(__dirname, 'packages/devtools-protocol/src/fixtures.ts'),
      '@openmoq/devtools-protocol': resolve(__dirname, 'packages/devtools-protocol/src/index.ts'),
      '@openmoq/devtools/connection': resolve(__dirname, 'packages/devtools/src/connection.ts'),
      '@openmoq/devtools/player': resolve(__dirname, 'packages/devtools/src/player.ts'),
      '@openmoq/devtools': resolve(__dirname, 'packages/devtools/src/index.ts'),
      '@openmoq/transport/trace-recorder': resolve(__dirname, 'packages/transport/src/qlog/trace-recorder.ts'),
      '@openmoq/transport': resolve(__dirname, 'packages/transport/src/index.ts'),
      '@openmoq/webtransport/stats': resolve(__dirname, 'packages/webtransport/src/stats.ts'),
      '@openmoq/webtransport': resolve(__dirname, 'packages/webtransport/src/index.ts'),
      '@openmoq/quic': resolve(__dirname, 'packages/quic/src/index.ts'),
      '@openmoq/msf': resolve(__dirname, 'packages/msf/src/index.ts'),
      '@openmoq/loc': resolve(__dirname, 'packages/loc/src/index.ts'),
      '@openmoq/locmaf': resolve(__dirname, 'packages/locmaf/src/index.ts'),
      '@openmoq/playback': resolve(__dirname, 'packages/playback/src/index.ts'),
      '@openmoq/player/diagnostics': resolve(__dirname, 'packages/player/src/media-diagnostics.ts'),
      '@openmoq/player': resolve(__dirname, 'packages/player/src/index.ts'),
      '@openmoq/browser': resolve(__dirname, 'packages/browser/src/index.ts'),
      '@openmoq/playa': resolve(__dirname, 'packages/playa/src/index.ts'),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'standard',
          include: testIncludes,
          exclude: [...testExcludes, ...nativeCorrectnessFiles, ...performanceFiles],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'native-correctness',
          include: nativeCorrectnessFiles,
          exclude: testExcludes,
          sequence: { groupOrder: 1 },
          retry: 0,
        },
      },
    ],
  },
});
