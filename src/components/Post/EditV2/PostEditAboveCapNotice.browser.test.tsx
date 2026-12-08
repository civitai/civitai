import router from 'next/router';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { PostEditAboveCapNotice } from '~/components/Post/EditV2/PostEditAboveCapNotice';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

/**
 * `getPostEditDetail` counts the post's images the request's level cap left out
 * (`aboveCapImageCount`); the editor says how many and links this page on civitai.red, under the
 * real App provider, so the link is the one `useRedHref` builds for a signed-in viewer on blue.
 */

const notice = () => page.getByTestId('post-edit-above-cap-images');
const renderFor = (aboveCapImageCount: number) =>
  renderWithTrpcWire(
    <>
      <p>editor</p>
      <PostEditAboveCapNotice post={{ aboveCapImageCount }} />
    </>,
    { viewer: { id: 10, username: 'owner' }, flags: {} }
  );

let wire: ReturnType<typeof installTrpcWire>;
let asPath: string;
beforeEach(() => {
  wire = installTrpcWire({});
  // component-setup's router stub is one shared object.
  asPath = router.asPath;
  Object.assign(router, { asPath: '/posts/1/edit' });
});
afterEach(() => {
  Object.assign(router, { asPath });
  wire.restore();
});

describe('PostEditAboveCapNotice', () => {
  test('says how many images are left out and links this page on civitai.red', async () => {
    renderFor(3);

    await expect
      .element(notice())
      .toHaveTextContent("3 images here aren't available on civitai.com.");
    await expect
      .element(page.getByRole('link', { name: 'See them on civitai.red' }))
      .toHaveAttribute('href', '//civitai.red/posts/1/edit?sync-account=blue');
  });

  test('shows nothing when no image was left out', async () => {
    renderFor(0);

    await expect.element(page.getByText('editor')).toBeVisible();
    expect(notice().query()).toBeNull();
  });
});
