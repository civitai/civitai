import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import { upsertChallengeBaseSchema } from '~/server/schema/challenge.schema';

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ isGreen: false }),
}));

const { ContentRatingSelect } = await import('../ContentRatingSelect');

const allowedLevelParses = (allowedNsfwLevel: number) =>
  upsertChallengeBaseSchema.shape.allowedNsfwLevel.safeParse(allowedNsfwLevel).success;

/**
 * A challenge saved before the level cap can hold a mask with the Blocked bit (63). Editing it,
 * any change a moderator makes in the picker must produce a mask the schema accepts.
 */
describe('ContentRatingSelect on a mask saved before the cap', () => {
  test('the saved mask itself is refused, so the edit has to lower it', () => {
    expect(allowedLevelParses(63)).toBe(false);
  });

  test('unticking one level lowers it to an accepted mask', async () => {
    const onChange = vi.fn();
    renderWithProviders(<ContentRatingSelect value={63} onChange={onChange} />);

    await page.getByRole('checkbox').nth(4).click();

    expect(onChange).toHaveBeenCalledTimes(1);
    const [next] = onChange.mock.calls[0] as [number];
    expect(next & 32).toBe(0);
    expect(allowedLevelParses(next)).toBe(true);
  });

  test('a preset lowers it to an accepted mask', async () => {
    const onChange = vi.fn();
    renderWithProviders(<ContentRatingSelect value={63} onChange={onChange} />);

    await page.getByText('All Content').click();

    const [next] = onChange.mock.calls[0] as [number];
    expect(allowedLevelParses(next)).toBe(true);
  });
});
