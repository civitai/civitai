import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { BankableMarkBadge } from '~/components/Buzz/BankableMarkBadge';

describe('the "Uses bankable" explanation', () => {
  test('says any user, and names the spends that come out of bankable Buzz unmarked', async () => {
    renderWithProviders(<BankableMarkBadge mark="usesBankable" />);
    await page.getByRole('button', { name: 'Uses bankable: what this means' }).click();
    await expect.element(page.getByText(/Paid to another user,/)).toBeVisible();
    await expect.element(page.getByText(/those rows aren't marked/)).toBeVisible();
    expect(document.body.textContent).not.toContain('another creator');
  });
});
