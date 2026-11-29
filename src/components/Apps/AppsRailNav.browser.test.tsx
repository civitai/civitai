import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import Router from 'next/router';
import {
  activeAppsSection,
  getAppsSectionHref,
  isActiveAppsRoute,
  visibleAppsSections,
  type AppsNavContext,
  type AppsNavSummary,
  type AppsSection,
} from '~/components/Apps/apps-sections';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

/**
 * The `/apps/*` LEFT RAIL — conditional section visibility, the `< 2` collapse, the
 * navigation landmark, and active-route highlighting.
 *
 * 🔴 THIS FILE IS THE PORT OF `AppsSubNav.browser.test.tsx`, AND THE PORT CHANGED WHAT
 * IT RENDERS RATHER THAN WHAT IT CLAIMS. The horizontal tab strip became a vertical
 * rail, so three things moved and everything else is carried over verbatim:
 *
 *   • the REGISTRY moved from `SUB_NAV_LINKS` (module-private in `AppsSubNav.tsx`) to
 *     the exported `appsSections` (`apps-sections.ts`), so the visibility predicates can
 *     be driven directly here instead of through a presentational component's props;
 *   • the `< 2 sections ⇒ render nothing` COLLAPSE moved from the view into
 *     `AppsPageLayout`, because the layout also has to stop reserving the rail's 292px of
 *     horizontal chrome. So this file renders the REAL `AppsPageLayout` with the data
 *     hook stubbed, rather than a presentational view in isolation — which exercises the
 *     collapse where it now lives instead of re-implementing it in a fixture;
 *   • the ROLE changed. Tabs were `role="tab"` with `aria-selected`; rail entries are
 *     plain anchors in a `<nav>` landmark, so they are `role="link"` with
 *     `aria-current="page"`. The keyboard block that pinned
 *     `activateTabWithKeyboard={false}` is GONE and is not replaced — see the note on
 *     `AppsRailNavView`: Mantine's roving-tabindex handler was what made arrow keys
 *     navigate, and a list of anchors has no such handler, so the defect is structurally
 *     absent rather than suppressed by a prop. There is nothing left to assert about it.
 *
 * TWO input objects, on purpose (they have different provenance and different
 * hydration behaviour — see the type docs):
 *   - `summary`  — the `blocks.getNavSummary` booleans (client-only, revealed
 *                  post-mount).
 *   - `context`  — viewer CAPABILITIES resolved from SSR-seeded values
 *                  (`isAuthor`, `canBuild`, `canSeeStore`), safe on the first paint.
 *
 * NOTE: this env does not load `@mantine/core/styles.css`, so we assert
 * presence / ARIA attributes / href — never computed styles.
 */

const NONE: AppsNavSummary = {
  hasInstalls: false,
  hasActivity: false,
  hasSubmissions: false,
  hasApprovedApps: false,
  isReviewer: false,
  hasEditableApps: false,
  hasPendingInvites: false,
};

const ALL: AppsNavSummary = {
  hasInstalls: true,
  hasActivity: true,
  hasSubmissions: true,
  hasApprovedApps: true,
  isReviewer: true,
  hasEditableApps: true,
  hasPendingInvites: true,
};

/**
 * Sees the store, may reach `/apps/build`, and may AUTHOR (mod, or a non-mod holding
 * `appBlocksAuthor`) — today's live moderator / `app-dev-testers` shape.
 */
const AUTHOR: AppsNavContext = {
  isAuthor: true,
  canBuild: true,
  canSeeStore: true,
  isSignedIn: true,
};
/**
 * A store-visible NON-author who may still reach `/apps/build`: `canAccessAppsBuild`'s
 * `appBlocksGetStarted` disjunct. The cohort the recruiting pitch (state A) exists for.
 */
const BUILDER: AppsNavContext = {
  isAuthor: false,
  canBuild: true,
  canSeeStore: true,
  isSignedIn: true,
};
/**
 * The widened store-visibility tester cohort: sees the store, cannot author and cannot
 * build (no `appBlocksGetStarted`). This USED to be the live `< 2` collapse cohort
 * (Marketplace alone); since `/apps` became the "My apps" home, store access lights two
 * rows — My apps and Marketplace — so the rail renders for them.
 */
const NOT_AUTHOR: AppsNavContext = {
  isAuthor: false,
  canBuild: false,
  canSeeStore: true,
  isSignedIn: true,
};
/**
 * No store access at all. `canBuild` is `false` here BY CONSTRUCTION, not by choice:
 * `canAccessAppsBuild` ANDs `hasAppsStoreAccess`, so `{canBuild: true, canSeeStore:
 * false}` is a shape the container cannot produce.
 */
const NO_STORE: AppsNavContext = {
  isAuthor: false,
  canBuild: false,
  canSeeStore: false,
  isSignedIn: true,
};

/**
 * 🔴 THE DATA HOOK IS STUBBED; THE LAYOUT AND THE RAIL ARE REAL. That split is what lets
 * this file drive the predicates directly (through `visibleAppsSections`, the registry's
 * own filter) while still exercising the production collapse and the production markup.
 * Stubbing the RAIL instead would leave both untested here.
 */
const state: { sections: AppsSection[] } = { sections: [] };
vi.mock('~/components/Apps/useAppsNavSections', () => ({
  useAppsNavSections: () => state.sections,
}));

const { AppsPageLayout } = await import('~/components/Apps/AppsPageLayout');

/**
 * 🔴 RENDER BARRIER — required for every "this renders NOTHING" assertion here.
 *
 * `render()` mounts through a React 18 concurrent root, so the DOM is committed on a
 * LATER task, not synchronously. A bare `expect(locator.elements()).toHaveLength(0)`
 * straight after `renderWithProviders` therefore observes an EMPTY container and passes
 * no matter what the component does — structurally unfailable. Caught by mutation on the
 * tab-strip original: deleting the `< 2` hide left the collapse tests GREEN until the
 * barrier was added. The layout's own `children` slot IS the barrier here, so every
 * render below gets one for free.
 */
const RENDER_BARRIER = 'render-barrier';
async function awaitCommit() {
  await expect.element(page.getByTestId(RENDER_BARRIER)).toBeInTheDocument();
}

