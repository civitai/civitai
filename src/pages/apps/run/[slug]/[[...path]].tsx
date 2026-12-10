import { Alert, Box, useComputedColorScheme } from '@mantine/core';
import dynamic from 'next/dynamic';
import Head from 'next/head';
import type { ReactNode } from 'react';
import { useEffect, useMemo } from 'react';
import { blockPreconnectHint } from '~/components/AppBlocks/blockPreconnect';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useSession } from '~/providers/SessionProvider';
import { recordRecentlyOpenedApp } from '~/components/Apps/recentlyOpenedAppsStore';
import type { RecentApp } from '~/components/Apps/recentlyOpenedAppsStore';
import { Meta } from '~/components/Meta/Meta';
import { PageBlockHost } from '~/components/AppBlocks/PageBlockHost';
import { useBlockToken } from '~/components/AppBlocks/useBlockToken';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { BlockInstall, PageContext } from '~/components/AppBlocks/types';
import type { BlockHostSurface } from '~/components/AppBlocks/blockInitFragmentGate';
import { IconEyeOff, IconFlask } from '@tabler/icons-react';
import { dbRead } from '~/server/db/client';
import { BlockRegistry } from '~/server/services/block-registry.service';
import { readListingBetaBySlugForRender } from '~/server/services/blocks/app-listing-beta.service';
import { recordAppListingOpen } from '~/server/services/blocks/app-listing-open.service';
import { isAppBlocksPrivateRunEnabled } from '~/server/services/app-blocks-flag';
import { resolvePrivateRunAccess } from '~/server/services/blocks/private-run-access.service';
import { readAppBlockListingVisibility } from '~/server/services/blocks/app-listing-visibility.service';
import { pageAppRunVisibleTo } from '~/server/services/blocks/page-run-visibility.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { ratingAllowedOnHost } from '~/server/utils/server-domain';
import { getServerBrowsingLevel } from '~/server/utils/browsing-level';
import {
  ratingHiddenByBrowsingLevel,
  type HiddenMatureRating,
} from '~/server/services/blocks/app-listing-store-gate';
import { isAppSubListingId } from '~/shared/constants/app-sub-listing.constants';
import { APP_SURFACE_PARAM, resolveAppOpenSurface } from '~/shared/utils/app-store-telemetry';
import { canOpenAppRunPages } from '~/shared/utils/app-blocks-access';
import { resolveStorePageGate } from '~/components/Apps/resolveStorePageGate';
import { Page } from '~/components/AppLayout/Page';
import {
  APPS_RUN_FROM_PARAM,
  parseAppsRunOrigin,
  type AppsRunOrigin,
} from '~/shared/utils/apps-run-origin';
import type { PrivateRunAudience } from '~/shared/constants/block-scope.constants';

/**
 * W10 — full-page App Block route: `/apps/run/<slug>` (+ optional sub-path).
 *
 * Route is `[slug]/[[...path]]` (NOT `[appBlockId]`) to avoid colliding with
 * the sibling `/apps/[appBlockId]` detail route under `/apps`. `<slug>` is the
 * app's `block_id` (the same value that builds `<slug>.civit.ai`).
 *
 * DARK / FLAG-GATED: the page requires BOTH `features.appBlocks` AND
 * `features.appBlocksPages` (the W10 flag). When either is off for the viewer,
 * SSR returns a Next 404 (fail-closed) — merging this changes nothing
 * user-visible. The token mint enforces the same two-flag gate independently.
 *
 * STATELESS (Decision 2): no `block_user_subscriptions` row, no migration. The
 * page resolves the approved AppBlock by slug; the token is minted from a
 * synthetic `page_<appBlockId>` id. The page is pure viewer-scoped (entity=none)
 * and carries NO money scopes.
 *
 * ── PRIVATE RUN (delisted/suspended apps) ────────────────────────────────────────
 * This route ALSO serves a DELISTED / SUSPENDED app's already-deployed bundle to its
 * OWNER, an ACCEPTED listing collaborator, or a MODERATOR — so a takedown can be
 * diagnosed or appealed without relisting the app publicly. It ships behind
 * `app-blocks-private-run-enabled`, which is base-off.
 *
 * 🔴 IT IS A FALLBACK BEHIND THE PUBLIC RESOLVER'S NULL, NOT A BRANCH INSIDE IT.
 * `resolvePageBlockBySlug` is unchanged and still `status:'approved'`-only, so no public
 * request can reach a non-approved block through this file. See the resolver for why that
 * ordering is the whole safety argument, and why it matches the token mint's existing
 * shape rather than inventing a second one.
 *
 * ⚠️ THIS USED TO BE A SEPARATE ROUTE (`/apps/private-run/<slug>`), removed when the
 * feature was rescoped. Its docblock argued a separate route was needed because a branch
 * would have to SKIP the approved-only resolver — true of a branch, NOT true of a
 * fallback behind its null, which is what this is. Nothing was ever served from that
 * path: the flag has been base-off with no rollout for its whole life, so there are no
 * live links to break.
 */

