import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ShowFieldButton } from '~/components/form-graph/generation/FormFooter';

/**
 * A footer alert about a missing field offers to take the viewer to that field, which can be a long
 * way up the form. Only fields that mark themselves with `data-generation-field` are reachable.
 */
describe('ShowFieldButton', () => {
  test('scrolls to the field as it is now, after the field remounted', async () => {
    renderWithProviders(
      <div>
        <div data-testid="form">
          <div data-generation-field="images">Source images</div>
        </div>
        <ShowFieldButton fieldKey="images" />
      </div>
    );
    await expect.element(page.getByRole('button', { name: 'Show' })).toBeVisible();
    // A workflow change remounts the field: the button must find the new one, not the one it saw.
    const remounted = document.createElement('div');
    remounted.setAttribute('data-generation-field', 'images');
    document.querySelector('[data-testid="form"]')!.replaceChildren(remounted);
    const scroll = vi.spyOn(remounted, 'scrollIntoView');

    await page.getByRole('button', { name: 'Show' }).click();
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
  });

  // On desktop the field is often already in view, so the scroll alone shows nothing.
  test('rings the field until its highlight animation ends, and again on a second tap', async () => {
    renderWithProviders(
      <div>
        <div data-generation-field="images">
          <span data-testid="spinner">Source images</span>
        </div>
        <ShowFieldButton fieldKey="images" />
      </div>
    );
    const show = page.getByRole('button', { name: 'Show' });
    await expect.element(show).toBeVisible();
    const field = document.querySelector<HTMLElement>('[data-generation-field="images"]')!;

    await show.click();
    expect(field.hasAttribute('data-field-highlight')).toBe(true);
    field
      .querySelector('[data-testid="spinner"]')!
      .dispatchEvent(new AnimationEvent('animationend', { bubbles: true }));
    expect(field.hasAttribute('data-field-highlight')).toBe(true);
    field.dispatchEvent(new AnimationEvent('animationend'));
    expect(field.hasAttribute('data-field-highlight')).toBe(false);

    await show.click();
    expect(field.hasAttribute('data-field-highlight')).toBe(true);
  });

  test('offers nothing for a field that is not on the page', async () => {
    renderWithProviders(
      <div>
        <span>ready</span>
        <ShowFieldButton fieldKey="video" />
      </div>
    );
    await expect.element(page.getByText('ready')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Show' })).not.toBeInTheDocument();
  });
});