/**
 * 🔴 EVERY RENDER SETS A DESKTOP VIEWPORT FIRST, AND IT IS NOT OPTIONAL HERE.
 * `AppsPageLayout.module.scss` hides the rail with `display: none` below
 * `APPS_RAIL_MIN_VIEWPORT` (1300) and shows the section switcher instead — that is the
 * whole responsive mechanism, and it is CSS rather than a hook precisely so the server
 * and the first client paint agree. A browser-mode iframe defaults NARROWER than 1300,
 * so without this every `getByRole('link', …)` below resolves nothing: the anchors are in
 * the DOM but are not in the accessibility tree, and the failure reads as "the rail did
 * not render" when the rail rendered correctly for the width it was given. Measured: 39
 * tests failed this way before the viewport was set.
 *
 * The NARROW form is exercised deliberately in its own block at the end of this file.
 */
async function renderNav(summary: AppsNavSummary, context: AppsNavContext, currentPath: string) {
  await page.viewport(1440, 900);
  state.sections = visibleAppsSections(summary, context);
  // The scaffold's `next/router` mock is a mutable singleton — `useRouter()` hands back
  // this same object — so the rail's `router.pathname` read is driven by assignment.
  (Router as unknown as { pathname: string }).pathname = currentPath;
  renderWithProviders(
    <AppsPageLayout>
      <div data-testid={RENDER_BARRIER} />
    </AppsPageLayout>
  );
}

/** The rail's `<nav>`, or null when the collapse removed it. */
function navEl(): HTMLElement | null {
  return document.querySelector('nav[aria-label="App sections"]');
}

function link(name: string) {
  return page.getByRole('link', { name });
}

/** The section labels currently in the rail, in DOM order. */
function renderedSections(): string[] {
  const nav = navEl();
  if (!nav) return [];
  return Array.from(nav.querySelectorAll('a')).map((el) => (el.textContent ?? '').trim());
}

/**
 * The group HEADINGS currently in the rail, in DOM order.
 *
 * ⚠️ SELECTED BY `data-apps-chrome="rail-group-heading"`, NOT BY "every non-anchor child
 * of the nav". The older form was a claim about DEPTH as well as about headings: the first
 * group's heading now shares a row with the rail's collapse toggle, so it sits one level
 * down inside a wrapper and the structural filter would have reported the WRAPPER (whose
 * text happens to match, so it would have kept passing while measuring a different node).
 */
function renderedGroups(): string[] {
  const nav = navEl();
  if (!nav) return [];
  return Array.from(nav.querySelectorAll('[data-apps-chrome="rail-group-heading"]'))
    .map((el) => (el.textContent ?? '').trim())
    .filter(Boolean);
}