interface AppRunProps {
  appBlockId: string;
  blockId: string;
  appId: string;
  appName: string;
  pageTitle: string;
  iframeSrc: string;
  /**
   * `AppBlock.currentVersionSha` (or null): with the viewer's `appBlocksVersionedFramePath`
   * flag on, `PageBlockHost` frames the app at `<iframeSrc>v/<sha>/`. `iframeSrc` itself
   * stays the published root.
   */
  versionSha: string | null;
  /** manifest.bootSkeleton — the app paints its own boot state; the host stands back. */
  bootSkeleton: boolean;
  sandbox: string;
  trustTier: 'unverified' | 'verified' | 'internal';
  slug: string;
  /** #3/#6: the page manifest's declared scopes. BLOCK_INIT advertises the
   *  mint's signed set instead; this is only the fallback input. */
  scopes: string[];
  /**
   * The author's beta declaration for this app's store listing.
   *
   * 🔴 FROM `app_listings`, NOT FROM THE BLOCK — this page otherwise touches only
   * `app_blocks`. Resolved by a guarded, concurrent, slug-keyed read in the resolver above;
   * `false` / `null` both for "not in beta" and for any state the read could not see, so
   * this can only ever fail to show the notice, never invent one.
   */
  isBeta: boolean;
  betaMessage: string | null;
  /**
   * PRIVATE RUN — non-null ONLY when this render came from the private-run fallback in
   * the resolver, i.e. the app is delisted/suspended and the viewer is its owner, an
   * accepted listing collaborator, or a moderator.
   *
   * 🔴 THIS IS THE DISCRIMINATOR FOR EVERY "DO NOT MOVE THE OWNER'S NUMBERS" BRANCH, and
   * it is a PROP rather than a re-derived check on purpose: the audience is decided once,
   * server-side, by `resolvePrivateRunAccess`, and a second client-side derivation is
   * exactly how the two could disagree. `null` is the public path — the overwhelmingly
   * common case — so every consumer's default is the public behaviour.
   */
  audience: PrivateRunAudience | null;
  /**
   * The backing AppBlock's status, carried ONLY on the private-run path (`null`
   * otherwise). Drives the chrome notice's wording — a `pending` app is serving its LAST
   * APPROVED bundle, not the re-submitted one, and the viewer has to be told which.
   */
  privateRunStatus: string | null;
  /**
   * PRIVATE RUN of an app whose live files were unpublished (its takedown is confirmed), so
   * its subdomain 404s: the page shows a notice instead of a blank frame. Always `false` on
   * the public path. Read server-side from the takedown marker; never a probe of the host.
   */
  privateRunUnpublished: boolean;
  /**
   * Where this run was launched from (`?from=home` on the My apps home's tile links), for the
   * run chrome's way out only: `home` → "My apps" (`/apps`), anything else → "Marketplace"
   * (`/apps/store`). Read here, server-side, so the first render already says the right
   * thing; it is passed to the host's chrome and nowhere else — the iframe `src` is
   * `iframeSrc` above, which never carries the page's query. See `apps-run-origin.ts`.
   */
  launchOrigin: AppsRunOrigin;
  /**
   * The signed-in viewer had removed this app from their My apps home ("Remove from My apps").
   * Opening it is a use, so the page clears that hide server-side after mount
   * (`ReopenClearsHide` → `appListings.unhideMyApp`), which brings it back on EVERY device —
   * not just this browser's recently-opened list. Computed only on the public path for a
   * signed-in viewer, so the common open (nothing hidden) makes no write. See
   * `openingClearsHide` in `my-apps-hidden.ts`.
   */
  isHiddenForViewer: boolean;
}

/**
 * 🔴 AN R/X APP THE VIEWER'S BROWSING LEVEL EXCLUDES (on a mature-capable site) does not run and
 * is not a 404: the page renders a hidden state explaining why. These props carry NOTHING of the
 * app but its rating — no name, id, iframe or scopes — so none of it reaches the HTML.
 */
interface HiddenRunProps {
  hiddenByBrowsingLevel: { contentRating: HiddenMatureRating; signedIn: boolean };
}

type PageProps = AppRunProps | HiddenRunProps;

/** The hidden state (`HiddenRunProps`), loaded only when a render needs it. */
const HiddenByBrowsingLevelNotice = dynamic(() =>
  import('~/components/Apps/HiddenByBrowsingLevelNotice').then(
    (mod) => mod.HiddenByBrowsingLevelNotice
  )
);

/**
 * Loaded only when the viewer actually has a hide to clear, so the common launch ships no
 * mutation code; client-only because the write must not happen during SSR.
 */
const ReopenClearsHide = dynamic(
  () => import('~/components/Apps/ReopenClearsHide').then((mod) => mod.ReopenClearsHide),
  { ssr: false }
);

