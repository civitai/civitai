import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import Router from 'next/router';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type { CustomNextPage } from '~/components/AppLayout/Page';

/**
 * `/apps/build`'s RENDER for each view the server can hand it — the half of the gate the SSR
 * matrix (`src/tests/pages/apps/build-page.test.ts`) cannot see. The workspace, the build body and
 * the layout are stand-ins; what is under test is which of them the PAGE mounts, for whom.
 *
 * 🔴 The author's route to their app list exists because `/apps/mine` and `/apps/assistant` both
 * 301 here: an author in the assistant view with no link to it would have no route to it at all.
 * The link is "All builds" in the workspace's app switcher, so the page's half is handing the
 * workspace `allBuildsHref`.
 */

const mocks = vi.hoisted(() => {
  let releaseWorkspace: (() => void) | undefined;
  const workspaceImport = new Promise<void>((resolve) => {
    releaseWorkspace = resolve;
  });
  return {
    user: null as null | { id: number; isModerator: boolean },
    flags: {} as Record<string, boolean>,
    /** The workspace module's import is held until this is called, like a chunk still loading. */
    releaseWorkspace: () => releaseWorkspace?.(),
    workspaceImport,
    /** What the page last asked of `useCollapseSubnavWhenHidden`; null if it never called it. */
    collapse: null as null | boolean,
  };
});

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => mocks.user }));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => mocks.flags,
}));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
// Server-only: the page module's `getServerSideProps` is not under test here.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
// The site shell, mounted by the page's `getLayout` — not by the component rendered here.
vi.mock('~/components/AppLayout/AppLayout', () => ({
  AppLayout: ({ children }: { children: ReactNode }) => children,
  useCollapseSubnavWhenHidden: (enabled: boolean) => {
    mocks.collapse = enabled;
  },
}));
vi.mock('~/components/Apps/AppAssistant/AppAssistantWorkspace', async () => {
  await mocks.workspaceImport;
  return {
    AppAssistantWorkspace: (props: {
      sandboxUrl: string | null;
      remoteRunner?: boolean;
      allBuildsHref?: string;
    }) => (
      <div
        data-testid="workspace"
        data-sandbox={props.sandboxUrl ?? ''}
        data-remote={String(!!props.remoteRunner)}
        data-all-builds={props.allBuildsHref ?? ''}
      />
    ),
  };
});
vi.mock('~/components/Apps/AppsBuildBody', () => ({
  AppsBuildBody: () => <div data-testid="build-body" />,
  AppsBuildRequestView: () => <div data-testid="request-view" />,
}));
vi.mock('~/components/Apps/AppsPageLayout', () => ({
  AppsPageLayout: ({
    title,
    actions,
    workspace,
    children,
  }: {
    title?: ReactNode;
    actions?: ReactNode;
    workspace?: boolean;
    children: ReactNode;
  }) => (
    <div data-testid="layout" data-title={String(title ?? '')} data-workspace={String(!!workspace)}>
      <div data-testid="actions">{actions}</div>
      {children}
    </div>
  ),
}));

const { default: AppsBuildPage } = await import('~/pages/apps/build');
const { AppLayout } = await import('~/components/AppLayout/AppLayout');

const ASSISTANT = {
  mode: 'assistant' as const,
  canPreview: false,
  sandboxUrl: 'https://sandbox.example',
  subagents: false,
  remoteRunner: true,
  hibernate: false,
  workOnApp: false,
};
const MEMBER = { id: 12, isModerator: false };
const MODERATOR = { id: 2, isModerator: true };

const seen = (testId: string) => page.getByTestId(testId).elements().length;

async function renderPage(props: Parameters<typeof AppsBuildPage>[0]) {
  renderWithProviders(<AppsBuildPage {...props} />);
  await expect.element(page.getByTestId('actions')).toBeInTheDocument();
}

beforeEach(() => {
  mocks.user = MEMBER;
  mocks.flags = {};
  mocks.collapse = null;
  (Router as unknown as { query: Record<string, string> }).query = {};
});