describe('the rail renders the conditional section set', () => {
  test('My apps + Build + Marketplace are present for an author with an all-false summary', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('My apps')).toBeInTheDocument();
    await expect.element(link('Marketplace')).toBeInTheDocument();
    await expect.element(link('Build')).toBeInTheDocument();
  });

  /**
   * 🔴 THE RETIRED-LABEL GUARD. "Build apps", "Create" and "My apps" were three separate
   * rows until the `/apps/build` consolidation folded them into one. ("My apps" has since
   * come BACK as a different row — the viewer's app home at `/apps` — so it is no longer a
   * retired label; the home row's href is pinned below instead.) A partial revert —
   * re-adding any one of those rows beside the new "Build" — is the most likely way this
   * table regresses, and every other test in this file would stay green through it
   * (they assert what IS rendered, never what is not). Asserted against the FULLEST
   * context + summary the registry can be given, so a re-added row cannot hide behind an
   * unlucky fixture.
   */
  test('🔴 the retired entries are gone: no Build apps / Create / My submissions', async () => {
    await renderNav(ALL, AUTHOR, '/apps');
    // Positive control first: the rail IS rendered and fully populated, so the absences
    // below are observations rather than a consequence of an empty container.
    await expect.element(link('Build')).toBeInTheDocument();
    await expect.element(link('Review')).toBeInTheDocument();
    for (const retired of ['Build apps', 'Create', 'My submissions', 'Submit']) {
      expect(renderedSections(), `an entry named "${retired}" is still rendered`).not.toContain(
        retired
      );
    }
  });

  test('the Build entry points at /apps/build (the consolidated route)', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(link('Build').element().getAttribute('href')).toBe('/apps/build');
  });

  test('the Build entry renders its icon (create affordance)', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(link('Build').element().querySelector('svg')).not.toBeNull();
  });

  test('with an all-false summary the conditional entries are hidden', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build']);
  });

  test('Activity shows when hasInstalls', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, AUTHOR, '/apps');
    await expect.element(link('Activity')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Marketplace', 'Build']);
  });

  /**
   * 🔴 THE ROW-LEVEL HALF OF THE `hasActivity` FIX, AND THE ASSERTION THAT MATTERS: a
   * viewer with ACTIVITY and ZERO INSTALLS must get the entry.
   *
   * That viewer is not hypothetical, they are the cohort `/apps/installed` →
   * `/apps/activity` was renamed for. A full-page app (`/apps/run/<slug>`) is STATELESS by
   * design, so someone who only runs page apps has generations, scope-gated API calls and
   * Buzz spends in the feed, and `hasInstalls: false` forever. The row shipped as
   * `visible: (s) => s.hasInstalls`, which is dark for exactly them while `/apps/activity`
   * (gated on `appBlocks || appBlocksPages`) serves them.
   *
   * 🔴 RED WITHOUT THE PREDICATE, AND FOR THIS TEST'S OWN REASON. Restore
   * `visible: (s) => s.hasInstalls` and this fails on the `expect.element` timing out —
   * no Activity entry renders — while `Activity shows when hasInstalls` above stays
   * green. A test that only asserted the summary FIELD exists could not tell those two
   * implementations apart.
   */
  test('🔴 Activity shows for hasActivity with NO installs (the page-app cohort)', async () => {
    await renderNav({ ...NONE, hasActivity: true }, NOT_AUTHOR, '/apps');
    await expect.element(link('Activity')).toBeInTheDocument();
    // …and it is the ONLY conditional entry this summary lights, so the pass cannot be a
    // row that became unconditional.
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Marketplace']);
  });

  test('NEGATIVE CONTROL: neither installs nor activity ⇒ no Activity entry', async () => {
    await renderNav(
      { ...NONE, hasInstalls: false, hasActivity: false, isReviewer: true },
      AUTHOR,
      '/apps'
    );
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedSections()).not.toContain('Activity');
  });

  /**
   * 🔴 `hasSubmissions` and `hasEditableApps` must light NO entry at all.
   *
   * They are deliberately absent from the Build row's predicate even though they decide
   * what `/apps/build` RENDERS (`resolveAppsBuildState` reads both), because they arrive
   * from the client-only `getNavSummary` — an entry that appeared after mount is exactly
   * the hydration mismatch this surface already survived once. Wiring either flag back
   * into the table fails HERE, and the pinned literal is what makes it fail: a mutant
   * adding `|| s.hasSubmissions` to Build would otherwise be invisible for an author (who
   * already has Build) and for a viewer with no summary flags.
   */
  test('🔴 hasSubmissions / hasEditableApps light NO entry (the Build row must not read them)', async () => {
    await renderNav({ ...NONE, hasSubmissions: true, hasEditableApps: true }, NOT_AUTHOR, '/apps');
    // This viewer qualifies for the two store rows only (My apps + Marketplace), so the
    // pinned literal is itself the assertion: neither summary flag added an entry. The next
    // test is its positive control.
    await expect.element(link('Marketplace')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace']);
  });

  test('POSITIVE CONTROL: a summary flag that IS wired (hasInstalls) does light an entry', async () => {
    await renderNav(
      { ...NONE, hasSubmissions: true, hasEditableApps: true, hasInstalls: true },
      NOT_AUTHOR,
      '/apps'
    );
    await expect.element(link('Activity')).toBeInTheDocument();
    // …and STILL no entry from the two unwired flags, so the pinned literal catches a
    // mutant that wires either of them in.
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Marketplace']);
  });

  test('Revenue shows ONLY when hasApprovedApps', async () => {
    await renderNav({ ...NONE, hasApprovedApps: true }, AUTHOR, '/apps');
    await expect.element(link('Revenue')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Revenue', 'Marketplace', 'Build']);
  });

  test('Review shows ONLY when isReviewer', async () => {
    await renderNav({ ...NONE, isReviewer: true }, AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build', 'Review']);
  });

  test('an all-true summary + a full-capability viewer shows every entry, in registry order', async () => {
    await renderNav(ALL, AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    // Pinned as an ORDERED literal, not a presence loop: order is a real property of this
    // nav (home → manage → revenue → discovery → build → moderate) and a presence loop
    // cannot see a row that moved.
    //
    // 🔴 `Build` SITS SECOND-TO-LAST, and this literal is what makes that a checked fact
    // rather than a claim in a comment. It is the narrowest-audience entry here, so
    // leading with it put the smallest cohort's destination in the position that reads as
    // "what this nav is for".
    expect(renderedSections()).toEqual([
      'My apps',
      'Activity',
      'Invites',
      'Revenue',
      'Marketplace',
      'Build',
      'Review',
    ]);
  });

  // 🔴 THE THREE PURELY SUMMARY-DRIVEN PREDICATES ARE UNCHANGED BY THE VIEWER
  // CAPABILITIES. THREE rows read `context` — `Build`, `Marketplace` and `Invites` — and
  // the three asserted below still read the summary alone. Asserted against a viewer with
  // NO capability but store access, so a predicate that accidentally picked up `isAuthor`
  // or `canBuild` (e.g. `(s, c) => c.isAuthor && s.hasInstalls`) fails here even though
  // the author-context tests above would stay green.
  //
  // 🔴 Do NOT "simplify" `Invites` back to a summary-only predicate. It and the retired
  // "My apps" were exactly that until a merge with main silently reverted them: main
  // widened `visible` to `(summary, context)`, a branch had added both against the OLD
  // one-argument signature, and git merged the two edits with no conflict. It compiled
  // and the whole suite passed while both entries were un-gated.
  test('the three summary-driven entries are independent of isAuthor/canBuild', async () => {
    await renderNav(ALL, NOT_AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Revenue', 'Marketplace', 'Review']);
  });
});

/**
 * 🔴 THE GROUP HEADINGS — the rail's one genuinely NEW affordance, and the only place
 * this port adds a claim rather than carrying one over.
 *
 * A horizontal strip had no room to name its phases, so `SUB_NAV_LINKS` carried its
 * ordering rule in prose ("discovery → manage → revenue → build → moderate"). The rail
 * renders those phases as headings. The risk that introduces is a heading with nothing
 * under it: a group whose every section is invisible for this viewer must not render its
 * own label into an otherwise-empty gap.
 */
describe('the rail groups sections, and never renders an empty group', () => {
  test('a full-capability viewer sees all four groups, in registry order', async () => {
    await renderNav(ALL, AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedGroups()).toEqual(['Yours', 'Discover', 'Build', 'Moderate']);
  });

  test('🔴 a group with no visible section renders NO heading', async () => {
    // My apps + Marketplace + Build only: `Moderate` has nothing in it.
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build']);
    expect(renderedGroups()).toEqual(['Yours', 'Discover', 'Build']);
  });
});

/**
 * 🔴 THE BUILD ENTRY IS GATED ON `canBuild` — i.e. on `canAccessAppsBuild`, the SHARED
 * predicate `/apps/build`'s own `getServerSideProps` calls (`resolveBuildPageAccess`).
 *
 * Both directions are asserted, because asserting only the absence passes on an entry
 * that renders for nobody and only the presence passes on one that renders for
 * everybody.
 */
describe('Build is gated on canBuild', () => {
  test('Build is HIDDEN for a store-visible viewer who cannot build', async () => {
    // The install is kept from when Marketplace alone could not clear the `< 2` floor; it
    // still proves Build stays hidden beside a summary-lit row.
    await renderNav({ ...NONE, hasInstalls: true }, NOT_AUTHOR, '/apps');
    await expect.element(link('Marketplace')).toBeInTheDocument();
    await expect.element(link('Activity')).toBeInTheDocument();
    expect(renderedSections()).not.toContain('Build');
  });

  test('Build is VISIBLE when canBuild is held', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(link('Build').element().getAttribute('href')).toBe('/apps/build');
  });

  test('a viewer without canBuild gets no Build entry even with every summary flag true', async () => {
    // 🔴 The summary can never substitute for the capability. `hasSubmissions` /
    // `hasEditableApps` describe someone who has genuinely built something, and it is
    // still not enough — the page's gate is what decides, and it does not read them.
    await renderNav(ALL, NOT_AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedSections()).not.toContain('Build');
  });

  test('canBuild WITHOUT the author capability is enough (the get-started disjunct)', async () => {
    // `canAccessAppsBuild` is `store && (isAppDeveloper || appBlocksGetStarted)`, so a
    // non-author holding the get-started flag gets the entry. Fails if the row is
    // "simplified" to `c.isAuthor`.
    await renderNav(NONE, BUILDER, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build']);
  });
});

describe('the App Assistant has no row of its own — it lives on Build', () => {
  test('a full author sees Build and no App Assistant entry, and nothing links to /apps/assistant', async () => {
    // `/apps/assistant` 301s to `/apps/build`, which renders the workspace itself. A row of its
    // own would be a link into a redirect.
    await renderNav(ALL, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual([
      'My apps',
      'Activity',
      'Invites',
      'Revenue',
      'Marketplace',
      'Build',
      'Review',
    ]);
    expect(document.querySelector('a[href^="/apps/assistant"]')).toBeNull();
  });
});

/**
 * 🔴 THE MARKETPLACE ROW IS STORE-GATED — THE EXPOSURE THAT GATING CLOSED.
 *
 * It was `visible: () => true` while `/apps` gates on `resolveAppsPageAccess`
 * (`hasAppsStoreAccess`), a mismatch documented on three files and left open ON PURPOSE:
 * closing it used to drop the get-started-only cohort to ONE entry, where the `< 2`
 * collapse deletes the whole nav, so the exposure was the lesser evil. "Build" becoming
 * store-gated (`canAccessAppsBuild` ANDs `hasAppsStoreAccess`) removed that objection.
 *
 * 🔴 THE PAIR IS THE TEST. A bare "no Marketplace for `canSeeStore: false`" would also
 * pass on a row that renders for nobody, so the SAME summary is rendered against the SAME
 * viewer with ONLY `canSeeStore` moved.
 *
 * ⚠️ HONEST ABOUT THE FIXTURE: the data hook cannot produce "no store access + a populated
 * summary" (the `getNavSummary` query is `enabled` on `appBlocks`, one of the store
 * disjuncts), and it returns `[]` outright for a viewer with no store access. Two summary
 * flags are used here purely so the rail clears the `< 2` floor and the MISSING ROW is
 * observable at all — this is a test of the ROW predicate. The container-level claim (no
 * store access ⇒ no rail whatsoever) is pinned in `AppsRailNav.storeGate.browser.test.tsx`.
 */
describe('Marketplace is gated on canSeeStore', () => {
  const TWO_SUMMARY_SECTIONS: AppsNavSummary = { ...NONE, hasInstalls: true, isReviewer: true };

  test('🔴 canSeeStore=false ⇒ NO Marketplace entry (was `visible: () => true`)', async () => {
    await renderNav(TWO_SUMMARY_SECTIONS, NO_STORE, '/apps');
    // Positive control: the rail renders, on the two summary-driven rows.
    await expect.element(link('Activity')).toBeInTheDocument();
    await expect.element(link('Review')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['Activity', 'Review']);
  });

  test('🔴 DISCRIMINATING CONTROL: the same viewer WITH canSeeStore does get Marketplace', async () => {
    await renderNav(TWO_SUMMARY_SECTIONS, NOT_AUTHOR, '/apps');
    await expect.element(link('Marketplace')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Marketplace', 'Review']);
    expect(link('Marketplace').element().getAttribute('href')).toBe('/apps/store');
    expect(link('My apps').element().getAttribute('href')).toBe('/apps');
  });
});

/**
 * 🔴 THE `< 2` COLLAPSE, AFTER THE HOME/STORE SPLIT.
 *
 * It used to be reached by a store-visible non-author with an empty summary and no
 * `canBuild` — Marketplace alone. `/apps` is now that viewer's "My apps" home, gated on the
 * SAME store access, so they hold two entries and the rail renders. The floor now bites
 * only a viewer with ONE summary-driven entry and no store access.
 *
 * 🔴 IT IS ASSERTED HERE AGAINST THE REAL `AppsPageLayout`, WHICH IS WHERE THE RULE LIVES.
 * As a rail it saves 292px of every apps page's WIDTH, a regression worth catching.
 */
describe('the collapse, and what clears it', () => {
  test('🔴 a store-visible non-author with an EMPTY summary now gets a rail: My apps + Marketplace', async () => {
    await renderNav(NONE, NOT_AUTHOR, '/apps');
    await expect
      .element(page.getByRole('navigation', { name: 'App sections' }))
      .toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace']);
  });

  test('🔴 a SIGNED-OUT store-visible non-author gets Marketplace alone, so NO rail', async () => {
    await renderNav(NONE, { ...NOT_AUTHOR, isSignedIn: false }, '/apps/store');
    await awaitCommit(); // without this the assertions below cannot fail — see RENDER_BARRIER
    expect(page.getByRole('navigation', { name: 'App sections' }).elements()).toHaveLength(0);
    expect(renderedSections()).toEqual([]);
  });

  test('POSITIVE CONTROL: the SAME viewer signed in gets My apps + Marketplace', async () => {
    await renderNav(NONE, { ...NOT_AUTHOR, isSignedIn: true }, '/apps/store');
    await expect.element(link('My apps')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace']);
  });

  test('🔴 ONE qualifying entry (no store access, one summary row) still renders NO rail', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, NO_STORE, '/apps/activity');
    await awaitCommit(); // without this the assertions below cannot fail — see RENDER_BARRIER
    expect(page.getByRole('navigation', { name: 'App sections' }).elements()).toHaveLength(0);
    expect(renderedSections()).toEqual([]);
  });

  test('🔴 …and the page BODY still renders (the collapse removes chrome, not content)', async () => {
    // As a rail the collapse decides the body's WIDTH, so "renders nothing" has to mean
    // the chrome only.
    await renderNav({ ...NONE, hasInstalls: true }, NO_STORE, '/apps/activity');
    await awaitCommit();
    expect(document.querySelector('[data-apps-chrome="rail"]')).toBeNull();
    expect(document.querySelector('[data-apps-chrome="sections-fallback"]')).toBeNull();
    expect(document.querySelector('[data-apps-chrome="sections-trigger"]')).toBeNull();
  });

  test('POSITIVE CONTROL: a second summary row brings the rail back for that same viewer', async () => {
    await renderNav({ ...NONE, hasInstalls: true, isReviewer: true }, NO_STORE, '/apps/activity');
    await expect
      .element(page.getByRole('navigation', { name: 'App sections' }))
      .toBeInTheDocument();
    expect(renderedSections()).toEqual(['Activity', 'Review']);
  });

  test('canBuild adds Build for the same store-visible viewer', async () => {
    // Identical summary and identical `isAuthor`/`canSeeStore` — ONLY `canBuild` moves.
    await renderNav(NONE, BUILDER, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build']);
  });

  test('the Build entry points at /apps/build, NOT the retired /apps/get-started', async () => {
    await renderNav(NONE, BUILDER, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    // `/apps/get-started` is deleted and 301s to `/apps/build`; an entry still pointing at
    // it would send every click through a redirect. Read from the RENDERED anchors, so a
    // row that kept the old href under any label is caught.
    const hrefs = Array.from(navEl()!.querySelectorAll('a')).map((el) => el.getAttribute('href'));
    expect(hrefs).toEqual(['/apps', '/apps/store', '/apps/build']); // non-empty: the check below can fail
    expect(hrefs).not.toContain('/apps/get-started');
  });

  test('🔴 My apps leads; Build sits SECOND-TO-LAST, before Review — not first', async () => {
    await renderNav(ALL, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    const sections = renderedSections();
    expect(sections[0]).toBe('My apps');
    expect(sections[sections.length - 2]).toBe('Build');
    expect(sections[sections.length - 1]).toBe('Review');
  });

  test('a summary flag adds its row beside the two store rows (one install, no canBuild)', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, NOT_AUTHOR, '/apps');
    await expect
      .element(page.getByRole('navigation', { name: 'App sections' }))
      .toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Activity', 'Marketplace']);
  });

  // 🔴 NEGATIVE CONTROL for the counts above: a non-author must still NOT get Invites,
  // however full their summary is, so a conditional row that became `() => true` fails.
  test('NEGATIVE CONTROL: the conditional entries are still conditional', async () => {
    await renderNav(ALL, BUILDER, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(renderedSections()).toEqual([
      'My apps',
      'Activity',
      'Revenue',
      'Marketplace',
      'Build',
      'Review',
    ]);
  });
});

describe('navigation landmark and anchor semantics', () => {
  // HIGH-severity a11y regression the original audit flagged on the tab strip: the Tabs
  // conversion dropped the `role="navigation"` landmark, leaving a bare `role="tablist"`
  // (an ARIA anti-pattern for cross-page navigation). The rail keeps the landmark, and
  // has no tablist to confuse it with.
  test('the rail is exposed as a `navigation` landmark named "App sections"', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    const nav = page.getByRole('navigation', { name: 'App sections' });
    await expect.element(nav).toBeInTheDocument();
    expect(nav.element().tagName.toLowerCase()).toBe('nav');
  });

  test('🔴 there is NO tablist any more — the entries are plain anchors', async () => {
    // The port's own claim. The strip needed `activateTabWithKeyboard={false}` to stop
    // Mantine's roving-tabindex handler synthesising a click (a full page navigation) on
    // every arrow key. A list of anchors has no such handler, so that defect is
    // structurally absent rather than suppressed — which is only true while nothing here
    // is a tab.
    await renderNav(ALL, AUTHOR, '/apps');
    await expect.element(link('Review')).toBeInTheDocument();
    expect(page.getByRole('tablist').elements()).toHaveLength(0);
    expect(page.getByRole('tab').elements()).toHaveLength(0);
    for (const el of navEl()!.querySelectorAll('a')) {
      expect(el.tagName.toLowerCase()).toBe('a');
      expect(el.getAttribute('href')).toBeTruthy();
    }
  });

  test('Enter/Space still activate: the focused entry is a real anchor with the right href', async () => {
    // We don't fire Enter (it would trigger a real navigation in browser mode); instead
    // we assert the keyboard-activation contract structurally — the focusable element IS
    // the `<a href>` the route points at, so native anchor activation navigates
    // correctly.
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('Build')).toBeInTheDocument();
    const build = link('Build').element() as HTMLElement;
    build.focus();
    expect(document.activeElement).toBe(build);
    expect(build.tagName.toLowerCase()).toBe('a');
    expect(build.getAttribute('href')).toBe('/apps/build');
  });
});

describe('the active entry reflects the current route', () => {
  const current = (name: string) => link(name).element().getAttribute('aria-current');

  test('the current route is the current entry (aria-current=page)', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, AUTHOR, '/apps/activity');
    await expect.element(link('Activity')).toBeInTheDocument();
    expect(current('Activity')).toBe('page');
  });

  test('/apps (My apps) is NOT current on a child route — exact-match guard', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, AUTHOR, '/apps/activity');
    await expect.element(link('Activity')).toBeInTheDocument();
    expect(current('My apps')).toBeNull();
    expect(current('Marketplace')).toBeNull();
  });

  test('🔴 My apps — and ONLY My apps — is current on the exact /apps route', async () => {
    await renderNav(NONE, AUTHOR, '/apps');
    await expect.element(link('My apps')).toBeInTheDocument();
    expect(current('My apps')).toBe('page');
    expect(current('Marketplace')).toBeNull();
    expect(current('Build')).toBeNull();
  });

  test('🔴 Marketplace is current on /apps/store, and My apps is not', async () => {
    await renderNav(NONE, AUTHOR, '/apps/store');
    await expect.element(link('Marketplace')).toBeInTheDocument();
    expect(current('Marketplace')).toBe('page');
    expect(current('My apps')).toBeNull();
  });

  test('🔴 a store DETAIL page lights neither My apps nor Marketplace', async () => {
    await renderNav(NONE, AUTHOR, '/apps/store-preview/[slug]');
    await expect.element(link('Marketplace')).toBeInTheDocument();
    expect(current('Marketplace')).toBeNull();
    expect(current('My apps')).toBeNull();
  });

  test('the Build entry is current on /apps/build (and Marketplace is not)', async () => {
    await renderNav(NONE, AUTHOR, '/apps/build');
    await expect.element(link('Build')).toBeInTheDocument();
    expect(current('Build')).toBe('page');
    expect(current('Marketplace')).toBeNull();
    expect(current('My apps')).toBeNull();
  });

  /**
   * 🔴 `/apps/submit` KEPT ITS ROUTE AND LOST ITS ENTRY, so the rail must light NOTHING
   * there — no entry may claim a route it does not own. This is the one assertion that
   * fails if the retired "Create" row is re-added, and it fails from the OPPOSITE
   * direction to the retired-label guard above (that one reads labels; this one reads the
   * active-route resolution), so a partial revert cannot slip past both.
   */
  test('🔴 on /apps/submit — which has no entry any more — nothing is current', async () => {
    await renderNav(ALL, AUTHOR, '/apps/submit');
    await expect.element(link('Build')).toBeInTheDocument(); // the rail IS rendered
    for (const name of [
      'My apps',
      'Build',
      'Marketplace',
      'Activity',
      'Invites',
      'Revenue',
      'Review',
    ]) {
      expect(current(name), `${name} is current`).toBeNull();
    }
  });

  // 🔴 Highlighting with `Build` ABSENT. The active-route resolution reads the full
  // registry, so a hidden section must not steal or suppress the highlight on the
  // sections that DID render.
  test('with Build hidden, the active route still lights the right entry', async () => {
    await renderNav(ALL, NOT_AUTHOR, '/apps/activity');
    await expect.element(link('Activity')).toBeInTheDocument();
    expect(renderedSections()).not.toContain('Build');
    expect(current('Activity')).toBe('page');
    for (const name of ['My apps', 'Marketplace', 'Revenue', 'Review']) {
      expect(current(name)).toBeNull();
    }
  });

  test('with Build hidden, /apps still lights My apps', async () => {
    await renderNav({ ...NONE, hasInstalls: true }, NOT_AUTHOR, '/apps');
    await expect.element(link('My apps')).toBeInTheDocument();
    expect(renderedSections()).not.toContain('Build');
    expect(current('My apps')).toBe('page');
    expect(current('Marketplace')).toBeNull();
    expect(current('Activity')).toBeNull();
  });
});

