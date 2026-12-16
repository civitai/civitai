import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { SupportUs } from './SupportUs';

// In place of a blocked ad the banner is often on screen at first paint and the page's largest
// image, so it is not lazy-loaded. `next/image` writes `loading="lazy"` on every image unless it is
// `priority`, which drops the attribute (the browser default, eager).

describe('SupportUs', () => {
  test('loads its banner at once, not lazily', async () => {
    renderWithProviders(<SupportUs maxWidth={970} maxHeight={250} />);

    const image = page.getByRole('img', { name: 'Support Civitai creators' });
    await expect.element(image).toBeInTheDocument();
    expect(image.element().getAttribute('loading')).toBeNull();
  });
});