/**
 * Runs FIRST, while the workspace import is still held: a client-side navigation into the
 * assistant view waits on the workspace chunk, and the page must show its skeleton meanwhile, not
 * a blank body.
 */
describe('/apps/build — while the workspace chunk loads', () => {
  test('the assistant view shows the workspace skeleton, then the workspace', async () => {
    await renderPage(ASSISTANT);
    await expect.element(page.getByTestId('app-assistant-workspace-skeleton')).toBeInTheDocument();
    expect(seen('workspace')).toBe(0);
    mocks.releaseWorkspace();
    await expect.element(page.getByTestId('workspace')).toBeInTheDocument();
    expect(seen('app-assistant-workspace-skeleton')).toBe(0);
  });
});

describe('/apps/build — which view the page mounts', () => {
  /**
   * The page loads the workspace through `next/dynamic`, whose FIRST mount shows the skeleton
   * until the import resolves, so a view that wrongly mounted it could still pass a "no workspace"
   * check made straight after render. Loading it once first makes every later mount resolve in the
   * same commit, so the absence checks below can see it.
   */
  let workspaceLoaded = false;
  beforeEach(async () => {
    if (workspaceLoaded) return;
    mocks.releaseWorkspace();
    const warm = await renderWithProviders(<AppsBuildPage {...ASSISTANT} />);
    await expect.element(page.getByTestId('workspace')).toBeInTheDocument();
    await warm.unmount();
    workspaceLoaded = true;
  });

  test('🔴 the request view mounts the request view in the layout, and no build body', async () => {
    await renderPage({ mode: 'request' });
    await expect.element(page.getByTestId('request-view')).toBeInTheDocument();
    expect(seen('build-body')).toBe(0);
    expect(seen('workspace')).toBe(0);
  });

  test('the build view mounts the build body and never the workspace', async () => {
    await renderPage({ mode: 'build' });
    expect(seen('build-body')).toBe(1);
    expect(seen('workspace')).toBe(0);
  });

  test('the assistant view mounts the workspace with the server’s props', async () => {
    await renderPage(ASSISTANT);
    await expect
      .element(page.getByTestId('workspace'))
      .toHaveAttribute('data-sandbox', 'https://sandbox.example');
    await expect.element(page.getByTestId('workspace')).toHaveAttribute('data-remote', 'true');
    expect(seen('build-body')).toBe(0);
  });

  test('a NON-author in the assistant view gets no route to an app list, and ?view=apps does nothing', async () => {
    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    expect(seen('workspace')).toBe(1);
    await expect.element(page.getByTestId('workspace')).toHaveAttribute('data-all-builds', '');
    expect(seen('build-body')).toBe(0);
  });

  /**
   * 🔴 The app list is reached through the workspace's app switcher ("All builds"), so the page
   * hands the workspace its href, and the header carries no separate "My builds" button: one
   * control picks or manages apps.
   */
  test('🔴 an author in the assistant view can reach their app list, through the app switcher', async () => {
    mocks.flags = { appBlocksAuthor: true };
    await renderPage(ASSISTANT);
    await expect
      .element(page.getByTestId('workspace'))
      .toHaveAttribute('data-all-builds', '/apps/build?view=apps');
    // No standalone header button: the actions slot is empty, by role and by name.
    expect(page.getByTestId('actions').element().childElementCount).toBe(0);
    expect(page.getByRole('link', { name: 'My builds' }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'My builds' }).elements()).toHaveLength(0);
  });

  /**
   * 🔴 The assistant view asks the layout for its `workspace` form (the title row's slot for the
   * app switcher; on a phone, no subtitle and a tight gap), and the list view does not. What that
   * form looks like on a phone is measured in `AppAssistantWorkspace.geometry.test.tsx`.
   */
  test('🔴 the assistant view uses the workspace layout titled Build; the list view does not', async () => {
    mocks.flags = { appBlocksAuthor: true };
    await renderPage(ASSISTANT);
    await expect.element(page.getByTestId('layout')).toHaveAttribute('data-workspace', 'true');
    await expect.element(page.getByTestId('layout')).toHaveAttribute('data-title', 'Build');

    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    await expect.element(page.getByTestId('build-body')).toBeInTheDocument();
    const layouts = page.getByTestId('layout').elements();
    expect(layouts.at(-1)!.getAttribute('data-workspace')).toBe('false');
  });

  /**
   * 🔴 THE COHORT EVERY "My builds" LINK IS POINTED AT `?view=apps` FOR: a NON-moderator author who
   * also holds the App Assistant. The server hands them the assistant view, so a bare
   * `/apps/build` opens the assistant; `?view=apps` must open their app list instead.
   */
  test('🔴 an assistant-holding author (not a moderator) with ?view=apps gets the app list', async () => {
    mocks.user = MEMBER;
    mocks.flags = { appBlocksAuthor: true };
    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    expect(seen('build-body')).toBe(1);
    expect(seen('workspace')).toBe(0);
    await expect
      .element(page.getByTestId('apps-build-show-assistant'))
      .toHaveAttribute('href', '/apps/build');
  });

  test('🔴 …and ?view=apps shows it, with a way back to the assistant', async () => {
    mocks.user = MODERATOR; // moderators are authors by floor
    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    expect(seen('build-body')).toBe(1);
    expect(seen('workspace')).toBe(0);
    await expect
      .element(page.getByTestId('apps-build-show-assistant'))
      .toHaveAttribute('href', '/apps/build');
  });
});

