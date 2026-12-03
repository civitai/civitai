import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as PostEditProviderMod from '~/components/Post/EditV2/PostEditProvider';
import type * as AppProviderModule from '~/providers/AppProvider';

/**
 * `getPostEditDetail` counts the post's images the request's level cap left out
 * (`aboveCapImageCount`), and the editor says how many there are instead of dropping them
 * silently. The real notice renders; the store and the editor's heavier sections are replaced.
 */

const mocks = vi.hoisted(() => ({ post: {} as Record<string, unknown> }));

vi.mock('~/components/Post/EditV2/PostEditProvider', async (orig) => ({
  ...(await orig<typeof PostEditProviderMod>()),
  usePostEditStore: (selector: (state: unknown) => unknown) =>
    selector({ post: mocks.post, isReordering: false, collectionId: undefined }),
  usePostPreviewContext: () => ({ showPreview: false }),
}));
vi.mock('~/components/Tours/ToursProvider', () => ({
  useTourContext: () => ({ runTour: vi.fn(), running: false }),
}));
vi.mock('~/providers/AppProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AppProviderModule>()),
  useServerDomains: () => ({ green: 'green.test', blue: 'blue.test', red: 'civitai.red' }),
}));
vi.mock('~/hooks/useSyncAccount', () => ({ useSyncAccount: () => (url: string) => url }));

vi.mock('~/components/Collections/components/CollectionUploadSettingsWrapper', () => ({
  CollectionUploadSettingsWrapper: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('~/components/Post/EditV2/PostEditForm', () => ({ PostEditForm: () => null }));
vi.mock('~/components/Post/EditV2/PostEditSidebar', () => ({ PostEditSidebar: () => null }));
vi.mock('~/components/Post/EditV2/PostImageCards/PostImageCards', () => ({
  PostImageCards: () => null,
}));
vi.mock('~/components/Post/EditV2/PostImageDropzone', () => ({
  PostImageDropzone: () => <p>dropzone</p>,
}));
vi.mock('~/components/Post/EditV2/PostResourceReviews/usePostResourceReviews', () => ({
  PostResourceReviewsSync: () => null,
}));
vi.mock('~/components/Post/EditV2/PostReorderImages', () => ({ PostReorderImages: () => null }));
vi.mock('~/components/Storyline/editor/StorylineEditorHeader', () => ({
  StorylineEditorHeader: () => null,
}));

// eslint-disable-next-line import/first
import router from 'next/router';
// eslint-disable-next-line import/first
import { PostEdit } from '~/components/Post/EditV2/PostEdit';

const givenPost = (aboveCapImageCount: number) => {
  mocks.post = { id: 1, user: { id: 10 }, collectionId: null, aboveCapImageCount };
};
const notice = () => page.getByTestId('post-edit-above-cap-images');

describe('PostEdit — images above the request level cap', () => {
  beforeEach(() => {
    // component-setup's router stub is one shared object: the notice links this page on red.
    Object.assign(router, { asPath: '/posts/1/edit' });
    givenPost(0);
  });

  test('says how many images are hidden here and links them on civitai.red', async () => {
    givenPost(3);
    renderWithProviders(<PostEdit />);

    await expect
      .element(notice())
      .toHaveTextContent("3 images here aren't available on civitai.com.");
    const link = page.getByRole('link', { name: 'See them on civitai.red' });
    await expect.element(link).toHaveAttribute('href', '//civitai.red/posts/1/edit');
  });

  test('uses the singular for one hidden image', async () => {
    givenPost(1);
    renderWithProviders(<PostEdit />);

    await expect
      .element(notice())
      .toHaveTextContent("1 image here isn't available on civitai.com.");
    await expect.element(page.getByRole('link', { name: 'See it on civitai.red' })).toBeVisible();
  });

  test('shows no notice when nothing is above the cap', async () => {
    renderWithProviders(<PostEdit />);

    // The control: the editor rendered, so the notice's absence is not an empty tree.
    await expect.element(page.getByText('dropzone')).toBeVisible();
    await expect.element(notice()).not.toBeInTheDocument();
  });
});