describe('every visible entry navigates to its route', () => {
  // Each entry is a Next `<Link>` anchor — the `href` IS the navigation target a click
  // follows. Asserting the href is the deterministic equivalent of "a click navigates to
  // the right route" for a link-based nav.
  test('every visible entry points its href at the matching /apps route', async () => {
    await renderNav(ALL, AUTHOR, '/apps');
    const cases: Array<[string, string]> = [
      ['Build', '/apps/build'],
      ['My apps', '/apps'],
      ['Marketplace', '/apps/store'],
      ['Activity', '/apps/activity'],
      // The collaborator inbox: `appCollaborators.listMyPendingInvites`. Owner-INDEPENDENT
      // — an invitee who owns nothing reaches every other entry's page empty.
      ['Invites', '/apps/invites'],
      ['Revenue', '/apps/revenue'],
      ['Review', '/apps/review'],
    ];
    for (const [name, href] of cases) {
      await expect.element(link(name)).toBeInTheDocument();
      expect(link(name).element().getAttribute('href')).toBe(href);
    }
    // The set is CLOSED: exactly these seven, so a re-added retired row (whose href would
    // not be in `cases`) fails here rather than being silently ignored by the loop.
    expect(renderedSections()).toHaveLength(cases.length);
  });
});

describe('isActiveAppsRoute / activeAppsSection (route-matching helpers)', () => {
  const activeHref = (p: string) => {
    const s = activeAppsSection(p);
    return s ? getAppsSectionHref(s) : null;
  };

  test('/apps matches ONLY the exact home route', () => {
    expect(isActiveAppsRoute('/apps', '/apps')).toBe(true);
    expect(isActiveAppsRoute('/apps', '/apps/activity')).toBe(false);
    expect(isActiveAppsRoute('/apps', '/apps/store')).toBe(false);
    expect(isActiveAppsRoute('/apps', '/apps/run/foo')).toBe(false);
  });

  test('sub-routes match exact + deeper child paths (prefix)', () => {
    expect(isActiveAppsRoute('/apps/activity', '/apps/activity')).toBe(true);
    expect(isActiveAppsRoute('/apps/activity', '/apps/activity/123')).toBe(true);
    expect(isActiveAppsRoute('/apps/activityX', '/apps/activity')).toBe(false);
    expect(isActiveAppsRoute('/apps/build', '/apps/activity')).toBe(false);
  });

  test('activeAppsSection resolves the active href, or null when none matches', () => {
    expect(activeHref('/apps')).toBe('/apps');
    expect(activeHref('/apps/store')).toBe('/apps/store');
    expect(activeHref('/apps/store-preview/[slug]')).toBeNull();
    expect(activeHref('/apps/build')).toBe('/apps/build');
    expect(activeHref('/apps/revenue')).toBe('/apps/revenue');
    // A deep /apps/* route with no corresponding section → nothing active.
    expect(activeHref('/apps/run/some-slug')).toBeNull();
  });

  /**
   * 🔴 THE RETIRED ROUTES RESOLVE TO NO SECTION. `/apps/get-started` and `/apps/mine` are
   * deleted (both 301 to `/apps/build`) and `/apps/submit` kept its route but lost its
   * row — so none of the three may resolve to an active section. This reads the registry
   * directly, so it fails the moment any of those rows is re-added, without needing to
   * render anything.
   */
  test('🔴 the retired/entry-less routes resolve to NO active section', () => {
    expect(activeHref('/apps/get-started')).toBeNull();
    expect(activeHref('/apps/mine')).toBeNull();
    expect(activeHref('/apps/submit')).toBeNull();
  });
});

