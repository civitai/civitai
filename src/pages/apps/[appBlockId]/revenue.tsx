import { Anchor, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { NotFound } from '~/components/AppLayout/NotFound';
import { RevenuePanel } from '~/components/AppBlocks/RevenuePanel';
import { AppRowCard } from '~/components/Apps/AppRowCard';
import { AppsPageLayout } from '~/components/Apps/AppsPageLayout';
import { APPS_PAGE_MEASURES } from '~/components/Apps/appsPageWidths';
import { Meta } from '~/components/Meta/Meta';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { isAppDeveloper } from '~/shared/utils/app-blocks-access';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import type { AppLiveStatus } from '~/shared/utils/app-display';
import { getLoginLink } from '~/utils/login-helpers';
import { trpc } from '~/utils/trpc';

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

type AppRow = {
  id: string;
  appName: string | null;
  /** From `getMyApps`; optional so an older API process's rows still render. */
  displayName?: string;
  liveStatus?: AppLiveStatus;
  iconUrl?: string | null;
};

export default function AppRevenuePage() {
  const features = useFeatureFlags();
  const router = useRouter();
  const appBlockId = typeof router.query.appBlockId === 'string' ? router.query.appBlockId : '';

  if (!features.appBlocks) return <NotFound />;

  // The app's metadata, looked up via getMyApps for the owner-check side effect
  // — if the user isn't the app owner the app won't appear in the list and we
  // render notFound. The revenue read itself lives in <RevenuePanel>, which is
  // shared with /apps/revenue so the fabricated-zero guard has a single home.
  const myAppsQuery = trpc.blocks.getMyApps.useQuery(undefined, { enabled: !!appBlockId });

  const myAppsData = myAppsQuery.data as AppRow[] | undefined;
  const thisApp = myAppsData?.find((a) => a.id === appBlockId);
  const ownerCheckDone = !myAppsQuery.isLoading && myAppsData !== undefined;
  // After the owner query lands, if the app isn't in the owner list we fail
  // closed — even if a non-owner guesses the route. Server-side service
  // filtering already prevents data leakage, but the UI notFound makes the
  // intent explicit.
  if (ownerCheckDone && !thisApp) {
    return <NotFound />;
  }
  const appName = thisApp?.displayName ?? thisApp?.appName ?? appBlockId;

  return (
    <>
      <Meta title={`Revenue — ${appName}`} deIndex />
      <AppsPageLayout measure={APPS_PAGE_MEASURES['/apps/[appBlockId]/revenue']}>
        <Stack gap="lg">
          <Text size="sm">
            <Anchor component={Link} href="/apps/revenue">
              ← All apps
            </Anchor>
          </Text>
          <AppRowCard
            name={appName}
            iconUrl={thisApp?.iconUrl}
            status={thisApp?.liveStatus}
            testId="app-revenue-header"
          />

          {/*
            Mounted UNCONDITIONALLY, deliberately NOT gated on
            `myAppsQuery.isLoading`. Gating it serializes two independent reads:
            the panel's `getMyRevenue` cannot start until `getMyApps` resolves,
            adding a whole round-trip plus five aggregates of latency to a money
            screen. On main both queries were issued on the same render behind one
            combined loader — keep that parallelism; the panel owns its own
            loading state.

            Safe because ownership is enforced ABOVE (the `ownerCheckDone &&
            !thisApp` early return) and, decisively, server-side: the revenue
            service scopes every aggregate by `appOwnerUserId`, so a non-owner's
            in-flight query can only ever return their own empty figures. The
            notFound is defence in depth, not what prevents a leak.
          */}
          <RevenuePanel appBlockId={appBlockId} />
        </Stack>
      </AppsPageLayout>
    </>
  );
}
