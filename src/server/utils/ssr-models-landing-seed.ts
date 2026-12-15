import type { ModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import { planModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { getServerBrowsingLevel } from '~/server/utils/browsing-level';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';

export type ModelsPageProps = { landingSeed?: ModelsLandingSeed };

/**
 * /models `getServerSideProps` (`modelsLandingSeed`, docs/features/models-landing.md, Server seed): a
 * bare /models load prefetches Featured and Hot with the inputs the landing asks for, plus the
 * hidden preferences the shelves filter by, so both render in the HTML. Off, or for any other
 * request, nothing is prefetched. A `/_next/data` request never builds helpers (`prefetch: 'once'`).
 *
 * Its own module, imported lazily by the page, so the page's client graph (which browser tests load)
 * never reaches the server router and env.
 */
export const modelsPageServerSideProps = createServerSideProps<ModelsPageProps>({
  useSSG: true,
  resolver: async ({ ctx, ssg, session, features }) => {
    const plan = ssg
      ? planModelsLandingSeed({
          features,
          query: ctx.query,
          browsingLevel: () =>
            getServerBrowsingLevel({
              canViewNsfw: features?.canViewNsfw ?? false,
              user: session?.user,
            }),
        })
      : null;
    if (!ssg || !plan) return { props: {} };

    await Promise.all([
      ssg.model.getLanding.prefetch(plan.landing),
      ssg.landingSpotlight.getCards.prefetch(plan.spotlight),
      plan.hiddenPreferences
        ? prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features })
        : undefined,
    ]);
    const landingSeed: ModelsLandingSeed = {
      compact: isMobileUserAgent(ctx.req.headers['user-agent']),
    };
    return { props: { landingSeed } };
  },
});