/**
 * 🔴 `Invites` IS THE ONE SURVIVING `isAuthor`-GATED ROW — the semantic defect that a
 * CLEAN git merge produced and that no test would have caught.
 *
 * `origin/main` (#3899) widened the predicate signature to `(summary, context)` and gated
 * "Create" on `context.isAuthor`, because `/apps/submit` `notFound`s a non-author. A
 * branch added "My apps" and "Invites" against the OLD one-argument signature. Git
 * auto-merged the table with no conflict, the result compiled, and every test passed —
 * leaving two entries whose pages gate on `features.appBlocksAuthor` + `isAppDeveloper`
 * visible to viewers those pages refuse.
 *
 * "My apps" is gone (absorbed by `/apps/build`), so `Invites` now carries this block
 * alone. Its gate is NOT redundant with `canBuild`: `/apps/invites` gates on
 * `appBlocksAuthor` + `isAppDeveloper`, which the get-started term does not satisfy — a
 * {@link BUILDER} has `canBuild` and must still be refused this entry.
 */
describe('Invites is gated on the author capability', () => {
  test('Invites renders for an AUTHOR whose hasPendingInvites is true', async () => {
    await renderNav({ ...NONE, hasPendingInvites: true }, AUTHOR, '/apps');
    await expect.element(link('Invites')).toBeInTheDocument();
    expect(link('Invites').element().getAttribute('href')).toBe('/apps/invites');
  });

  test('🔴 Invites is HIDDEN from a NON-author, even with hasPendingInvites true', async () => {
    // The store-visible non-author SHAPE (`app-listings=true`, `app-blocks-author=false`).
    // ⚠️ Not a named live cohort — `app-blocks-author` rolls out to the same segment as
    // `app-listings`, so that pairing is empty under the current Flipt state. The shape is
    // reachable via a store flag that does not imply authorship
    // (`app-listings-public-external` → `testers`), and via an author who loses the
    // capability and keeps their listings. `blocks.getNavSummary` is gated on the
    // MARKETPLACE flag, not the author one, so the summary still populates — an owner can
    // invite any existing user.
    await renderNav({ ...NONE, hasPendingInvites: true }, NOT_AUTHOR, '/apps');
    await awaitCommit();
    expect(renderedSections()).not.toContain('Invites');
  });

  test('🔴 canBuild is NOT enough for Invites — a BUILDER is still refused it', async () => {
    // The get-started cohort holds `canBuild` but not `appBlocksAuthor`, and
    // `/apps/invites` gates on the latter. Fails if `Invites` is "simplified" to
    // `c.canBuild && s.hasPendingInvites`, which the presence/absence pair above cannot
    // see (a BUILDER differs from both of those fixtures).
    await renderNav({ ...NONE, hasPendingInvites: true }, BUILDER, '/apps');
    await expect.element(link('Build')).toBeInTheDocument(); // the rail IS rendered
    expect(renderedSections()).toEqual(['My apps', 'Marketplace', 'Build']);
  });

  test('a NON-author invitee gets the two store rows and NO Invites', async () => {
    // Only My apps + Marketplace survive the author gate — so the two rules compose to the
    // right end state rather than merely not crashing.
    await renderNav({ ...NONE, hasPendingInvites: true }, NOT_AUTHOR, '/apps');
    await expect.element(link('Marketplace')).toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Marketplace']);
  });

  test('an AUTHOR invitee DOES get Invites: My apps + Invites + Marketplace + Build', async () => {
    // The positive control for the case above — without it, "the rail is hidden" would
    // pass on a rail that is hidden for everyone.
    await renderNav({ ...NONE, hasPendingInvites: true }, AUTHOR, '/apps');
    await expect
      .element(page.getByRole('navigation', { name: 'App sections' }))
      .toBeInTheDocument();
    expect(renderedSections()).toEqual(['My apps', 'Invites', 'Marketplace', 'Build']);
  });
});