/**
 * 🔴 Only the workspace gives the hidden subnav's space away: it fills the screen and never
 * scrolls, so a bar that kept its box would leave an empty band above it for good. The author's
 * app list (the assistant view's `?view=apps`) scrolls, so there the bar slides as on every other
 * page. The page asks for it itself; what that does is measured in
 * `MainContent.collapseSubnavWhenHidden.geometry.test.tsx`.
 */
describe('/apps/build — the subnav collapse it asks for', () => {
  beforeEach(() => mocks.releaseWorkspace());

  test.each([
    ['assistant', true, ASSISTANT],
    ['build', false, { mode: 'build' as const }],
    ['request', false, { mode: 'request' as const }],
  ])('the %s view: useCollapseSubnavWhenHidden(%s)', async (_view, collapse, props) => {
    await renderPage(props);
    expect(mocks.collapse).toBe(collapse);
  });

  test("🔴 an author's app list (?view=apps) does not collapse it", async () => {
    mocks.flags = { appBlocksAuthor: true };
    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    expect(mocks.collapse).toBe(false);
    // The control: the same viewer and query show the list, not the workspace.
    expect(seen('build-body')).toBe(1);
    expect(seen('workspace')).toBe(0);
  });

  test('a non-author with ?view=apps still gets the workspace, so it does collapse', async () => {
    (Router as unknown as { query: Record<string, string> }).query = { view: 'apps' };
    await renderPage(ASSISTANT);
    expect(mocks.collapse).toBe(true);
    await expect.element(page.getByTestId('workspace')).toBeInTheDocument();
  });

  /**
   * 🔴 `getLayout` returns `AppLayout` itself, the element `_app` renders in the same place for a
   * page without one. So React keeps the one site layout (header, scroller, chat, adhesive ad)
   * across a client navigation between `/apps/build` and any default-layout page, instead of
   * tearing it down and building a new one. Same type, same position: the reconciler's own rule.
   */
  test.each([
    ['assistant', ASSISTANT],
    ['build', { mode: 'build' as const }],
    ['request', { mode: 'request' as const }],
  ])('the %s view: getLayout returns AppLayout as its root', (_view, props) => {
    const layout = (AppsBuildPage as CustomNextPage).getLayout!(<AppsBuildPage {...props} />);
    expect(layout.type).toBe(AppLayout);
  });
});
