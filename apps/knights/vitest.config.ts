import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL('./src/lib', import.meta.url)),
      '$env/dynamic/private': fileURLToPath(new URL('./src/test/env.mock.ts', import.meta.url)),
    },
  },
  test: {
    name: 'app:knights',
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    // pglite runs Postgres in WASM: a multi-query test that takes 2-4 s alone passes 5 s on a loaded CI shard.
    testTimeout: 30_000,
  },
});
