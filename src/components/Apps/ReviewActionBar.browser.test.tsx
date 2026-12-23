import superjson from 'superjson';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcMod from '~/utils/trpc';
import type * as NotificationsMod from '@mantine/notifications';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders as renderWithViewer } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * `ReviewActionBar` — the approve/reject control surface extracted from
 * `OnsiteReviewModalBody` so the modal (inline footer) and the review PAGE (sticky
 * bottom bar) render the SAME controls + mutations from one source.
 *
 * This suite is the proof the extraction is behaviour-preserving (it ports the
 * modal's approve-fires / reject-gate / error / read-only assertions onto the bar
 * directly) PLUS the NEW page-facing surface: the `onStatusChange` mutation-status
 * callback (submitting / approved / rejected / error) the page uses to drive its
 * aria-live region and route-leave guard, and the `busyRef` the modal still writes.
 */

const PENDING = {
  id: 'req-1',
  appBlockId: null as string | null,
  slug: 'my-block',
  version: '1.2.0',
  submittedAt: new Date('2026-01-01T00:00:00Z'),
  bundleSizeBytes: '2048',
  bundleSha256: 'abc',
  manifest: { name: 'My Block', scopes: ['user:read'], targets: [] },
  fileSummary: { files: [], added: [], removed: [], changed: [] },
  manifestDiffSummary: { kind: 'first-version', fields: ['name'] },
  reviewRepoUrl: 'https://forgejo.example/repo',
  pushCommitUrl: null as string | null,
  submittedBy: { id: 7, username: 'dev-user', deletedAt: null, image: null },
};

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn().mockResolvedValue(undefined),
  mutate: vi.fn(),
  errorMode: false,
  pending: false,
  assets: { data: undefined as unknown, isError: false },
  assetsQuery: vi.fn(),
  holds: [] as unknown[],
  approveResult: undefined as unknown,
  versionPreview: undefined as unknown,
  versionPreviewError: false,
  versionPreviewQuery: vi.fn(),
  flags: null as Record<string, boolean> | null,
  agentRuns: undefined as
    | { status: string; sectionsOk?: boolean; severities?: string[]; impersonation?: string }[]
    | undefined,
}));

const notified = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@mantine/notifications', async (importOriginal) => {
  const real = await importOriginal<typeof NotificationsMod>();
  return {
    ...real,
    showNotification: (n: Parameters<typeof real.showNotification>[0]) => {
      notified.push(n as unknown as Record<string, unknown>);
      return real.showNotification(n);
    },
  };
});

