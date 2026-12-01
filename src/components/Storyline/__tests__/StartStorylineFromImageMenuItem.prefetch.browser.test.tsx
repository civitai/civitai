import { Menu } from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type * as TrpcMod from '~/utils/trpc';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import {
  StartStorylineFromImageMenuItem,
  useStorylineItemPrefetch,
} from '~/components/Storyline/StartStorylineFromImageMenuItem';

const mocks = vi.hoisted(() => ({
  flags: { storylines: true, remixGallery: true },
  fetches: vi.fn(),
  settled: vi.fn(),
  // The "server" answers when the test lets it, so no assertion depends on timing.
  serverOpen: Promise.resolve(),
  letServerAnswer: (() => undefined) as () => void,
}));

// The network is the only fake: a real React Query cache sits between the item and the "server",
// so whether the prefetch and the item share a cache entry is decided by the code under test.
const fetchVisibility = async (input: unknown) => {
  mocks.fetches(input);
  await mocks.serverOpen;
  mocks.settled(input);
  return { open: true };
};
const keyFor = (input: unknown) => ['placement.getRemixGalleryVisibility', input];

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy(
      {
        'placement.getRemixGalleryVisibility': {
          useQuery: (input: unknown, options: { enabled: boolean }) =>
            // eslint-disable-next-line react-hooks/rules-of-hooks
            useQuery({
              queryKey: keyFor(input),
              queryFn: () => fetchVisibility(input),
              enabled: options.enabled,
              staleTime: Infinity,
              gcTime: 60_000,
            }),
        },
      },
      {
        useUtils: () => {
          // eslint-disable-next-line react-hooks/rules-of-hooks
          const queryClient = useQueryClient();
          return {
            placement: {
              getRemixGalleryVisibility: {
                prefetch: (input: unknown) =>
                  queryClient.prefetchQuery({
                    queryKey: keyFor(input),
                    queryFn: () => fetchVisibility(input),
                    staleTime: Infinity,
                    gcTime: 60_000,
                  }),
              },
            },
          };
        },
      }
    ),
  };
});
vi.mock('~/components/LoginRedirect/LoginRedirect', () => ({
  LoginRedirect: ({ children }: { children: React.ReactElement }) => children,
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => mocks.flags,
}));
vi.mock('next/router', () => ({ useRouter: () => ({ pathname: '/images' }) }));
vi.mock('~/components/Storyline/StartStorylineModal', () => ({
  openStartStorylineFromImageModal: vi.fn(),
}));

const image = { id: 77, url: 'spark.jpg', type: 'image' as const, nsfwLevel: 4, username: 'p' };
const ITEM = 'Start a story from this image';

function Kebab({ eligible = true }: { eligible?: boolean }) {
  const intent = useStorylineItemPrefetch(image.id, eligible);
  return (
    <Menu>
      <Menu.Target>
        <button {...intent}>kebab</button>
      </Menu.Target>
      <Menu.Dropdown>
        <StartStorylineFromImageMenuItem image={image} />
        <Menu.Item>Other</Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

const offered = () =>
  [...document.querySelectorAll('[role="menuitem"]')].some((el) => el.textContent?.includes(ITEM));

beforeEach(() => {
  mocks.flags = { storylines: true, remixGallery: true };
  mocks.fetches.mockReset();
  mocks.settled.mockReset();
  mocks.serverOpen = new Promise<void>((resolve) => (mocks.letServerAnswer = resolve));
});

describe('Start a story item is ready when the menu opens', () => {
  test('hovering the kebab first: the item is in the menu on its first frame', async () => {
    renderWithProviders(<Kebab />);
    await userEvent.hover(page.getByRole('button', { name: 'kebab' }));
    await vi.waitFor(() => expect(mocks.fetches).toHaveBeenCalledTimes(1));
    mocks.letServerAnswer();
    await vi.waitFor(() => expect(mocks.settled).toHaveBeenCalledTimes(1));

    await page.getByRole('button', { name: 'kebab' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Other' })).toBeVisible();
    expect(offered()).toBe(true);
  });

  test('control: with nothing prefetched the item arrives only after the round trip', async () => {
    renderWithProviders(<Kebab eligible={false} />);
    await page.getByRole('button', { name: 'kebab' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Other' })).toBeVisible();
    expect(offered()).toBe(false);
    mocks.letServerAnswer();
    await expect.element(page.getByRole('menuitem', { name: ITEM })).toBeVisible();
  });

  test('an ineligible image (not a plain image) asks nothing on hover', async () => {
    renderWithProviders(<Kebab eligible={false} />);
    await userEvent.hover(page.getByRole('button', { name: 'kebab' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.fetches).not.toHaveBeenCalled();
  });

  test('rendering the card asks nothing until the kebab is approached', async () => {
    // The browser keeps its pointer where the last test left it, which would hover this kebab.
    renderWithProviders(
      <div style={{ marginLeft: 600, marginTop: 300 }}>
        <Kebab />
      </div>
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.fetches).not.toHaveBeenCalled();
  });

  for (const flag of ['storylines', 'remixGallery'] as const)
    test(`with the ${flag} flag off, hovering asks nothing`, async () => {
      mocks.flags = { ...mocks.flags, [flag]: false };
      renderWithProviders(<Kebab />);
      await userEvent.hover(page.getByRole('button', { name: 'kebab' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mocks.fetches).not.toHaveBeenCalled();
    });

  describe('wired into the image card menu', () => {
    const card = (overrides: object) =>
      ({ ...image, userId: 1, postId: 5, ingestion: 'Scanned', ...overrides } as never);

    test('hovering the real kebab of an image asks once', async () => {
      renderWithProviders(<ImageContextMenu image={card({})} />);
      await userEvent.hover(page.getByRole('button', { name: 'More options' }));
      await vi.waitFor(() => expect(mocks.fetches).toHaveBeenCalledTimes(1));
      expect(mocks.fetches.mock.calls[0][0]).toMatchObject({ imageId: 77 });
    });

    test.each([
      ['a video', { image: card({ type: 'video' }) }],
      ['a post-context card', { image: card({}), context: 'post' as const }],
    ])('%s asks nothing', async (_name, props) => {
      renderWithProviders(<ImageContextMenu {...props} />);
      await userEvent.hover(page.getByRole('button', { name: 'More options' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mocks.fetches).not.toHaveBeenCalled();
    });
  });
});
