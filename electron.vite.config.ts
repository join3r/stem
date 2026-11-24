import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSystemVersion } from './scripts/sys-version.mjs';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
// Which version of the persona / skills / memory programming this bundle is —
// hashed from the source tree now, inlined into the main bundle, read by
// src/server/sys-version.ts, stamped on every mail item and chat turn.
const systemVersion = JSON.stringify(computeSystemVersion(rootDir));
const mainAssets = [
  ['src/server/pi/stem-mcp-extension.mjs', 'dist/main/pi/stem-mcp-extension.mjs'],
  ['src/server/pi/mcp-discovery.mjs', 'dist/main/pi/mcp-discovery.mjs'],
  ['src/server/pi/mcp-install-paths.mjs', 'dist/main/pi/mcp-install-paths.mjs'],
  ['src/server/pi/image-gen.mjs', 'dist/main/pi/image-gen.mjs'],
  ['src/server/pi/pi-node-shim.mjs', 'dist/main/pi/pi-node-shim.mjs']
] as const;

function copyMainRuntimeAssets() {
  return {
    name: 'copy-main-runtime-assets',
    writeBundle(): void {
      for (const [src, dest] of mainAssets) {
        const to = join(rootDir, dest);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(join(rootDir, src), to);
      }
      // The Stem browser extension: plain MV3 files with no build step, shipped
      // beside dist/main so Set up can copy them out for Load unpacked
      // (desktop/browser-host/install.ts). Replaced whole so a deleted file
      // does not linger in the bundle.
      const ext = join(rootDir, 'dist/browser-extension');
      rmSync(ext, { recursive: true, force: true });
      cpSync(join(rootDir, 'src/browser-extension'), ext, { recursive: true });
    }
  };
}

/**
 * electron-vite 6 appends a "CommonJS Shims" block to every ES chunk that
 * mentions require/__dirname/__filename, declaring them with `const`. Rolldown
 * (Vite 8) does not rename bundled top-level bindings around that block the way
 * Rollup did, so a bundled dependency's own `var require = createRequire(...)`
 * (acpx → @openclaw/fs-safe) became "Identifier 'require' has already been
 * declared" and stem-server would not start. Turning the shim's `const` into
 * `var` makes both declarations legal; they bind the same thing.
 */
function relaxCjsShim() {
  return {
    name: 'stem:relax-cjs-shim',
    apply: 'build' as const,
    enforce: 'post' as const,
    renderChunk(code: string): { code: string; map: null } | null {
      const start = code.indexOf('// -- CommonJS Shims --');
      if (start < 0) return null;
      const end = code.indexOf('createRequire(import.meta.url);', start);
      if (end < 0) return null;
      const block = code.slice(start, end).replace(/\bconst (__filename|__dirname|require) =/g, 'var $1 =');
      return { code: code.slice(0, start) + block + code.slice(end), map: null };
    }
  };
}

