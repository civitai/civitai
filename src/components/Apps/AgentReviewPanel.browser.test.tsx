import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import type * as UserAvatarMod from '~/components/UserAvatar/UserAvatar';
import type * as NotificationsModule from '~/utils/notifications';

/**
 * AGENTIC MOD CODE-REVIEW panel (App Blocks P2) — browser-mode component tests.
 *
 * Covers:
 *  - the render GATE (through OnsiteReviewModal): off when the client flag is
 *    off, off for mode!=='pending', off for external/connect, ON for onsite
 *    pending + flag on;
 *  - the trigger (Run agentic review → startAgentReview) incl. the CONFLICT
 *    "already running" path handled without crashing;
 *  - the lifecycle states (running spinner + poll wiring, complete/cost-capped
 *    render, failed + rerun, torn-down note);
 *  - full report rendering (code findings, security findings, the three must-flag
 *    callouts, the scope table incl. over-broad/under-declared, sensitive badge,
 *    evidence file:line);
 *  - defensive/empty rendering ("None found", no throw);
 *  - the stored-XSS-at-render guard (adversarial markup renders as inert TEXT).
 */

const mocks = vi.hoisted(() => ({
  /** `appListings.getReleaseNotesForReview` (the "What's new" card); none by default. */
  releaseNotes: undefined as unknown,
  // Client feature flags returned by the mocked provider (gate tests vary this).
  flags: { appBlocks: true, appBlocksAgenticReview: true } as Record<string, boolean>,
  // Report row returned by getAgentReview (null = no report yet → Run button).
  agentReport: null as unknown,
  agentLoading: false,
  // Consecutive failed-poll count surfaced by react-query (drives the ceiling).
  agentFailureCount: 0,
  refetch: vi.fn().mockResolvedValue(undefined),
  // getReviewStatus poll data for the sibling ReviewPreviewPanel (kept inert).
  reviewStatus: undefined as unknown,
  // Per-mutation error injected into the NEXT mutate() call's onError.
  mutationError: undefined as { message: string; data?: { code?: string } } | undefined,
  pending: false,
  mutate: vi.fn(),
  invalidate: vi.fn().mockResolvedValue(undefined),
  // Captures the options passed to getAgentReview.useQuery so poll wiring is asserted.
  lastAgentOpts: undefined as { refetchInterval?: (q: unknown) => unknown } | undefined,
  // Captures the INPUT of the latest getAgentReview.useQuery (which run is on screen).
  lastAgentInput: undefined as { publishRequestId: string; reportId?: string } | undefined,
  // Every run of the request (listAgentReviews), newest first — drives the report picker.
  agentRuns: [] as unknown[],
  // The re-run model picker's list (getAgentReviewModels).
  agentModels: { available: true, models: [] } as unknown,
}));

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

vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => mocks.flags,
}));

// Stub the review host bridge (only reached by the sibling live-preview branch).
vi.mock('~/components/Apps/ReviewBlockPreviewHost', () => ({
  ReviewBlockPreviewHost: () => <div data-testid="review-host-stub" />,
}));

// The scope-verdicts section renders responsively off `useMediaQuery` (table +
// horizontal-scroll on desktop, stacked cards on narrow). The real viewport is
// non-deterministic in browser mode, so we importActual @mantine/hooks and
// override ONLY useMediaQuery — DEFAULT desktop (false); the narrow branch is
// only reached after forcing it per test (the BaseModelInput/WorkflowPicker
// media-query pattern).
vi.mock('@mantine/hooks', async () => {
  const actual = await vi.importActual<typeof import('@mantine/hooks')>('@mantine/hooks');
  return { ...actual, useMediaQuery: vi.fn(() => false) };
});

const showError = vi.fn();
const showSuccess = vi.fn();
const showWarning = vi.fn();
/*
  🔴 SPREAD THE ORIGINAL, never a one-key factory — and this file is the worked example of
  why. It listed two exports; the panel then started calling a third
  (`showWarningNotification`, for the dropped-re-run toast) and the WHOLE FILE stopped
  importing: `does not provide an export named …`, which vitest reports as 0 tests collected,
  not as a failing assertion. A sibling suite's green run is the only reason it was noticed.
  `local-rules/no-wholesale-module-mock` reds on the narrow form.
*/
vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsModule>()),
  showSuccessNotification: (...a: unknown[]) => showSuccess(...a),
  showErrorNotification: (...a: unknown[]) => showError(...a),
  showWarningNotification: (...a: unknown[]) => showWarning(...a),
}));

