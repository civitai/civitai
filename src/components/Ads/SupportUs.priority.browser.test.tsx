import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { SupportUs } from './SupportUs';

// In place of a blocked ad the banner is often on screen at first paint and the page's largest
// image, so it is not lazy-loaded (`next/image` writes `loading="lazy"` by default). It is eager
// without a high fetch priority: it renders in every ad slot after client-side ad-block detection,
// where a high priority would compete with the page's real LCP image.

describe('SupportUs', () => {
  test('loads its banner eagerly, without a high fetch priority', async () => {
    renderWithProviders(<SupportUs maxWidth={970} maxHeight={250} />);

    const image = page.getByRole('img', { name: 'Support Civitai creators' });
    await expect.element(image).toBeInTheDocument();
    expect(image.element().getAttribute('loading')).toBe('eager');
    expect(image.element().getAttribute('fetchpriority')).not.toBe('high');
  });
});