const showError = vi.fn();
vi.mock('~/utils/notifications', () => ({
  showSuccessNotification: vi.fn(),
  showWarningNotification: vi.fn(),
  showErrorNotification: (...a: unknown[]) => showError(...a),
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const mutation =
    (name: string) =>
    (opts?: { onSuccess?: (r?: unknown) => void; onError?: (e: { message: string }) => void }) => ({
      mutate: (vars: unknown) => {
        mocks.mutate(name, vars);
        if (mocks.errorMode) opts?.onError?.({ message: 'boom' });
        else void opts?.onSuccess?.(name === 'approve' ? mocks.approveResult : undefined);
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
      listPublishRequestHolds: inert,
      listAgentReviews: inert,
      getAgentReview: inert,
    },
    appListings: { listPendingRequests: inert },
  };
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy(
      {
        'blocks.approveRequest': { useMutation: mutation('approve') },
        'blocks.rejectRequest': { useMutation: mutation('reject') },
        'blocks.listPublishRequestHolds': { useQuery: () => ({ data: mocks.holds }) },
        'blocks.clearPublishRequestHold': { useMutation: mutation('clearHold') },
        'blocks.startAgentReview': { useMutation: mutation('startAgentReview') },
        'blocks.listAgentReviews': {
          useQuery: (_input: unknown, opts?: { enabled?: boolean }) =>
            opts?.enabled === false || !mocks.agentRuns
              ? { data: undefined, isSuccess: false, isError: false }
              : { data: mocks.agentRuns, isSuccess: true, isError: false },
        },
        'blocks.placePublishRequestHold': { useMutation: mutation('placeHold') },
        'blocks.getVersionListingRatingPreview': {
          useQuery: (input: unknown, opts: unknown) => {
            mocks.versionPreviewQuery(input, opts);
            return { data: mocks.versionPreview, isError: mocks.versionPreviewError };
          },
        },
        'appListings.getAssets': {
          useQuery: (input: unknown, opts: unknown) => {
            mocks.assetsQuery(input, opts);
            return { data: mocks.assets.data, isError: mocks.assets.isError };
          },
        },
      },
      { useUtils: () => utils }
    ),
  };
});

const { ReviewActionBar } = await import('./ReviewActionBar');
const { FeatureFlagsProvider } = await import('~/providers/FeatureFlagsProvider');

// The real flags provider, seeded per test; `useFeatureFlags` throws outside it.
const withFlags = (ui: React.ReactElement) => (
  <FeatureFlagsProvider flags={(mocks.flags ?? {}) as FeatureAccess}>{ui}</FeatureFlagsProvider>
);
const renderWithProviders = async (ui: React.ReactElement) => {
  const result = await renderWithViewer(withFlags(ui));
  return { ...result, rerender: (next: React.ReactElement) => result.rerender(withFlags(next)) };
};

beforeEach(() => {
  mocks.invalidate.mockClear();
  mocks.mutate.mockClear();
  mocks.errorMode = false;
  mocks.pending = false;
  mocks.assets = { data: undefined, isError: false };
  mocks.assetsQuery.mockClear();
  mocks.holds = [];
  mocks.versionPreview = undefined;
  mocks.versionPreviewError = false;
  mocks.versionPreviewQuery.mockClear();
  mocks.flags = null;
  mocks.agentRuns = undefined;
  showError.mockClear();
});

describe('ReviewActionBar — agentic review gate', () => {
  const laneOn = () => {
    mocks.flags = { appBlocks: true, appBlocksAgenticReview: true };
  };
  const render = () =>
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );

  test('🔴 a failed review: Approve disabled, the failure and Re-run shown; a reason enables Approve and is sent', async () => {
    laneOn();
    mocks.agentRuns = [{ status: 'failed' }, { status: 'complete' }];
    render();
    await expect.element(page.getByText('The agentic review failed.')).toBeInTheDocument();
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    await page.getByTestId('apps-review-approve-agent-rerun').click();
    expect(mocks.mutate).toHaveBeenCalledWith('startAgentReview', { publishRequestId: 'req-1' });
    const reason = page.getByTestId('apps-review-approve-agent-override-reason');
    await reason.fill('too short');
    await expect.element(approve).toBeDisabled();
    await reason.fill('  reviewed by hand; provider outage  ');
    await expect.element(approve).toBeEnabled();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      agentReviewOverrideReason: 'reviewed by hand; provider outage',
    });
  });

  test('🔴 no review has run: Approve disabled until a reason', async () => {
    laneOn();
    mocks.agentRuns = [];
    render();
    await expect
      .element(page.getByText('No agentic review has run for this version.'))
      .toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
  });

  test('🔴 a running review: Approve disabled with no override field', async () => {
    laneOn();
    mocks.agentRuns = [{ status: 'running' }];
    render();
    await expect.element(page.getByTestId('apps-review-approve-agent-running')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
    await expect
      .element(page.getByTestId('apps-review-approve-agent-override-reason'))
      .not.toBeInTheDocument();
  });

  test('🔴 a complete review whose impersonation check is pending: Approve disabled, no override field', async () => {
    laneOn();
    mocks.agentRuns = [
      { status: 'complete', sectionsOk: true, severities: [], impersonation: 'pending' },
    ];
    render();
    await expect
      .element(page.getByTestId('apps-review-approve-agent-running'))
      .toHaveTextContent('The impersonation check of this version is still running.');
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
    await expect
      .element(page.getByTestId('apps-review-approve-agent-override-reason'))
      .not.toBeInTheDocument();
  });

  test('🔴 a complete review whose impersonation check has no result: Approve disabled until a reason', async () => {
    laneOn();
    mocks.agentRuns = [
      { status: 'complete', sectionsOk: true, severities: [], impersonation: 'missing' },
    ];
    render();
    await expect
      .element(page.getByText('The impersonation check did not complete.'))
      .toBeInTheDocument();
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    await page
      .getByTestId('apps-review-approve-agent-override-reason')
      .fill('checked the listing by hand; it copies nobody');
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      agentReviewOverrideReason: 'checked the listing by hand; it copies nobody',
    });
  });

  test('🔴 a complete review whose analysis errored: Approve disabled until a reason', async () => {
    laneOn();
    mocks.agentRuns = [{ status: 'complete', sectionsOk: false }];
    render();
    await expect
      .element(page.getByText('An analysis in the agentic review did not complete.'))
      .toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
  });

  test('🔴 a complete review with a medium+ finding: Approve disabled until a reason, which is sent', async () => {
    laneOn();
    mocks.agentRuns = [{ status: 'complete', sectionsOk: true, severities: ['high', 'low'] }];
    render();
    await expect
      .element(
        page.getByText('The agentic review has 1 finding rated medium or worse, or not rated.')
      )
      .toBeInTheDocument();
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    await page
      .getByTestId('apps-review-approve-agent-override-reason')
      .fill('checked the finding by hand; it does not apply');
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      agentReviewOverrideReason: 'checked the finding by hand; it does not apply',
    });
  });

  test('a complete review: Approve enabled, no notice, no override sent', async () => {
    laneOn();
    mocks.agentRuns = [
      { status: 'complete', sectionsOk: true, severities: ['low'], impersonation: 'complete' },
    ];
    render();
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeEnabled();
    await expect
      .element(page.getByTestId('apps-review-approve-agent-gate'))
      .not.toBeInTheDocument();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', { publishRequestId: 'req-1' });
  });

  test('lane off: a failed review does not gate Approve', async () => {
    mocks.agentRuns = [{ status: 'failed' }];
    render();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
  });
});

