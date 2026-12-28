import React from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ListingTextPanel } from '~/components/CreatorShop/Review/ListingTextPanel';

const BADGE = 'Yacht Club #5 - Belka';

async function renderPanel(props: Partial<React.ComponentProps<typeof ListingTextPanel>> = {}) {
  const onSave = vi.fn();
  const { container } = await renderWithProviders(
    <ListingTextPanel
      cosmeticName={BADGE}
      cosmeticDescription="A sailing dog"
      listingTitle={BADGE}
      editable
      lockedReason="Rejected and archived items cannot be edited."
      saving={false}
      onSave={onSave}
      {...props}
    />
  );
  return { onSave, container, within: page.elementLocator(container) };
}

describe('ListingTextPanel', () => {
  test('a rename sends the new name and leaves the description alone', async () => {
    const { onSave, container, within } = await renderPanel();
    const save = within.getByRole('button', { name: 'Save name and description' });
    await expect.element(save).toBeDisabled();

    expect(container.textContent).not.toMatch(/titled/);

    await within.getByLabelText('Name').fill('Yacht Club #5');
    await expect.element(save).toBeEnabled();
    await save.click();

    expect(onSave).toHaveBeenCalledWith({ name: 'Yacht Club #5' });
  });

  test('a listing retitled on the products page can be saved back in line with the badge', async () => {
    const { onSave, within } = await renderPanel({ listingTitle: 'Yacht Club #5' });
    await expect.element(within.getByText(/titled “Yacht Club #5”/)).toBeInTheDocument();

    const save = within.getByRole('button', { name: 'Save name and description' });
    await expect.element(save).toBeEnabled();
    await save.click();

    expect(onSave).toHaveBeenCalledWith({ name: BADGE });
  });

  test('a cleared description is sent as null', async () => {
    const { onSave, within } = await renderPanel();
    await within.getByLabelText('Description').fill('   ');
    const save = within.getByRole('button', { name: 'Save name and description' });
    await expect.element(save).toBeEnabled();
    await save.click();

    expect(onSave).toHaveBeenCalledWith({ description: null });
  });

  test('a locked item shows why and offers no save', async () => {
    const { container, within } = await renderPanel({ editable: false });
    await expect.element(within.getByLabelText('Name')).toBeDisabled();
    await expect
      .element(within.getByText('Rejected and archived items cannot be edited.'))
      .toBeInTheDocument();
    expect(container.querySelector('button')).toBeNull();
  });
});
