import { defineConfig } from 'vite';
import { resolve } from 'path';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** Build identity for diagnostics: a run's logs must name the build that produced them. */
function buildId(): string {
  let version = 'unknown';
  try {
    version = (JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch { /* keep 'unknown' */ }
  let sha = 'nogit';
  try {
    sha = execSync('git rev-parse --short HEAD', { cwd: __dirname, encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain', { cwd: __dirname, encoding: 'utf8' }).trim().length > 0;
    if (dirty) sha += '-dirty';
  } catch { /* keep 'nogit' */ }
  return `${version}+${sha}`;
}

/**
 * Vite config for MoQ examples.
 *
 * resolve.alias maps @openmoq/* imports directly to TypeScript source files,
 * bypassing dist/. No `pnpm build` needed during development — edit library
 * source, save, Vite hot-reloads via esbuild.
 */
export default defineConfig({
  define: {
    __PLAYA_BUILD__: JSON.stringify(buildId()),
  },
  server: {
    // Default: localhost only. For mobile/device testing:
    //   VITE_HOST=0.0.0.0 npm run dev
    // or: npx vite --host
    ...(process.env.VITE_HOST ? { host: process.env.VITE_HOST } : {}),
  },
  // Pre-bundled dependencies use the same target as the build; the default
  // dev target cannot lower the syntax some published dependencies ship.
  optimizeDeps: {
    esbuildOptions: { target: 'es2022' },
  },
  resolve: {
    alias: {
      '@openmoq/transport/trace-recorder': resolve(__dirname, '../packages/transport/src/qlog/trace-recorder.ts'),
      '@openmoq/transport': resolve(__dirname, '../packages/transport/src/index.ts'),
      '@openmoq/webtransport/stats': resolve(__dirname, '../packages/webtransport/src/stats.ts'),
      '@openmoq/webtransport': resolve(__dirname, '../packages/webtransport/src/index.ts'),
      '@openmoq/msf': resolve(__dirname, '../packages/msf/src/index.ts'),
      '@openmoq/loc': resolve(__dirname, '../packages/loc/src/index.ts'),
      '@openmoq/locmaf': resolve(__dirname, '../packages/locmaf/src/index.ts'),
      '@openmoq/playback': resolve(__dirname, '../packages/playback/src/index.ts'),
      '@openmoq/devtools-protocol': resolve(__dirname, '../packages/devtools-protocol/src/index.ts'),
      '@openmoq/devtools/connection': resolve(__dirname, '../packages/devtools/src/connection.ts'),
      '@openmoq/devtools/player': resolve(__dirname, '../packages/devtools/src/player.ts'),
      '@openmoq/devtools': resolve(__dirname, '../packages/devtools/src/index.ts'),
      '@openmoq/player/diagnostics': resolve(__dirname, '../packages/player/src/media-diagnostics.ts'),
      '@openmoq/player': resolve(__dirname, '../packages/player/src/index.ts'),
      '@openmoq/browser': resolve(__dirname, '../packages/browser/src/index.ts'),
      '@openmoq/playa': resolve(__dirname, '../packages/playa/src/index.ts'),
    },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        catalog: resolve(__dirname, 'catalog/index.html'),
        connect: resolve(__dirname, 'connect/index.html'),
        player: resolve(__dirname, 'player/index.html'),
        simple: resolve(__dirname, 'simple/index.html'),
        broadcast: resolve(__dirname, 'broadcast/index.html'),
      },
    },
  },
});
