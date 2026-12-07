import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { AppsStoreFeatureFlags } from '~/shared/utils/app-blocks-access';
import { hasAppsStoreAccess } from '~/shared/utils/app-blocks-access';

/**
 * Pure visibility logic for the SINGLE App Blocks "Apps" entry in the user menu.
 *
 * Extracted out of `useGetMenuItems` (which is a heavy hook — router, session,
 * theme, tRPC) so the gating invariant is unit-testable in isolation.
 *
 * 🔴 IT RETURNED TWO BOOLEANS UNTIL THE `/apps/build` CONSOLIDATION, AND THE SECOND
 * ONE IS GONE RATHER THAN LEFT UNUSED. `getStarted` existed so the menu row could FALL
 * BACK to `/apps/get-started` for a viewer holding `appBlocksGetStarted` without store
 * access — a viewer who cannot load `/apps` at all. That page merged into `/apps/build`,
 * whose gate (`canAccessAppsBuild`, `~/shared/utils/app-blocks-access`) requires
 * `hasAppsStoreAccess` — so there is no longer ANY `/apps/*` route that cohort can load,
 * and a fallback would have pointed at a second 404. Keeping the boolean with no reader
 * would assert that a routing decision still hangs on it; it does not.
 *
 * `appBlocksGetStarted` has not stopped mattering — it still decides whether a
 * store-visible NON-author is shown the pitch on `/apps/build`. It just no longer decides
 * REACHABILITY of anything, which is the only question this helper answers.
 *
 * 🔴 THE MARKETPLACE ENTRY USED TO READ `appBlocks` ALONE, and that is what
 * issue #3907 was. Until the W13 decoupling, `appBlocks` WAS store visibility,
 * so gating the menu item on it was correct. Afterwards the store grants on
 * `appListings || appBlocks || appListingsPublicExternal` while this entry —
 * the ONLY in-product route to `/apps` (the `/apps/*` sub-nav's Marketplace tab
 * renders only once you are already on an `/apps/*` route) — still read
 * `appBlocks`. So the external-only tester cohort
 * (`{appListingsPublicExternal, NOT appBlocks, NOT appListings}`, created
 * 2026-08-14) could load a store it had no way to FIND: reachable by direct URL
 * only. Reachable is not findable.
 *
 * A viewer admitted by the catalog flags alone lands on a page that renders
 * fine — the store, scoped server-side to whatever catalog they may see (the
 * external-only cohort gets `kind='offsite'` listings and nothing else). The
 * block-RUNTIME surfaces behind it (`/apps/activity`, `/apps/run/<slug>`, …)
 * keep their own `appBlocks` gates, so showing this entry widens discovery, not
 * capability.
 *
 * 🔴 Do NOT re-inline the boolean here. This is the SEVENTH site routed through
 * the shared predicate and it is pinned by the call-site ledger
 * (`components/Apps/__tests__/appsStoreAccessCallSites.test.ts`) — a revert to
 * `!!features.appBlocks` fails that suite AND the external-only case in
 * `appsNavVisibility.test.ts`.
 *
 * 🔴 THE LINKS HAVE THEIR OWN FLAG ON TOP OF STORE ACCESS. Store access is meant to
 * widen to every signed-in user while the header links stay with a narrower cohort
 * (`appsNavLink`, Flipt `app-blocks-nav`), so a wide store does not mean every
 * header advertising it. The link needs BOTH: the flag alone must never point at a
 * page `resolveAppsPageAccess` refuses. This helper is the one place that rule lives:
 * the user menu (`hooks.tsx`) and the top-nav pill (`HomeContentToggle/nav-registry.ts`)
 * both read `marketplace` from here. Surfaces seen only from inside `/apps` (the
 * sub-nav, in-page links) stay on store access alone.
 *
 * This file imports no React/Mantine so it stays a pure unit.
 */
export type AppsNavVisibility = {
  /**
   * The header Apps links (user-menu entry and top-nav pill) to `/apps`: the
   * `appsNavLink` flag AND store access. Store access alone no longer shows them.
   */
  marketplace: boolean;
};

/**
 * The flags this helper reads: the store half (`AppsStoreFeatureFlags`, DERIVED from
 * `FeatureAccess` rather than hand-written, so a rename of `appListings` upstream is a
 * compile error here instead of a silent degradation to `appBlocks`-only) plus the
 * `appsNavLink` flag, derived the same way.
 */
export type AppsNavFeatureFlags = NonNullable<AppsStoreFeatureFlags> &
  Partial<Pick<FeatureAccess, 'appsNavLink'>>;

export function appsNavVisibility(features: AppsNavFeatureFlags): AppsNavVisibility {
  return { marketplace: !!features.appsNavLink && hasAppsStoreAccess(features) };
}
