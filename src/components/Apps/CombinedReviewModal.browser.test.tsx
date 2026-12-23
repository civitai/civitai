import { beforeEach, describe, expect, test, vi } from 'vitest';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import type * as NotificationsModule from '~/utils/notifications';
import type * as TrpcModule from '~/utils/trpc';
// 🔴 `import type`, not a value import. A top-level VALUE import in a browser-mode
// test resolves a SECOND copy of React and fails the whole file with "Invalid hook
// call", reported as `Tests no tests`. A type import is erased at compile time.
import type { ListingDetail } from '~/server/schema/blocks/app-listing-read.schema';
import type * as UserAvatarMod from '~/components/UserAvatar/UserAvatar';

/**
 * The COMBINED code + listing-media review surface (Item 4) — browser-mode render
 * test (`Component tests` in CI; the node-tier gate for the pairing logic is the
 * `unifiedReviewRow` unit suite). Asserts:
 *  - BOTH stacked section headers render (App code review + Listing media);
 *  - the CODE section shows the agent ReportTabs (Scopes/Security/Code review);
 *  - the MEDIA section shows the listing PREVIEW (card + detail) + the assets/
 *    content-review surface;
 *  - the two approve buttons call DISTINCT procs with DISTINCT request ids —
 *    approving the code section fires ONLY `blocks.approveRequest`; approving the
 *    media section fires ONLY `appListings.approveExternalRequest`.
 *
 * Everything network-touching (both bodies' many trpc queries/mutations) is mocked;
 * `mocks.mutate(name, vars)` records every mutation so the distinct-handler
 * assertion can prove approving one section never triggers the other's proc.
 */

const CODE_REQUEST = {
  id: 'code-req-1',
  appBlockId: 'blk_1',
  slug: 'combo-app',
  version: '1.2.0',
  submittedAt: new Date('2026-01-01T00:00:00Z'),
  bundleSizeBytes: '2048',
  bundleSha256: 'abcdef0123456789abcdef0123456789',
  manifest: {
    name: 'Combo App',
    blockId: 'blk_1',
    version: '1.2.0',
    scopes: ['user:read'],
    targets: [{ slotId: 'model.sidebar_top', priority: 10 }],
  },
  fileSummary: {
    files: [{ path: 'index.js', sha256: 'x', sizeBytes: 10 }],
    added: ['index.js'],
    removed: [],
    changed: [],
  },
  manifestDiffSummary: { kind: 'first-version', fields: ['name'] },
  reviewRepoUrl: 'https://forgejo.example/repo',
  pushCommitUrl: null as string | null,
  submittedBy: { id: 7, username: 'dev-user', deletedAt: null, image: null },
};

const LISTING_ROW = {
  id: 'media-req-1',
  kind: 'onsite' as const,
  appListingId: 'apl_1',
  slug: 'combo-app',
  status: 'pending',
  submittedAt: '2026-01-02T00:00:00Z',
  changelog: null,
  appListing: {
    name: 'Combo App',
    externalUrl: null,
    category: 'utility',
    contentRating: 'PG',
  },
  submittedBy: { id: 7, username: 'dev-user', deletedAt: null, image: null },
};

const SELECTION = {
  onsiteRequestId: CODE_REQUEST.id,
  listingRequestId: LISTING_ROW.id,
  onsiteRequest: CODE_REQUEST,
  listingRow: LISTING_ROW,
};

const AGENT_REPORT = {
  status: 'complete',
  codeReview: {
    findings: [{ severity: 'medium', title: 'A code finding', detail: 'code detail' }],
  },
  securityAudit: { findings: [] },
  scopeVerdicts: { scopes: [] },
};

// Clean, fully-scanned assets so the media Approve… is enabled (not scan-gated).
const ASSETS = {
  listingId: 'apl_1',
  iconId: 1,
  coverId: 2,
  iconNsfwLevel: 1,
  coverNsfwLevel: 1,
  iconScanStatus: 'scanned',
  coverScanStatus: 'scanned',
  screenshots: [
    { id: 's1', imageId: 3, order: 0, caption: null, nsfwLevel: 1, scanStatus: 'scanned' },
  ],
  completeness: { complete: true, missing: [] },
  hasBlockedAsset: false,
  hasPendingScan: false,
};

