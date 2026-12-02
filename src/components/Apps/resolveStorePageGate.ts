/**
 * The store gate of the `/apps` pages, with what a REFUSED viewer gets instead of a 404.
 *
 * Who passes is not decided here: it is `resolveAppsPageAccess` (→ `hasAppsStoreAccess`), the same
 * gate these pages had before. This adds only the refusal:
 *   - signed in, not banned: a temporary redirect to Request access,
 *     `/apps/build?request-access=1&returnTo=<the requested path and query>`, so an instant approval
 *     lands them back where they started (`AppAccessRequestPanel`);
 *   - signed out: sign-in, returning to the requested URL, which then takes the branch above (or
 *     renders, for an account that has store access);
 *   - banned: `notFound`, as before.
 *
 * 🔴 NO EXISTENCE ORACLE. The decision reads the viewer and the flags only — never a slug, a
 * listing or its visibility — and every caller runs it before any lookup. So a viewer without store
 * access gets the same redirect for a public app, a restricted (moderators-only, private) app and a
 * slug that does not exist; the only thing that differs is `returnTo`, which echoes the URL they
 * asked for. A viewer WITH store access passes this gate, and a restricted app still 404s for them
 * exactly as a missing slug does (that is the page's own gate, unchanged).
 *
 * Callers (pinned by `__tests__/resolveStorePageGate.test.ts`): `/apps`, `/apps/store`,
 * `/apps/store-preview`, `/apps/store-preview/<slug>`, `/apps/<appBlockId>`, `/apps/source/<slug>`,
 * `/apps/go/<listingId>` and `/apps/run/<slug>`. Not the moderator, review, dev, submit, invite or
 * owner-only pages: Request access is no answer for those.
 */
import { resolveAppsPageAccess } from '~/components/Apps/resolveAppsPageAccess';
import {
  REQUEST_ACCESS_PARAM,
  REQUEST_ACCESS_RETURN_TO_PARAM,
} from '~/shared/constants/app-access-request.constants';
import type { AppsStoreFeatureFlags } from '~/shared/utils/app-blocks-access';
import { safeAppsReturnTo } from '~/shared/utils/apps-return-to';
import { getLoginLink } from '~/utils/login-helpers';

export const APPS_REQUEST_ACCESS_HREF = `/apps/build?${REQUEST_ACCESS_PARAM}=1`;

export type StoreRefusal =
  | { redirect: { destination: string; permanent: false } }
  | { notFound: true };

export type StorePageGateResult = { props: Record<string, never> } | StoreRefusal;

type GateViewer = { bannedAt?: Date | string | null } | null | undefined;

/** The Request access URL a refused viewer is sent to, carrying `returnTo` when there is one. */
export function requestAccessHref(returnTo: string | null): string {
  if (!returnTo) return APPS_REQUEST_ACCESS_HREF;
  return `${APPS_REQUEST_ACCESS_HREF}&${REQUEST_ACCESS_RETURN_TO_PARAM}=${encodeURIComponent(
    returnTo
  )}`;
}

/** What a viewer the store gate refused gets. Reads nothing about the page they asked for. */
export function storeRefusal(args: { user: GateViewer; resolvedUrl?: string }): StoreRefusal {
  const returnTo = safeAppsReturnTo(args.resolvedUrl);
  if (!args.user) {
    return {
      redirect: {
        destination: getLoginLink({
          returnUrl: returnTo ?? APPS_REQUEST_ACCESS_HREF,
          reason: 'perform-action',
        }),
        permanent: false,
      },
    };
  }
  if (args.user.bannedAt) return { notFound: true };
  return { redirect: { destination: requestAccessHref(returnTo), permanent: false } };
}

export function resolveStorePageGate(args: {
  features?: AppsStoreFeatureFlags;
  user: GateViewer;
  /** `ctx.resolvedUrl`: the requested path and query. */
  resolvedUrl?: string;
}): StorePageGateResult {
  const access = resolveAppsPageAccess({ features: args.features });
  if ('props' in access) return access;
  return storeRefusal(args);
}
