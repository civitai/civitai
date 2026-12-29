import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { ModelCarousel } from '~/components/Model/ModelCarousel/ModelCarousel';
import VersionShowcaseEditor from '~/components/Model/VersionShowcase/VersionShowcaseEditor';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';

const CREATOR = 9;
const FAN = 20;
const VERSION = 2;

const media = (id: number, type: string, userId: number, title?: string) => ({
  id,
  type,
  url: `0a1b2c3d-0000-4000-8000-0000000000${id}`,
  name: `item-${id}`,
  width: 800,
  height: 600,
  hash: null,
  nsfwLevel: 1,
  hasMeta: false,
  hasPositivePrompt: false,
  onSite: false,
  remixOfId: null,
  metadata: type === 'audio' ? { title, duration: 60 } : {},
  reactions: [],
  stats: {},
  user: {
    id: userId,
    username: `user-${userId}`,
    image: null,
    deletedAt: null,
    cosmetics: [],
    profilePicture: null,
  },
  tagIds: [],
  postId: 100 + id,
  modelVersionId: userId === CREATOR ? VERSION : null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  publishedAt: new Date('2026-01-01T00:00:00Z'),
  availability: 'Public',
  poi: false,
  minor: false,
  needsReview: null,
  ingestion: 'Scanned',
  eventDecoration: null,
});

const picked = media(11, 'audio', FAN, 'Picked song');
const popular = media(12, 'audio', FAN, 'Popular song');
const hidden = media(13, 'audio', FAN, 'Hidden song');
const takenOut = media(14, 'audio', CREATOR, 'Taken out song');
const hiddenUser = media(15, 'audio', 31, 'Hidden user song');
const hiddenPost = media(16, 'audio', FAN, 'Hidden post song');
const hiddenTag = { ...media(17, 'audio', FAN, 'Hidden tag song'), tagIds: [77] };
const ownImage = media(21, 'image', CREATOR);
const fanImage = media(22, 'image', FAN);

const gallerySettings = {
  level: 31,
  hiddenUsers: [{ id: hiddenUser.user.id, username: 'hidden' }],
  hiddenTags: [{ id: 77, name: 'hidden' }],
  hiddenImages: { [VERSION]: [hidden.id] },
  hiddenPosts: { [VERSION]: [hiddenPost.postId] },
  creatorHiddenUserIds: [],
  pinnedPosts: {},
};

type FeedInput = { types?: string[]; prioritizedUserIds?: number[] };
const baseResponses = {
  'image.getInfinite': (raw: unknown) => {
    const input = raw as FeedInput;
    const all = input.prioritizedUserIds
      ? [ownImage, fanImage, picked]
      : [ownImage, fanImage, hidden, hiddenUser, hiddenPost, hiddenTag, takenOut, picked, popular];
    const items = all.filter((item) => !input.types || input.types.includes(item.type));
    return { items, nextCursor: undefined };
  },
  'model.getGallerySettings': () => gallerySettings,
  // The server's answer: every song but the creator's one they took out.
  'versionShowcase.getFillIds': (raw: unknown) =>
    (raw as { imageIds: number[] }).imageIds.filter((id) => id !== takenOut.id),
  'hiddenPreferences.getHidden': () => ({
    hiddenImages: [],
    hiddenTags: [],
    hiddenModels: [],
    hiddenUsers: [],
    blockedUsers: [],
    blockedByUsers: [],
  }),
};

let wire: ReturnType<typeof installTrpcWire> | undefined;
beforeEach(() => page.viewport(1100, 800));
afterEach(() => wire?.restore());

const Page = ({ children }: { children: ReactNode }) => (
  <BrowsingLevelProvider>
    <BrowsingSettingsAddonsProvider>
      <HiddenPreferencesProvider>
        <IntersectionObserverProvider>
          <ContainerProvider containerName="main" style={{ width: 1000 }}>
            {children}
          </ContainerProvider>
        </IntersectionObserverProvider>
      </HiddenPreferencesProvider>
    </BrowsingSettingsAddonsProvider>
  </BrowsingLevelProvider>
);