// The mod-only listing-preview projection result: the shadow's REAL media + scalars,
// projected into the store card + detail shapes (the section renders these directly).
const LISTING_PREVIEW = {
  card: {
    id: 'apl_1',
    slug: 'combo-app',
    kind: 'onsite' as const,
    name: 'Combo App',
    tagline: 'a handy combo',
    category: 'utility',
    contentRating: 'PG',
    iconUrl: LOADABLE_IMAGE_DATA_URI,
    coverUrl: LOADABLE_IMAGE_DATA_URI,
    creator: { id: 7, username: 'dev-user', image: null },
    recommend: { recommendedCount: 0, notRecommendedCount: 0, recommendPct: null },
    reviewCount: 0,
    kindData: { kind: 'onsite' as const, appBlockId: 'blk_1', hasPage: false, liveUrl: '' },
  },
  detail: {
    id: 'apl_1',
    serialId: 1,
    slug: 'combo-app',
    kind: 'onsite' as const,
    name: 'Combo App',
    tagline: 'a handy combo',
    description: 'About the combo app.',
    category: 'utility',
    contentRating: 'PG',
    iconUrl: LOADABLE_IMAGE_DATA_URI,
    coverUrl: LOADABLE_IMAGE_DATA_URI,
    creator: { id: 7, username: 'dev-user', image: null },
    recommend: { recommendedCount: 0, notRecommendedCount: 0, recommendPct: null },
    reviewCount: 0,
    // The two fields the store-detail header + Details rail read. Present here because
    // the real `projectListingDetail` always supplies them; the fixture is a stand-in
    // for that projection and must not be thinner than it.
    installCount: 0,
    openCount: null,
    updatedAt: '2026-03-04T05:06:07.000Z',
    screenshots: [{ url: 'https://cdn.example/shot-1.png', caption: 'shot one' }],
    // 🔴 REQUIRED, and `[]` is not cosmetic here. `AppListingDetailBody` reads
    // `detail.scopes.length` to decide whether to render the pre-launch permission
    // disclosure, so omitting it makes this modal THROW on render rather than merely
    // skip a section.
    scopes: [],
    // 🔴 REQUIRED FOR THE SAME REASON — the body reads `detail.connectScopes.length`
    // for the off-site connect disclosure. `[]` is also the honest value: this is an
    // ON-SITE fixture, and an on-site listing requests no OAuth-connect scopes.
    connectScopes: [],
    // The remaining fields the real projection always supplies. They are here to make
    // the `satisfies` below reachable, not because this modal reads them.
    collaborators: [],
    sourceRepoUrl: null,
    issueTrackerUrl: null,
    isBeta: false,
    betaMessage: null,
    forkable: false,
    forkOf: null,
    restrictedAudience: null,
    kindData: { kind: 'onsite' as const, appBlockId: 'blk_1', hasPage: false, liveUrl: '' },
  } satisfies ListingDetail,
};

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn().mockResolvedValue(undefined),
  mutate: vi.fn(),
}));

// 🔴 `importOriginal` SPREAD, not a wholesale replacement (local-rules/
// no-wholesale-module-mock). A hand-written factory silently breaks the day the
// module graph reaches an export it omits — measured: once the listing detail
// began importing `SmartCreatorCard` (→ ChatUserButton → useChatEnabled), a
// factory listing only `useFeatureFlags` made this whole FILE fail to import with
// `does not provide an export named 'useFeatureFlagsReady'`, reported as 0 tests
// collected rather than as a failure.

/*
  🔴 `UserAvatar` IS STUBBED, AND IT IS A NEW DEPENDENCY OF THIS TREE. The shared review
  body's submitter line now renders the SAME avatar chip the queue list does, and the real
  component reaches `trpc.user.getById`, `useCurrentUser`,
  `useViewerBrowsingLevelDebounced` and `useBrowsingSettings` — none of which this harness
  mounts, so it throws and blanks the whole render. The stub keeps the only contract this
  suite cares about (WHICH user, and whether it links) and the real component is exercised
  for real in `ReviewSubmitterMeta.browser.test.tsx`. Precedent:
  `UnifiedReviewList.browser.test.tsx`, for the same component and the same reason.
*/
vi.mock('~/components/UserAvatar/UserAvatar', async (importOriginal) => ({
  ...(await importOriginal<typeof UserAvatarMod>()),
  UserAvatar: ({
    user,
    linkToProfile,
  }: {
    user: { id: number; username?: string | null };
    linkToProfile?: boolean;
  }) =>
    linkToProfile ? (
      <a href={`/user/${user.username ?? user.id}`} data-testid="submitter-link">
        {user.username ?? '[deleted]'}
      </a>
    ) : (
      <span>{user.username ?? '[deleted]'}</span>
    ),
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => ({ appBlocks: true, appBlocksAgenticReview: true }),
}));