export const getServerSideProps = createServerSideProps<PageProps>({
  useSession: true,
  resolver: async ({ features, ctx, session }) => {
    // The hidden state for an R/X app this viewer's browsing level excludes. Applied on BOTH
    // paths below, AFTER the site gate (off a mature-capable host a mature app stays a plain 404)
    // and before anything is recorded. Owners and moderators are not exempt.
    const hiddenFor = (
      contentRating: string | null | undefined
    ): { props: HiddenRunProps } | null => {
      const hidden = ratingHiddenByBrowsingLevel(
        contentRating,
        getServerBrowsingLevel({ canViewNsfw: !!features?.canViewNsfw, user: session?.user })
      );
      return hidden
        ? { props: { hiddenByBrowsingLevel: { contentRating: hidden, signedIn: !!session?.user } } }
        : null;
    };
    // GATE FIRST, fail-closed. A viewer without STORE access is sent to Request access (signed
    // in) or sign-in (signed out) by `resolveStorePageGate`, which reads no slug — so the redirect
    // is the same for a public app, a restricted one and a slug that does not exist. Banned: 404.
    const storeGate = resolveStorePageGate({
      features,
      user: session?.user,
      resolvedUrl: ctx.resolvedUrl,
    });
    if (!('props' in storeGate)) return storeGate;
    // Then both runtime flags. A viewer WITH store access but without them gets a 404, as
    // before. The approved-app notification asks the submitter the same question at send time,
    // so it never links here for them.
    if (!canOpenAppRunPages(features)) {
      return { notFound: true };
    }
    const launchOrigin = parseAppsRunOrigin(ctx.query?.[APPS_RUN_FROM_PARAM]);
    const rawSlug = ctx.params?.slug;
    const slug = typeof rawSlug === 'string' ? rawSlug : Array.isArray(rawSlug) ? rawSlug[0] : '';
    if (!slug) return { notFound: true };

    // Resolve the approved page app by slug (== block_id). Returns null for a
    // missing / non-approved / non-page app → 404 (never leaks which).
    //
    // 🔴 THE BETA READ RUNS **CONCURRENTLY**, NOT AFTER, AND THAT IS THE WHOLE DESIGN OF IT.
    // This is the app-LAUNCH critical path, so a serial second round trip here would be
    // added latency on every run of every app. Keying the beta lookup on the SLUG — rather
    // than on the `appBlockId` this resolve returns — is what removes the dependency: it
    // needs nothing from the block resolve, so the two issue together and the page waits for
    // the slower of the two instead of their sum. The key is sound because for an ON-SITE
    // app the `AppListing.slug` IS the AppBlock's `block_id` (single source:
    // `app-listing-mapper.ts` → `slug: ab.blockId`, the same fact the recents store below
    // already relies on), and `AppListing.slug` is `@unique`, so it is one indexed
    // single-row read.
    //
    // 🔴 IT FAILS OPEN TO "NOT BETA" ON **EVERY** ERROR, AND IT MUST. This page's SSR 404s or
    // 500s the APP LAUNCH — a failure here does not degrade a badge, it takes the app away,
    // and `createServerSideProps` has no try/catch above it. So the call below is
    // `readListingBetaBySlugForRender`, the CATCH-ALL variant, and deliberately NOT the
    // narrow `readListingBetaBySlug` that every write-gating path uses: that one propagates a
    // timeout / deadlock / `42P01` by design, which here would be an HTTP 500 on the page
    // that runs the app. Do not "consolidate" the two — the ForRender reader's own docstring
    // names this call site as the reason it exists. A listing row that does not exist
    // resolves to `isBeta: false` the same way, and a degraded read is logged rather than
    // silently swallowed.
    //
    // No listing ICON is read here. The run page used to read one for its recents entry, but the
    // recents store no longer persists an icon (`recentlyOpenedAppsStore.ts`), so nothing on this
    // page rendered it.
    // The third read is "opening clears the hide" (`openingClearsHide`): keyed on the slug like
    // the beta read, so it adds no round trip, cached, and fail-open to `false` (never a 500 on
    // the launch). Signed-out viewers have no hides and skip it. The service is imported
    // LAZILY, like the router does: its static chain (user.service → the db clients and the
    // server env) would otherwise load for every importer of this page module, signed in or not.
    //
    // The fourth read is the backing listing's visibility LEVEL, for the run gate below. Keyed on
    // the slug through the block's `block_id`, so it issues with the others rather than after
    // the resolve. Unlike the beta and hide reads it does NOT fail open: it decides admission,
    // and failing open would serve a restricted app on a database blip. The cost is accepted on
    // purpose: an error here other than the missing manual-apply column (which degrades to
    // "unset") is a 500 on the launch, as an error in the block resolve beside it already is.
    const viewerId = session?.user?.id;
    const [resolvedPage, beta, hiddenForViewer, listingLevel] = await Promise.all([
      BlockRegistry.resolvePageBlockBySlug(slug, { db: 'read' }),
      readListingBetaBySlugForRender(slug, dbRead),
      viewerId != null
        ? import('~/server/services/blocks/my-apps-hidden.service')
            .then(({ isMyAppHidden }) => isMyAppHidden({ userId: viewerId, slug }))
            .catch(() => false)
        : false,
      readAppBlockListingVisibility({ blockId: slug }, dbRead),
    ]);

    // ── THE LISTING'S VISIBILITY LEVEL ─────────────────────────────────────────
    // 🔴 A viewer the listing's level excludes (a moderators-only, testers-only or private
    // listing) is folded into the resolver's own `null`, so they take EXACTLY the path a
    // missing slug takes: the private-run fallback below, which refuses every approved app,
    // then the same bare 404. Checked before every gate that reveals anything about the app
    // (the browsing-level notice names its rating) and before the play is recorded. The rule
    // and who it admits (moderators, the owner and accepted collaborators, the viewer's
    // cohort) live in `pageAppRunVisibleTo`, shared with the page-token mint.
    const page =
      resolvedPage &&
      (await pageAppRunVisibleTo({
        appBlockId: resolvedPage.appBlockId,
        level: listingLevel,
        viewer: session?.user,
        db: 'read',
      }))
        ? resolvedPage
        : null;

    // ── PRIVATE RUN — THE DELISTED/SUSPENDED FALLBACK ──────────────────────────
    // 🔴 A FALLBACK BEHIND A NULL, NEVER A BRANCH INSIDE THE PUBLIC GATE. The resolve
    // above is UNCHANGED and still `status:'approved'`-only, so a public request cannot
    // reach a non-approved block by any path through this file — that property is
    // preserved BY CONSTRUCTION, not by a condition someone has to keep correct. We only
    // get here when the approved-only resolver has already returned nothing, or when the
    // listing-level gate above refused an approved app — which this fallback refuses too
    // (`'approved'`), so that viewer ends on the same 404 as a missing slug.
    //
    // This is the SAME SHAPE the token mint already uses (`resolvePageBlock` → null →
    // `tryPrivateRunMint`, `src/pages/api/v1/block-tokens/index.ts`). That symmetry is the
    // point: the SSR↔mint asymmetry is the defect this feature was built to avoid, and two
    // surfaces resolving through the same ordered shape is what prevents it. Both end in
    // `resolvePrivateRunAccess`, the single access predicate. ⚠️ Its call-site ledger pins
    // THREE callers, not two — this route, the mint, and the analytics impression gate. An
    // earlier draft of this comment said two, copying a claim that was already known-wrong and
    // retracted in `private-run-impression.service.ts`; the third caller takes no access
    // decision, which is why it cannot reproduce the SSR↔mint asymmetry described above.
    //
    // 🔴 `resolvePrivateRunAccess` REFUSES AN APPROVED APP (reason `'approved'`), so this
    // branch can never double-serve something the public path owns.
    if (!page) {
      const viewer = session?.user;
      // Anonymous → 404 without touching the flag or the database. A private run is by
      // definition a signed-in, role-bearing action.
      if (!viewer) return { notFound: true };

      // 🔴 NO `if (!privateRunEnabled) return notFound` HERE, DELIBERATELY. An earlier draft
      // had one, and it was a SECOND COPY of a rule the predicate already owns: its gate (1)
      // returns `flag-off` for exactly this input and this route maps every refusal onto the
      // same bare 404, so the two could only ever agree — until one of them was edited. A
      // predicate open-coded at two sites is the shape that regenerates the same bug at both.
      // The saving it bought was one function call on a path that is already 404-ing.
      const privateRunEnabled = await isAppBlocksPrivateRunEnabled({ user: viewer });

      const access = await resolvePrivateRunAccess({
        by: { slug },
        viewer,
        db: 'read',
        privateRunEnabled,
      });
      // 🔴 EVERY refusal maps onto the SAME bare 404 the public path produces. The
      // `reason` is for tests and the mint's audit line and must never reach HTTP — if it
      // did, this predicate would become an existence oracle ('approved' vs 'no-app' tells
      // a prober whether a slug exists; 'no-role' vs 'no-app' tells them a delisted app is
      // there but not theirs).
      if (!access.allowed) return { notFound: true };

      const block = access.block;
      if (!block.iframeSrc) return { notFound: true };

      // GATE — MATURITY. Applied identically to the public path below, deliberately: a
      // mature app stays red-host-only even for its own owner.
      const privateHost = ctx.req.headers.host ?? '';
      if (!ratingAllowedOnHost(block.contentRating, privateHost)) {
        return { notFound: true };
      }
      const privateHidden = hiddenFor(block.contentRating);
      if (privateHidden) return privateHidden;

      // The app's live files were unpublished (a confirmed takedown), so its subdomain 404s and
      // framing it would show a blank page. Lazy, like the hide read above; it never throws.
      const privateRunUnpublished = await import(
        '~/server/services/blocks/live-unpublish.service'
      ).then(({ isLiveAppUnpublished }) => isLiveAppUnpublished(block.blockId));

      // 🔴 NO `recordAppListingOpen` HERE, AND ITS ABSENCE IS THE FEATURE. Recording the
      // play would move `views.count` / `views.uniqueViewers` on the OWNER'S OWN analytics
      // panel — which both lies about real usage and tells a suspended publisher exactly
      // when moderation is looking at them. This omission is the SSR half of the same
      // property the impression gate enforces on the beacon; it is asserted by
      // `run-page-private-run.test.ts`, not left to be noticed in review.
      return {
        props: {
          appBlockId: block.appBlockId,
          blockId: block.blockId,
          appId: block.appId,
          appName: block.name,
          pageTitle: block.pageTitle,
          iframeSrc: block.iframeSrc,
          versionSha: block.currentVersionSha ?? null,
          bootSkeleton: block.bootSkeleton,
          sandbox: block.sandbox,
          trustTier: block.trustTier,
          slug: block.blockId,
          scopes: block.scopes,
          // A delisted app has no live store listing to read a beta note from, and the
          // concurrent read above was keyed on a slug the store no longer surfaces. It fails
          // open to "not beta" on the public path too, so this is the same contract, not a
          // private-run special case.
          isBeta: false,
          betaMessage: null,
          audience: access.audience,
          privateRunStatus: block.status,
          privateRunUnpublished,
          launchOrigin,
          // A delisted app is not on anyone's home; a moderator's or owner's private run is
          // not a use to record (the same reason it writes no recents entry or play).
          isHiddenForViewer: false,
        },
      };
    }

    if (!page.iframeSrc) return { notFound: true };

    // NSFW-APP-RED-ONLY: a mature (r/x) page app is usable ONLY on a red-capable
    // host (civitai.red). On civitai.com (or any non-red host) it is
    // indistinguishable from a missing app — return the SAME fail-closed 404 the
    // flag gate above produces, so mature content can never render off .red and
    // the app can't be enumerated by slug. SFW apps render anywhere. The host is
    // read from the request (the same authority the token mint uses).
    const host = ctx.req.headers.host ?? '';
    if (!ratingAllowedOnHost(page.contentRating, host)) {
      return { notFound: true };
    }
    const hidden = hiddenFor(page.contentRating);
    if (hidden) return hidden;

    // ── RECORD THE PLAY ────────────────────────────────────────────────────────
    // 🔴 AFTER EVERY FAIL-CLOSED GATE, DELIBERATELY. A launch that 404s — flags off,
    // no such approved page app, or a mature app on a non-red host — is not a play,
    // and recording before these returns would make the count include requests that
    // never rendered an app. This is the first line that can only be reached by a
    // launch that actually succeeds.
    //
    // 🔴 NOT AWAITED, and the `void` is load-bearing rather than stylistic: this is the
    // app-launch critical path that the whole `Promise.all` above exists to keep short,
    // so a ClickHouse insert must never sit in front of the page. `recordAppListingOpen`
    // swallows its own errors for the same reason — see its docstring.
    // `?? null` is an assertion, not a shrug: this route is `useSession: true`, so
    // `createServerSideProps` has already resolved the session before calling this
    // resolver — the `undefined` is only in the type. Passing an explicit `null` tells the
    // Tracker "known anonymous" so it skips a second JWE decrypt, which is precisely the
    // anonymous case its constructor note calls out.
    // `from` and `surface` are acquisition attribution: where the launch link was built. Both
    // are parsed to closed values (`parseAppsRunOrigin` / `resolveAppOpenSurface`), so a
    // hand-edited query string can mislabel its own row but cannot put text in it.
    // `sl`, `src` and `from` are HOST-OWNED query params: keep `HOST_OWNED_RUN_PARAMS`
    // (`~/shared/utils/apps-run-origin`) in step when adding one, or it leaks to the app.
    const subListingId = isAppSubListingId(ctx.query?.sl) ? ctx.query.sl : null;
    void recordAppListingOpen({
      appBlockId: page.appBlockId,
      subListingId,
      launchOrigin,
      surface: resolveAppOpenSurface(ctx.query?.[APP_SURFACE_PARAM], !!subListingId),
      session: session ?? null,
      ctx,
    });

    return {
      props: {
        appBlockId: page.appBlockId,
        blockId: page.blockId,
        appId: page.appId,
        appName: page.name,
        pageTitle: page.pageTitle,
        iframeSrc: page.iframeSrc,
        versionSha: page.currentVersionSha ?? null,
        bootSkeleton: page.bootSkeleton,
        sandbox: page.sandbox,
        trustTier: page.trustTier,
        slug: page.blockId,
        scopes: page.scopes,
        isBeta: beta.isBeta,
        // Only carried when the flag is set — the same rule every other projection of these
        // columns applies, so a stale note cannot reach a page through this one.
        betaMessage: beta.isBeta ? beta.betaMessage : null,
        // 🔴 THE PUBLIC PATH IS ALWAYS `null` ON BOTH. This is reached only when the
        // approved-only resolver returned a block, so there is no audience to carry and no
        // non-approved status to disclose. Written explicitly rather than left off, so the
        // discriminator is a total function of the props and a reader never has to ask
        // whether an absent key means "public" or "forgot to set it".
        audience: null,
        privateRunStatus: null,
        privateRunUnpublished: false,
        launchOrigin,
        isHiddenForViewer: hiddenForViewer,
      },
    };
  },
});

