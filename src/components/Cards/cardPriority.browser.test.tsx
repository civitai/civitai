import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';

// A home block's first cards may be any of these; each must carry `priority` down to its <img>.
// Real components throughout; only the network is scripted (and answers nothing).

import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { PostCard } from '~/components/Cards/PostCard';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';

const user = { id: 2, username: 'someone', image: null, deletedAt: null, cosmetics: [] };
const image = {
  id: 10,
  url: LOADABLE_IMAGE_DATA_URI,
  type: 'image',
  name: 'cover.jpeg',
  metadata: null,
  nsfwLevel: 1,
  width: 450,
  height: 600,
  hash: null,
  user,
  stats: null,
  reactions: [],
};
const cards = {
  article: (priority?: boolean) => (
    <ArticleCard
      data={
        {
          id: 1,
          title: 'An article',
          coverImage: image,
          publishedAt: new Date('2026-01-01T00:00:00Z'),
          user,
          tags: [],
          status: 'Published',
          nsfwLevel: 1,
          isOfficial: false,
          stats: null,
        } as never
      }
      priority={priority}
    />
  ),
  post: (priority?: boolean) => (
    <PostCard
      data={
        {
          id: 3,
          title: 'A post',
          images: [image],
          imageCount: 1,
          user,
          stats: null,
          publishedAt: new Date('2026-01-01T00:00:00Z'),
        } as never
      }
      priority={priority}
    />
  ),
  image: (priority?: boolean) => <ImageCard data={image as never} priority={priority} />,
};

/** Each <img> as it was when inserted, so a later load error or re-render cannot hide it. */
const mounted: (string | null)[] = [];
const imgObserver = new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const img of [node, ...node.querySelectorAll('img')])
          if (img instanceof HTMLImageElement && img.alt === image.name)
            mounted.push(img.getAttribute('fetchpriority'));
});
imgObserver.observe(document.body, { childList: true, subtree: true });

function renderCard(ui: React.ReactElement) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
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
            <ContainerProvider containerName="main" style={{ width: 300 }}>
              <IntersectionObserverProvider>{ui}</IntersectionObserverProvider>
            </ContainerProvider>
          </BrowserSettingsProvider>
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>
  );
}

beforeEach(() => {
  mounted.length = 0;
});
afterEach(() => cleanup());

describe.each(Object.keys(cards) as (keyof typeof cards)[])('%s card', (kind) => {
  test('a priority card mounts its <img> at high fetch priority', async () => {
    renderCard(cards[kind](true));
    await expect.poll(() => mounted.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(new Set(mounted)).toEqual(new Set(['high']));
  });

  test('any other card does not', async () => {
    renderCard(cards[kind]());
    await expect.poll(() => mounted.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(new Set(mounted)).toEqual(new Set([null]));
  });
});
