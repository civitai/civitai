import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  // The @civitai/* packages read process.env directly, and SvelteKit loads .env only into $env.
  // Fill the gaps so real environment variables still win.
  const fileEnv = loadEnv(mode, process.cwd(), '');
  for (const key in fileEnv) process.env[key] ??= fileEnv[key];

  return {
    plugins: [tailwindcss(), sveltekit()],
    server: { port: 5177, watch: { ignored: ['**/*.tmp.*'] } },
    // Workspace packages ship raw TS; @civitai/orchestration-client re-exports a directory, which
    // Node's SSR resolver refuses. Vite bundles all of them.
    ssr: {
      noExternal: [
        '@civitai/auth',
        '@civitai/axiom',
        '@civitai/brand',
        '@civitai/buzz',
        '@civitai/orchestration-client',
        '@civitai/db',
        '@civitai/db-schema',
        '@civitai/flipt',
        '@civitai/redis',
        '@civitai/shared',
        '@civitai/ui',
      ],
    },
  };
});