/**
 * ── THE TWO AUDIENCE-KEYED DECISIONS, AS PURE FUNCTIONS ──────────────────────────
 *
 * 🔴 THESE WERE INLINE TERNARIES UNTIL AN AUDIT PROVED BOTH WERE UNTESTABLE IN PRACTICE,
 * AND THE EXTRACTION IS THE FIX — not a style preference. Both decisions live inside
 * `AppPage`, a component this suite never renders (it is a node unit test that drives the
 * SSR resolver only), so:
 *
 *   · `expect(mockRecordRecent).not.toHaveBeenCalled()` passed whether or not the guard
 *     existed — the effect that would call it never ran. Deleting `if (isPrivateRun)
 *     return` left the suite fully GREEN. A vacuous guard, with a comment in two other
 *     files pointing AT it as the coverage.
 *   · the `surface` prop had NO assertion anywhere in the repo; replacing the ternary with
 *     a constant `'page-run'` left 51 tests green across three files, while a comment
 *     called it "the single most important line of the route merge".
 *
 * Pulling both out makes the DECISION testable in node without a renderer, and the
 * component's job becomes calling them. The call sites are pinned structurally in
 * `private-run-access.call-site-ledger.test.ts`, so extracting-then-orphaning fails too —
 * a pure function nothing calls is the obvious next way for this to go quiet.
 */

/**
 * Which block-host surface this render is. 🔴 `private-run` carries an UNCONDITIONAL
 * refusal of the BLOCK_INIT fragment fast path (`blockInitFragmentEnabledWith`, refusal
 * (1)): a delisted app must boot on its ordinary path, because the fast path perturbs
 * `location.hash` routing and that may be the very behaviour under diagnosis. Collapsing
 * both onto `page-run` hands a suspended app a fast path its own gate refuses — and four
 * blocks are on `BLOCK_INIT_FRAGMENT_ALLOWLIST` today. ⚠️ That said "reachable, not
 * theoretical" and the word was too strong: with the flag base-off NO private run is
 * reachable at all today, so the hazard is real only once the flag widens. The
 * allowlist count is accurate (4).
 */