const mount = (ui: ReactElement) =>
  renderWithTrpcWire(ui, { viewer: { id: CREATOR, username: 'maker' }, flags: {} });

// The dialog host sits outside `Page` here, inside those providers in the app.
const Editor = () => (
  <Page>
    <VersionShowcaseEditor modelVersionId={VERSION} />
  </Page>
);

describe('an audio version’s showcase', () => {
  test('lists the picks, then popular songs the creator did not hide or take out', async () => {
    wire = installTrpcWire(baseResponses);
    mount(
      <Page>
        <ModelCarousel
          modelId={1}
          modelVersionId={VERSION}
          modelUserId={CREATOR}
          audio={{ modelName: 'Model', versionName: 'v1' }}
        />
      </Page>
    );
    const list = page.getByRole('region', { name: 'Made with v1' });
    await expect.element(list.getByRole('link', { name: 'Popular song' })).toBeInTheDocument();
    const titles = [...document.querySelectorAll('section li')].map(
      (row) =>
        row.textContent?.match(
          /(Picked|Popular|Hidden|Hidden user|Hidden post|Hidden tag|Taken out) song/
        )?.[0]
    );
    expect(titles).toEqual(['Picked song', 'Popular song']);

    await page.getByText('Images & videos').click();
    await expect.element(list).not.toBeInTheDocument();
    await expect
      .poll(() => document.querySelector(`a[href*="/images/${ownImage.id}"]`))
      .not.toBeNull();
  });
});

describe('Edit showcase', () => {
  const open = (data: object = {}) => {
    wire = installTrpcWire({
      ...baseResponses,
      'versionShowcase.getEditor': () => ({
        modelId: 1,
        modelUserId: CREATOR,
        modelUsername: 'maker',
        modelVersionId: VERSION,
        versionName: 'v1',
        makesAudio: false,
        isLatestPublished: true,
        listedOnComByOwnCover: false,
        covers: { com: null, red: null },
        ownerImages: [ownImage],
        rows: [],
        community: [],
        removedByAuthors: [],
        limit: 20,
        ...data,
      }),
      'versionShowcase.set': () => ({ modelVersionId: VERSION, site: 'com' }),
      'versionShowcase.setCover': () => null,
    });
    mount(<div />);
    dialogStore.trigger({ component: Editor });
  };
  const save = async () => {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    // The window closes once every write is in.
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    return wire?.calls
      .filter((call) => /^versionShowcase\.set/.test(call.path))
      .map(({ path, input }) => [path, input]);
  };

  test('one Save features an image before making it the cover', async () => {
    open();

    await page.getByRole('button', { name: 'Add image 22' }).click();
    await page.getByRole('button', { name: 'Make image 22 the cover' }).click();

    expect(await save()).toMatchObject([
      [
        'versionShowcase.set',
        {
          modelVersionId: VERSION,
          site: 'com',
          items: [
            { imageId: 22, position: 0, excluded: false },
            { imageId: 21, position: 1, excluded: false },
          ],
        },
      ],
      ['versionShowcase.setCover', { modelId: 1, site: 'com', imageId: 22 }],
    ]);
  });

  test('saves an inherited showcase on this site before making its first image the cover', async () => {
    open({
      rows: [
        { imageId: fanImage.id, site: 'red', source: 'Community', position: 0, excluded: false },
      ],
      community: [{ ...fanImage, site: 'red', authorUsername: 'fan' }],
    });
    await page.getByRole('button', { name: 'Make image 22 the cover' }).click();
    expect(await save()).toMatchObject([
      ['versionShowcase.set', { site: 'com', items: [{ imageId: 22 }, { imageId: 21 }] }],
      ['versionShowcase.setCover', { site: 'com', imageId: 22 }],
    ]);
  });

  test('keeps a filled-in song as a pick, saved after the lead image', async () => {
    open({ makesAudio: true });
    const keep = page.getByRole('button', { name: 'Keep Popular song' });
    await expect.element(keep).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: 'Keep Hidden song' }))
      .not.toBeInTheDocument();
    await keep.click();
    expect(await save()).toMatchObject([
      ['versionShowcase.set', { items: [{ imageId: 21 }, { imageId: popular.id }] }],
    ]);
  });
});
