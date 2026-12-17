import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { CollectionHomeBlock } from '~/components/HomeBlocks/CollectionHomeBlock';
import { dedupeOrder } from '~/components/HomeBlocks/homeBlockDedupe';
import {
  HomeBlockShuffleSeedProvider,
  homeBlockShuffleSeed,
  seededShuffle,
} from '~/components/HomeBlocks/homeBlockShuffle';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { trpc } from '~/utils/trpc';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

// The home page's server render carries only a collection block's first rows; the browser then
// fetches the whole block (home-page-ssr). Across that switch the cards on screen stay the same,
// and so must what the block knows about them. Real components throughout; only the network is
// scripted.

const VIEWER = 4242;
const PAGE_SEED = 31337;
const SHOWN = 14; // two rows of seven

const image = (i: number) => ({
  id: 5001 + i * 7,
  url: LOADABLE_IMAGE_DATA_URI,
  type: 'image',
  name: `image-${i}.jpeg`,
  metadata: null,
  nsfwLevel: 1,
  width: 450,
  height: 600,
  hash: null,
  // Distinct creators, none of them the viewer, so no cap or self-filter takes a card out.
  user: { id: 9001 + i, username: `creator${i}`, image: null, deletedAt: null, cosmetics: [] },
  userId: 9001 + i,
  stats: { likeCountAllTime: 3 },
  reactions: [],
});

const WHOLE = Array.from({ length: 60 }, (_, i) => ({
  id: 70001 + i * 3,
  type: 'image' as string,
  data: image(i),
}));

/** The block's items the server render would carry: the first `n` in the page's order, as fetched. */
function firstRows(items: typeof WHOLE, n: number) {
  const seed = homeBlockShuffleSeed(PAGE_SEED, dedupeOrder(0));
  const first = new Set(seededShuffle(items, seed).slice(0, n));
  return items.filter((item) => first.has(item));
}

const block = (items: typeof WHOLE) => ({
  id: 1,
  collection: { id: 9, name: 'Featured', mode: null, items },
});

let refetchBlock: () => void = () => undefined;
function Refetcher() {
  const utils = trpc.useUtils();
  refetchBlock = () => void utils.homeBlock.getHomeBlock.invalidate();
  return null;
}

function renderBlock({
  answer,
  user,
  metadata,
}: {
  answer: (path: string, input: unknown) => unknown;
  user?: { id: number };
  metadata: Record<string, unknown>;
}) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <AppProvider
        seed={1}
        canIndex={false}
        domain="blue"
        host="civitai.com"
        serverDomains={
          {
            blue: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
            green: { primary: 'civitai.green', aliases: [] },
          } as never
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed={!!user}
        settings={undefined as never}
        liveNow={false}
      >
        <SignalProvider>
          <BrowserSettingsProvider>
            <HiddenPreferencesProvider>
              <ContainerProvider containerName="main" style={{ width: 1400 }}>
                <IntersectionObserverProvider>
                  <MasonryProvider columnWidth={300} maxColumnCount={4}>
                    <HomeBlockShuffleSeedProvider seed={PAGE_SEED}>
                      <Refetcher />
                      <CollectionHomeBlock
                        homeBlockId={1}
                        blockIndex={0}
                        priority
                        metadata={{ title: 'Featured', ...metadata } as never}
                      />
                    </HomeBlockShuffleSeedProvider>
                  </MasonryProvider>
                </IntersectionObserverProvider>
              </ContainerProvider>
            </HiddenPreferencesProvider>
          </BrowserSettingsProvider>
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { user }
  );
}

const shownCardNames = () =>
  [...document.querySelectorAll('img')]
    .map((img) => img.alt)
    .filter((alt) => /^image-\d+\.jpeg$/.test(alt))
    .sort();
const likedBadges = () =>
  document.querySelectorAll('button[aria-label="Like reaction"][class*="hasReacted"]').length;

beforeEach(() => {
  refetchBlock = () => undefined;
});
afterEach(() => cleanup());

describe('a collection block from its first rows to the whole block', () => {
  test("keeps the viewer's reactions on the shown cards when the whole block arrives", async () => {
    const blockAnswers = [block(firstRows(WHOLE, SHOWN + 7)), block(WHOLE)];
    let blockCalls = 0;
    const reactionAsks: number[][] = [];
    renderBlock({
      user: { id: VIEWER },
      metadata: { collection: { id: 9, rows: 2 } },
      answer: (path, input) => {
        if (path === 'homeBlock.getHomeBlock')
          return blockAnswers[Math.min(blockCalls++, blockAnswers.length - 1)];
        if (path === 'hiddenPreferences.getHidden') return {};
        if (path === 'reaction.getMyImageReactions') {
          const { imageIds } = input as { imageIds: number[] };
          reactionAsks.push(imageIds);
          // The viewer liked every image. Only the first lookup answers: a later one is still in
          // flight, which is the window a shown card must not lose its reaction in.
          if (reactionAsks.length > 1) return undefined;
          return Object.fromEntries(imageIds.map((id) => [id, ['Like']]));
        }
        return undefined;
      },
    });

    // Only the cards in view mount their image and reactions; each of those shows the like.
    await expect
      .poll(() => likedBadges() > 0 && likedBadges() === shownCardNames().length, {
        timeout: 5000,
      })
      .toBe(true);
    const before = shownCardNames();
    const liked = likedBadges();

    refetchBlock();
    await expect.poll(() => blockCalls, { timeout: 5000 }).toBe(2);
    // Settle: the whole block renders, and any lookup it starts has been asked.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(shownCardNames()).toEqual(before);
    expect(likedBadges()).toBe(liked);
    expect(reactionAsks).toHaveLength(1);
    // Asked about the cards the block shows, not its pool.
    expect(reactionAsks[0]).toHaveLength(SHOWN);
  });

  test('shows the icon of the type its cards are, not of the first item fetched', async () => {
    // The first item fetched is typed as an article; under the page's seed it is not shown first.
    const items = WHOLE.map((item, i) => (i === 0 ? { ...item, type: 'article' } : item));
    const seed = homeBlockShuffleSeed(PAGE_SEED, dedupeOrder(0));
    expect(seededShuffle(items, seed)[0].type).toBe('image');

    renderBlock({
      metadata: { description: 'Picked by the team.', withIcon: true, collection: { id: 9 } },
      answer: (path) => {
        if (path === 'homeBlock.getHomeBlock') return block(items);
        if (path === 'hiddenPreferences.getHidden') return {};
        return undefined;
      },
    });

    await expect.poll(() => shownCardNames().length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(document.querySelector('.tabler-icon-photo')).not.toBeNull();
    expect(document.querySelector('.tabler-icon-file-text')).toBeNull();
  });
});