export default defineConfig({
  main: {
    plugins: [copyMainRuntimeAssets(), relaxCjsShim()],
    define: { __STEM_SYS_VERSION__: systemVersion },
    build: {
      // electron-vite 5+ externalizes every package.json dependency by default;
      // Stem bundles them (only the `external` list below stays out), as
      // electron-vite 4 did. The server image and server-boot run dist/main
      // without those packages beside it.
      externalizeDeps: false,
      outDir: 'dist/main',
      rollupOptions: {
        // index is the Electron main process: src/desktop, which starts the
        // headless server (src/server) in-process and imports the rest of it.
        // embed-worker is a second entry: it runs in its own utilityProcess
        // (utilityProcess.fork(dist/main/embed-worker.js) in embed-worker-host.ts).
        // recall-mcp-server is a third: a standalone stdio MCP server spawned with
        // ELECTRON_RUN_AS_NODE (see pi/mcp-config.ts); bundling it lets it share
        // src/server/recall/search-core.ts with the main process.
        // scan-worker is a fourth: the recall cosine-scan + VACUUM utilityProcess
        // (see scan-worker-host.ts), sharing search-core/maintenance-core.
        // server is a fifth: `stem-server`, the headless entry, which plain
        // `node dist/main/server.js` runs. Rollup gives the two roots one shared
        // chunk for everything under src/server and leaves index.js holding the
        // Electron imports alone — which is precisely the property the boot
        // tripwire (scripts/server-boot.mjs) checks is still true.
        input: {
          index: 'src/desktop/index.ts',
          server: 'src/server/main.ts',
          'embed-worker': 'src/server/recall/embed-worker.ts',
          'recall-mcp-server': 'src/server/recall/mcp-server-main.ts',
          'scan-worker': 'src/server/recall/scan-worker.ts',
          // The browser extension's native-messaging host: plain Node, run by
          // the Stem binary with ELECTRON_RUN_AS_NODE from the wrapper script
          // Set up writes (desktop/browser-host/install.ts).
          'browser-native-host': 'src/desktop/browser-host/native-host-main.ts',
          // Dictation off the Mac: Whisper in its own utilityProcess
          // (utilityProcess.fork(dist/main/dictation-worker.js) in desktop/dictation/whisper.ts).
          'dictation-worker': 'src/desktop/dictation/whisper-worker.ts'
        },
        // transformers.js must stay external: it lazily loads onnxruntime-node's
        // native .node binary, which cannot live inside a rollup bundle. Resolved
        // from node_modules at runtime instead.
        // pi-coding-agent must stay external too: pure-ESM, exports-map-only, and
        // its dist/cli.js is spawned as a real file (plus AuthStorage relies on
        // package-relative resolution). Loaded lazily via dynamic import.
        // pdfjs-dist stays external as well: its legacy build probes optional
        // canvas packages via dynamic import, which rollup would try to resolve.
        // word-extractor stays external too: pure-JS CJS resolved from the
        // shipped node_modules (asar is off) and loaded lazily on the first
        // .doc/.docx (folder-index/word.ts) — bundling its CJS tree buys
        // nothing but interop risk.
        // photon-node (WebP → JPEG for the model, server/pi/webp.ts) reads its
        // .wasm from next to its own file, so it stays in node_modules.
        // electron-updater stays external for the plain reason: it ships in the
        // pruned node_modules anyway (asar is off), it is only loaded on the one
        // platform that uses it (desktop/updates.ts imports it lazily, AppImage
        // only), and bundling a CJS tree that reads its own package metadata
        // buys nothing but risk.
        external: [
          '@huggingface/transformers',
          '@earendil-works/pi-coding-agent',
          /^pdfjs-dist/,
          'word-extractor',
          'electron-updater',
          '@silvia-odwyer/photon-node'
        ],
        // Multi-input builds default to hashed names; package.json main expects
        // dist/main/index.js, so pin entry names.
        //
        // Shared chunks are pinned FLAT into dist/main rather than rollup's
        // default chunks/ subdirectory, and that is load-bearing. Several modules
        // in the main bundle locate a sibling build artifact relative to
        // `import.meta.url` — the embed and scan workers, recall-mcp-server.js,
        // pi-node-shim.mjs, stem-mcp-extension.mjs. With one entry those modules
        // were always inside dist/main/index.js and the sibling join was exact.
        // The moment a second entry (src/server/main.ts) shares them, rollup
        // hoists them into a chunk, and from dist/main/chunks/ every one of those
        // joins resolves one directory too deep — at runtime, on a path no test
        // reaches, with an ERR_MODULE_NOT_FOUND that names a file nobody wrote.
        // Keeping chunks flat keeps "a main-bundle module's siblings live in
        // dist/main" true regardless of how rollup splits the graph.
        output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' }
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: false,
      outDir: 'dist/preload',
      rollupOptions: {
        input: 'src/preload/index.ts',
        // Sandboxed preloads must be CommonJS (no ESM import at runtime).
        output: { format: 'cjs', entryFileNames: 'index.cjs' }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react()],
    build: {
      outDir: 'dist/renderer',
      rollupOptions: {
        // One HTML entry, serving all three desktop windows — the URL flag picks
        // main / Quick Chat / HUD. There was a second (mobile.html, the phone's
        // web client, served over the transport); both it and the static route
        // that served it are gone.
        // Absolute: Vite 8's dev dependency scan resolves a relative input
        // against the renderer root (src/renderer), not the project, fails, and
        // skips pre-bundling, which left the first dev window blank.
        input: {
          index: join(rootDir, 'src/renderer/index.html')
        }
      }
    }
  }
});