// Keep the code section's heavy sub-graphs light (their own behaviour is covered
// elsewhere): the review host bridge + the agent chat.
vi.mock('~/components/Apps/ReviewBlockPreviewHost', () => ({
  ReviewBlockPreviewHost: () => <div data-testid="review-host-stub" />,
}));
vi.mock('~/components/Apps/AgentReviewChat', () => ({ AgentReviewChat: () => null }));

// Same reasoning as the `~/utils/trpc` factory below, and the same fix — this one is here
// because it actually fired. #5082 added `showWarningNotification` to
// `HideUserButton/BlockUserButton`, which this file reaches through
// OffsiteReviewQueue -> AppListingDetailBody -> AppListingComments -> CommentsV3/CommentItem, and
// the one-key factory then failed the WHOLE FILE at the browser's ESM link step:
// `SyntaxError: The requested module '/src/utils/notifications.tsx' does not provide an export
// named 'showWarningNotification'`. Spread the original; override only what is silenced. #5102
vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsModule>()),
  showSuccessNotification: vi.fn(),
  showErrorNotification: vi.fn(),
}));

// Only the `trpc` client itself is overridden — the rest of `~/utils/trpc`'s real exports
// (setTrpcBatchingEnabled, trpcVanilla, queryClient, ...) are kept via importOriginal so any
// transitively-imported consumer elsewhere in the tree (e.g. session/provider chains) still
// gets a real binding instead of the whack-a-mole of hand-naming every export they touch.
// Without the spread, a LATER PR adding an export to `~/utils/trpc` breaks this file's ESM
// link ("does not provide an export named X") and the whole file collects 0 tests.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof TrpcModule>();
  const mutation =
    (name: string) =>
    (opts?: { onSuccess?: () => void; onError?: (e: { message: string }) => void }) => ({
      mutate: (vars: unknown) => {
        mocks.mutate(name, vars);
        void opts?.onSuccess?.();
      },
      mutateAsync: vi.fn(),
      isPending: false,
    });
  const inert = { invalidate: mocks.invalidate };
  const utils = {
    blocks: {
      listPendingRequests: inert,
      listApprovedRequests: inert,
      listRejectedRequests: inert,
      getReviewStatus: inert,
      listActivePreviews: inert,
      getAgentReview: inert,
      listAgentReviews: inert,
      getMarketplaceMeta: inert,
      getFeaturedBlocks: inert,
      listAvailable: inert,
    },
    appListings: {
      listPendingRequests: inert,
      listApprovedRequests: inert,
      listRejectedRequests: inert,
    },
  };
  return {
    ...actual,
    trpc: makeTrpcProxy(
      {
        'blocks.approveRequest': { useMutation: mutation('blocks.approve') },
        'blocks.rejectRequest': { useMutation: mutation('blocks.reject') },
        'blocks.getReviewStatus': {
          useQuery: () => ({ data: null, isLoading: false, error: null }),
        },
        'blocks.previewRequest': { useMutation: mutation('blocks.preview') },
        'blocks.teardownPreview': { useMutation: mutation('blocks.teardown') },
        'blocks.getPublishRequestScreenshots': {
          useQuery: () => ({ data: { items: [] }, isLoading: false, error: null }),
        },
        'blocks.getPublishRequestDiff': {
          useQuery: () => ({ data: undefined, isLoading: false, error: null }),
        },
        'blocks.getAgentReview': {
          useQuery: () => ({
            data: AGENT_REPORT,
            isLoading: false,
            error: null,
            failureCount: 0,
            refetch: vi.fn(),
          }),
        },
        'blocks.startAgentReview': { useMutation: mutation('blocks.startAgentReview') },
        // A complete newest review, so the approve gate (lane on above) lets Approve through.
        'blocks.listAgentReviews': {
          useQuery: () => ({
            data: [{ status: 'complete', sectionsOk: true, impersonation: 'complete' }],
            isSuccess: true,
            isError: false,
          }),
        },
        'blocks.getMarketplaceMeta': {
          useQuery: () => ({ data: undefined, isLoading: false, isError: false, error: null }),
        },
        'blocks.setMarketplaceMeta': { useMutation: mutation('blocks.setMeta') },
        'appListings.getAssets': {
          useQuery: () => ({ data: ASSETS, isLoading: false, error: null }),
        },
        'appListings.approveExternalRequest': { useMutation: mutation('appListings.approve') },
        'appListings.rejectExternalRequest': { useMutation: mutation('appListings.reject') },
        // The mod-only listing-preview projection — returns the shadow's REAL media
        // + scalars so the media section renders the actual card + detail preview.
        'appListings.getListingPreviewForReview': {
          useQuery: () => ({ data: LISTING_PREVIEW, isLoading: false, error: null }),
        },
      },
      // A stable `useUtils`, so every invalidate lands on the one `mocks.invalidate` spy —
      // the proxy's default mints a fresh spy per read (test/trpcProxyStub.ts).
      { useUtils: () => utils }
    ),
  };
});

