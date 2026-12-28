import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { UnshownImagesAlert } from './ArticleUnshownImagesAlert';

const KEYS = ['ab12cd34-ef56-4a7b-8c9d-0e1f2a3b4c5d', 'cd34ab12-ef56-4a7b-8c9d-0e1f2a3b4c5e'];

describe('UnshownImagesAlert', () => {
  test('asks the author to re-upload, with a thumbnail of each image', async () => {
    renderWithProviders(<UnshownImagesAlert urls={KEYS} />);

    await expect
      .element(page.getByText(/aren't shown to readers\. Re-upload them to show them\./))
      .toBeInTheDocument();
    expect(
      page.getByTestId('article-unshown-images').element().querySelectorAll('img')
    ).toHaveLength(KEYS.length);
  });

  test('shows nothing when every image is shown', async () => {
    await renderWithProviders(
      <>
        <span>rendered</span>
        <UnshownImagesAlert urls={[]} />
      </>
    );

    await expect.element(page.getByText('rendered')).toBeInTheDocument();
    expect(page.getByTestId('article-unshown-images').elements()).toHaveLength(0);
  });
});
