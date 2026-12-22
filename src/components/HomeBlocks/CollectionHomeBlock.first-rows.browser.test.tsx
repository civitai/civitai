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

let refetchBlock: (input?: { id: number }) => void = () => undefined;
function Refetcher() {
  const utils = trpc.useUtils();
  refetchBlock = (input) => void utils.homeBlock.getHomeBlock.invalidate(input);
  return null;
}

function renderBlock({
  answer,
  user,
  metadata = {},
  blocks,
}: {
  answer: (path: string, input: unknown) => unknown;
  user?: { id: number };
  metadata?: Record<string, unknown>;
  /** The blocks to render; one block (id 1, the page's block 0) by default. */
  blocks?: React.ReactNode;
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
                      {blocks ?? (
                        <CollectionHomeBlock
                          homeBlockId={1}
                          blockIndex={0}
                          priority
                          metadata={{ title: 'Featured', ...metadata } as never}
                        />
                      )}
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
const likedBadges = (root: ParentNode = document) =>
  root.querySelectorAll('button[aria-label="Like reaction"][class*="hasReacted"]').length;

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
    // Keyed on the block's pool: its first rows, then the whole block, whose answer never lands.
    // The shown cards keep the first answer meanwhile.
    expect(reactionAsks.map((ids) => ids.length)).toEqual([SHOWN + 7, WHOLE.length]);
  });

  test("keeps the viewer's reactions, and its lookup, when a block above claims some of its cards", async () => {
    // Block 1's first four shown images; the block above (the page's block 0) comes to hold them
    // after the first render, so block 1's dedupe moves them back and shows others in their place.
    const order = seededShuffle(WHOLE, homeBlockShuffleSeed(PAGE_SEED, dedupeOrder(1)));
    const claimed = order.slice(0, 4).map((item, i) => ({ ...item, id: 80001 + i }));
    const claimedIds = new Set(claimed.map((item) => item.data.id));
    const aboveAnswers = [
      { ...block([]), id: 2 },
      { ...block(claimed), id: 2 },
    ];
    let aboveCalls = 0;
    const belowAsks: number[][] = [];
    renderBlock({
      user: { id: VIEWER },
      answer: (path, input) => {
        if (path === 'homeBlock.getHomeBlock') {
          if ((input as { id: number }).id === 1) return block(WHOLE);
          return aboveAnswers[Math.min(aboveCalls++, aboveAnswers.length - 1)];
        }
        if (path === 'hiddenPreferences.getHidden') return {};
        if (path === 'reaction.getMyImageReactions') {
          const { imageIds } = input as { imageIds: number[] };
          const liked = Object.fromEntries(imageIds.map((id) => [id, ['Like']]));
          // The block above's own lookup always answers; block 1's only the first time.
          if (imageIds.every((id) => claimedIds.has(id))) return liked;
          belowAsks.push(imageIds);
          return belowAsks.length > 1 ? undefined : liked;
        }
        return undefined;
      },
      // Block 1 first in the page, so its cards are the ones in view.
      blocks: (
        <>
          <div data-testid="below">
            <CollectionHomeBlock
              homeBlockId={1}
              blockIndex={1}
              metadata={{ title: 'Below', collection: { id: 9, rows: 2 } } as never}
            />
          </div>
          <div data-testid="above">
            <CollectionHomeBlock
              homeBlockId={2}
              blockIndex={0}
              priority
              metadata={{ title: 'Above', collection: { id: 10, rows: 2 } } as never}
            />
          </div>
        </>
      ),
    });
    const below = () => document.querySelector('[data-testid="below"]')!;
    const belowNames = () =>
      [...below().querySelectorAll('img')].map((img) => img.alt).filter((alt) => alt);

    await expect.poll(() => likedBadges(below()), { timeout: 5000 }).toBeGreaterThan(0);
    expect(belowNames()).toContain(order[0].data.name);

    // Sample block 1 through the change, not only after it: every card in view (its image
    // mounted) must show the viewer's like at every sample.
    const unliked = () => belowNames().length - likedBadges(below());
    let worst = unliked();
    const sampler = setInterval(() => (worst = Math.max(worst, unliked())), 5);
    refetchBlock({ id: 2 });
    await expect.poll(() => aboveCalls, { timeout: 5000 }).toBe(2);
    // The claim landed: block 1 no longer shows the image the block above now holds.
    await expect
      .poll(() => belowNames().includes(order[0].data.name), { timeout: 5000 })
      .toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    clearInterval(sampler);

    expect(worst).toBe(0);
    expect(likedBadges(below())).toBeGreaterThan(0);
    expect(belowAsks).toHaveLength(1);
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