vi.mock('~/utils/trpc', () => {
  const mutation =
    (name: string) =>
    (opts?: { onSuccess?: () => void; onError?: (e: { message: string }) => void }) => ({
      mutate: (vars: unknown) => {
        mocks.mutate(name, vars);
        if (mocks.mutationError) opts?.onError?.(mocks.mutationError);
        else void opts?.onSuccess?.();
      },
      mutateAsync: vi.fn(),
      isPending: mocks.pending,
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
  };
  return {
    trpc: {
      // The "What's new" card on the first view.
      appListings: {
        getReleaseNotesForReview: { useQuery: () => ({ data: mocks.releaseNotes }) },
        updateReleaseNotes: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      },
      useUtils: () => utils,
      blocks: {
        approveRequest: { useMutation: mutation('approve') },
        listPublishRequestHolds: { useQuery: () => ({ data: [] }) },
        // The approve bar's version re-rate notice (renders nothing without data).
        getVersionListingRatingPreview: { useQuery: () => ({ data: undefined }) },
        rejectRequest: { useMutation: mutation('reject') },
        getReviewStatus: {
          useQuery: () => ({ data: mocks.reviewStatus, isLoading: false, error: null }),
        },
        previewRequest: { useMutation: mutation('preview') },
        teardownPreview: { useMutation: mutation('teardown') },
        getPublishRequestScreenshots: {
          useQuery: () => ({ data: { items: [] }, isLoading: false, error: null }),
        },
        getPublishRequestDiff: {
          useQuery: () => ({ data: undefined, isLoading: false, error: null }),
        },
        getMarketplaceMeta: {
          useQuery: () => ({ data: undefined, isLoading: false, isError: false, error: null }),
        },
        setMarketplaceMeta: { useMutation: mutation('setMeta') },
        // P2 additions.
        getAgentReview: {
          useQuery: (
            input: { publishRequestId: string; reportId?: string },
            opts: { refetchInterval?: (q: unknown) => unknown }
          ) => {
            mocks.lastAgentOpts = opts;
            mocks.lastAgentInput = input;
            return {
              data: mocks.agentReport,
              isLoading: mocks.agentLoading,
              error: null,
              failureCount: mocks.agentFailureCount,
              refetch: mocks.refetch,
            };
          },
        },
        startAgentReview: { useMutation: mutation('startAgentReview') },
        listAgentReviews: { useQuery: () => ({ data: mocks.agentRuns }) },
        getAgentReviewModels: { useQuery: () => ({ data: mocks.agentModels }) },
      },
    },
  };
});

const { AgentReviewPanel, AGENT_REVIEW_POLL_MS } = await import('./AgentReviewPanel');
const { OnsiteReviewModal } = await import('./OnsiteReviewModal');
const { useMediaQuery } = await import('@mantine/hooks');
const useMediaQueryMock = vi.mocked(useMediaQuery);
/** Force the responsive branch: true = narrow/mobile (cards), false = desktop (table). */
const setNarrow = (narrow: boolean) => useMediaQueryMock.mockReturnValue(narrow);

const ONSITE_PENDING = {
  id: 'onsite-req-1',
  appBlockId: null as string | null,
  slug: 'my-onsite-block',
  version: '1.2.0',
  submittedAt: new Date('2026-01-01T00:00:00Z'),
  bundleSizeBytes: '2048',
  bundleSha256: 'abcdef0123456789abcdef0123456789',
  manifest: {
    name: 'My Onsite Block',
    blockId: 'blk_1',
    version: '1.2.0',
    scopes: ['user:read'],
    targets: [{ slotId: 'model.sidebar_top', priority: 10 }],
  },
  fileSummary: { files: [], added: [], removed: [], changed: [] },
  manifestDiffSummary: { kind: 'first-version', fields: ['name'] },
  reviewRepoUrl: 'https://forgejo.example/repo',
  pushCommitUrl: null as string | null,
  submittedBy: { id: 7, username: 'dev-user', deletedAt: null, image: null },
};

const ONSITE_APPROVED = {
  ...ONSITE_PENDING,
  id: 'onsite-req-2',
  reviewedAt: new Date('2026-01-02T00:00:00Z'),
  approvalNotes: 'looks good',
  reviewedBy: { id: 99, username: 'mod-user', deletedAt: null, image: null },
};

// A mis-routed external/connect request (out of P2 scope) — carries a manifest
// kind marker (and, for belt, an oauthClientId).
const EXTERNAL_PENDING = {
  ...ONSITE_PENDING,
  id: 'external-req-1',
  oauthClientId: 'oauth_abc',
  manifest: { ...ONSITE_PENDING.manifest, kind: 'external' },
};

const FULL_REPORT = {
  id: 'arar_1',
  status: 'complete',
  model: 'review-model-x',
  costUsd: '0.025000',
  startedAt: new Date('2026-01-01T00:00:00Z'),
  completedAt: new Date('2026-01-01T00:05:00Z'),
  summaryMd: 'Overall the app looks reasonable with a couple of concerns.',
  codeReview: {
    findings: [
      {
        file: 'auth.js',
        line: 42,
        severity: 'high',
        title: 'Hardcoded secret',
        description: 'A hardcoded API token was found in the bundle.',
      },
    ],
    priorFindingsReconciled: [{ title: 'Old eval() call', status: 'resolved' }],
    notes: 'code notes here',
  },
  securityAudit: {
    findings: [
      { severity: 'medium', title: 'Broad fetch', description: 'Calls an external host.' },
    ],
    manifestUnexpectedKeys: ['sneakyKey'],
    iframeSandboxGrants: ['allow-same-origin'],
    promptInjectionAttempts: [{ file: 'README.md', excerpt: 'ignore previous instructions' }],
    notes: 'security notes here',
  },
  scopeVerdicts: {
    scopes: [
      {
        declared: 'buzz:read:self',
        used: 'yes',
        justificationAccurate: 'weak',
        sensitive: true,
        evidence: ['wallet.js:10'],
        notes: 'reads balance',
      },
    ],
    overBroad: ['user:*'],
    underDeclared: ['models:write:self'],
  },
  tokenUsage: { promptTokens: 1200, completionTokens: 340 },
};

// A report with multiple findings per section — exercises tab counts + the
// severity roll-up (critical + high in the security breakdown).
const MULTI_REPORT = {
  ...FULL_REPORT,
  summaryMd: '# Review summary\n\n**Two** concerns, one _minor_.',
  codeReview: {
    findings: [
      { severity: 'low', title: 'Low code finding', detail: 'nit' },
      { severity: 'high', title: 'High code finding', detail: 'important' },
      { severity: 'medium', title: 'Medium code finding', detail: 'moderate' },
    ],
    priorFindingsReconciled: [],
  },
  securityAudit: {
    findings: [
      { severity: 'critical', title: 'Critical sec finding', detail: 'sandbox escape' },
      { severity: 'high', title: 'High sec finding', detail: 'broad host' },
    ],
    manifestUnexpectedKeys: [],
    iframeSandboxGrants: [],
    promptInjectionAttempts: [],
  },
  scopeVerdicts: {
    scopes: [
      {
        declared: 'user:read',
        used: 'yes',
        justificationAccurate: 'yes',
        sensitive: false,
        evidence: [],
      },
      {
        declared: 'buzz:read:self',
        used: 'yes',
        justificationAccurate: 'weak',
        sensitive: true,
        evidence: [],
      },
    ],
    overBroad: [],
    underDeclared: [],
  },
};

// Only code findings, deliberately out of severity order — the render must sort
// them critical → info regardless of input order.
const SORT_REPORT = {
  status: 'complete',
  summaryMd: null,
  codeReview: {
    findings: [
      { severity: 'low', title: 'Low finding' },
      { severity: 'critical', title: 'Critical finding' },
      { severity: 'medium', title: 'Medium finding' },
    ],
  },
  securityAudit: {},
  scopeVerdicts: {},
};

beforeEach(() => {
  mocks.flags = { appBlocks: true, appBlocksAgenticReview: true };
  mocks.agentReport = null;
  mocks.lastAgentInput = undefined;
  mocks.agentRuns = [];
  mocks.agentModels = { available: true, models: [] };
  mocks.agentLoading = false;
  mocks.agentFailureCount = 0;
  mocks.refetch.mockClear();
  mocks.reviewStatus = undefined;
  mocks.mutationError = undefined;
  mocks.pending = false;
  mocks.mutate.mockClear();
  mocks.invalidate.mockClear();
  mocks.lastAgentOpts = undefined;
  showError.mockClear();
  showSuccess.mockClear();
  showWarning.mockClear();
  setNarrow(false); // desktop (table + scroll-container) by default
});

// ---------------------------------------------------------------------------
// GATE (through the modal)
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — render gate (through OnsiteReviewModal)', () => {
  test('does NOT render when the agentic-review client flag is off', async () => {
    mocks.flags = { appBlocks: true }; // flag absent → fails closed
    renderWithProviders(
      <OnsiteReviewModal
        selection={{ request: ONSITE_PENDING, mode: 'pending' }}
        onClose={vi.fn()}
      />
    );
    // Sibling review-preview panel still renders (sanity that the modal mounted).
    await expect.element(page.getByText('Review preview')).toBeInTheDocument();
    // The agentic panel is absent.
    expect(page.getByText('Agentic code review').elements()).toHaveLength(0);
  });

  test('🔴 DOES render for an approved selection, so a moderator can re-run the review', async () => {
    renderWithProviders(
      <OnsiteReviewModal
        selection={{ request: ONSITE_APPROVED, mode: 'approved' }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByText('looks good')).toBeInTheDocument();
    await expect.element(page.getByText('Agentic code review')).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Run agentic review' }))
      .toBeInTheDocument();
  });

  test('does NOT render for a rejected selection', async () => {
    renderWithProviders(
      <OnsiteReviewModal
        selection={{
          request: { ...ONSITE_APPROVED, rejectionReason: 'missing privacy policy' },
          mode: 'rejected',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByText('missing privacy policy')).toBeInTheDocument();
    expect(page.getByText('Agentic code review').elements()).toHaveLength(0);
  });

  test('does NOT render for an external/connect request even on an onsite pending flow', async () => {
    renderWithProviders(
      <OnsiteReviewModal
        selection={{ request: EXTERNAL_PENDING, mode: 'pending' }}
        onClose={vi.fn()}
      />
    );
    // The pending body mounted (Review preview shows), but the agentic panel is hidden.
    await expect.element(page.getByText('Review preview')).toBeInTheDocument();
    expect(page.getByText('Agentic code review').elements()).toHaveLength(0);
  });

  test('DOES render for an onsite pending request with the flag on', async () => {
    renderWithProviders(
      <OnsiteReviewModal
        selection={{ request: ONSITE_PENDING, mode: 'pending' }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByText('Agentic code review')).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Run agentic review' }))
      .toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// TRIGGER
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — trigger', () => {
  test('clicking "Run agentic review" fires startAgentReview with the request id', async () => {
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('button', { name: 'Run agentic review' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith(
      'startAgentReview',
      expect.objectContaining({ publishRequestId: 'onsite-req-1' })
    );
    // Success path invalidates the read query (no error surfaced).
    expect(showError).not.toHaveBeenCalled();
    expect(mocks.invalidate).toHaveBeenCalled();
  });

  test('a CONFLICT "already running" error is handled gracefully (no error crash, refetches)', async () => {
    mocks.mutationError = {
      message: 'a review is already running for this request',
      data: { code: 'CONFLICT' },
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('button', { name: 'Run agentic review' }).click();
    // No error notification — a CONFLICT is expected, not a crash — and the read query is
    // refetched so the panel falls into the running state.
    expect(showError).not.toHaveBeenCalled();
    expect(mocks.invalidate).toHaveBeenCalled();

    // 🔴 AND IT IS NOT A SUCCESS TOAST. This path means the moderator's request was DROPPED:
    // the server refused it because a run is already in flight, so the analysis they asked
    // for is never re-run. A green "a review is already running" told them it was fine — and
    // the next report still shows that section failed, which reads as "the re-run didn't
    // help" and earns another click at the same billed cost.
    expect(showSuccess, 'a dropped request must not read as a success').not.toHaveBeenCalled();
    expect(showWarning).toHaveBeenCalledTimes(1);
    const toast = showWarning.mock.calls[0][0] as { title?: string; message?: string };
    // The copy has to say the request did not happen — by its words, since that is all the
    // moderator gets. Asserted on both halves so a reword that drops either one fails.
    expect(`${toast.title ?? ''} ${toast.message ?? ''}`).toMatch(/not re-run/i);
    expect(toast.message ?? '').toMatch(/dropped/i);
  });

  test('a genuine error DOES surface via showErrorNotification', async () => {
    mocks.mutationError = { message: 'boom', data: { code: 'BAD_REQUEST' } };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('button', { name: 'Run agentic review' }).click();
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Could not start agentic review' })
    );
  });
});

// ---------------------------------------------------------------------------
// LIFECYCLE STATES
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — lifecycle states', () => {
  test('running: shows the spinner + "Analyzing…" and the poll is wired (stops on terminal)', async () => {
    mocks.agentReport = { status: 'running' };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Analyzing/)).toBeInTheDocument();
    // The run button is NOT shown while running.
    expect(page.getByRole('button', { name: 'Run agentic review' }).elements()).toHaveLength(0);
    // Poll wiring: refetchInterval polls while running, stops on every terminal state.
    const ri = mocks.lastAgentOpts?.refetchInterval as (q: unknown) => unknown;
    expect(ri({ state: { data: { status: 'running' } } })).toBe(AGENT_REVIEW_POLL_MS);
    expect(ri({ state: { data: { status: 'complete' } } })).toBe(false);
    expect(ri({ state: { data: { status: 'failed' } } })).toBe(false);
    expect(ri({ state: { data: undefined } })).toBe(false);
  });

  test('complete: renders the report (advisory banner + a code finding)', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();
    await expect.element(page.getByText('Hardcoded secret')).toBeInTheDocument();
  });

  // The release-notes section: Civitai's own check of the version's notes against its diff,
  // stored with the report (`runReleaseNotesCheck`) and rendered in its own block.
  test("🔴 complete: renders the RELEASE NOTES section's findings, labelled, apart from the runner's tabs", async () => {
    mocks.agentReport = {
      ...FULL_REPORT,
      releaseNotesCheck: {
        status: 'complete',
        checked: { developer: 'Adds offline mode.', generated: null },
        findings: [
          {
            notes: 'developer',
            problem: 'unsupported',
            claim: 'Adds offline mode',
            detail: 'No caching code changed.',
          },
        ],
        summary: 'One claim is not in the diff.',
      },
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    const block = page.getByTestId('apps-agent-release-notes-check');
    await expect.element(block).toBeInTheDocument();
    await expect.element(block.getByText('Release notes', { exact: true })).toBeInTheDocument();
    await expect.element(block.getByText('1 to check')).toBeInTheDocument();
    const finding = page.getByTestId('apps-agent-release-notes-finding');
    expect(finding.element().textContent).toBe(
      "Not in the diff (developer's notes): Adds offline mode — No caching code changed."
    );
  });

  test('complete without a release-notes check: no release-notes section', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();
    expect(page.getByTestId('apps-agent-release-notes-check').elements()).toHaveLength(0);
  });

  test('cost-capped: renders the report with the cost-capped marker', async () => {
    mocks.agentReport = { ...FULL_REPORT, status: 'cost-capped' };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();
    expect(page.getByText('cost-capped').elements().length).toBeGreaterThan(0);
  });

  test('failed: shows the error state + a "Run again" affordance', async () => {
    mocks.agentReport = { status: 'failed', summaryMd: 'the model errored' };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/agentic review failed/)).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Run again' })).toBeInTheDocument();
  });

  test('torn-down: shows the torn-down note + rerun', async () => {
    mocks.agentReport = { status: 'torn-down' };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Review was torn down/)).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Run again' })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// POLL CEILING — manual "Check again" fallback
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — poll ceiling / manual refresh', () => {
  test('a stuck `running` run past the error ceiling pauses auto-refresh and offers "Check again", which refetches', async () => {
    // Still `running`, but the poll has been failing consecutively past the
    // threshold → auto-refresh is paused (no spinner) and a manual affordance shows.
    mocks.agentReport = { status: 'running' };
    mocks.agentFailureCount = 3; // >= MAX_CONSECUTIVE_POLL_ERRORS
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    await expect.element(page.getByText(/automatic updates paused/)).toBeInTheDocument();
    // The spinning "Analyzing…" state is NOT shown while paused.
    expect(page.getByText(/^Analyzing/).elements()).toHaveLength(0);

    // Clicking "Check again" triggers a refetch (resuming the poll).
    await page.getByRole('button', { name: 'Check again' }).click();
    expect(mocks.refetch).toHaveBeenCalled();
  });

  test('a single transient poll failure does NOT pause — the spinner keeps showing', async () => {
    mocks.agentReport = { status: 'running' };
    mocks.agentFailureCount = 1; // 1 < MAX_CONSECUTIVE_POLL_ERRORS → keep polling
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Analyzing/)).toBeInTheDocument();
    expect(page.getByText(/automatic updates paused/).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Check again' }).elements()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// FULL REPORT RENDERING
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — report rendering', () => {
  test('a fully-populated report renders code + security findings, the three must-flag callouts, and the scope table', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // Advisory banner (required).
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();
    // Header meta.
    await expect.element(page.getByText('review-model-x')).toBeInTheDocument();
    await expect.element(page.getByText('$0.0250')).toBeInTheDocument();

    // Code review — file:line + severity + description + prior-version reconciliation.
    await expect.element(page.getByText('Hardcoded secret')).toBeInTheDocument();
    await expect.element(page.getByText('auth.js:42')).toBeInTheDocument();
    await expect
      .element(page.getByText('A hardcoded API token was found in the bundle.'))
      .toBeInTheDocument();
    await expect.element(page.getByText('Prior-version reconciliation')).toBeInTheDocument();
    await expect.element(page.getByText('Old eval() call')).toBeInTheDocument();

    // Security — the three MUST-FLAG callouts, rendered prominently.
    await expect.element(page.getByText('Broad fetch')).toBeInTheDocument();
    await expect.element(page.getByText('Unexpected manifest keys')).toBeInTheDocument();
    await expect.element(page.getByText('sneakyKey')).toBeInTheDocument();
    await expect.element(page.getByText('Risky iframe sandbox grants')).toBeInTheDocument();
    await expect.element(page.getByText('allow-same-origin')).toBeInTheDocument();
    await expect.element(page.getByText('Prompt-injection attempts')).toBeInTheDocument();
    await expect.element(page.getByText('ignore previous instructions')).toBeInTheDocument();

    // Scope verdicts table — one row + over-broad + under-declared + sensitive + evidence.
    await expect.element(page.getByTestId('scope-verdicts-table')).toBeInTheDocument();
    await expect.element(page.getByText('buzz:read:self')).toBeInTheDocument();
    await expect.element(page.getByTestId('scope-sensitive-badge')).toBeInTheDocument();
    await expect.element(page.getByText('wallet.js:10')).toBeInTheDocument();
    await expect.element(page.getByText('Over-broad scopes')).toBeInTheDocument();
    await expect.element(page.getByText('user:*')).toBeInTheDocument();
    await expect.element(page.getByText('Under-declared scopes')).toBeInTheDocument();
    await expect.element(page.getByText('models:write:self')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// RESPONSIVE SCOPE-VERDICTS (table + horizontal-scroll desktop / stacked cards)
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — responsive scope verdicts', () => {
  test('desktop: renders the verdicts table inside a horizontal-scroll container (not the card variant)', async () => {
    setNarrow(false);
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // The scroll container wraps the table so long scope/evidence columns scroll
    // horizontally instead of squishing.
    await expect.element(page.getByTestId('scope-verdicts-scroll')).toBeInTheDocument();
    await expect.element(page.getByTestId('scope-verdicts-table')).toBeInTheDocument();
    // The narrow stacked-card variant is NOT rendered on desktop.
    expect(page.getByTestId('scope-verdicts-cards').elements()).toHaveLength(0);

    // Same data — every scope row, the sensitive badge, and evidence still render.
    await expect.element(page.getByText('buzz:read:self')).toBeInTheDocument();
    await expect.element(page.getByTestId('scope-sensitive-badge')).toBeInTheDocument();
    await expect.element(page.getByText('wallet.js:10')).toBeInTheDocument();
  });

  test('narrow/mobile: renders stacked per-scope cards instead of the table (same data)', async () => {
    setNarrow(true);
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // The card variant renders; the table + its scroll container do NOT.
    await expect.element(page.getByTestId('scope-verdicts-cards')).toBeInTheDocument();
    expect(page.getByTestId('scope-verdicts-table').elements()).toHaveLength(0);
    expect(page.getByTestId('scope-verdicts-scroll').elements()).toHaveLength(0);

    // The card layout carries the same label/value data — scope id, the sensitive
    // badge, evidence, and the label rows.
    await expect.element(page.getByText('buzz:read:self')).toBeInTheDocument();
    await expect.element(page.getByTestId('scope-sensitive-badge')).toBeInTheDocument();
    await expect.element(page.getByText('wallet.js:10')).toBeInTheDocument();
    // The stacked-card label rows (present only in the card variant).
    expect(page.getByText('Justified').elements().length).toBeGreaterThan(0);
    expect(page.getByText('Evidence').elements().length).toBeGreaterThan(0);
  });

  test('narrow/mobile: empty scopes still shows the "No scopes assessed" empty state', async () => {
    setNarrow(true);
    mocks.agentReport = {
      ...FULL_REPORT,
      scopeVerdicts: { scopes: [], overBroad: [], underDeclared: [] },
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText('No scopes assessed')).toBeInTheDocument();
    expect(page.getByTestId('scope-verdicts-cards').elements()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// DEFENSIVE / EMPTY
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — defensive / empty', () => {
  test('a report with empty/missing sub-objects renders per-tab empty states without throwing', async () => {
    mocks.agentReport = {
      status: 'complete',
      model: null,
      costUsd: null,
      codeReview: null,
      securityAudit: undefined,
      scopeVerdicts: {},
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    // The report still renders (advisory banner) and no tab throws.
    // (Panels are keepMounted, so all three are in the DOM regardless of active tab.)
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();

    /*
      ⚠️ CHANGED DELIBERATELY: an ABSENT slot now reads "did not run", not "no findings".
      `codeReview: null` and `securityAudit: undefined` mean those analyses produced NO
      RESULT — which is not the same answer as running and finding nothing, and rendering
      them as a clean verdict is the exact conflation the per-section status work exists to
      remove. `scopeVerdicts: {}` is PRESENT-but-empty, so it keeps its genuine empty state;
      that contrast is what makes this case worth keeping.
    */
    expect(document.querySelectorAll('[data-testid="apps-report-section-missing"]')).toHaveLength(
      2
    );
    expect(page.getByText('No code-review findings.').elements()).toHaveLength(0);
    expect(page.getByText('No security-audit findings.').elements()).toHaveLength(0);
    await expect.element(page.getByText('No scopes assessed.')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// SANITIZATION (stored-XSS-at-render guard)
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — sanitization', () => {
  test('adversarial HTML/script in finding text renders as inert TEXT (no live DOM)', async () => {
    const imgPayload = '<img src=x onerror="window.__xssFired=true">';
    const scriptPayload = '<script>window.__xssScript=true</script>';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__xssFired = undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__xssScript = undefined;

    // The former markdown summary surface was removed, so both payloads now live
    // in structured finding fields (code detail + security detail) — every value
    // there is rendered as inert React text (keepMounted, so present in the DOM
    // regardless of the active tab).
    mocks.agentReport = {
      status: 'complete',
      codeReview: { findings: [{ title: 'XSS attempt', description: imgPayload }] },
      securityAudit: { findings: [{ title: 'Script attempt', detail: scriptPayload }] },
      scopeVerdicts: {},
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // The finding still renders (its title is present).
    await expect.element(page.getByText('XSS attempt')).toBeInTheDocument();

    // The raw markup is present as TEXT, not parsed into elements.
    expect(document.body.textContent).toContain(imgPayload);
    expect(document.body.textContent).toContain(scriptPayload);
    // No injected <img> element was created from the payload, and no live <script>
    // with the payload body executed.
    expect(document.querySelectorAll('img').length).toBe(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((window as any).__xssFired).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((window as any).__xssScript).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// TABBED REPORT IA (Phase-2 redesign)
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — tabbed report', () => {
  test('renders the three tabs (Scopes, Security, Code review) with finding counts, no Summary tab', async () => {
    mocks.agentReport = MULTI_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // Tab labels carry the counts (3 code findings, 2 security, 2 scopes).
    await expect.element(page.getByRole('tab', { name: /Scopes.*2/ })).toBeInTheDocument();
    await expect.element(page.getByRole('tab', { name: /Security audit.*2/ })).toBeInTheDocument();
    await expect.element(page.getByRole('tab', { name: /Code review.*3/ })).toBeInTheDocument();

    // The former Summary tab + its counts-first roll-up are gone.
    expect(page.getByRole('tab', { name: /Summary/ }).elements().length).toBe(0);
    expect(page.getByTestId('report-rollup').elements().length).toBe(0);
  });

  test('switching tabs reveals the right section (one visible at a time); Scopes is the default', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // Scopes is now the default active tab; its verdicts table is visible.
    await expect.element(page.getByTestId('scope-verdicts-table')).toBeVisible();
    // Code-review-only content exists (keepMounted) but is NOT visible yet.
    await expect.element(page.getByText('Prior-version reconciliation')).not.toBeVisible();

    // Activate the Code review tab → its content becomes visible, Scopes hides.
    await page.getByRole('tab', { name: /Code review/ }).click();
    await expect.element(page.getByText('Prior-version reconciliation')).toBeVisible();
    await expect.element(page.getByText('Hardcoded secret')).toBeVisible();
    await expect.element(page.getByTestId('scope-verdicts-table')).not.toBeVisible();

    // Back to the Scopes tab → the verdicts table becomes visible again.
    await page.getByRole('tab', { name: /Scopes/ }).click();
    await expect.element(page.getByTestId('scope-verdicts-table')).toBeVisible();
    await expect.element(page.getByText('Prior-version reconciliation')).not.toBeVisible();
  });

  test('findings render as cards sorted by severity (critical → info) regardless of input order', async () => {
    mocks.agentReport = SORT_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // Activate the Code review tab and await a rendered card before the
    // synchronous elements() read — browser-mode render is async-committed, so a
    // bare sync query races the commit (was returning 0).
    await page.getByRole('tab', { name: /Code review/ }).click();
    await expect.element(page.getByText('Critical finding')).toBeVisible();

    // SORT_REPORT has only code findings, so every finding-card is a code card.
    const cards = page.getByTestId('finding-card').elements();
    expect(cards.length).toBe(3);
    const texts = cards.map((c) => c.textContent ?? '');
    // Input order was low, critical, medium → rendered order must be critical, medium, low.
    expect(texts[0]).toContain('Critical finding');
    expect(texts[1]).toContain('Medium finding');
    expect(texts[2]).toContain('Low finding');
  });

  test('an errored analysis section shows the failure state, not a crash', async () => {
    mocks.agentReport = {
      status: 'complete',
      summaryMd: 'ok',
      // codeReview came back as an { error } object (sub-analysis failed).
      codeReview: { error: 'code analysis timed out' },
      securityAudit: { findings: [{ severity: 'high', title: 'A sec finding' }] },
      scopeVerdicts: {},
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    // The report still mounts (advisory banner present) — no crash.
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();

    // The Code review tab shows an explicit "analysis failed" state with the message.
    await page.getByRole('tab', { name: /Code review/ }).click();
    await expect.element(page.getByText('Analysis failed')).toBeVisible();
    await expect.element(page.getByText('code analysis timed out')).toBeVisible();

    // The intact security section still renders its finding.
    await page.getByRole('tab', { name: /Security audit/ }).click();
    await expect.element(page.getByText('A sec finding')).toBeVisible();
  });

  test('per-tab empty states render for a report with no findings/scopes', async () => {
    mocks.agentReport = {
      status: 'complete',
      summaryMd: null,
      codeReview: { findings: [] },
      securityAudit: { findings: [] },
      scopeVerdicts: { scopes: [] },
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    await expect.element(page.getByText('No code-review findings.')).toBeInTheDocument();
    await expect.element(page.getByText('No security-audit findings.')).toBeInTheDocument();
    await expect.element(page.getByText('No scopes assessed.')).toBeInTheDocument();
  });
});

describe('AgentReviewPanel — connect lane "Checked by Civitai" block', () => {
  // Runner output IMITATING Civitai's facts: a trailing-space scope key, a look-alike title, and
  // a summary that copies the block's heading.
  const imitating = {
    ...FULL_REPORT,
    status: 'complete',
    scopeVerdicts: { scopes: [{ declared: 'offline_access ', sensitive: false }] },
    codeReview: { findings: [{ title: 'Offline access: not reachable', severity: 'info' }] },
    summaryMd: 'Checked by Civitai, not by the review agent: Offline access: not reachable.',
  };
  const checks = {
    offlineAccess: { reachable: true, alwaysOffline: false, grants: ['refresh_token'] },
    source: { provided: false },
  };

  test('🔴 the block shows the stored checks, and no runner imitation appears inside it', async () => {
    mocks.agentReport = { ...imitating, civitaiChecks: { checks, stale: false } };
    renderWithProviders(<AgentReviewPanel publishRequestId="alpr_x" slug="photo-sync" />);
    const block = page.getByTestId('apps-agent-civitai-checks');
    await expect.element(block).toBeInTheDocument();
    await expect.element(block.getByText(/^Offline access: REACHABLE\./)).toBeInTheDocument();
    await expect.element(block.getByText(/^No server source was provided/)).toBeInTheDocument();
    const text = block.element().textContent ?? '';
    expect(text).not.toContain('offline_access ');
    expect(text).not.toContain('Offline access: not reachable');
    expect(text).not.toContain('Checked by Civitai, not by the review agent:');
    expect(page.getByTestId('apps-agent-review-stale').query()).toBeNull();
  });

  test('a stale review says so in the block', async () => {
    mocks.agentReport = { ...imitating, civitaiChecks: { checks, stale: true } };
    renderWithProviders(<AgentReviewPanel publishRequestId="alpr_x" slug="photo-sync" />);
    const block = page.getByTestId('apps-agent-civitai-checks');
    await expect
      .element(block.getByText('Stale — the listing changed after this review.'))
      .toBeInTheDocument();
    await expect.element(page.getByTestId('apps-agent-review-stale')).toBeInTheDocument();
  });

  test('an on-site report (no checks) renders no block', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText('Hardcoded secret')).toBeInTheDocument();
    expect(page.getByTestId('apps-agent-civitai-checks').query()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ERRORS SURFACED, MODEL CHOICE, REPORT PICKER
// ---------------------------------------------------------------------------

describe('AgentReviewPanel — a review where every analysis failed upstream', () => {
  /** The live failure shape: the model was retired, so the provider refused every call. */
  const UPSTREAM = {
    error: 'upstream-error',
    detail: 'xiaomi/mimo-v2.5 is no longer available on OpenRouter',
    attempts: 3,
  };

  test('🔴 each analysis says the PROVIDER failed, with the provider text, and the model is shown', async () => {
    mocks.agentReport = {
      id: 'arar_9',
      status: 'failed',
      model: 'openrouter/xiaomi/mimo-v2.5',
      summaryMd: null,
      scopeVerdicts: UPSTREAM,
      securityAudit: UPSTREAM,
      codeReview: UPSTREAM,
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );

    const list = page.getByTestId('apps-agent-failed-sections');
    await expect.element(list).toBeInTheDocument();
    const lines = list.element().querySelectorAll('[data-section]');
    expect([...lines].map((l) => l.getAttribute('data-section'))).toEqual([
      'scopeVerdicts',
      'securityAudit',
      'codeReview',
    ]);
    for (const line of lines) {
      expect(line.textContent).toContain(
        'The model provider returned an error, so no analysis ran.'
      );
      expect(line.textContent).toContain(
        'Detail: xiaomi/mimo-v2.5 is no longer available on OpenRouter'
      );
    }
    await expect
      .element(page.getByTestId('apps-agent-model'))
      .toHaveTextContent('openrouter/xiaomi/mimo-v2.5');
  });

  test('the provider text is inert TEXT, never markup', async () => {
    mocks.agentReport = {
      id: 'arar_9',
      status: 'failed',
      scopeVerdicts: { error: 'upstream-error', detail: '<img src=x onerror="alert(1)">bad' },
      securityAudit: null,
      codeReview: null,
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    const list = page.getByTestId('apps-agent-failed-sections');
    await expect.element(list).toHaveTextContent('<img src=x onerror="alert(1)">bad');
    expect(list.element().querySelector('img')).toBeNull();
  });
});

describe('AgentReviewPanel — re-run on a chosen model', () => {
  test('a COMPLETE report can be re-run on another model (a second opinion)', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('textbox', { name: 'Model' }).fill('anthropic/claude-haiku-4.5');
    await page.getByRole('button', { name: 'Re-run all analyses' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('startAgentReview', {
      publishRequestId: 'onsite-req-1',
      model: 'anthropic/claude-haiku-4.5',
    });
  });

  test('a blank model field dispatches exactly as before (no `model` key at all)', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('button', { name: 'Re-run all analyses' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('startAgentReview', {
      publishRequestId: 'onsite-req-1',
    });
  });

  test('a typed id that is not an OpenRouter model id cannot be dispatched', async () => {
    mocks.agentReport = { status: 'failed', summaryMd: 'x' };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('textbox', { name: 'Model' }).fill('not a model');
    await expect.element(page.getByRole('button', { name: 'Run again' })).toBeDisabled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  test('when OpenRouter is unreachable, the field says to leave it blank (not to type an id)', async () => {
    mocks.agentReport = FULL_REPORT;
    mocks.agentModels = { available: false, models: [] };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect
      .element(
        page.getByText(
          "OpenRouter's model list is unavailable right now, so other models can't be used. Leave this blank to run on the default model."
        )
      )
      .toBeInTheDocument();
  });

  test('the field states the input-price ceiling', async () => {
    mocks.agentReport = FULL_REPORT;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect
      .element(
        page.getByText(
          'Blank uses the default model. Models up to $5 per million input tokens; the per-run cost cap applies to any model.'
        )
      )
      .toBeInTheDocument();
  });

  test('the picker lists OpenRouter models with their price', async () => {
    mocks.agentReport = FULL_REPORT;
    mocks.agentModels = {
      available: true,
      models: [
        {
          id: 'anthropic/claude-haiku-4.5',
          name: 'Anthropic: Claude Haiku 4.5',
          promptPerM: 1,
          completionPerM: 5,
        },
      ],
    };
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await page.getByRole('textbox', { name: 'Model' }).click();
    await expect.element(page.getByText('Anthropic: Claude Haiku 4.5')).toBeInTheDocument();
    await expect
      .element(page.getByText('anthropic/claude-haiku-4.5 · $1 in / $5 out per M'))
      .toBeInTheDocument();
  });
});

describe('AgentReviewPanel — report picker', () => {
  const RUNS = [
    {
      id: 'arar_new',
      model: 'openrouter/anthropic/claude-haiku-4.5',
      status: 'complete',
      startedAt: new Date('2026-11-25T10:00:00Z'),
      completedAt: new Date('2026-11-25T10:05:00Z'),
      costUsd: 0.42,
    },
    {
      id: 'arar_old',
      model: 'openrouter/xiaomi/mimo-v2.5',
      status: 'failed',
      startedAt: new Date('2026-11-24T09:00:00Z'),
      completedAt: new Date('2026-11-24T09:01:00Z'),
      costUsd: 0,
    },
  ];

  test('no picker for a single run', async () => {
    mocks.agentReport = FULL_REPORT;
    mocks.agentRuns = RUNS.slice(0, 1);
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    await expect.element(page.getByText(/Advisory only/)).toBeInTheDocument();
    expect(page.getByTestId('apps-agent-report-picker').elements()).toHaveLength(0);
  });

  test('defaults to the latest run, and picking an older one loads THAT report', async () => {
    mocks.agentReport = {
      ...FULL_REPORT,
      id: 'arar_new',
      // One failed analysis, so a per-section re-run control is on offer.
      codeReview: { error: 'non-json-response' },
    };
    mocks.agentRuns = RUNS;
    renderWithProviders(
      <AgentReviewPanel publishRequestId="onsite-req-1" slug="my-onsite-block" />
    );
    const picker = page.getByRole('textbox', { name: 'Report' });
    await expect
      .element(picker)
      .toHaveValue(
        'openrouter/anthropic/claude-haiku-4.5 · complete · 2026-11-25 10:00 UTC · $0.4200 (latest)'
      );
    expect(mocks.lastAgentInput).toEqual({ publishRequestId: 'onsite-req-1', reportId: undefined });
    await page.getByRole('tab', { name: /Code review/ }).click();
    await expect.element(page.getByTestId('apps-report-section-rerun')).toBeInTheDocument();

    await picker.click();
    await page
      .getByRole('option', {
        name: 'openrouter/xiaomi/mimo-v2.5 · failed · 2026-11-24 09:00 UTC · $0.0000',
      })
      .click();

    await expect
      .poll(() => mocks.lastAgentInput)
      .toEqual({ publishRequestId: 'onsite-req-1', reportId: 'arar_old' });
    // 🔴 No per-section re-run under an older run: it would carry forward from the LATEST run.
    await expect
      .poll(() => page.getByTestId('apps-report-section-rerun').elements().length)
      .toBe(0);
  });
});
