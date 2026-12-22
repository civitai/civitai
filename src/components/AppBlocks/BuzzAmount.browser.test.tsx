import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { BuzzAmount } from './BuzzAmount';

/**
 * A Buzz figure's TYPE is carried by the icon's colour, which a screen reader cannot see —
 * so each figure is a labelled image naming its type, and a type the site has no theme for
 * is drawn neutral and named, never passed off as yellow.
 */
describe('BuzzAmount', () => {
  test('a typed figure is named by its type for assistive tech', async () => {
    renderWithProviders(<BuzzAmount amount={3} type="blue" testId="b" />);
    await expect.element(page.getByRole('img', { name: 'Blue Buzz 3' })).toBeInTheDocument();
    // The visible number is still just the number, so figure assertions stay anchored.
    await expect.element(page.getByTestId('b')).toHaveTextContent(/^3$/);
    expect(page.getByTestId('b-icon').element().getAttribute('fill')).toBe('#4dabf7');
  });

  test('an untyped total is named plain "Buzz", with the yellow icon', async () => {
    renderWithProviders(<BuzzAmount amount={1234} testId="t" />);
    await expect.element(page.getByRole('img', { name: 'Buzz 1,234' })).toBeInTheDocument();
    expect(page.getByTestId('t-icon').element().getAttribute('fill')).toBe('#f59f00');
  });

  test('an UNTHEMED type is neutral and named — not silently yellow', async () => {
    renderWithProviders(<BuzzAmount amount={5} type="mystery" testId="m" />);
    await expect.element(page.getByRole('img', { name: 'Mystery Buzz 5' })).toBeInTheDocument();
    const fill = page.getByTestId('m-icon').element().getAttribute('fill');
    expect(fill).toBe('var(--mantine-color-gray-6)');
    expect(fill).not.toBe('#f59f00');
    expect(
      page
        .getByTestId('m')
        .element()
        .closest('[data-buzz-figure]')
        ?.getAttribute('data-buzz-figure')
    ).toBe('mystery');
  });

  test('byBuzzType with one type takes that type; with several, neutral and spelled out', async () => {
    renderWithProviders(
      <>
        <BuzzAmount amount={12} byBuzzType={{ blue: 12, yellow: 0 }} testId="one" />
        <BuzzAmount amount={30} byBuzzType={{ yellow: 21, blue: 9 }} testId="mix" />
      </>
    );
    await expect.element(page.getByRole('img', { name: 'Blue Buzz 12' })).toBeInTheDocument();
    expect(page.getByTestId('one-icon').element().getAttribute('fill')).toBe('#4dabf7');
    await expect
      .element(page.getByRole('img', { name: 'Buzz 30: Blue 9, Yellow 21' }))
      .toBeInTheDocument();
    expect(page.getByTestId('mix-icon').element().getAttribute('fill')).toBe(
      'var(--mantine-color-gray-6)'
    );
  });
});
