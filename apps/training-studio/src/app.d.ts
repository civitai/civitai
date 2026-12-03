import type { SessionUser } from '@civitai/auth';
import type { FILES_PROCESSING_CODE } from '$lib/files-processing';

// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
  namespace App {
    interface Error {
      message: string;
      /** A 409 from a training submit: how many mature images the server found. */
      matureCount?: number;
      /** With `matureCount`: the ratings the server counted by, per blob id. */
      verdicts?: Record<string, boolean>;
      levels?: Record<string, string>;
      /** `auto_label_unavailable`: the auto-label stub's 503, our own refusal before any orchestrator work. */
      code?: 'auto_label_unavailable' | typeof FILES_PROCESSING_CODE;
    }
    interface Locals {
      // Non-optional: the hooks.server.ts guard redirects login/forbidden before any handler runs, so
      // route code always has a signed-in user. (Public paths skip the guard and must not read this.)
      user: SessionUser;
      // Set only on the dev-login bypass, where `user` is a stub with no real orchestrator token —
      // loaders serve sample data instead of querying the orchestrator.
      devPreview?: boolean;
    }
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