describe('ReviewActionBar — a new version re-rates the live listing', () => {
  const bar = (mode: 'pending' | 'approved' = 'pending') =>
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: { ...PENDING, appBlockId: 'apb_1' }, mode }}
        onClose={vi.fn()}
      />
    );

  test('says the approve re-rates the listing from X to PG-13, and asks the server every open', async () => {
    mocks.versionPreview = { listingId: 'apl_live', from: 'x', to: 'pg13' };
    bar();
    const notice = page.getByTestId('apps-version-listing-rerate');
    await expect.element(notice).toBeInTheDocument();
    expect(notice.element().textContent).toBe(
      'Approving this version re-rates the live store listing from X to PG-13: the rating this version declares, raised to its store imagery when that is rated higher.'
    );
    expect(mocks.versionPreviewQuery).toHaveBeenCalledWith(
      { publishRequestId: 'req-1' },
      { staleTime: 0, refetchOnMount: 'always', retry: false }
    );
    // A notice, not a gate.
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
  });

  test('a failed check says so instead of looking like no change', async () => {
    mocks.versionPreviewError = true;
    bar();
    await expect
      .element(page.getByTestId('apps-version-listing-rerate-unchecked'))
      .toHaveTextContent(
        'Could not check whether approving re-rates the live store listing. Close and reopen this request to retry.'
      );
    expect(page.getByTestId('apps-version-listing-rerate').elements()).toHaveLength(0);
  });

  test('an unchanged rating says nothing', async () => {
    mocks.versionPreview = { listingId: 'apl_live', from: 'r', to: 'r' };
    bar();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
    expect(page.getByTestId('apps-version-listing-rerate').elements()).toHaveLength(0);
  });
});

describe('ReviewActionBar — review holds', () => {
  const HOLD = {
    id: 7,
    slug: 'my-block',
    publishRequestId: 'req-1',
    requestKind: 'onsite',
    placedByUserId: 3,
    placedByUsername: 'mod-agent',
    placedByLabel: 'code-check',
    reason: 'security check still running',
    createdAt: new Date(),
    clearedAt: null,
    clearedByUserId: null,
    clearedKind: null,
    clearedReason: null,
  };

  test('an open hold is shown, and Approve stays disabled until an override reason is typed, which it then sends', async () => {
    mocks.holds = [HOLD];
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );
    await expect.element(page.getByText('1 open review hold')).toBeInTheDocument();
    await expect.element(page.getByText('code-check')).toBeInTheDocument();
    await expect.element(page.getByText(/mod-agent/)).toBeInTheDocument();
    await expect.element(page.getByText('security check still running')).toBeInTheDocument();

    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    const reason = page.getByTestId('apps-review-hold-override-reason');
    await reason.fill('too short');
    await expect.element(approve).toBeDisabled();
    await reason.fill('  checked by hand, a false alarm  ');
    await expect.element(approve).toBeEnabled();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      holdOverrideReason: 'checked by hand, a false alarm',
      holdOverrideIds: [7],
    });
  });

  test('with no open hold there is no override field and approve sends no override', async () => {
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    await expect
      .element(page.getByTestId('apps-review-hold-override-reason'))
      .not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', { publishRequestId: 'req-1' });
  });

  test('clearing a hold needs a reason', async () => {
    mocks.holds = [HOLD];
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    const confirm = page.getByTestId('apps-review-hold-clear-confirm-7');
    await expect.element(confirm).toBeDisabled();
    await page.getByTestId('apps-review-hold-clear-reason-7').fill('check finished, all clean');
    await confirm.click();
    expect(mocks.mutate).toHaveBeenCalledWith('clearHold', {
      holdId: 7,
      reason: 'check finished, all clean',
    });
  });
});

describe('ReviewActionBar — approve', () => {
  test('renders both action entry points on a pending request and Approve fires the mutation with the id + trimmed notes', async () => {
    const onClose = vi.fn();
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={onClose} />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Reject…' })).toBeInTheDocument();

    // Optional approval notes are trimmed and threaded into the payload (the
    // previously-uncovered path called out in the plan's test matrix).
    await page.getByRole('textbox', { name: 'Approval notes (optional)' }).fill('  ship it  ');
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      approvalNotes: 'ship it',
    });
    expect(onClose).toHaveBeenCalled();
  });

  test('fires onActioned after a successful approve, before onClose (paging-reset symmetry)', async () => {
    const order: string[] = [];
    const onActioned = vi.fn(() => {
      order.push('actioned');
    });
    const onClose = vi.fn(() => {
      order.push('close');
    });
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={onClose}
        onActioned={onActioned}
      />
    );
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(onActioned).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    // onActioned runs BEFORE the modal close so the queue is reset while still open.
    expect(order).toEqual(['actioned', 'close']);
  });

  test('an approve error surfaces via showErrorNotification and does NOT close', async () => {
    mocks.errorMode = true;
    const onClose = vi.fn();
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={onClose} />
    );
    await page.getByRole('button', { name: 'Approve + build' }).click();
    // Persistent, at the top, like every other review failure.
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Approve failed', autoClose: false, position: 'top-center' })
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  test('a reject error is persistent too, and does NOT close', async () => {
    mocks.errorMode = true;
    const onClose = vi.fn();
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={onClose} />
    );
    await page.getByRole('button', { name: 'Reject…' }).click();
    await page.getByTestId('apps-review-reject-chip-duplicate').click();
    await page.getByTestId('apps-review-reject-confirm').click();
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Reject failed', autoClose: false, position: 'top-center' })
    );
    expect(onClose).not.toHaveBeenCalled();
  });
});

