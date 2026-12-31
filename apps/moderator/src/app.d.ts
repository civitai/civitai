import type { SessionUser } from '@civitai/auth';
import type { PermissionSet } from '$lib/permissions';
import type { AcceptedCredential } from '$lib/server/webhook-endpoint';

// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
  namespace App {
    // interface Error {}
    interface Locals {
      // Non-optional: the hooks.server.ts guard redirects login/forbidden before any handler runs, so
      // route code always has a moderator. (Public and secret-authed paths skip the guard, and must not
      // read this — they have no user.)
      user: SessionUser;
      /**
       * Set INSTEAD of `user` on token-authenticated ingress, where there is nobody behind the request.
       * `user` is typed non-optional for the session paths that are the overwhelming majority, so a
       * helper reached from a token route must not assume it — check this first.
       */
      /**
       * The permissions this user holds, resolved once per request in `hooks.server.ts`.
       *
       * Page access is NOT here: it is enforced in the hook before any handler runs, so nothing
       * downstream re-asks it. Always set — empty on token ingress — so no call site null-checks and
       * the degenerate case fails closed.
       */
      grants: PermissionSet;
      /** `cases`: the scoped takedown-intake credential, accepted only by the case actions.
       *  `cases-read`: the case feed's read credential, accepted only by `defineCasesReadEndpoint`.
       *  `case-detail`: one case for a named moderator.
       *  `case-act`: deciding or reopening a case for a named moderator.
       *  `mod-requests`: agents' requests to moderators. */
      tokenClient?: 'webhook' | 'cases' | 'cases-read' | 'case-detail' | 'case-act' | 'mod-requests';
      /** The service credential that authenticated this request; every token-callable endpoint
       *  re-checks it with `credentialMay`. */
      tokenCredential?: AcceptedCredential;
      /** Set to 'sheet' by `hooks.server.ts` only when the held-media sheet cookie authenticated this
       *  request in place of the web session. */
      heldCredential?: 'sheet';
      /** Set by `hooks.server.ts` only on a review batch route: the sheet session's tier and the
       *  batch hashes it may open. */
      reviewSheet?: {
        tier: import('@civitai/shared/review-batch').ReviewTier;
        batches: string[];
        /** General sessions only: add a batch the route has already authorized. */
        join?: (hash: string) => Promise<boolean>;
      };
    }
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

/** The `version` in this app's package.json, inlined by vite.config.ts. */
declare global {
  const __APP_VERSION__: string;
}

export {};
