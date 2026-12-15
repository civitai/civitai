import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CivitaiLinkProvider } from '~/components/CivitaiLink/CivitaiLinkProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { ModelsLanding } from '~/components/Model/Landing/ModelsLanding';
import { planModelsLandingSeed } from '~/components/Model/Landing/models-landing-seed';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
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

/** What the server's prefetch leaves in the cache, written under the plan's own inputs. */
function ServerSeed({ children }: { children: React.ReactNode }) {
  const utils = trpc.useUtils();
  useState(() => {
    // A signed-out viewer: `getServerBrowsingLevel` answers the public level, as the client does.
    const plan = planModelsLandingSeed({
      features: { modelsLanding: true, modelsLandingSeed: true },
      query: {},
      browsingLevel: () => publicBrowsingLevelsFlag,
    });
    if (!plan) throw new Error('the plan must seed a bare /models');
    utils.model.getLanding.setData(plan.landing, { hot: HOT } as never);
    utils.landingSpotlight.getCards.setData(plan.spotlight, FEATURED);
    return null;
  });
  return <>{children}</>;
}

function renderLanding(seeded: boolean) {
  const landing = <ModelsLanding feedLoaded seed={seeded ? { compact: false } : undefined} />;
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
                    <ServerSeed>{landing}</ServerSeed>
                  </HiddenPreferencesProvider>
                </CivitaiLinkProvider>
              </IntersectionObserverProvider>
            </ContainerProvider>
          </BrowserSettingsProvider>
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { flags: { modelsLanding: true } as Partial<FeatureAccess> }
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