/**
 * 🔴 PUBLISH FLOOR. The server refuses an approve whose store listing has no icon or no cover
 * (`approveRequest`), and says which via `approveFloorMissing`. The bar must not offer an
 * Approve the server will refuse: it is disabled and the reason shown. Reject stays usable.
 */
describe('ReviewActionBar — publish floor (icon + cover)', () => {
  test('🔴 a listing missing its cover: Approve disabled, the reason shown, Reject still offered', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: { ...PENDING, approveFloorMissing: ['cover'] }, mode: 'pending' }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
    await expect
      .element(page.getByTestId('apps-review-approve-floor'))
      .toHaveTextContent(
        "Cannot approve yet: the store listing this approve publishes has no cover. Every listing needs an icon and a cover before it goes live — the developer adds them on the listing's Media tab, then you can approve."
      );
    await expect.element(page.getByRole('button', { name: 'Reject…' })).toBeEnabled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  test('🔴 both missing: the reason names both', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: { ...PENDING, approveFloorMissing: ['icon', 'cover'] },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
    await expect
      .element(page.getByTestId('apps-review-approve-floor'))
      .toHaveTextContent(/has no icon or cover\./);
  });

  test('nothing missing: Approve enabled, no floor notice', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: { ...PENDING, approveFloorMissing: [] }, mode: 'pending' }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    expect(page.getByTestId('apps-review-approve-floor').elements()).toHaveLength(0);
  });
});

/**
 * 🔴 REVIEW BOOT CHECK. A failed ENFORCED check now goes to the build gate (`preview-build-failed`)
 * and places no hold; these cases pin a failure recorded on a gate-passed build with the hold the
 * code before that placed. The hold (not the recorded result) disables Approve until an override reason, exactly like any
 * other hold, and the bar says why. A check that could not run, or none under a current enforce
 * flag, leaves Approve enabled with a yellow notice; a SHADOW result changes nothing.
 */
