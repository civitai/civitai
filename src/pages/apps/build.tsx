import { Button } from '@mantine/core';
import { IconSparkles } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { AppLayout } from '~/components/AppLayout/AppLayout';
import { Page } from '~/components/AppLayout/Page';
import { AppAssistantWorkspaceSkeleton } from '~/components/Apps/AppAssistant/AppAssistantWorkspaceSkeleton';
import { AppsPageLayout } from '~/components/Apps/AppsPageLayout';
import { AppsBuildBody, AppsBuildRequestView } from '~/components/Apps/AppsBuildBody';
import { resolveBuildPageAccess } from '~/components/Apps/resolveBuildPageAccess';
import { Meta } from '~/components/Meta/Meta';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { REQUEST_ACCESS_PARAM } from '~/shared/constants/app-access-request.constants';
import { APPS_BUILD_APPS_VIEW, MY_APPS_HREF } from '~/shared/constants/apps-build.constants';
import { isAppDeveloper } from '~/shared/utils/app-blocks-access';

/**
 * Split out of the page chunk: only the assistant view renders it, so a visitor in the build view
 * never downloads it. SSR stays on (the default), so the assistant view's server render still
 * includes the workspace. A client-side navigation into the assistant view waits on the chunk, and
 * shows the skeleton meanwhile.
 */
const AppAssistantWorkspace = dynamic(
  () =>
    import('~/components/Apps/AppAssistant/AppAssistantWorkspace').then(
      (m) => m.AppAssistantWorkspace
    ),
  { loading: () => <AppAssistantWorkspaceSkeleton /> }
);

type AssistantProps = {
  mode: 'assistant';
  /** The account may open dev tunnels, which the live preview runs on. */
  canPreview: boolean;
  /** The hosted sandbox service's base URL, or null when this deployment has none. */
  sandboxUrl: string | null;
  /** The assistant may start read-only subagents. */
  subagents: boolean;
  /** Replies run on the server runner (`appAssistantRemoteRunner`, the runner and the sandbox service configured). */
  remoteRunner: boolean;
  /** App hibernate (`app-hibernate`): sleeping apps, Wake, and the assistant's tools for them. */
  hibernate: boolean;
  /** "Work on this app" (`app-blocks-work-on-app`): `?work=<slug>` opens the app's team copy. */
  workOnApp: boolean;
};
export type AppsBuildPageProps = { mode: 'build' } | { mode: 'request' } | AssistantProps;

/**
 * `/apps/build` — the ONE place to build an app. It replaced `/apps/get-started`, `/apps/mine`
 * and `/apps/assistant` (all 301 here) and absorbed the on-platform half of `/apps/submit`.
 *
 *   assistant — the App Assistant workspace, for a signed-in viewer `canAccessAppAssistant`
 *               admits. An author's app switcher also links "All builds" to the states below.
 *   A · pitch     (not an author)                   — recruit, and request access
 *   B · first-app (author, nothing yet)             — agent card, create
 *   C · workbench (author, has apps or submissions) — the app list + `New app`
 *   request — a SIGNED-IN viewer the gate refuses: the pitch and the Request access panel only
 *             (no build-state data; the shared layout's rail follows their own flags). Signed out, `?request-access=1`
 *             goes to sign-in and back; without it a refused viewer still gets `notFound`.
 *
 * 🔴 THE GATE IS `resolveAppsBuildPageMode`, WHICH THE RAIL'S Build ROW ALSO CALLS. That sharing
 * is the point of the consolidation, not an implementation detail: the routes this replaced each
 * wrote their page gate and their tab gate separately, and they disagreed — a store-visible
 * non-author was offered tabs into two 404s (PR #4668, #3899). Do not add a second flag check to
 * this file. See `resolveBuildPageAccess` for what a refused viewer gets instead of the build
 * surface, and why an admitted signed-out viewer is never sent to log in.
 */
