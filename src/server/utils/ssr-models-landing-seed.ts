import type { GetServerSidePropsContext } from 'next';
import type { ModelsLandingSeedProps } from '~/components/Model/Landing/models-landing-seed';
import { planModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { dehydrateSsgState, getServerProxySSGHelpers } from '~/server/utils/server-side-helpers';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';
import type { Session } from '~/types/session';

/**
 * The /models landing seed for one server render (`modelsLandingSeed`, docs/features/models-landing.md,
 * Server seed): prefetches what the plan lists (Featured, Hot and the hidden preferences the shelves
 * filter by) with the inputs the landing asks for, so both render in the HTML.
 *
 * Called only from `_app.getInitialProps`' server branch, through a lazy import, once
 * `resolveModelsLandingSeed` has decided the request is seeded: no client bundle or browser test
 * reaches the server router from here. Never throws: a failure renders the page unseeded.
 */
export async function seedModelsLandingForRender({
  req,
  res,
  query,
  session,
  features,
}: {
  req: GetServerSidePropsContext['req'];
  res: GetServerSidePropsContext['res'];
  query: Record<string, unknown>;
  session: Session | null;
  features: FeatureAccess;
}): Promise<ModelsLandingSeedProps | null> {
  try {
    const plan = planModelsLandingSeed({
      features,
      query,
      browsingLevel: () =>
        getRequestBrowsingLevel({ features, user: session?.user, req: req as never }),
    });
    if (!plan) return null;

    const ssg = await getServerProxySSGHelpers({ req, res }, session, features);
    await Promise.all([
      ssg.model.getLanding.prefetch(plan.landing),
      ssg.landingSpotlight.getCards.prefetch(plan.spotlight),
      plan.hiddenPreferences
        ? prefetchHiddenPreferencesForSsr({ ssg, req, session, features })
        : undefined,
    ]);
    return {
      // Success-only, as every page's: a failed query is left to the client.
      trpcState: dehydrateSsgState(ssg, req.url),
      landingSeed: { compact: isMobileUserAgent(req.headers['user-agent']) },
    };
  } catch (e) {
    console.warn(
      `[models-landing-seed] rendering unseeded: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}