describe('ReviewActionBar — review boot check', () => {
  const FAILED_NOTICE =
    'The boot check found that this build never finishes loading (no BLOCK_READY), and placed a boot-check hold on the app. The hold stays until a build of this app passes the boot check; rebuilding or tearing down the preview does not remove it. To approve before that, override the hold with a written reason.';
  const UNAVAILABLE =
    "Boot check couldn't run for this build, so nobody has confirmed the app finishes loading. Check that the preview starts before you approve.";
  const NOT_RUN =
    'Boot check not run: this build has not passed the boot check, so nobody has confirmed the app finishes loading. Check that the preview starts before you approve.';
  const BOOT_HOLD = {
    id: 11,
    slug: 'my-block',
    publishRequestId: 'req-1',
    requestKind: 'onsite',
    placedByUserId: -1,
    placedByUsername: 'civitai',
    placedByLabel: 'Boot check',
    reason:
      'The app loaded but never sent BLOCK_READY within 10s (first error: TypeError: boom). A build of this app that passes the boot check clears this hold',
    createdAt: new Date(),
    clearedAt: null,
    clearedByUserId: null,
    clearedKind: null,
    clearedReason: null,
  };

  test('🔴 enforce + failed with its boot-check hold: Approve disabled until an override reason, the notice shown', async () => {
    mocks.holds = [BOOT_HOLD];
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: { ...PENDING, previewBootCheck: { result: 'failed', mode: 'enforce' } },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect
      .element(page.getByTestId('apps-review-approve-boot-check'))
      .toHaveTextContent(FAILED_NOTICE);
    await expect.element(page.getByText('1 open review hold')).toBeInTheDocument();
    await expect.element(page.getByText(BOOT_HOLD.reason)).toBeInTheDocument();
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    await expect.element(page.getByRole('button', { name: 'Reject…' })).toBeEnabled();
    // One override field: the holds panel's (no second, boot-check-only field beside it).
    expect(page.getByTestId('apps-review-boot-check-override-reason').elements()).toHaveLength(0);
    // The escape hatch: a written override reason.
    await page
      .getByTestId('apps-review-hold-override-reason')
      .fill('checked by hand, the app loads fine');
    await expect.element(approve).toBeEnabled();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      holdOverrideReason: 'checked by hand, the app loads fine',
      holdOverrideIds: [11],
    });
  });

  test('🔴 enforce + failed with NO hold (its write failed): Approve needs the same override reason, then sends it', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: { ...PENDING, previewBootCheck: { result: 'failed', mode: 'enforce' } },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeDisabled();
    const reason = page.getByTestId('apps-review-boot-check-override-reason');
    await reason.fill('too short');
    await expect.element(approve).toBeDisabled();
    await reason.fill('checked by hand, the app loads fine');
    await expect.element(approve).toBeEnabled();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      holdOverrideReason: 'checked by hand, the app loads fine',
      holdOverrideIds: [],
    });
  });

  test('🔴 the hold blocks after a teardown too: no recorded result, the hold alone disables Approve', async () => {
    mocks.holds = [BOOT_HOLD];
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: { ...PENDING, previewBootCheck: null }, mode: 'pending' }}
        onClose={vi.fn()}
        approveAndNext
      />
    );
    await expect.element(page.getByTestId('apps-review-approve-now-button')).toBeDisabled();
    await expect.element(page.getByTestId('apps-review-approve-next')).toBeDisabled();
  });

  test('enforce + unavailable: Approve enabled, the yellow notice shown', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: {
            ...PENDING,
            previewBootCheck: { result: 'unavailable', mode: 'enforce' },
            previewBootCheckUnverified: true,
          },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    await expect
      .element(page.getByTestId('apps-review-boot-check-unavailable'))
      .toHaveTextContent(UNAVAILABLE);
    expect(page.getByTestId('apps-review-approve-boot-check').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-review-boot-check-not-run').elements()).toHaveLength(0);
  });

  test('🔴 enforce current, no enforced pass: the yellow "Boot check not run" notice, Approve enabled', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: { ...PENDING, previewBootCheck: null, previewBootCheckUnverified: true },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    await expect
      .element(page.getByTestId('apps-review-boot-check-not-run'))
      .toHaveTextContent(NOT_RUN);
  });

  test('an enforced pass (not unverified): no boot-check notice at all', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: {
            ...PENDING,
            previewBootCheck: { result: 'passed', mode: 'enforce' },
            previewBootCheckUnverified: false,
          },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    expect(page.getByTestId('apps-review-boot-check-not-run').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-review-boot-check-unavailable').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-review-approve-boot-check').elements()).toHaveLength(0);
  });

  test('shadow + failed: Approve enabled, no boot-check notice of any kind', async () => {
    renderWithProviders(
      <ReviewActionBar
        selection={{
          request: { ...PENDING, previewBootCheck: { result: 'failed', mode: 'shadow' } },
          mode: 'pending',
        }}
        onClose={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    expect(page.getByTestId('apps-review-approve-boot-check').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-review-boot-check-unavailable').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-review-boot-check-not-run').elements()).toHaveLength(0);
  });
});

describe('ReviewActionBar — reject reason gate', () => {
  test('the reject confirm is gated under the 3-char floor, then fires with the trimmed reason', async () => {
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );
    // No textarea until Reject… is clicked.
    expect(page.getByTestId('apps-review-reject-reason').elements()).toHaveLength(0);
    await page.getByRole('button', { name: 'Reject…' }).click();

    const confirm = page.getByTestId('apps-review-reject-confirm');
    await expect.element(confirm).toBeDisabled();
    await page.getByTestId('apps-review-reject-reason').fill('no');
    await expect.element(confirm).toBeDisabled();
    // Whitespace padding doesn't satisfy the gate (trimmed length counts).
    await page.getByTestId('apps-review-reject-reason').fill('  a  ');
    await expect.element(confirm).toBeDisabled();
    expect(mocks.mutate).not.toHaveBeenCalled();

    await page.getByTestId('apps-review-reject-reason').fill('needs changes');
    await expect.element(confirm).toBeEnabled();
    await confirm.click();
    expect(mocks.mutate).toHaveBeenCalledWith('reject', {
      publishRequestId: 'req-1',
      rejectionReason: 'needs changes',
    });
  });

  test('a successful reject also fires onActioned', async () => {
    const onActioned = vi.fn();
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        onActioned={onActioned}
      />
    );
    await page.getByRole('button', { name: 'Reject…' }).click();
    await page.getByTestId('apps-review-reject-reason').fill('needs changes');
    await page.getByTestId('apps-review-reject-confirm').click();
    expect(onActioned).toHaveBeenCalledTimes(1);
  });

  test('a FAILED approve does NOT fire onActioned (no stale paging reset on error)', async () => {
    mocks.errorMode = true;
    const onActioned = vi.fn();
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        onActioned={onActioned}
      />
    );
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(onActioned).not.toHaveBeenCalled();
  });
});

