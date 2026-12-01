import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { OwnerRatingControls } from '~/components/RatingReview/OwnerRatingControls';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

const SCAN = 'mentions explicit sexual acts';

let answerMine: unknown;
const mine = (review: unknown = null) => ({
  canDispute: true,
  canResubmit: true,
  currentLevel: 4,
  scanReason: SCAN,
  staleOverride: null,
  review,
});

// Real flags provider, real trpc hooks and dialog store; only the network is scripted.
const renderControls = () =>
  renderWithProviders(
    <ScriptedTrpcNetwork
      answer={(path) => (path === 'ratingReview.getMine' ? answerMine : undefined)}
      staleTime={Infinity}
    >
      <FeatureFlagsProvider flags={{ ratingDispute: true } as FeatureAccess}>
        <OwnerRatingControls entityType="Model" entityId={1} isOwner />
        <DialogProvider />
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );

// The dialog store is global; empty it between tests.
afterEach(() => dialogStore.closeAll());

describe('OwnerRatingControls scan reason', () => {
  test('is not on the page, and opens in the dialog from the rating badge', async () => {
    answerMine = mine();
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
    answerMine = mine({
      status: 'Pending',
      createdAt: new Date(),
      resolvedAt: null,
      modComment: null,
    });
    renderControls();

    await expect.element(page.getByRole('button', { name: 'Dispute pending' })).toBeVisible();
    // Only the disabled "Dispute pending" button; the badge is plain text.
    expect(page.getByRole('button').elements()).toHaveLength(1);
  });

  test('the badge is not a button when there is no scan reason to show', async () => {
    answerMine = { ...mine(), scanReason: null };
    renderControls();

    await expect.element(page.getByRole('button', { name: 'Dispute rating' })).toBeVisible();
    expect(page.getByRole('button').elements()).toHaveLength(1);
  });
});
