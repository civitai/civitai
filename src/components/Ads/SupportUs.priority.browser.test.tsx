import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { SupportUs } from './SupportUs';

// Eager (not lazy) but without high fetch priority; see SupportUs.tsx.

describe('SupportUs', () => {
  test('loads its banner eagerly, without a high fetch priority', async () => {
    renderWithProviders(<SupportUs maxWidth={970} maxHeight={250} />);

    const image = page.getByRole('img', { name: 'Support Civitai creators' });
    await expect.element(image).toBeInTheDocument();
    expect(image.element().getAttribute('loading')).toBe('eager');
    expect(image.element().getAttribute('fetchpriority')).not.toBe('high');
  });
});
