import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { CollectionHomeBlock } from '~/components/HomeBlocks/CollectionHomeBlock';
import { HOME_BLOCK_PRIORITY_ITEMS } from '~/components/HomeBlocks/homeBlockPriority';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

// The home page's first block of cards gives `priority` to its first HOME_BLOCK_PRIORITY_ITEMS
// cards, down to each card's <img>; any other block gives none. Real components throughout; only
// the network is scripted.

const ITEMS = HOME_BLOCK_PRIORITY_ITEMS + 6;

const images = Array.from({ length: ITEMS }, (_, i) => ({
  id: 101 + i,
  url: LOADABLE_IMAGE_DATA_URI,
  type: 'image',
  name: `image-${i}.jpeg`,
  metadata: null,
  nsfwLevel: 1,
  width: 450,
  height: 600,
  hash: null,
  // Distinct creators, so a per-creator cap keeps every item.
  user: { id: 1 + i, username: `creator${i}`, image: null, deletedAt: null, cosmetics: [] },
  userId: 1 + i,
  stats: null,
  reactions: [],
}));

const answer = (path: string) => {
  if (path === 'homeBlock.getHomeBlock')
    return {
      id: 1,
      collection: {
        id: 9,
        name: 'Featured',
        mode: null,
        items: images.map((data) => ({ type: 'image', data })),
      },
    };
  if (path === 'hiddenPreferences.getHidden') return {};
  return undefined;
};

/** Each card <img>'s fetchpriority at insertion, keyed by its image's index in the block. */
const mounted = new Map<number, Set<string | null>>();
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')]) {
          const index =
            img instanceof HTMLImageElement ? /^image-(\d+)\.jpeg$/.exec(img.alt) : null;
          if (!index) continue;
          const seen = mounted.get(Number(index[1])) ?? new Set();
          seen.add(img.getAttribute('fetchpriority'));
          mounted.set(Number(index[1]), seen);
        }
});
imgObserver.observe(document.body, { childList: true, subtree: true });

function renderBlock(priority?: boolean) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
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
        isAuthed={false}
        // Logged out: no settings to seed, and nobody live.
        settings={undefined as never}
        liveNow={false}
      >
        <SignalProvider>
          <BrowserSettingsProvider>
            <HiddenPreferencesProvider>
              <ContainerProvider containerName="main" style={{ width: 1400 }}>
                <IntersectionObserverProvider>
                  <MasonryProvider columnWidth={300} maxColumnCount={4}>
                    <CollectionHomeBlock
                      homeBlockId={1}
                      blockIndex={0}
                      priority={priority}
                      metadata={{ title: 'Featured', collection: { id: 9, rows: 2 } } as never}
                    />
                  </MasonryProvider>
                </IntersectionObserverProvider>
              </ContainerProvider>
            </HiddenPreferencesProvider>
          </BrowserSettingsProvider>
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>
  );
}

/** Which cards' images mounted at high priority, and which mounted without it. */
function byPriority() {
  const high: number[] = [];
  const none: number[] = [];
  for (const [index, seen] of [...mounted].sort(([a], [b]) => a - b)) {
    if (seen.has('high')) high.push(index);
    if (seen.has(null)) none.push(index);
  }
  return { high, none };
}

beforeEach(() => mounted.clear());
afterEach(() => cleanup());

describe('home block priority', () => {
  test("the page's first block of cards gives priority to its first cards' images only", async () => {
    renderBlock(true);
    // The cards render in a shuffled order; wait until every first card has mounted.
    await expect
      .poll(() => byPriority().high.length, { timeout: 5000 })
      .toBe(HOME_BLOCK_PRIORITY_ITEMS);
    // Settle: no later card may add a priority image of its own.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const { high, none } = byPriority();
    expect(high).toHaveLength(HOME_BLOCK_PRIORITY_ITEMS);
    expect(high.filter((index) => none.includes(index))).toEqual([]);
  });

  test('any other block gives none', async () => {
    renderBlock();
    await expect.poll(() => byPriority().none.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(byPriority().high).toEqual([]);
  });
});
