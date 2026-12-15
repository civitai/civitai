import { useRouter } from 'next/router';
import { NotFound } from '~/components/AppLayout/NotFound';
import { AppAnalyticsPanel } from '~/components/AppBlocks/AppAnalyticsPanel';
import { AppsDashboardTabs, parseAppsDashboardTab } from '~/components/AppBlocks/AppsDashboardTabs';
import { RevenuePanel } from '~/components/AppBlocks/RevenuePanel';
import { Meta } from '~/components/Meta/Meta';
import { DeveloperRateCard } from '~/components/Apps/AppDeveloperTerms/DeveloperRateCard';
import { AppsPageLayout } from '~/components/Apps/AppsPageLayout';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { isAppDeveloper } from '~/shared/utils/app-blocks-access';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { getLoginLink } from '~/utils/login-helpers';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ features, session, ctx }) => {
    // Author-capability gate (Phase B): the dedicated `appBlocksAuthor` flag
    // (Flipt `app-blocks-author`, static fallback mod-only), INDEPENDENT of the
    // marketplace-visibility `appBlocks` flag (which widens to public at GA).
    if (!features?.appBlocksAuthor) return { notFound: true };
    if (!session?.user) {
      return {
        redirect: {
          destination: getLoginLink({ returnUrl: ctx.resolvedUrl }),
          permanent: false,
        },
      };
    }
    if (!isAppDeveloper(session.user, { appBlocksAuthor: features?.appBlocksAuthor })) {
      return { notFound: true };
    }
    return { props: {} };
  },
});

/**
 * The Apps Dashboard. The route stays `/apps/revenue` (the rail entry is labelled
 * "Dashboard") so links to it keep working; `?tab=revenue|analytics` picks the opening tab.
 */
export default function AppBlocksDashboardPage() {
  const features = useFeatureFlags();
  const router = useRouter();
  if (!features.appBlocks) return <NotFound />;

  return (
    <>
      <Meta title="Apps Dashboard — Civitai" deIndex />
      {/*
        🔴 The `subtitle` below is PINNED WHOLE, normalised, by
        `src/components/AppBlocks/__tests__/payout-copy-truthfulness.test.ts`. It used to carry
        the payout sentences; those moved, word for word, into the "How payouts work" popover
        in `RevenuePanel`, where the same test pins them. The guard pins this line too so a
        payout claim cannot drift back onto the page unguarded.

        ⚠️ Keep this comment OUTSIDE the prop's value, and do not spell the prop's name
        followed by an open brace in it: the guard flattens the whole expression to text and
        locates the prop by the first occurrence of that exact spelling.
      */}
      <AppsPageLayout title="Apps Dashboard" subtitle={<>Earnings and analytics for your apps.</>}>
        {features.appDeveloperRateCard && <DeveloperRateCard />}
        <AppsDashboardTabs
          requestedTab={parseAppsDashboardTab(router.query.tab)}
          revenue={<RevenuePanel />}
          analytics={<AppAnalyticsPanel />}
        />
      </AppsPageLayout>
    </>
  );
}