export const getServerSideProps = createServerSideProps<AppsBuildPageProps>({
  useSession: true,
  resolver: async ({ features, session, ctx }) => {
    const access = resolveBuildPageAccess({
      features,
      user: session?.user,
      wantsRequestAccess: ctx.query?.[REQUEST_ACCESS_PARAM] !== undefined,
      returnUrl: ctx.resolvedUrl,
    });
    if (!('assistant' in access)) return access;

    const user = session!.user!;
    const { isAppBlocksDevTunnelEnabled, isAppHibernateEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    const [canPreview, hibernate] = await Promise.all([
      features?.appBlocksAuthor ? isAppBlocksDevTunnelEnabled({ user }) : false,
      isAppHibernateEnabled({ user }),
    ]);

    const { env } = await import('~/env/server');
    const { isAssistantRunnerConfigured } = await import(
      '~/server/services/app-assistant/assistant-runner-tokens'
    );
    // No route CSP: a header CSP persists across the tab's client-side navigations and would block
    // payment and captcha frames on later pages.
    return {
      props: {
        mode: 'assistant',
        canPreview,
        sandboxUrl: env.APP_ASSISTANT_SANDBOX_URL ?? null,
        subagents: !!features?.appAssistantSubagents,
        // The runner refuses to start without its sandbox service; the page needs one too.
        remoteRunner:
          !!features?.appAssistantRemoteRunner &&
          isAssistantRunnerConfigured() &&
          !!env.APP_ASSISTANT_SANDBOX_URL,
        hibernate,
        workOnApp: !!features?.appBlocksWorkOnApp,
      },
    };
  },
});

/**
 * Whether the viewer is an app author: the one term that decides `deIndex` (below) and whether the
 * assistant view's `?view=apps` shows their app list. Shared by the page and its layout, so the two
 * cannot disagree about which view is on screen.
 */
function useIsAppAuthor() {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  return currentUser
    ? isAppDeveloper(currentUser, { appBlocksAuthor: features.appBlocksAuthor })
    : false;
}

/** The assistant view shows the author's app list instead of the workspace. */
function useShowsAppList() {
  const isAuthor = useIsAppAuthor();
  const router = useRouter();
  return isAuthor && router.query.view === APPS_BUILD_APPS_VIEW;
}

export default function AppsBuildPage(props: AppsBuildPageProps) {
  const currentUser = useCurrentUser();

  /**
   * 🔴 `deIndex` IS PER-STATE, AND IT IS THE AUTHOR TERM THAT DECIDES IT — deliberately
   * NOT the full state machine. State A is a recruiting page and SHOULD be indexable; states B
   * and C render a named viewer's own app list and submission history, and the assistant a
   * viewer's own conversation, so none of those may be. `isAuthor` is SSR-frozen, unlike the
   * client-only `getNavSummary` that splits B from C, so the tag a crawler receives is the tag we
   * meant. (Nothing observable changes today: an anonymous crawler holds no store flag and gets
   * `notFound`.)
   */
  const isAuthor = useIsAppAuthor();
  const showApps = useShowsAppList();

  if (props.mode === 'request') {
    // The shared layout, like every /apps page. Its rail follows the viewer's own flags: an
    // account with no store flag gets no rail and no nav query; one with the store (but no build
    // access) gets only the store rows it can use, never Build. Decided from the SSR props, so the
    // first paint is already this view.
    return (
      <>
        <Meta title="Build on Civitai" deIndex />
        <AppsPageLayout title="Build">
          <AppsBuildRequestView />
        </AppsPageLayout>
      </>
    );
  }

  if (props.mode === 'assistant') {
    // The author's app list has no other route since `/apps/mine` redirects here, so the
    // assistant view must not hide it from them: the workspace's app switcher links it
    // ("All builds"), and the list view links back.
    const backToAssistant = showApps ? (
      <Button
        component={Link}
        href="/apps/build"
        variant="default"
        leftSection={<IconSparkles size={16} />}
        data-testid="apps-build-show-assistant"
      >
        App Assistant
      </Button>
    ) : undefined;

    return (
      <>
        <Meta title="Build — Civitai Apps" deIndex />
        <AppsPageLayout
          title="Build"
          subtitle={
            showApps ? undefined : 'Describe an app and the App Assistant builds it with you.'
          }
          actions={backToAssistant}
          workspace={!showApps}
        >
          {showApps ? (
            <AppsBuildBody />
          ) : (
            <AppAssistantWorkspace
              canPreview={props.canPreview}
              sandboxUrl={props.sandboxUrl}
              subagents={props.subagents}
              remoteRunner={props.remoteRunner}
              hibernate={props.hibernate}
              workOnApp={props.workOnApp}
              userId={currentUser?.id ?? null}
              allBuildsHref={isAuthor ? MY_APPS_HREF : undefined}
            />
          )}
        </AppsPageLayout>
      </>
    );
  }

  return (
    <>
      <Meta
        title="Build on Civitai"
        description="Build small web apps that run inside Civitai — with the App Assistant, or with the Civitai CLI and runtime SDK — and publish them to the app store."
        deIndex={isAuthor}
      />
      {/*
        NO `measure` — `/apps/build` takes the FULL container, and it is listed in
        `APPS_FULL_MEASURE_PAGES` for that reason. Two states need it: the workbench renders
        `MyAppsBody`'s table against a measured `SUBMISSIONS_TABLE_MIN_WIDTH` scroll floor of
        1424px (above `APPS_READABLE_MEASURE`'s 1368 ceiling), and the assistant puts a live
        preview beside the chat. See the note on that list in `~/components/Apps/appsPageWidths`.
      */}
      <AppsPageLayout title="Build">
        <AppsBuildBody />
      </AppsPageLayout>
    </>
  );
}

/**
 * No footer in the assistant view: the workspace fills the viewport. Decided from the SSR props, so
 * the server render and the first client paint agree.
 *
 * For the same reason the workspace never scrolls, so a subnav hidden by a scroll inside it would
 * never come back: there it collapses instead, and the workspace grows into its space. Only the
 * workspace: the author's app list (`?view=apps`) scrolls, and a collapsing bar would make it jump.
 */
function AppsBuildLayout({
  mode,
  children,
}: {
  mode: AppsBuildPageProps['mode'];
  children: ReactNode;
}) {
  const showsAppList = useShowsAppList();
  const assistant = mode === 'assistant';
  const workspace = assistant && !showsAppList;
  return (
    <AppLayout footer={assistant ? null : undefined} collapseSubnavWhenHidden={workspace}>
      {children}
    </AppLayout>
  );
}

/** The default export stays a plain function declaration so the `/apps` layout guards can parse it. */
Page(AppsBuildPage, {
  getLayout: (page) => (
    <AppsBuildLayout mode={(page.props as AppsBuildPageProps).mode}>{page}</AppsBuildLayout>
  ),
});
