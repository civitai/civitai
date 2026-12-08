import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ImageDetailPostSummary } from '~/components/Image/DetailV2/ImageDetailPostSummary';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { EMPTY_HIDDEN_CACHE } from '~/shared/hidden-preferences/compact';

const POST_ID = 40;
const IMAGE_ID = 100;
const PG = 1;
const X = 16;
const ALL_LEVELS = 31;

const image = (id: number, nsfwLevel = PG, userId = 7) => ({
  id,
  url: `img-${id}.jpg`,
  name: `image ${id}`,
  nsfwLevel,
  type: 'image',
  width: 512,
  height: 512,
  hash: null,
  metadata: {},
  postId: POST_ID,
  userId,
  user: { id: userId, username: 'creator' },
  tagIds: [],
  stats: null,
});

let post: Record<string, unknown> = {};
let items: ReturnType<typeof image>[] = [];
let nextCursor: string | undefined;
let hidden = EMPTY_HIDDEN_CACHE as unknown;
let calls: { path: string; input: unknown }[] = [];

const answer: ScriptedAnswer = (path, input) => {
  calls.push({ path, input });
  if (path === 'post.get') return post;
  if (path === 'image.getInfinite') return { items, nextCursor };
  if (path === 'hiddenPreferences.getHidden') return hidden;
  return undefined;
};

function render({ viewerLevel = ALL_LEVELS, blurLevels = 0, width = 450 } = {}) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ canViewNsfw: true } as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <IntersectionObserverProvider>
              <BrowsingModeOverrideCtx.Provider
                value={{ userBrowsingLevel: viewerLevel, blurLevels }}
              >
                <div style={{ width }}>
                  <ImageDetailPostSummary imageId={IMAGE_ID} postId={POST_ID} />
                </div>
              </BrowsingModeOverrideCtx.Provider>
            </IntersectionObserverProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1, isModerator: false } }
  );
}

const card = () => page.getByTestId('image-detail-post-card');
const tiles = () => [
  ...document.querySelectorAll<HTMLAnchorElement>(
    '[data-testid="image-detail-post-card"] .grid > a'
  ),
];

beforeEach(() => {
  post = { id: POST_ID, title: 'Summer hats', detail: null, collectionId: null };
  items = [image(IMAGE_ID), ...[101, 102, 103, 104, 105, 106].map((id) => image(id))];
  nextCursor = undefined;
  hidden = EMPTY_HIDDEN_CACHE;
  calls = [];
});

describe('the post card on any image', () => {
  test.each([450, 375])(
    'at %ipx: links the title, shows four siblings and +N, and counts the post',
    async (width) => {
      render({ width });
      await expect.element(card()).toBeVisible();

      expect(page.getByRole('link', { name: 'Summer hats' }).element().getAttribute('href')).toBe(
        `/posts/${POST_ID}`
      );
      const links = tiles();
      expect(links).toHaveLength(5);
      expect(links[4].textContent).toBe('+2');
      expect(document.body.textContent).toContain('7 images');
      expect(document.body.textContent).not.toContain(`image ${IMAGE_ID}`);
    }
  );

  test('asks for the post page read at the viewer level, without pending', async () => {
    render({ viewerLevel: PG | 2 });
    await expect.element(card()).toBeVisible();
    const input = calls.find((call) => call.path === 'image.getInfinite')?.input as Record<
      string,
      unknown
    >;
    expect(input).toMatchObject({ postId: POST_ID, browsingLevel: PG | 2 });
    expect(input.pending).toBeUndefined();
  });

  test('an untitled post reads "From this post"', async () => {
    post = { ...post, title: null };
    render();
    await expect.element(page.getByRole('link', { name: 'From this post' })).toBeVisible();
  });

  test('a one-image untitled post shows nothing', async () => {
    post = { ...post, title: null };
    items = [image(IMAGE_ID)];
    render();
    await expect.poll(() => calls.some((call) => call.path === 'image.getInfinite')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(card().query()).toBeNull();
  });

  test('a sibling by a user the viewer hid never shows', async () => {
    items = [image(IMAGE_ID), image(101), image(102, PG, 666)];
    hidden = { ...(EMPTY_HIDDEN_CACHE as object), hiddenUsers: [{ id: 666, username: 'hidden' }] };
    render();
    await expect.element(card()).toBeVisible();
    expect(tiles()).toHaveLength(1);
  });

  test('a sibling above the viewer level never shows', async () => {
    items = [image(IMAGE_ID), image(101), image(102, X)];
    render({ viewerLevel: PG });
    await expect.element(card()).toBeVisible();
    expect(tiles()).toHaveLength(1);
  });

  test('an X sibling renders blurred for a viewer who blurs mature content', async () => {
    items = [image(IMAGE_ID), image(101, X)];
    render({ viewerLevel: ALL_LEVELS, blurLevels: 28 });
    await expect.element(card()).toBeVisible();
    await expect.poll(() => tiles()[0]?.querySelector('[class*="blurred"]')).toBeTruthy();
  });

  test('a full page reads "N+ images"', async () => {
    nextCursor = 'next';
    render();
    await expect.element(card()).toBeVisible();
    expect(document.body.textContent).toContain('7+ images');
  });

  test('a contest post shows its title with no strip and no count', async () => {
    post = { ...post, collectionId: 9 };
    render();
    await expect.element(card()).toBeVisible();
    expect(tiles()).toHaveLength(0);
    expect(document.body.textContent).not.toContain('images');
    expect(calls.some((call) => call.path === 'image.getInfinite')).toBe(false);
  });
});
