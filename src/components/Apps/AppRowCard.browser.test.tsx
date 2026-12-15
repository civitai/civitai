import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { AppRowCard } from './AppRowCard';

/**
 * The compact row card the author dashboards use for an app: the revenue tab's per-app list
 * (a LINK) and the analytics picker (a TOGGLE). Its three modes are decided by props, so each
 * is pinned by the element it actually renders.
 */
describe('AppRowCard', () => {
  test('shows the icon, the name and the live / draft / unlisted badge', async () => {
    renderWithProviders(
      <>
        <AppRowCard
          name="Moon Painter"
          iconUrl={LOADABLE_IMAGE_DATA_URI}
          status="live"
          testId="a"
        />
        <AppRowCard name="Draft Thing" status="draft" testId="b" />
        <AppRowCard name="Taken Down" status="unlisted" testId="c" />
      </>
    );

    await expect.element(page.getByTestId('a-name')).toHaveTextContent(/^Moon Painter$/);
    expect(page.getByTestId('a-icon').element().querySelector('img')?.getAttribute('src')).toBe(
      LOADABLE_IMAGE_DATA_URI
    );
    await expect.element(page.getByTestId('a-status')).toHaveTextContent(/^Live$/);
    await expect.element(page.getByTestId('b-status')).toHaveTextContent(/^Draft$/);
    await expect.element(page.getByTestId('c-status')).toHaveTextContent(/^Unlisted$/);
    // No icon → the placeholder glyph, never a broken <img>.
    expect(page.getByTestId('b-icon').element().querySelector('img')).toBeNull();
    expect(page.getByTestId('b-icon').element().querySelector('svg')).not.toBeNull();
  });

  test('a row that is not one app (no status) has no badge', async () => {
    renderWithProviders(<AppRowCard name="All apps" testId="all" />);
    await expect.element(page.getByTestId('all-name')).toHaveTextContent(/^All apps$/);
    expect(page.getByTestId('all-status').elements()).toHaveLength(0);
  });

  test('href: the whole card is ONE link to that page', async () => {
    renderWithProviders(
      <AppRowCard name="Linked" href="/apps/apb_x/revenue" testId="l">
        <span data-testid="l-figure">42</span>
      </AppRowCard>
    );
    const card = page.getByTestId('l');
    await expect.element(card).toBeInTheDocument();
    expect(card.element().tagName).toBe('A');
    expect(card.element().getAttribute('href')).toBe('/apps/apb_x/revenue');
    // The figures are inside the link, so tapping a number opens the app too.
    expect(card.element().contains(page.getByTestId('l-figure').element())).toBe(true);
    expect(document.querySelectorAll('a')).toHaveLength(1);
  });

  test('onSelect: the card is a toggle button reporting aria-pressed', async () => {
    const onSelect = vi.fn();
    function Harness() {
      const [selected, setSelected] = useState(false);
      return (
        <AppRowCard
          name="Pick me"
          onSelect={() => {
            onSelect();
            setSelected(true);
          }}
          selected={selected}
          testId="p"
        />
      );
    }
    renderWithProviders(<Harness />);
    const card = page.getByRole('button', { name: /Pick me/ });
    await expect.element(card).toHaveAttribute('aria-pressed', 'false');
    await card.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    await expect.element(card).toHaveAttribute('aria-pressed', 'true');
  });

  test('neither: a static card, not a link and not a button', async () => {
    renderWithProviders(<AppRowCard name="Static" status="live" testId="s" />);
    await expect.element(page.getByTestId('s')).toBeInTheDocument();
    expect(page.getByTestId('s').element().tagName).toBe('DIV');
    expect(page.getByRole('button').elements()).toHaveLength(0);
    expect(page.getByRole('link').elements()).toHaveLength(0);
  });

  test('a long name is clamped to one line, with the full name in the title', async () => {
    const long = 'A very long application name that would otherwise wrap across several lines';
    renderWithProviders(<AppRowCard name={long} testId="n" />);
    await expect.element(page.getByTestId('n-name')).toHaveAttribute('title', long);
  });
});