export function hostSurfaceFor(audience: PrivateRunAudience | null): BlockHostSurface {
  return audience != null ? 'private-run' : 'page-run';
}

/**
 * The localStorage "recently opened" entry for this render — or `null` when there must
 * not be one.
 *
 * 🔴 A PRIVATE RUN GETS `null`. Both link shapes a recents entry becomes —
 * `/apps/run/<slug>` and `/apps/store-preview/<slug>` — 404 for a delisted app once the
 * flag narrows again, so an entry written here is a rail row that breaks later. That is
 * the defect `ownerId` (#4048) was added to stop, arriving by a different route.
 *
 * 🔴 IT RETURNS THE ENTRY RATHER THAN A BOOLEAN, AND THAT SHAPE IS THE GUARD. This was
 * `shouldRecordRecents(audience): boolean` with `if (!shouldRecordRecents(...)) return;`
 * at the call site — and an audit inverted that `!` and watched **151 tests across 8
 * files stay green**. The inversion reintroduces the exact defect the extraction was
 * meant to close (a private run writes an entry) *and* adds a new one (no public run
 * ever does), and nothing anywhere could see it: the structural pin asserts the call
 * TEXT, not its polarity, and the component is never rendered by a node test.
 *
 * Returning a nullable ENTRY removes the polarity from the call site: there is no `!` to
 * invert, and the inverted form does not type-check. The wrong thing is unrepresentable
 * rather than guarded — which is what to reach for when the guard itself cannot be
 * observed.
 *
 * 🔴 THE GUARD IS THE TYPE CHECKER, NOT A TEST, AND THAT DISTINCTION IS THE POINT — it is
 * why this survives a shape no unit test in this repo can reach. MEASURED, not asserted:
 * inverting the call site to `if (!entry) recordRecentlyOpenedApp(entry, recentsOwnerId)`
 * narrows `entry` to `null` and produces
 *   `error TS2345: Argument of type 'null' is not assignable to parameter of type 'RecentApp'`
 * at that line, under the repo's own `scripts/typecheck.mjs`.
 *
 * 🔴 WHAT ENFORCES IT, CORRECTED — AND NOTHING HERE IS A MERGE GATE. This said "The
 * blocking CI job `App unit tests + typecheck` runs it, so this is enforced pre-merge",
 * and ALL THREE parts of that were false, measured at this PR's own head:
 *   · that job runs `scripts/ci/typecheck-apps.mjs`, which covers `apps/*` ONLY — its own
 *     header says the root typecheck's `include` has no `apps/*` entry, so the two are
 *     complements and this file is outside it;
 *   · the Actions job that DOES typecheck `src/` — `Typecheck (main pushes / fork PRs /
 *     non-main base)` — was **skipped**, because its `if:` excludes an internal PR
 *     targeting `main`, which is the ordinary case here;
 *   · `required_status_checks` on `main` is EMPTY, so nothing blocks a merge at all.
 * The only thing that actually typechecked this file is the commit STATUS
 * `tekton / typecheck` — advisory, not a gate.
 *
 * ⚠️ THREE HONEST LIMITS, and the third was missing. (a) The unit suite does NOT catch the
 * inversion — it stays green — so if the Tekton status moves, nothing tells you. (b) An
 * `as any` at the call site defeats it, as it defeats any type-level guard. (c) 🔴 THE TYPE
 * GUARD ONLY SEES A `null`, NEVER A WRONG VALUE: a call site passing `audience: null`
 * literally type-checks fine and reintroduces the whole defect. That case is pinned
 * separately and structurally, by the argument assertion in
 * `blocks/__tests__/private-run-access.call-site-ledger.test.ts` — the two guards cover
 * different mutations and neither is sufficient alone.
 *
 * ⚠️ AND A MEASUREMENT TRAP WORTH KEEPING: a bare `npx tsc --noEmit` reported NO error
 * here. The repo's own script is what found it — it sets the memory ceiling the bare
 * invocation lacks. Do not re-derive this claim with a hand-rolled `tsc`.
 */
export function recentsEntryFor(args: {
  audience: PrivateRunAudience | null;
  appBlockId: string;
  blockId: string;
  appName: string;
}): RecentApp | null {
  if (args.audience != null) return null;
  return {
    id: args.appBlockId,
    blockId: args.blockId,
    slug: args.blockId,
    kind: 'onsite',
    hasPage: true,
    name: args.appName,
    // No `iconUrl`: the recents store never persists one (`recentlyOpenedAppsStore.ts`).
  };
}

/**
 * The private-run chrome's copy. Exported so the page test asserts the STRING a viewer
 * reads, rather than re-deriving it — a test that rebuilds the sentence from the same
 * inputs passes whatever the sentence says.
 */
export function privateRunNotice(args: {
  audience: PrivateRunAudience;
  status: string;
  /** The app's live files were unpublished: nothing is served, so no build is named. */
  unpublished?: boolean;
}): string {
  const why =
    args.audience === 'moderator'
      ? 'You are viewing this app as a moderator.'
      : args.audience === 'editor'
      ? 'You are viewing this app as a collaborator. Generation is disabled for collaborators.'
      : 'You are viewing your own app.';
  // 🔴 THE SECOND SENTENCE IS THE LOAD-BEARING ONE FOR A RE-SUBMITTED APP. `pending`
  // means the owner has re-submitted; what is DEPLOYED — and therefore what is running
  // here — is still the last APPROVED build. A reviewer who assumes otherwise reviews
  // the wrong bytes and either clears or rejects a submission they never saw.
  const which = args.unpublished
    ? 'It is not publicly listed, and its live files have been unpublished.'
    : args.status === 'pending'
    ? 'This app has been re-submitted for review, and this page is serving the last approved build — not the submitted one.'
    : 'It is not publicly listed or publicly runnable, and this page is serving its last approved build.';
  return `${why} ${which}`;
}

/** The run page's chrome while a moderator is viewing the site as another user. */
export function impersonationRunNotice(username: string | null | undefined): string {
  return `Viewing as ${
    username ?? 'this user'
  } — read-only. The app cannot write, spend or post for them.`;
}

/** Shown in place of the frame when a private run's app has had its live files unpublished. */
export const PRIVATE_RUN_UNPUBLISHED_NOTICE =
  "This app's files have been unpublished, so there is nothing to run here. New versions are still reviewed through the review queue.";

/**
 * Whether the run page frames the app. Only a PRIVATE run of an unpublished app does not: its
 * subdomain 404s, so the frame would be blank. The public path always frames (it is only
 * reached for an approved app, whose pointer is live).
 */
export function framesApp(args: {
  audience: PrivateRunAudience | null;
  privateRunUnpublished: boolean;
}): boolean {
  return !(args.audience != null && args.privateRunUnpublished);
}

