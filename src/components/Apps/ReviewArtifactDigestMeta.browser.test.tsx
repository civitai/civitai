import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import {
  artifactDigestOf,
  ReviewArtifactDigestMeta,
} from '~/components/Apps/ReviewArtifactDigestMeta';
import type { ReviewArtifactDigestView } from '~/shared/utils/app-artifact-digest';

/**
 * The artifact-digest lines on the moderator review page: the reviewed digest (short, full value
 * on copy/title), the approved-digest shadow, the shadow comparison with the live build, and the
 * non-determinism warning. Values are invented and pairwise distinct.
 */
const REVIEWED = `sha256:a1b2c3${'0'.repeat(54)}d4e5`;
const LIVE = `sha256:f6f7f8${'9'.repeat(54)}0a0b`;
const SOURCE_SHA = '0123456789abcdef0123456789abcdef01234567';

const view = (over: Partial<ReviewArtifactDigestView> = {}): ReviewArtifactDigestView => ({
  reviewed: REVIEWED,
  reviewedSourceSha: SOURCE_SHA,
  approvedShadow: null,
  shipped: null,
  comparison: null,
  nondeterministicBuild: false,
  ...over,
});

describe('ReviewArtifactDigestMeta', () => {
  test('shows the reviewed digest short, with the full value in its title, and its source commit', async () => {
    renderWithProviders(<ReviewArtifactDigestMeta digest={view()} />);
    const reviewed = page.getByTestId('apps-review-artifact-reviewed');
    await expect.element(reviewed).toHaveTextContent('sha256:a1b2c3…d4e5');
    await expect.element(reviewed).toHaveAttribute('title', `${REVIEWED} (click to copy)`);
    await expect.element(page.getByText('from 0123456789ab')).toBeVisible();
    await expect
      .element(page.getByTestId('apps-review-artifact-comparison'))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByTestId('apps-review-artifact-nondeterministic'))
      .not.toBeInTheDocument();
  });

  test('shows the shadow comparison with the live digest: mismatch', async () => {
    renderWithProviders(
      <ReviewArtifactDigestMeta
        digest={view({ approvedShadow: REVIEWED, shipped: LIVE, comparison: 'mismatch' })}
      />
    );
    const cmp = page.getByTestId('apps-review-artifact-comparison');
    await expect.element(cmp).toHaveTextContent('MISMATCH');
    await expect.element(cmp).toHaveAttribute('data-comparison', 'mismatch');
    await expect.element(page.getByText('Review digest vs live digest:')).toBeVisible();
    await expect
      .element(page.getByTestId('apps-review-artifact-shipped'))
      .toHaveTextContent('sha256:f6f7f8…0a0b');
  });

  test('shows the comparison: match', async () => {
    renderWithProviders(
      <ReviewArtifactDigestMeta
        digest={view({ approvedShadow: REVIEWED, shipped: REVIEWED, comparison: 'match' })}
      />
    );
    await expect
      .element(page.getByTestId('apps-review-artifact-comparison'))
      .toHaveTextContent('match');
  });

  test('warns about a non-deterministic build', async () => {
    renderWithProviders(
      <ReviewArtifactDigestMeta digest={view({ nondeterministicBuild: true })} />
    );
    await expect
      .element(page.getByTestId('apps-review-artifact-nondeterministic'))
      .toHaveTextContent(
        'This build is non-deterministic: rebuilds of the same source produced different output.'
      );
  });

  test('renders nothing without a digest (flag off: the server sends no field)', async () => {
    expect(artifactDigestOf({ id: 'req-1' })).toBeNull();
    renderWithProviders(
      <div data-testid="digest-host">
        <ReviewArtifactDigestMeta digest={artifactDigestOf({ id: 'req-1' })} />
      </div>
    );
    await expect.element(page.getByTestId('digest-host')).toBeInTheDocument();
    await expect.element(page.getByTestId('apps-review-artifact-digest')).not.toBeInTheDocument();
  });
});