/**
 * 🔴 THE NARROW FORM — below `APPS_RAIL_MIN_VIEWPORT` the rail is hidden and the section
 * SWITCHER (`AppsSectionsMenu`) is the route between apps pages; the swap is a CSS media query
 * rather than a hook.
 *
 * It replaced the "App sections" drawer button, which took a row of its own above the title.
 * A titled page's switcher is its TITLE, at every width; a title-less page (this fixture) gets a
 * compact one named after the current section, displayed only where the rail is not.
 *
 * The CSS swap is the whole hydration argument for this surface (`window.matchMedia` has no
 * server answer, and a differing tree between the SSR render and the first client paint is the
 * mismatch that once left every `/apps` page inert), so BOTH shapes are always in the DOM and
 * exactly one is displayed. This block is what makes "exactly one" an observation rather than a
 * claim: a stylesheet that forgot to hide one of them would render two navigations at once, and
 * nothing in TypeScript could see it.
 */
describe('the narrow-viewport section switcher', () => {
  async function renderAt(width: number, title?: string) {
    await page.viewport(width, 900);
    state.sections = visibleAppsSections(ALL, AUTHOR);
    (Router as unknown as { pathname: string }).pathname = '/apps';
    renderWithProviders(
      <AppsPageLayout title={title}>
        <div data-testid={RENDER_BARRIER} />
      </AppsPageLayout>
    );
    await awaitCommit();
    // Two frames so layout and the injected stylesheet have both settled.
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
  }

  const shown = (selector: string) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    return getComputedStyle(el).display;
  };

  /** The section labels in the nav at `index` (0 is the rail's, in DOM order), and their hrefs. */
  const navLinks = (nav: Element) =>
    Array.from(nav.querySelectorAll('a')).map((a) => [
      (a.textContent ?? '').trim(),
      a.getAttribute('href'),
    ]);

  test('🔴 both shapes are always RENDERED — the swap is CSS, not a conditional', async () => {
    // If either shape were mounted conditionally on a media-query hook, one of these
    // lookups would be null at one of the two widths, and the SSR HTML could not match
    // the first client paint on both.
    for (const width of [1024, 1440]) {
      await renderAt(width);
      expect(document.querySelector('[data-apps-chrome="rail"]'), `@${width}`).not.toBeNull();
      expect(
        document.querySelector('[data-apps-chrome="sections-fallback"]'),
        `@${width}`
      ).not.toBeNull();
    }
  });

  test('🔴 exactly ONE of them is displayed, at each side of the threshold', async () => {
    await renderAt(1440);
    expect(shown('[data-apps-chrome="rail"]'), 'rail @1440').toBe('block');
    expect(shown('[data-apps-chrome="sections-fallback"]'), 'switcher @1440').toBe('none');

    await renderAt(1024);
    expect(shown('[data-apps-chrome="rail"]'), 'rail @1024').toBe('none');
    expect(shown('[data-apps-chrome="sections-fallback"]'), 'switcher @1024').toBe('flex');
  });

  test('a title-less page’s switcher is named after the current section, and opens the SAME list the rail renders', async () => {
    await renderAt(1024);
    // The rail's own `<nav>` is display:none at this width, so the landmark the viewer
    // can reach is the menu's — and it must not exist before the menu is opened, or
    // there would be two.
    expect(document.querySelectorAll('nav[aria-label="App sections"]')).toHaveLength(1);

    const trigger = page.getByRole('button', { name: 'My apps – App sections' });
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
    const navs = document.querySelectorAll('nav[aria-label="App sections"]');
    expect(navs, 'the menu did not render a nav').toHaveLength(2);
    expect(navLinks(navs[1])).toEqual(navLinks(navs[0]));
    expect(navLinks(navs[1]).map(([label]) => label)).toEqual([
      'My apps',
      'Activity',
      'Invites',
      'Revenue',
      'Marketplace',
      'Build',
      'Review',
    ]);
  });

  test('🔴 an open title-less switcher closes when the window widens past the rail breakpoint', async () => {
    await renderAt(1024);
    await page.getByRole('button', { name: 'My apps – App sections' }).click();
    // Positive control: the popover's nav is open beside the (hidden) rail's.
    await vi.waitFor(() =>
      expect(document.querySelectorAll('nav[aria-label="App sections"]')).toHaveLength(2)
    );
    expect(document.querySelector('.mantine-Popover-dropdown')).not.toBeNull();

    // A rotated tablet / a dragged window: the rail takes over and the trigger is hidden.
    await page.viewport(1440, 900);
    await vi.waitFor(() => expect(document.querySelector('.mantine-Popover-dropdown')).toBeNull());
    expect(document.querySelectorAll('nav[aria-label="App sections"]')).toHaveLength(1);
    expect(shown('[data-apps-chrome="rail"]')).toBe('block');
  });

  /**
   * 🔴 THE TITLE IS THE SWITCHER (operator decision, mobile app-assistant layout pass): no row of
   * its own above the title any more. At a phone width the title opens a menu whose items are real
   * LINKS to every section the viewer may see, gated as the rail is — so a non-moderator gets no
   * Review, and a moderator does. Fails against the drawer-button layout, where the title was a
   * plain heading and the only trigger was a separate "App sections" button.
   */
  test.each([
    {
      who: 'a moderator',
      summary: ALL,
      expected: [
        ['My apps', '/apps'],
        ['Activity', '/apps/activity'],
        ['Invites', '/apps/invites'],
        ['Revenue', '/apps/revenue'],
        ['Marketplace', '/apps/store'],
        ['Build', '/apps/build'],
        ['Review', '/apps/review'],
      ],
    },
    {
      who: 'a non-moderator',
      summary: { ...ALL, isReviewer: false },
      expected: [
        ['My apps', '/apps'],
        ['Activity', '/apps/activity'],
        ['Invites', '/apps/invites'],
        ['Revenue', '/apps/revenue'],
        ['Marketplace', '/apps/store'],
        ['Build', '/apps/build'],
      ],
    },
  ])(
    '🔴 at 390px the page TITLE opens the sections as links, gated for $who',
    async ({ summary, expected }) => {
      await page.viewport(390, 844);
      state.sections = visibleAppsSections(summary, AUTHOR);
      (Router as unknown as { pathname: string }).pathname = '/apps/build';
      renderWithProviders(
        <AppsPageLayout title="Build">
          <div data-testid={RENDER_BARRIER} />
        </AppsPageLayout>
      );
      await awaitCommit();

      // No separate trigger: the title-less fallback is not rendered on a titled page.
      expect(document.querySelector('[data-apps-chrome="sections-fallback"]')).toBeNull();
      expect(page.getByRole('button', { name: /^App sections$/ }).elements()).toHaveLength(0);

      const title = page.getByRole('heading', { level: 2, name: /^Build/ });
      await expect.element(title).toBeInTheDocument();
      const trigger = page.getByRole('button', { name: 'Build – App sections' });
      // The trigger is INSIDE the heading: the title is the control, not a button beside it.
      expect(title.element().contains(trigger.element())).toBe(true);
      await trigger.click();

      await vi.waitFor(() =>
        expect(document.querySelectorAll('nav[aria-label="App sections"]')).toHaveLength(2)
      );
      const menuNav = document.querySelectorAll('nav[aria-label="App sections"]')[1];
      // The menu's nav is the one a viewer at this width can see; the rail's is display:none.
      expect(getComputedStyle(document.querySelector('[data-apps-chrome="rail"]')!).display).toBe(
        'none'
      );
      expect(navLinks(menuNav)).toEqual(expected);
      // Real anchors, so they are crawlable and middle-clickable — and the current page is marked.
      const build = Array.from(menuNav.querySelectorAll('a')).find(
        (a) => a.textContent?.trim() === 'Build'
      )!;
      expect(build.getAttribute('aria-current')).toBe('page');

      // Following an entry closes the menu.
      build.addEventListener('click', (e) => e.preventDefault(), { once: true });
      build.click();
      await vi.waitFor(() =>
        expect(document.querySelectorAll('nav[aria-label="App sections"]')).toHaveLength(1)
      );
    }
  );

  test('a page with fewer than two sections renders its title plain, with no switcher', async () => {
    await page.viewport(390, 844);
    state.sections = visibleAppsSections({ ...NONE, hasInstalls: true }, NO_STORE);
    (Router as unknown as { pathname: string }).pathname = '/apps/activity';
    renderWithProviders(
      <AppsPageLayout title="Your app activity">
        <div data-testid={RENDER_BARRIER} />
      </AppsPageLayout>
    );
    await awaitCommit();
    // Positive control: the title rendered.
    await expect
      .element(page.getByRole('heading', { level: 2, name: 'Your app activity' }))
      .toBeInTheDocument();
    expect(document.querySelector('[data-apps-chrome="sections-trigger"]')).toBeNull();
  });
});
