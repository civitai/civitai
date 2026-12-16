import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { OffDomainNotice } from '~/components/OffDomain/OffDomainNotice';

/**
 * The post editor's notice for the images `getPostEditDetail` counted above the request's level
 * cap (`aboveCapImageCount`): it says how many there are and links them on civitai.red.
 */

const RED_HREF = '//civitai.red/posts/1/edit';
const notice = () => page.getByTestId('post-edit-above-cap-images');
const renderNotice = (count: number) =>
  renderWithProviders(
    <OffDomainNotice
      noun="image"
      count={count}
      href={RED_HREF}
      testId="post-edit-above-cap-images"
    />
  );

describe('OffDomainNotice — images above the request level cap', () => {
  test('says how many images are hidden here and links them on civitai.red', async () => {
    renderNotice(3);

    await expect
      .element(notice())
      .toHaveTextContent("3 images here aren't available on civitai.com.");
    const link = page.getByRole('link', { name: 'See them on civitai.red' });
    await expect.element(link).toHaveAttribute('href', RED_HREF);
  });

  test('uses the singular for one hidden image', async () => {
    renderNotice(1);

    await expect
      .element(notice())
      .toHaveTextContent("1 image here isn't available on civitai.com.");
    await expect.element(page.getByRole('link', { name: 'See it on civitai.red' })).toBeVisible();
  });
});