/**
 * The run page's frame slot: the app's frame (`children`) when {@link framesApp} says so, else
 * the unpublished notice in its place. A component of its own so the branch is testable without
 * rendering the page.
 */
export function FrameOrUnpublishedNotice({
  framed,
  children,
}: {
  framed: boolean;
  children: ReactNode;
}) {
  if (framed) return <>{children}</>;
  return (
    <Alert
      variant="light"
      color="gray"
      icon={<IconEyeOff size={16} />}
      m="md"
      data-testid="apps-run-private-run-unpublished"
    >
      {PRIVATE_RUN_UNPUBLISHED_NOTICE}
    </Alert>
  );
}

function RunPage(props: PageProps) {
  if ('hiddenByBrowsingLevel' in props) {
    return <HiddenByBrowsingLevelNotice {...props.hiddenByBrowsingLevel} />;
  }
  return <AppPage {...props} />;
}

function AppPage(props: AppRunProps) {
  const {
    appBlockId,
    blockId,
    appId,
    appName,
    iframeSrc,
    versionSha,
    bootSkeleton,
    sandbox,
    trustTier,
    slug,
    scopes,
    isBeta,
    betaMessage,
    audience,
    launchOrigin,
    privateRunStatus,
    privateRunUnpublished,
    isHiddenForViewer,
  } = props;
  const currentUser = useCurrentUser();
  const { data: session } = useSession();
  const features = useFeatureFlags();
  const colorScheme = useComputedColorScheme('dark');
  const theme: 'light' | 'dark' = colorScheme === 'dark' ? 'dark' : 'light';

  // Record this ACTUAL run in the client-only recents store (localStorage), so
  // both the shared app-chrome "Recently run" menu AND the `/apps` home's
  // "My apps" grid can offer a 1-click return. Keyed by appBlockId (the
  // store's stable de-dup id).
  //
  // Fields, and why each is written:
  //  - `blockId` — backs `/apps/run/<blockId>` (the chrome menu's link).
  //  - `slug`    — backs `/apps/store-preview/<slug>` (the store rail's fallback
  //    link). For an on-site app the AppListing slug IS the AppBlock `block_id`
  //    (server-side single source: `app-listing-mapper.ts` → `slug: ab.blockId`),
  //    which is also why this page's own `slug` prop is `page.blockId`.
  //  - `kind`/`hasPage` — reaching THIS page means the app declares a full-page
  //    surface, so `hasPage` is true by construction; the rail uses it to decide
  //    between re-opening the run route and the detail page.
  //  - no `iconUrl` — the recents store does NOT persist one
  //    (`recentlyOpenedAppsStore.ts`): a listing icon is gated per viewer, per host and at
  //    render time, and a stored url would later render with no gate in front of it. The
  //    chrome menu reads each icon live (`ChromeRecentAppIcon` → `appListings.getAppDetail`);
  //    the `/apps` rail takes the icon from its live, gated card.
  // Fires once per mount; the store dedups, so revisiting just moves the entry to the
  // front.
  //
  // 🔴 STAMPED WITH THE VIEWER'S ACCOUNT (#4048). localStorage is per browser
  // PROFILE, so without an owner the next account to use this browser inherits
  // these entries — which is how a rail of apps that 404 for the viewer got
  // rendered. `ownerId` is `null` for a signed-out run, which is its own bucket.
  //
  // 🔴 A PRIVATE RUN WRITES NO RECENTS ENTRY. The `/apps` home's grid and the
  // chrome's "Recently run" menu both link to `/apps/run/<slug>` and to the app's STORE
  // page — and a delisted app has neither a live listing nor a public run. Recording one
  // would hand the viewer a recents entry that 404s the moment the flag narrows again, which
  // is the exact defect `ownerId` (#4048) was added to stop. The guard is inside the
  // effect rather than on the call site so the hook order is unconditional.
  const recentsOwnerId = currentUser?.id ?? null;
  useEffect(() => {
    // 🔴 NO POLARITY HERE TO GET WRONG. `recentsEntryFor` returns the entry, or `null` for
    // a private run — so this reads "write it if there is one", and the inverted form
    // (`if (!entry) record(entry, …)`) does not type-check. An audit inverted the boolean
    // guard this replaced and watched 151 tests across 8 files stay green; that shape is
    // gone rather than guarded.
    const entry = recentsEntryFor({ audience, appBlockId, blockId, appName });
    if (entry) recordRecentlyOpenedApp(entry, recentsOwnerId);
  }, [appBlockId, blockId, appName, recentsOwnerId, audience]);

  // Synthetic page instance id — the mint resolves `page_<appBlockId>` directly
  // from the approved AppBlock (no install row).
  const blockInstanceId = `page_${appBlockId}`;

  // A synthetic BlockInstall so we can reuse useBlockToken (it only reads
  // `install.blockInstanceId` and posts the context through). The manifest /
  // settings fields are unused on the page mint path.
  const install = useMemo<BlockInstall>(
    () => ({
      blockInstanceId,
      blockId,
      appId,
      appBlockId,
      manifest: {
        name: appName,
        scopes,
        iframe: { src: iframeSrc, minHeight: 200, maxHeight: null, resizable: true, sandbox },
      },
      publisherSettings: {},
      enabled: true,
      renderMode: 'iframe',
      trustTier,
    }),
    [appBlockId, appId, appName, blockId, blockInstanceId, iframeSrc, sandbox, scopes, trustTier]
  );

  // The slotContext POSTed to /api/v1/block-tokens. entityType:'none' selects
  // the page mint path server-side.
  const context = useMemo<PageContext>(
    () => ({
      slotId: 'app.page',
      entityType: 'none',
      slug,
      subPath: '',
      viewerUserId: currentUser?.id ?? null,
      viewerUsername: currentUser?.username ?? null,
      theme,
    }),
    [slug, currentUser, theme]
  );

  // #3/#6: take the consent signal + error from the mint, not just token/expiry.
  // `signedScopes` is the set the mint signed, which PageBlockHost advertises in
  // BLOCK_INIT (see `resolveAdvertisedScopes`); `missingScopes` drives consent;
  // `needsConsent`/`error` let it surface a terminal
  // state instead of hanging at `no_token`.
  // `refresh` re-mints the page token after a consent grant so the new scopes
  // flow to the block via TOKEN_REFRESH (wired to PageBlockHost.onConsentGranted,
  // mirroring how IframeHost re-mints on REQUEST_CONSENT). The rotated token's
  // TOKEN_REFRESH push delivers the granted scopes and the block retries.
  const {
    token,
    expiresAt,
    kind,
    needsConsent,
    missingScopes,
    signedScopes,
    domain,
    maxBrowsingLevel,
    effectiveBrowsingLevel,
    appData,
    viewerImage,
    error,
    // `terminal` = the mint failed, nothing usable is left, AND the hook's
    // bounded automatic re-mints are spent. A bare `error` is NOT enough to tear
    // down a running page — a transient refresh blip sets it while recovery is
    // still under way — so the mid-session escalation keys on this instead.
    terminal,
    refresh,
  } = useBlockToken(install, context);

  const viewer = currentUser
    ? { id: currentUser.id, username: currentUser.username ?? null }
    : null;

  return (
    <>
      {isHiddenForViewer ? <ReopenClearsHide slug={slug} /> : null}
      {/* 🔴 SSR RESOURCE HINT — and its VALUE comes entirely from being HERE.
          The block iframe mounts on the first client render AFTER hydration,
          hundreds of ms after this head is parsed; that gap is the head start
          the DNS/TCP/TLS handshake gets. The same link emitted from
          `PageBlockHost` would fire on the render that mounts the iframe, i.e.
          exactly when the browser would have connected anyway — shipped-looking
          and inert.

          It is a SEPARATE `<Head>` from `<Meta>` on purpose: `Meta` implements a
          stacking context in which only the topmost mounted instance renders its
          tags, so a dialog mounting its own `Meta` would suppress this hint too.
          The hint has nothing to do with document metadata precedence.

          `crossorigin` is load-bearing, not decoration — see `blockPreconnect.tsx`.
          The origin is derived from the `iframeSrc` prop this page already
          resolved in `getServerSideProps`, never rebuilt from the slug. */}
      <Head>{blockPreconnectHint(iframeSrc)}</Head>
      <Meta title={`${appName} — Civitai Apps`} deIndex />
      {/* AUTHOR-DECLARED BETA NOTICE, in the page CHROME.
          🔴 A SIBLING **ABOVE** THE HOST WRAPPER, never inside it. That wrapper is the third
          leg of this page's layout contract and its style object is pinned verbatim by
          `pageRunScrollContract.test.ts`; putting a second child inside it would leave
          `PageBlockHost`'s `flex: 1` sharing a container it is documented to own alone. As a
          preceding sibling the banner simply takes its own height out of the non-scrolling
          `<main>` and the host's `flex: 1` resolves against the remainder — no new scroll
          container, nothing clipped.
          🔴 PLAIN TEXT, for the same reason as the store detail page: `betaMessage` is
          unreviewed author copy, so it is rendered as a text node and never as markdown.
          A dropdown-only notice (`useChromeListingDetail`) would have been cheaper, but it
          only mounts once a user opens a menu — this has to be visible on arrival. */}
      {/* PRIVATE RUN NOTICE — the chrome that tells the viewer this app is NOT publicly
          runnable and why they can see it. Rendered FIRST, above the beta notice: a
          delisted app's status is the more urgent fact, and in practice the two are
          mutually exclusive anyway (a delisted app has no live listing to carry a beta
          note, so `isBeta` is always false on this path).
          🔴 NOT AUTHOR COPY — every string comes from `privateRunNotice` below, which is
          ours. The beta alert beside it renders unreviewed publisher text and says so;
          this one must never grow that property. */}
      {session?.impersonatedBy != null && (
        <Alert
          variant="light"
          color="orange"
          icon={<IconEyeOff size={16} />}
          radius={0}
          py="xs"
          data-testid="apps-run-impersonation-notice"
        >
          {impersonationRunNotice(currentUser?.username)}
        </Alert>
      )}
      {audience != null && (
        <Alert
          variant="light"
          color="yellow"
          icon={<IconEyeOff size={16} />}
          radius={0}
          py="xs"
          data-testid="apps-run-private-run-notice"
        >
          {privateRunNotice({
            audience,
            status: privateRunStatus ?? '',
            unpublished: privateRunUnpublished,
          })}
        </Alert>
      )}
      {isBeta && (
        <Alert
          variant="light"
          color="violet"
          icon={<IconFlask size={16} />}
          radius={0}
          py="xs"
          data-testid="apps-run-beta-notice"
        >
          {betaMessage ?? 'The developer has marked this app as still in development.'}
        </Alert>
      )}
      {/* 🔴 THE THIRD LEG OF THE LAYOUT CONTRACT — not incidental styling. Pinned
          by `pageRunScrollContract.test.ts`, because reverting it passes every
          other assertion in this PR while breaking the page.

          `display/flexDirection/flex/minHeight` — the host is a FLEX ITEM of
          `AppLayout`'s non-scrolling `<main>` (this page declares
          `scrollable: false` below), so this wrapper has to GROW rather than sit
          at its content height. A plain block would leave `PageBlockHost`'s
          `flex: 1` resolving against an auto-height parent, leaving the host
          sized only by `FILL_MIN_HEIGHT_PX` — measured 300px of host, 31px of
          chrome, 269px of iframe, at every viewport width.
          `minHeight: 0` defeats the flex `min-height: auto` floor so the chain
          can shrink to the viewport instead of pushing past it.

          `overflowY: auto` — the SCROLL CONTAINER OF LAST RESORT, and the reason
          `FILL_MIN_HEIGHT_PX` is safe. Every ancestor above is `overflow-hidden`
          under `scrollable: false`, so without this the host's floor would be
          clipped rather than scrolled and a short viewport (phone landscape, or
          200% zoom) would put content permanently out of reach. It costs nothing
          at ordinary sizes: above the floor `flex: 1` fills the parent exactly,
          so there is no overflow and no scrollbar. */}
      <Box
        style={{
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          width: '100%',
        }}
      >
        <FrameOrUnpublishedNotice framed={framesApp({ audience, privateRunUnpublished })}>
          <PageBlockHost
            appBlockId={appBlockId}
            blockId={blockId}
            appId={appId}
            blockInstanceId={blockInstanceId}
            appName={appName}
            iframeSrc={iframeSrc}
            versionSha={versionSha}
            bootSkeleton={bootSkeleton}
            // The full-page run surface — public, or `private-run` on the delisted fallback.
            //
            // 🔴 THE SURFACE STAYS SPLIT EVEN THOUGH THE ROUTE IS NOW SHARED, and this is the
            // single most important line of the route merge. `private-run` carries an
            // UNCONDITIONAL refusal of the BLOCK_INIT fragment fast path
            // (`blockInitFragmentEnabledWith`, refusal (1)) — a delisted app must boot on its
            // ordinary path, because the fast path perturbs `location.hash` routing and the
            // behaviour under diagnosis may be exactly that. Collapsing both onto `page-run`
            // would silently hand a suspended app the fast path its own gate refuses.
            // Pinned by `run-page-private-run.test.ts`.
            surface={hostSurfaceFor(audience)}
            // 🔴 THE DOUBLE-SCROLLBAR FIX, and it is only half of one — it is
            // correct ONLY in combination with `scrollable: false` on the `Page`
            // options below. `fit="fill"` makes the host claim no height of its
            // own, which needs an ancestor chain that already bounds it; the
            // default scrolling layout does not, so shipping either half alone
            // regresses this page, in OPPOSITE directions. Both measured, not
            // reasoned — this comment has now been wrong in BOTH directions, once
            // by guessing and once by "correcting" a claim that was already right:
            //
            //   Drop `fill` → the host claims `100dvh - 60px` again. The
            //   `overflow-hidden` chain sits ABOVE this wrapper, and this wrapper
            //   is `overflowY: 'auto'`, so the excess is SCROLLED, not clipped:
            //   a page scrollbar beside the block's own — the exact bug this PR
            //   removes. (Measured 708px of host in a 600px wrapper,
            //   `USER_SCROLLABLE=true`.)
            //
            //   Drop `scrollable: false` → the `ScrollArea` branch bounds nothing,
            //   so `flex: 1` has nothing to resolve against and the host is sized
            //   only by `FILL_MIN_HEIGHT_PX` — a fixed slab, whatever the viewport.
            //
            // Neither is clipping. Nothing in this layout clips, because this
            // wrapper can always scroll.
            fit="fill"
            sandbox={sandbox}
            trustTier={trustTier}
            slug={slug}
            token={token}
            expiresAt={expiresAt}
            tokenKind={kind}
            declaredScopes={scopes}
            missingScopes={missingScopes}
            signedScopes={signedScopes}
            needsConsent={needsConsent}
            domain={domain}
            maxBrowsingLevel={maxBrowsingLevel}
            effectiveBrowsingLevel={effectiveBrowsingLevel}
            appData={appData}
            tokenError={error != null}
            tokenTerminal={terminal}
            viewer={viewer}
            viewerImage={viewerImage}
            theme={theme}
            onConsentGranted={refresh}
            onRetryToken={refresh}
            // The chrome's "Recently run" shortcuts point at this very route, so
            // what decides whether they resolve is exactly this route's own
            // `getServerSideProps` predicate — which requires BOTH flags (see the
            // 404 above). `appBlocksPages` alone is NOT it: `appBlocks` is the
            // block-runtime kill-switch and Flipt can disable as well as enable,
            // so pages-on/blocks-off is reachable and would render guaranteed-404
            // links. (Both are redundantly true here, since we already passed that
            // gate; it is written out anyway so all four chrome mounters carry ONE
            // greppable shape and a future surface can't justify a per-surface
            // constant.)
            canOpenPage={!!(features.appBlocks && features.appBlocksPages)}
            launchOrigin={launchOrigin}
          />
        </FrameOrUnpublishedNotice>
      </Box>
    </>
  );
}

