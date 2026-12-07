import { resolveStorePageGate } from '~/components/Apps/resolveStorePageGate';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { APPS_STORE_HREF } from '~/shared/constants/apps-routes.constants';

/**
 * App Store Listings (W13) — P2d: `/apps/store-preview` REDIRECTS to the store
 * (`/apps/store`; it was `/apps` until the app home took that address).
 *
 * This was the DARK preview mount of the unified `AppListing`-backed store
 * (`AppListingsMarketplaceBody`) that parallel-ran alongside the live `/apps`
 * during P2b/P2c. As of the P2d cutover, `/apps` renders that same unified grid
 * directly, so this standalone grid route is redundant — it 302-redirects to
 * `/apps/store` (behind the SAME store gate, `resolveStorePageGate`: a viewer it refuses is
 * sent to Request access, or to sign-in first, exactly like the store itself).
 *
 * NOTE: the listing DETAIL route `/apps/store-preview/[slug]` (P2c) is KEPT —
 * the `AppListingCard` CTAs still link there. Reconciling the canonical detail
 * URL (`/apps/[slug]`) vs the live `/apps/[appBlockId]` collision is a separate
 * pre-GA follow-up, not this PR.
 */
export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ features, session, ctx }) => {
    const access = resolveStorePageGate({
      features,
      user: session?.user,
      resolvedUrl: ctx.resolvedUrl,
    });
    if (!('props' in access)) return access;
    return { redirect: { destination: APPS_STORE_HREF, permanent: false } };
  },
});

// getServerSideProps always redirects (to the store, Request access or sign-in) or notFounds (a
// banned viewer), so this body never renders; a default export is still required for a pages/ route.
export default function AppsStorePreviewRedirect() {
  return null;
}
