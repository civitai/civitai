import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as TrpcModule from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

const { getMine } = vi.hoisted(() => ({ getMine: vi.fn() }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ ratingDispute: true }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'ratingReview.getMine': { useQuery: () => ({ data: getMine() }) },
  }),
}));

import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { OwnerRatingControls } from '~/components/RatingReview/OwnerRatingControls';

const SCAN = 'mentions explicit sexual acts';

const mine = (review: unknown = null) => ({
  canDispute: true,
  canResubmit: true,
  currentLevel: 4,
  scanReason: SCAN,
  staleOverride: null,
  review,
});

const renderControls = () =>
  renderWithProviders(
    <>
      <OwnerRatingControls entityType="Model" entityId={1} isOwner />
      <DialogProvider />
    </>
  );

// The dialog store is global; empty it between tests.
afterEach(() => dialogStore.closeAll());

describe('OwnerRatingControls scan reason', () => {
  test('is not on the page, and opens in the dialog from the rating badge', async () => {
    getMine.mockReturnValue(mine());
    renderControls();

    await expect.element(page.getByRole('button', { name: 'Dispute rating' })).toBeVisible();
    expect(page.getByText(`Our text scan said: ${SCAN}`).elements()).toHaveLength(0);

    await page
      .getByRole('button', { name: /^(?!Dispute)/ })
      .first()
      .click();
    await expect.element(page.getByText(`Our text scan said: ${SCAN}`)).toBeVisible();
    await expect.element(page.getByRole('dialog')).toBeVisible();
  });

  test('the badge is not a button once a dispute is pending', async () => {
    getMine.mockReturnValue(
      mine({ status: 'Pending', createdAt: new Date(), resolvedAt: null, modComment: null })
    );
    renderControls();

    await expect.element(page.getByRole('button', { name: 'Dispute pending' })).toBeVisible();
    // Only the disabled "Dispute pending" button; the badge is plain text.
    expect(page.getByRole('button').elements()).toHaveLength(1);
  });
});
