import { MantineProvider } from '@mantine/core';
import { useEffect, useState } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { CivitaiLinkProvider } from '~/components/CivitaiLink/CivitaiLinkProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { ModelsLanding } from '~/components/Model/Landing/ModelsLanding';
import {
  landingSeedInputs,
  seedLandingBrowsingLevel,
} from '~/components/Model/Landing/models-landing-seed';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { IsClientProvider } from '~/providers/IsClientProvider';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { trpc } from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * A server-seeded /models (`modelsLandingSeed`): Featured and Hot render from the cache the server
 * filled, with no request and no visibility observer, and the two likely-largest images (the hero's
 * first cover, Hot's first card) carry `fetchpriority="high"`. Real landing, cards and `~/utils/trpc`
 * cache; only the network is scripted, and the IntersectionObserver never reports.
 */

const user = { id: 2, username: 'someone', image: null, deletedAt: null, cosmetics: [] };

const hotModel = (id: number) => ({
  id,
  name: `Model ${id}`,
  type: 'LORA',
  nsfw: false,
  nsfwLevel: 1,
  poi: false,
  minor: false,
  availability: 'Public',
  mode: null,
  earlyAccessDeadline: null,
  hasActivePaidAccess: false,
  canGenerate: false,
  rank: null,
  hashes: [],
  tags: [],
  cosmetic: null,
  user,
  version: { id: id * 10, baseModel: 'SDXL 1.0', trainingStatus: null },
  images: [
    {
      id: id * 100,
      url: LOADABLE_IMAGE_DATA_URI,
      type: 'image',
      name: `hot-${id}.jpeg`,
      metadata: null,
      nsfwLevel: 1,
      userId: user.id,
      width: 450,
      height: 600,
      hash: null,
      tags: [],
    },
  ],
});
const HOT = [hotModel(1), hotModel(2), hotModel(3)];

const FEATURED: SpotlightCardItem[] = [1, 2].map((id) => ({
  id,
  title: `Spotlight ${id}`,
  color: 'indigo',
  songId: null,
  hook: `Hook ${id}`,
  href: `/models/${id}`,
  buttons: [],
  badges: [],
  cover: {
    id: 300 + id,
    url: LOADABLE_IMAGE_DATA_URI,
    type: 'image',
    width: 512,
    height: 512,
    hash: null,
    metadata: null,
  },
}));

const reads = new Set<string>();
const answer = (path: string): unknown => {
  reads.add(path);
  // The two seeded reads never answer: a key the seed missed leaves its section empty.
  if (path === 'hiddenPreferences.getHidden') return {};
  return undefined;
};

/** What the server's prefetch leaves in the cache, under the inputs the seed builds. */
function ServerSeed({ children }: { children: React.ReactNode }) {
  const utils = trpc.useUtils();
  useState(() => {
    // The viewer this harness renders: signed out, on a domain with mature content, no
    // `canViewNsfw` flag (so the domain caps the level), as `_app` would hand them to the seed.
    const { landing, spotlight } = landingSeedInputs(
      seedLandingBrowsingLevel({
        user: null,
        settingsShowNsfw: undefined,
        allowMatureContent: true,
        isRestricted: false,
        verifiedBot: false,
        canViewNsfw: false,
      })
    );
    utils.model.getLanding.setData(landing, { hot: HOT } as never);
    utils.landingSpotlight.getCards.setData(spotlight, FEATURED);
    utils.hiddenPreferences.getHidden.setData(undefined, {} as never);
    return null;
  });
  return <>{children}</>;
}

const FLAGS = { modelsLanding: true } as Partial<FeatureAccess>;

/** The app's providers the landing reads, around it; `seed` as the page passes it. */
function landingTree(seed: { compact: boolean } | undefined) {
  return (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      {/* Outermost, as `trpcState` is: the cache is full before anything below renders. */}
      <ServerSeed>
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
          // Signed out: no settings snapshot, as `_app` passes for a signed-out render.
          settings={undefined as never}
          liveNow={false}
        >
          <SignalProvider>
            <BrowserSettingsProvider>
              <ContainerProvider containerName="main" style={{ width: 1400 }}>
                <IntersectionObserverProvider>
                  <CivitaiLinkProvider>
                    <HiddenPreferencesProvider>
                      <ModelsLanding feedLoaded seed={seed} />
                    </HiddenPreferencesProvider>
                  </CivitaiLinkProvider>
                </IntersectionObserverProvider>
              </ContainerProvider>
            </BrowserSettingsProvider>
          </SignalProvider>
        </AppProvider>
      </ServerSeed>
    </ScriptedTrpcNetwork>
  );
}

function renderLanding(seeded: boolean) {
  return renderWithProviders(landingTree(seeded ? { compact: false } : undefined), {
    flags: FLAGS,
  });
}

/** `renderWithProviders`' own wrapper, for a tree rendered to a string and then hydrated. */
function standalone(ui: React.ReactElement) {
  return (
    <MantineProvider>
      <FixedFeatureFlagsProvider flags={FLAGS}>
        <SignedOutSessionProvider>
          <IsClientProvider>{ui}</IsClientProvider>
        </SignedOutSessionProvider>
      </FixedFeatureFlagsProvider>
    </MantineProvider>
  );
}

/** An observer that never reports: only what renders without one can show an image. */
class SilentIntersectionObserver {
  readonly root = null;
  readonly rootMargin = '';
  readonly thresholds = [];
  observe = () => undefined;
  unobserve = () => undefined;
  disconnect = () => undefined;
  takeRecords() {
    return [];
  }
}

const hotImages = () =>
  Array.from(document.querySelectorAll<HTMLImageElement>('img')).filter((img) =>
    img.alt.startsWith('hot-')
  );
const highPriority = () =>
  Array.from(document.querySelectorAll('img[fetchpriority="high"]')).map(
    (img) => (img as HTMLImageElement).alt
  );
const heading = (name: string) =>
  Array.from(document.querySelectorAll('h2')).some((h) => h.textContent === name);

beforeEach(() => {
  reads.clear();
  vi.stubGlobal('IntersectionObserver', SilentIntersectionObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ModelsLanding seeded by the server', () => {
  test('renders Featured and Hot from the seeded cache, without asking the network', async () => {
    renderLanding(true);
    await expect.poll(() => heading('Hot')).toBe(true);
    await expect.poll(() => hotImages().length).toBeGreaterThan(0);
    expect(document.querySelector('section[aria-label="Featured"]')).not.toBeNull();
    expect(reads.has('model.getLanding')).toBe(false);
    expect(reads.has('landingSpotlight.getCards')).toBe(false);
  });

  test("the hero's first cover and Hot's first card load at high priority, and nothing else does", async () => {
    renderLanding(true);
    await expect.poll(() => hotImages().length).toBeGreaterThan(0);
    // Hot's first card renders its <img> though the observer never reported; the rest wait for it.
    expect(hotImages().map((img) => img.alt)).toEqual(['hot-1.jpeg']);
    expect(highPriority().sort()).toEqual(['Spotlight 1', 'hot-1.jpeg']);
  });

  test('control: unseeded, no card renders an image before the observer reports, and none is high priority', async () => {
    renderLanding(false);
    await expect.poll(() => heading('Hot')).toBe(true);
    // The hero's cover renders without an observer either way; let it mount before reading.
    await expect
      .poll(() => document.querySelector('section[aria-label="Featured"] img'))
      .not.toBeNull();
    expect(hotImages()).toEqual([]);
    expect(highPriority()).toEqual([]);
  });
});

/**
 * Server HTML then hydration, as the page does it: the same tree, seeded the same way, rendered with
 * `renderToString` and hydrated with `hydrateRoot`. React reports a mismatch to `onRecoverableError`;
 * the instrument check proves that signal fires here.
 *
 * Blind spot: this "server" render runs in a browser, so anything that reads `window` while
 * rendering sees the same value on both sides. It checks the data the server seeds (cache keys,
 * hidden preferences, settings) and the props it passes, not `window`-dependent reads.
 */
function Committed({ onCommit, children }: { onCommit: () => void; children: React.ReactNode }) {
  useEffect(onCommit, [onCommit]);
  return <>{children}</>;
}

describe('ModelsLanding seeded: server HTML hydrates as rendered', () => {
  const containers: HTMLElement[] = [];
  afterEach(() => {
    for (const container of containers.splice(0)) container.remove();
  });

  async function hydrate(html: string, ui: React.ReactElement) {
    const recoverable: string[] = [];
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    containers.push(container);
    let committed = false;
    // A boundary that adds no markup, so the server HTML still matches; its effect runs once the
    // whole tree below it has hydrated (or been re-rendered after a mismatch), and React reports a
    // mismatch before that commit. Waiting on it, an empty list cannot mean "not hydrated yet".
    hydrateRoot(container, <Committed onCommit={() => (committed = true)}>{ui}</Committed>, {
      onRecoverableError: (error) =>
        recoverable.push(error instanceof Error ? error.message : String(error)),
    });
    await expect.poll(() => committed).toBe(true);
    return recoverable;
  }

  test('instrument check: a server/client divergence is reported', async () => {
    let onServer = true;
    const Diverges = () => (onServer ? <p>server</p> : <span>client</span>);
    const html = renderToString(<Diverges />);
    onServer = false;
    expect((await hydrate(html, <Diverges />)).length).toBeGreaterThan(0);
  });

  test.each([
    ['a desktop', false],
    ['a phone', true],
  ])(
    'with %s guess, the HTML holds both priority images and hydrates cleanly',
    async (_, compact) => {
      const html = renderToString(standalone(landingTree({ compact })));
      expect(html.match(/fetchpriority="high"/g)?.length).toBe(2);
      expect(html).toContain('alt="hot-1.jpeg"');
      expect(await hydrate(html, standalone(landingTree({ compact })))).toEqual([]);
      expect(reads.has('model.getLanding')).toBe(false);
      expect(reads.has('landingSpotlight.getCards')).toBe(false);
    }
  );
});
