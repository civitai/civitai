import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { CardColorPicker } from '~/components/Profile/CardColorPicker';

/** Opacity also applies to the theme's own panel colour, so the slider works with no colour picked (#9693). */
describe('CardColorPicker', () => {
  test('sets an opacity on the theme colour, with no colour picked', async () => {
    const onChange = vi.fn();
    await renderWithProviders(
      <CardColorPicker value={null} cover={null} background={null} onChange={onChange} />
    );
    const slider = page.getByRole('slider');
    (slider.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith({ dark: { opacity: 85 } });
  });

  test('keeps the opacity when the colour goes back to the theme colour', async () => {
    const onChange = vi.fn();
    await renderWithProviders(
      <CardColorPicker
        value={{ dark: { color: '#1b2a4a', opacity: 65 } }}
        cover={null}
        background={null}
        onChange={onChange}
      />
    );
    await page.getByRole('button', { name: "Use the theme's colour" }).click();
    expect(onChange).toHaveBeenLastCalledWith({ dark: { opacity: 65 } });
  });
});
