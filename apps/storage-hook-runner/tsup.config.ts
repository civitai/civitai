import { defineConfig } from 'tsup';

// ESM entries for the Node runtime: the HTTP server and the two worker_threads entries it spawns
// (src/pool.ts resolves `./worker.js`, src/selftest-runner.ts `./selftest-worker.js`, next to the
// bundled server). node_modules stays external and resolves from the pruned production
// node_modules at runtime, which is where the QuickJS `.wasm` file is read from.
export default defineConfig({
  entry: {
    server: 'src/server.ts',
    worker: 'src/worker.ts',
    'selftest-worker': 'src/selftest-worker.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  sourcemap: true,
  clean: true,
});