describe('ReviewActionBar — read-only history renders nothing', () => {
  test('an approved selection renders no approve/reject controls (self-suppresses)', async () => {
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'approved' }} onClose={vi.fn()} />
    );
    expect(page.getByRole('button', { name: 'Approve + build' }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Reject…' }).elements()).toHaveLength(0);
  });
});

describe('ReviewActionBar — modal busyRef + page onStatusChange observers', () => {
  test('writes busy=true to busyRef while a mutation is pending (the modal close-guard)', async () => {
    mocks.pending = true;
    const busyRef = { current: false };
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        busyRef={busyRef}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
    expect(busyRef.current).toBe(true);
  });

  test('reports "submitting" via onStatusChange while a mutation is pending', async () => {
    mocks.pending = true;
    const onStatusChange = vi.fn();
    renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        onStatusChange={onStatusChange}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
    expect(onStatusChange).toHaveBeenCalledWith('submitting');
  });

  test('reports "approved" on a successful approve and "error" on a failed one', async () => {
    const onStatusChange = vi.fn();
    const { rerender } = await renderWithProviders(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        onStatusChange={onStatusChange}
      />
    );
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(onStatusChange).toHaveBeenCalledWith('approved');

    // A failed approve reports 'error' (fresh render so the mock flips to errorMode).
    onStatusChange.mockClear();
    mocks.errorMode = true;
    await rerender(
      <ReviewActionBar
        selection={{ request: PENDING, mode: 'pending' }}
        onClose={vi.fn()}
        onStatusChange={onStatusChange}
      />
    );
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(onStatusChange).toHaveBeenCalledWith('error');
  });

  test('🔴 an approve a late hold re-suspended reports "error", not "approved", and says why', async () => {
    const onStatusChange = vi.fn();
    mocks.approveResult = { lateHoldIds: [5] };
    try {
      await renderWithProviders(
        <ReviewActionBar
          selection={{ request: PENDING, mode: 'pending' }}
          onClose={vi.fn()}
          onStatusChange={onStatusChange}
        />
      );
      await page.getByRole('button', { name: 'Approve + build' }).click();
      expect(onStatusChange).toHaveBeenCalledWith('error');
      expect(onStatusChange).not.toHaveBeenCalledWith('approved');
      expect(showError).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'App suspended: a review hold was placed during the approve',
        })
      );
    } finally {
      mocks.approveResult = undefined;
    }
  });

  test('the sticky variant wraps the controls in a labelled action group', async () => {
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} sticky />
    );
    // The pinned bar is a labelled group so screen readers announce it.
    await expect.element(page.getByRole('group', { name: 'Review actions' })).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
  });
});

