import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // This config does not load the SvelteKit plugin, so `$lib` and `$env` are aliased by hand.
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL('./src/lib', import.meta.url)),
      '$env/dynamic/private': fileURLToPath(new URL('./src/test/env.mock.ts', import.meta.url)),
    },
  },
  test: {
    // Required: see the `apps/*` note in the root vitest.config.mts.
    name: 'app:quant-studio',
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
  },
});