const { CombinedReviewModal } = await import('./CombinedReviewModal');

beforeEach(() => {
  mocks.invalidate.mockClear();
  mocks.mutate.mockClear();
});

describe('CombinedReviewModal', () => {
  test('renders BOTH section headers, the code ReportTabs, and the media preview + assets', async () => {
    renderWithProviders(<CombinedReviewModal selection={SELECTION} onClose={vi.fn()} />);

    // Both stacked section headers. `getByText` is SUBSTRING-matching by default, and
    // #3412 added the `apps-offsite-onsite-note` prose ("Listing media update — ...")
    // which also contains "Listing media" — two matches, and a strict query throws.
    // `exact: true` pins the HEADER itself (the thing this assertion is about) rather
    // than loosening to `.first()`, which the note alone would satisfy.
    await expect.element(page.getByText('App code review')).toBeInTheDocument();
    await expect.element(page.getByText('Listing media', { exact: true })).toBeInTheDocument();

    // Code section: the agent ReportTabs (its tabs) render.
    await expect.element(page.getByRole('tab', { name: /Scopes/ })).toBeInTheDocument();
    await expect.element(page.getByRole('tab', { name: /Code review/ })).toBeInTheDocument();
    // Code section: the on-site bundle affordance.
    await expect.element(page.getByText('Show code diff')).toBeInTheDocument();

    // Media section: the listing PREVIEW (card + detail) + the content-review surface.
    await expect.element(page.getByTestId('apps-listing-preview')).toBeInTheDocument();
    await expect.element(page.getByTestId('apps-listing-preview-card')).toBeInTheDocument();
    await expect.element(page.getByTestId('apps-listing-preview-detail')).toBeInTheDocument();
    await expect.element(page.getByText('Content review checklist')).toBeInTheDocument();
    // The REAL projected data renders — the tagline + description come ONLY from the
    // proc projection (the placeholder-fallback builder yields null for both), so their
    // presence proves the preview is showing the real shadow projection, not a fallback.
    const detailScope = page.getByTestId('apps-listing-preview-detail');
    await expect.element(detailScope.getByText('a handy combo')).toBeInTheDocument();
    await expect.element(detailScope.getByText('About the combo app.')).toBeInTheDocument();
  });

  test('approving the CODE section fires ONLY blocks.approveRequest with the code request id', async () => {
    renderWithProviders(<CombinedReviewModal selection={SELECTION} onClose={vi.fn()} />);
    await page.getByRole('button', { name: 'Approve + build' }).click();

    const names = mocks.mutate.mock.calls.map((c) => c[0]);
    expect(names).toContain('blocks.approve');
    expect(names).not.toContain('appListings.approve');
    const approveCall = mocks.mutate.mock.calls.find((c) => c[0] === 'blocks.approve');
    expect(approveCall?.[1]).toMatchObject({ publishRequestId: 'code-req-1' });
  });

  test('approving the MEDIA section fires ONLY appListings.approveExternalRequest with the media request id', async () => {
    renderWithProviders(<CombinedReviewModal selection={SELECTION} onClose={vi.fn()} />);
    // Two-step: open the approve sub-form, then confirm.
    await page.getByTestId('apps-offsite-approve-open').click();
    await page.getByTestId('apps-offsite-approve-confirm').click();

    const names = mocks.mutate.mock.calls.map((c) => c[0]);
    expect(names).toContain('appListings.approve');
    expect(names).not.toContain('blocks.approve');
    const approveCall = mocks.mutate.mock.calls.find((c) => c[0] === 'appListings.approve');
    expect(approveCall?.[1]).toMatchObject({ publishRequestId: 'media-req-1' });
  });
});
