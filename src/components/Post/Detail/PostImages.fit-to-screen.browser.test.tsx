// The real cascade, so the card lays out as on the site.
import '../../../../test/cascade-layer-order.css';
import '@mantine/core/styles.layer.css';
import clsx from 'clsx';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as Trpc from '~/utils/trpc';

// Browser mode only: the assertion is on laid-out boxes.

const tall = {
  id: 1,
  type: 'image',
  url: 'tall.jpeg',
  name: null,
  width: 600,
  height: 1800,
  hasMeta: false,
  metadata: {},
  reactions: [],
  stats: {},
  user: { id: 9, username: 'neonwave' },
  eventDecoration: null,
};

vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import(
    '~/components/MusicPlayer/__tests__/song-covers-trpc-stub'
  );
  return { ...actual, trpc: withSongCoversStub(actual.trpc) };
});
vi.mock('~/components/UserSettings/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCurrentUserSettings: () => ({ fitPostImagesToScreen: true }),
}));
vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({ EdgeMedia: () => <div /> }));
vi.mock('~/components/ImageGuard/ImageGuard2', () => {
  const ImageGuard2 = ({ children }: any) => <>{children(true)}</>;
  ImageGuard2.BlurToggle = function BlurToggle() {
    return null;
  };
  const ImageGuardContent = ({ children }: any) => <>{children(true)}</>;
  return { ImageGuard2, ImageGuardContent };
});
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RoutedDialogLink: ({ name, state, ...props }: any) => <a {...props} />,
}));
vi.mock('~/components/Sticker/StickerPlacementBatchProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  StickerPlacementBatchProvider: ({ children }: any) => <>{children}</>,
}));
vi.mock('~/components/Ads/AdPlacements', () => ({ AdPostBanner: () => null }));
vi.mock('~/components/ImageHash/ImageHash', () => ({ MediaHash: () => null }));
vi.mock('~/components/Image/Meta/ImageMetaPopover', () => ({ ImageMetaPopover2: () => null }));
vi.mock('~/components/Post/Detail/PostContestCollectionInfoAlert', () => ({
  PostContestCollectionInfoAlert: () => null,
}));
// A full reaction bar: eight chips with the Buzz tip last, inside Reactions' own root classes.
vi.mock('~/components/Reaction/Reactions', () => ({
  Reactions: ({ className }: { className?: string }) => (
    <div className={clsx('flex items-center justify-center gap-1', className)}>
      {Array.from({ length: 8 }, (_, i) => (
        <span key={i} className="shrink-0" style={{ width: 52 }}>
          {i}
        </span>
      ))}
      <span data-testid="buzz-tip" className="shrink-0" style={{ width: 64 }}>
        tip
      </span>
    </div>
  ),
}));

import '~/styles/globals.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { PostImages } from '~/components/Post/Detail/PostImages';

test('a 1:3 image fitted to the screen keeps the whole reaction row, Buzz tip included, on its card', async () => {
  await renderWithProviders(
    <SignedOutSessionProvider>
      <PostImages postId={100} postTitle="Tall" images={[tall] as any} />
    </SignedOutSessionProvider>
  );

  const tip = (await page.getByTestId('buzz-tip').element()) as HTMLElement;
  const card = tip.closest('.overflow-hidden') as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  // The premise: the card is narrower than the row would be on one line.
  expect(cardBox.width).toBeLessThan(8 * 52 + 64);
  expect(tip.getBoundingClientRect().right).toBeLessThanOrEqual(cardBox.right);
});
