import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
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
  minor: false,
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
  // A minor exclusion that applies only at X: resolved at the sidebar's PG rating it is off.
  if (path === 'system.getBrowsingSettingAddons')
    return [{ type: 'some', nsfwLevels: [X], disableMinor: true }];
  return undefined;
};

function render({ viewerLevel = ALL_LEVELS, blur = false, width = 450 } = {}) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ canViewNsfw: true } as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <IntersectionObserverProvider>
              {/* As in ImageDetail2: the sidebar's level and addons follow this (PG) image. */}
              <BrowsingLevelProvider browsingLevel={PG}>
                <BrowsingSettingsAddonsProvider>
                  <div style={{ width }}>
                    <ImageDetailPostSummary imageId={IMAGE_ID} postId={POST_ID} />
                  </div>
                </BrowsingSettingsAddonsProvider>
              </BrowsingLevelProvider>
            </IntersectionObserverProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    {
      user: {
        id: 1,
        isModerator: false,
        // The viewer's own browsing settings, which the sidebar's PG override must not replace.
        settings: { showNsfw: true, browsingLevel: viewerLevel, blurNsfw: blur } as never,
      },
    }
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
  test('at phone width: links the title, shows four siblings and +N, and counts the post', async () => {
    render({ width: 375 });
    await expect.element(card()).toBeVisible();

    expect(page.getByRole('link', { name: 'Summer hats' }).element().getAttribute('href')).toBe(
      `/posts/${POST_ID}`
    );
    const links = tiles();
    expect(links).toHaveLength(5);
    expect(links[4].textContent).toBe('+2');
    expect(document.body.textContent).toContain('7 items');
    // The viewed image is never one of its own siblings.
    expect(links.slice(0, 4).map((link) => link.getAttribute('href'))).toEqual([
      '/images/101',
      '/images/102',
      '/images/103',
      '/images/104',
    ]);
  });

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

  test("the viewer's minor exclusion applies to siblings, not the PG image's", async () => {
    items = [image(IMAGE_ID), image(101, X), { ...image(102, X), minor: true }];
    render({ viewerLevel: ALL_LEVELS });
    await expect.element(card()).toBeVisible();
    const input = calls.find((call) => call.path === 'image.getInfinite')?.input as Record<
      string,
      unknown
    >;
    expect(input.disableMinor).toBe(true);
    expect(tiles()).toHaveLength(1);
  });

  test('an X sibling renders blurred for a viewer who blurs mature content', async () => {
    items = [image(IMAGE_ID), image(101, X)];
    render({ viewerLevel: ALL_LEVELS, blur: true });
    await expect.element(card()).toBeVisible();
    await expect.poll(() => tiles()[0]?.querySelector('[class*="blurred"]')).toBeTruthy();
    // A thumbnail keeps the blur but not the guard's rating text, which would cover the tile.
    expect(tiles()[0]?.textContent ?? '').not.toMatch(/rated/i);
  });

  test('a full page reads "N+ items"', async () => {
    nextCursor = 'next';
    render();
    await expect.element(card()).toBeVisible();
    expect(document.body.textContent).toContain('7+ items');
  });

  // A post holds songs and videos too, so the count names neither.
  test('a post of only this one reads "1 item"', async () => {
    items = [image(IMAGE_ID)];
    render();
    await expect.element(card()).toBeVisible();
    expect(page.getByRole('link', { name: '1 item →' }).element().getAttribute('href')).toBe(
      `/posts/${POST_ID}`
    );
  });

  test('a contest post shows its title with no strip and no count', async () => {
    post = { ...post, collectionId: 9 };
    render();
    await expect.element(card()).toBeVisible();
    expect(tiles()).toHaveLength(0);
    expect(document.body.textContent).not.toContain('items');
  });
});