describe('ReviewActionBar — approving will raise the listing’s rating', () => {
  // NsfwLevel bits: PG 1, PG-13 2, R 4.
  const assetsWithShot2At = (level: number | null, over: Record<string, unknown> = {}) => ({
    iconId: 41,
    coverId: 53,
    iconNsfwLevel: 1,
    coverNsfwLevel: 2,
    screenshots: [
      { imageId: 61, nsfwLevel: 1 },
      { imageId: 67, nsfwLevel: level },
    ],
    hasPendingScan: false,
    hasBlockedAsset: false,
    ...over,
  });
  const reRated = (over: Record<string, unknown> = {}) => ({
    ...PENDING,
    appListingId: 'apl_joined',
    approveRating: { listingId: 'apl_draft', declared: 'g' as string | null },
    ...over,
  });
  const bar = (request: ReturnType<typeof reRated>) =>
    renderWithProviders(
      <ReviewActionBar selection={{ request, mode: 'pending' }} onClose={vi.fn()} />
    );
  const alertText = async () => {
    const alert = page.getByTestId('apps-onsite-rating-mismatch');
    await expect.element(alert).toBeInTheDocument();
    return alert.element().textContent;
  };
  const approveVisibleWithoutAlert = async () => {
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeInTheDocument();
    expect(page.getByTestId('apps-onsite-rating-mismatch').elements()).toHaveLength(0);
  };

  test('declared G + an R screenshot: says approving raises the listing to R, hides it, and names the screenshot', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated());
    expect(await alertText()).toBe(
      'Store imagery is rated higher (R) than the app’s declared rating (G). Approving raises the store listing to R, which hides it from the civitai.com marketplace (it stays visible on civitai.red). If the app itself is not that mature, reject and ask the author to replace the image.Rated highest: Screenshot 2 (R).'
    );
    // Re-read on every open: the author can swap an image between two opens.
    expect(mocks.assetsQuery).toHaveBeenCalledWith(
      { listingId: 'apl_draft' },
      { staleTime: 0, refetchOnMount: 'always', retry: false }
    );
    // Still approvable — it is a warning, not a gate.
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
  });

  test('a raise to PG-13 is warned about without the hidden-from-the-marketplace clause', async () => {
    mocks.assets.data = assetsWithShot2At(1);
    bar(reRated());
    expect(await alertText()).toBe(
      'Store imagery is rated higher (PG-13) than the app’s declared rating (G). Approving raises the store listing to PG-13. If the app itself is not that mature, reject and ask the author to replace the image.Rated highest: Cover (PG-13).'
    );
  });

  test.each([{ hasPendingScan: true }, { hasBlockedAsset: true }])(
    'media not scanned clean (%o): the warning adds that this approve does not publish the listing yet',
    async (scan) => {
      mocks.assets.data = assetsWithShot2At(4, scan);
      bar(reRated());
      expect(await alertText()).toBe(
        'Store imagery is rated higher (R) than the app’s declared rating (G). Approving raises the store listing to R, which hides it from the civitai.com marketplace (it stays visible on civitai.red). If the app itself is not that mature, reject and ask the author to replace the image. The listing only goes live once all of its media has scanned clean.Rated highest: Screenshot 2 (R).'
      );
    }
  );

  test('the comparison uses the rating the SERVER says the approve starts from', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated({ approveRating: { listingId: 'apl_draft', declared: 'r' } }));
    await approveVisibleWithoutAlert();
    expect(mocks.assetsQuery).toHaveBeenCalled();
  });

  test('a null starting rating is treated as SFW and shown as a dash', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated({ approveRating: { listingId: 'apl_draft', declared: null } }));
    await expect
      .element(page.getByTestId('apps-onsite-rating-mismatch'))
      .toHaveTextContent(
        'than the app’s declared rating (—). Approving raises the store listing to R'
      );
  });

  test('an approve that does not re-rate the listing asks for nothing and warns of nothing', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated({ approveRating: null }));
    await approveVisibleWithoutAlert();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    expect(mocks.assetsQuery).not.toHaveBeenCalled();
  });

  test('the levels are read for the listing the SERVER says is re-rated, joined or not', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated({ appListingId: null }));
    await expect.element(page.getByTestId('apps-onsite-rating-mismatch')).toBeInTheDocument();
    expect(mocks.assetsQuery).toHaveBeenCalledWith(
      { listingId: 'apl_draft' },
      { staleTime: 0, refetchOnMount: 'always', retry: false }
    );
  });

  test('🔴 while the levels are loading it says it is checking, and approve waits for them', async () => {
    bar(reRated());
    await expect.element(page.getByTestId('apps-onsite-rating-checking')).toBeInTheDocument();
    await approveVisibleWithoutAlert();
    // Approving now would send a split decision nobody has seen.
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
  });

  test('a failed asset read is said out loud rather than read as "nothing to warn about"', async () => {
    mocks.assets = { data: undefined, isError: true };
    bar(reRated());
    await expect.element(page.getByTestId('apps-onsite-rating-unchecked')).toBeInTheDocument();
    expect(page.getByTestId('apps-onsite-rating-mismatch').elements()).toHaveLength(0);
    expect(page.getByTestId('apps-onsite-rating-checking').elements()).toHaveLength(0);
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeDisabled();
  });

  test('🔴 a split the app cannot read: no choice, a note, and the on-site approve sends no decision', async () => {
    // `null` = the write role cannot read the record. The operator's rule (2026-10-18): approve
    // proceeds with NO split decision, exactly as before the split existed.
    mocks.assets.data = { ...assetsWithShot2At(4), mediaSplitApproved: null };
    bar(reRated());
    // The WHOLE note, pinned literally: it states what this approve does, so a reword is a claim
    // change (the on-site approve floors the rating by all media; an earlier split is not applied).
    const note = page.getByTestId('apps-media-split-unreadable');
    await expect.element(note).toBeInTheDocument();
    expect((note.element().textContent ?? '').replace(/\s+/g, ' ').trim()).toBe(
      'This environment cannot read whether this listing’s media is split between civitai.com and civitai.red. Approving approves the listing with its rating covering all of its media, as before media splits existed. Any split recorded earlier is kept on file but not applied while this environment cannot read it. Split choices are unavailable until the database grant for the media-split record is fixed.'
    );
    expect(page.getByTestId('apps-media-split').elements()).toHaveLength(0);
    const approve = page.getByRole('button', { name: 'Approve + build' });
    await expect.element(approve).toBeEnabled();
    await approve.click();
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    const [name, vars] = mocks.mutate.mock.calls[0];
    expect(name).toBe('approve');
    expect(vars).toEqual({ publishRequestId: 'req-1', approvalNotes: undefined });
    expect(vars).not.toHaveProperty('mediaSplit');
  });

  test('🔴 an already-split listing keeps its split by default on the on-site approve', async () => {
    mocks.assets.data = { ...assetsWithShot2At(4), mediaSplitApproved: true };
    bar(reRated());
    await expect.element(page.getByTestId('apps-media-split-current')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Approve + build' })).toBeEnabled();
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      approvalNotes: undefined,
      mediaSplit: 'split',
    });
  });

  test('🔴 the media split: the warning follows the choice and approve sends it', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated());
    await expect.element(page.getByTestId('apps-onsite-rating-mismatch')).toBeInTheDocument();
    await page.getByTestId('apps-media-split-split').click();
    // Split: only the civitai.com-eligible images floor the rating — the PG-13 cover now leads.
    await expect
      .element(page.getByTestId('apps-onsite-rating-mismatch'))
      .toHaveTextContent('Approving raises the store listing to PG-13.');
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      approvalNotes: undefined,
      mediaSplit: 'split',
    });
  });

  test('without a choice approve sends rate-mature', async () => {
    mocks.assets.data = assetsWithShot2At(4);
    bar(reRated());
    await expect.element(page.getByTestId('apps-media-split')).toBeInTheDocument();
    await page.getByRole('button', { name: 'Approve + build' }).click();
    expect(mocks.mutate).toHaveBeenCalledWith('approve', {
      publishRequestId: 'req-1',
      approvalNotes: undefined,
      mediaSplit: 'rate-mature',
    });
  });
});