/**
 * 🔴 `scrollable: false` IS PART OF THE RENDER CONTRACT, not a cosmetic choice.
 *
 * The default (`scrollable: true`) wraps the page in `AppLayout`'s `ScrollArea`
 * — a bounded, `overflow-y: auto` viewport. A full-page App Block already owns a
 * scroll surface: the block's own document inside the iframe. Nesting one inside
 * the other is what produces the double scrollbar, because the host's height and
 * the scroll viewport's height are computed from different terms and cannot
 * agree (see `PageBlockHost`'s `fit` prop for the arithmetic).
 *
 * `scrollable: false` selects `MainContent`'s `no-scroll` branch — `flex-1
 * overflow-hidden` from the layout root down — so the outer surface has exactly
 * one height, no scrollbar of its own, and the block scrolls internally. The
 * footer is built for this mode (`AppFooter` carries `group-[.no-scroll]:`
 * variants), so it and the adhesive ad rail are deliberately left at their
 * defaults rather than nulled — this changes layout mechanics, not what the page
 * contains.
 *
 * `subNav: null` IS A PRODUCT DECISION, not just layout — DECIDED: keep it.
 * `SubNav2` renders `<HomeTabs />`, the row of top-level section pills, so this
 * removes that second-level navigation row from the route for every viewer. Four
 * reasons, written down so the call can be overturned on its merits rather than
 * rediscovered as an open question:
 *
 *   1. TOP-LEVEL NAVIGATION IS NOT LOST. `header` stays at its default, and
 *      `AppHeader` was confirmed present on the live preview — logo, search,
 *      Create, Buzz balance, account menu. Only the SECOND-level tab row goes,
 *      and its destinations stay reachable from the header.
 *   2. There IS precedent, but it is SPLIT — do not read it as a repo rule.
 *      Complete enumeration of `scrollable: false` in `src/pages` (6 routes
 *      besides this one), not a sample:
 *        pass `subNav: null` — `generate/index.tsx`, `research/rater.tsx`,
 *          `images/[imageId].tsx`
 *        keep the sub-nav — `comics/project/[id]/read.tsx`,
 *          `comics/project/[id]/iterate.tsx`, `images/iterate.tsx`
 *      3-for / 3-against. `images/iterate.tsx` is the sharpest counter-example:
 *      it nulls MORE chrome than this route does (`header: null`,
 *      `footer: null`) and still keeps the sub-nav. So this reason establishes
 *      that dropping it is a normal, precedented choice here — not that it is
 *      the convention. The weight sits on 1, 3 and 4.
 *
 *      🔴 An earlier version of this bullet said "the precedent is exact" and
 *      named two files. That was a SAMPLE generalised into an enumeration: it
 *      missed a third supporting case and all three counter-examples. Enumerate
 *      before claiming a convention.
 *   3. It costs ~52px of vertical budget (measured 2026-09-15: a 32px row plus
 *      `SubNav2`'s `py-1` and `SubNav`'s `mb-3`; 4px more on routes whose feed filters are
 *      `h-9`, such as `/comics`), on the route the site is tightest on.
 *      `subNav: null` means the band never renders here, so that is a cost
 *      avoided rather than one already counted against this page's height.
 *   4. Two chrome bars over a THIRD-PARTY app reads badly — the route already
 *      renders `AppBlockChrome` (the "Apps / <name>" breadcrumb).
 *
 * The counter-argument is consistency with the rest of the site, and (2) shows
 * this repo genuinely splits on it. The case for dropping it here rests on (1)
 * — nothing is unreachable — and on (4): unlike every route in either list
 * above, this one embeds a THIRD-PARTY app, so a second civitai nav strip sits
 * over someone else's UI. The scrollbar fix does not depend on this, so
 * restoring the tabs is a safe one-word reversal.
 *
 * Note the nav announcement slot (Buzz Bonus, event strips) still renders regardless
 * (`AppLayout` shows it in the `{!subNav && …}` branch), so it is NOT removed by this.
 */
export default Page(RunPage, {
  scrollable: false,
  subNav: null,
});
