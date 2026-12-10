import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SteerTextRow } from '~/components/Image/Infinite/MoreLikeThisText';
import { PreferTagChips } from '~/components/Image/Infinite/MoreLikeThisPrefer';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

describe('SteerTextRow', () => {
  test('searches on Enter only, with both texts trimmed', async () => {
    const onSteer = vi.fn();
    renderWithProviders(<SteerTextRow onSteer={onSteer} />);
    await page.getByLabelText('More of').fill('  monochrome ');
    await page.getByLabelText('Less of').fill('people');
    expect(onSteer).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(onSteer).toHaveBeenLastCalledWith({ steer: 'monochrome', steerNot: 'people' });
  });

  test('clearing one text searches without it', async () => {
    const onSteer = vi.fn();
    renderWithProviders(<SteerTextRow steer="monochrome" steerNot="people" onSteer={onSteer} />);
    await page.getByLabelText('Clear Less of').click();
    expect(onSteer).toHaveBeenLastCalledWith({ steer: 'monochrome', steerNot: undefined });
  });
});

describe('PreferTagChips while steered by text', () => {
  test('shows no tag as preferred and prefers nothing on a tap', async () => {
    const onPrefer = vi.fn();
    renderWithProviders(
      <PreferTagChips
        anchorTags={[{ id: 1676, name: 'monochrome' }]}
        preferTagId={1676}
        onPrefer={onPrefer}
        disabled
      />
    );
    await expect
      .element(page.getByText('Prefer is off while More of / Less of is set.'))
      .toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: 'monochrome' })).not.toBeChecked();
    await page.getByText('monochrome').click({ force: true });
    expect(onPrefer).not.toHaveBeenCalled();
  });
});