describe('🔴 "Approve & next" survives the tab closing (keepalive)', () => {
  /**
   * Closing the tab inside the undo window commits the pending approval from `pagehide`
   * (`bindPendingApprovalLifecycle`). A plain fetch started there is cancelled with the page, so
   * the send must be a `keepalive` request — to the same procedure, carrying the same input.
   * This drives the REAL path: the bar's commit closure, the real queue + lifecycle binding,
   * and the real tRPC link down to `fetch`. Only `fetch` itself is stubbed.
   */
  test('pagehide sends the pending approval as a keepalive POST to blocks.approveRequest', async () => {
    const realFetch = globalThis.fetch.bind(globalThis);
    const sent: { url: string; init: RequestInit | undefined }[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('/api/trpc/')) return realFetch(input, init);
      sent.push({ url, init });
      return new Response(JSON.stringify({ result: { data: { json: { ok: true } } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      const request = { ...PENDING, id: 'req-keepalive' };
      const onClose = vi.fn();
      renderWithProviders(
        <ReviewActionBar
          selection={{ request, mode: 'pending' }}
          onClose={onClose}
          approveAndNext
        />
      );
      await page.getByTestId('apps-review-approve-next').click();
      expect(onClose).toHaveBeenCalledTimes(1);
      // Nothing is sent inside the undo window…
      expect(sent).toHaveLength(0);

      // …until the tab goes away.
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const [{ url, init }] = sent;
      expect(new URL(url, window.location.href).pathname).toBe('/api/trpc/blocks.approveRequest');
      expect(init?.method).toBe('POST');
      expect(init?.keepalive).toBe(true);
      // The client's superjson wire format (`{ json, meta? }`), carrying the approval's input.
      expect(superjson.deserialize(JSON.parse(String(init?.body)))).toEqual({
        publishRequestId: 'req-keepalive',
        approvalNotes: undefined,
      });
      const { reviewApprovalQueue } = await import('./pendingApprovalQueue');
      await vi.waitFor(() =>
        expect(reviewApprovalQueue.get('req-keepalive')?.status).toBe('committed')
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('🔴 a late hold found on commit shows "App suspended", never "Build started"', async () => {
    const realFetch = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('/api/trpc/')) return realFetch(input, init);
      return new Response(
        JSON.stringify({
          result: { data: { json: { publishRequestId: 'req-late', lateHoldIds: [5] } } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    try {
      notified.length = 0;
      const request = { ...PENDING, id: 'req-late' };
      renderWithProviders(
        <ReviewActionBar
          selection={{ request, mode: 'pending' }}
          onClose={vi.fn()}
          approveAndNext
        />
      );
      await page.getByTestId('apps-review-approve-next').click();
      const { reviewApprovalQueue } = await import('./pendingApprovalQueue');
      await reviewApprovalQueue.commitNow('req-late');
      await vi.waitFor(() =>
        expect(notified.map((n) => n.title)).toContain(
          'App suspended: a review hold was placed during the approve'
        )
      );
      expect(notified.map((n) => String(n.message))).not.toContain(
        `Approved ${request.slug} v${request.version}. Build started.`
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('ReviewActionBar — the sticky bar reserves the viewport bottom', () => {
  const reserve = () =>
    document.documentElement.style.getPropertyValue('--review-action-bar-reserve');

  test('set while a sticky bar shows a pending request, removed when it unmounts', async () => {
    const view = await renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} sticky />
    );
    await expect.element(page.getByTestId('apps-review-action-bar')).toBeInTheDocument();
    await vi.waitFor(() => expect(reserve()).toMatch(/^[1-9]\d*px$/));
    await view.unmount();
    expect(reserve()).toBe('');
  });

  test('not set by the inline (modal) bar', async () => {
    renderWithProviders(
      <ReviewActionBar selection={{ request: PENDING, mode: 'pending' }} onClose={vi.fn()} />
    );
    await expect.element(page.getByRole('button', { name: 'Reject…' })).toBeInTheDocument();
    expect(reserve()).toBe('');
  });
});
