import { act } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../../test/component-setup';
import type * as PostEditProviderMod from '~/components/Post/EditV2/PostEditProvider';
import type * as TrpcModule from '~/utils/trpc';
import { NsfwLevel } from '~/server/common/enums';
import { imageStore } from '~/store/image.store';
import { useDialogStore } from '~/components/Dialog/dialogStore';

/**
 * The scan result reaches the editor as a signal that lands in the image store. The card must show
 * the rating from the store, not only the one it was uploaded with.
 */

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof TrpcModule>()), trpc: makeTrpcProxy() };
});
vi.mock('~/components/Post/EditV2/PostEditProvider', async (orig) => ({
  ...(await orig<typeof PostEditProviderMod>()),
  usePostEditStore: (selector: (state: unknown) => unknown) =>
    selector({
      images: [],
      updateImage: vi.fn(),
      setImages: vi.fn(),
      registerPendingSave: () => () => undefined,
      post: { id: 1, user: { id: 9 } },
    }),
  usePostPreviewContext: () => ({ showPreview: false }),
}));
vi.mock('~/hooks/useCurrentUser', async (orig) => ({
  ...(await orig<object>()),
  useCurrentUserRequired: () => ({ id: 9 }),
  useCurrentUser: () => ({ id: 9 }),
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', async (orig) => ({
  ...(await orig<object>()),
  EdgeMedia: () => null,
}));
vi.mock('~/providers/FeatureFlagsProvider', async (orig) => ({
  ...(await orig<object>()),
  useFeatureFlags: () => new Proxy({}, { get: () => false }),
}));
vi.mock('~/components/VotableTags/VotableTags', () => ({ VotableTags: () => null }));

// eslint-disable-next-line import/first
import { AddedImage } from '~/components/Post/EditV2/PostImageCards/AddedImage';

const uploaded = {
  id: 501,
  type: 'image',
  url: 'u',
  name: 'a.png',
  nsfwLevel: 0,
  ingestion: 'Pending',
  tags: [],
  techniques: [],
  tools: [],
  resourceHelper: [],
  metadata: { width: 100, height: 100 },
} as never;

describe('the post editor image card rating', () => {
  test('shows the rating once the scan signal stores it', async () => {
    renderWithProviders(<AddedImage image={uploaded} />);
    await expect.element(page.getByText('PG', { exact: true })).not.toBeInTheDocument();

    act(() => {
      imageStore.setImage(501, { ingestion: 'Scanned' as never, nsfwLevel: NsfwLevel.PG });
    });

    await expect.element(page.getByText('PG', { exact: true })).toBeVisible();
  });
});

describe("the post editor card's rating badge", () => {
  // The dialog asks an owner before applying a raise only when it is told who they are.
  test.each([
    ['an image', 601, 'image'],
    ['a song', 602, 'audio'],
  ])('opens the dialog for %s as its owner', async (_, id, type) => {
    useDialogStore.getState().closeAll();
    renderWithProviders(
      <AddedImage
        image={{ ...(uploaded as object), id, type, nsfwLevel: NsfwLevel.PG13 } as never}
      />
    );

    await page.getByText('PG-13', { exact: true }).click();

    expect(useDialogStore.getState().dialogs.map((dialog) => dialog.props)).toEqual([
      expect.objectContaining({ imageId: id, isOwner: true }),
    ]);
  });
});
