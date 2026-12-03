import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';

// `vite dev` mail always goes to the local Mailpit catcher, even when started by `pnpm dev:auth`
// with a stale apps/auth/.env holding real SMTP credentials. Same values as the dev-server
// daemon's LOCAL_MAIL_ENV (.claude/skills/dev-server/scripts/local-mail.mjs).
const LOCAL_MAIL_ENV = {
  EMAIL_HOST: 'localhost',
  EMAIL_PORT: '1025',
  EMAIL_SECURE: 'false',
  EMAIL_USER: 'local',
  EMAIL_PASS: 'local',
  EMAIL_FROM: 'Civitai Dev <noreply@localhost>',
};

export default defineConfig(({ command, mode, isPreview }) => {
  if (command === 'serve' && !isPreview) Object.assign(process.env, LOCAL_MAIL_ENV);

  // SvelteKit/Vite load .env into $env/dynamic/private, NOT into process.env — but the @civitai/*
  // packages read process.env DIRECTLY (loadAuthEnv / loadRedisEnv / loadEmailEnv). Load the
  // .env files into process.env here so they see config in dev + build. Fills gaps only, so real
  // environment variables still win. (Production runs from real env vars / `node --env-file`.)
  const fileEnv = loadEnv(mode, process.cwd(), ''); // '' = all vars, not just VITE_-prefixed
  for (const key in fileEnv) process.env[key] ??= fileEnv[key];

  return {
    plugins: [sveltekit()],
    // @civitai/* packages ship raw TS (main: ./src/index.ts) — let Vite transpile them.
    // (Their deps like pg/kysely/redis stay external/node_modules.)
    ssr: {
      noExternal: [
        '@civitai/auth',
        '@civitai/axiom',
        '@civitai/db',
        '@civitai/db-queries',
        '@civitai/db-schema',
        '@civitai/email',
        '@civitai/redis',
        '@civitai/shared',
      ],
    },
  };
});
