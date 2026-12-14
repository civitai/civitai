import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ModelsLanding } from '~/components/Model/Landing/ModelsLanding';
import { TrackRecentModel } from '~/components/Model/Landing/TrackRecentModel';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ModelsLandingSection } from '~/shared/constants/models-landing.constants';
import { useRecentModelsStore } from '~/store/recent-models.store';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * Sections hidden from the /models gear (docs/features/models-landing.md, Customizing): not shown,
 * not fetched, and nothing at all before the viewer's settings arrive. Real landing, settings hook
 * and `~/utils/trpc` cache; only the network is scripted.
 */

const FEATURED: SpotlightCardItem = {
  id: 1,
  title: 'Spotlight 1',
  color: 'indigo',
  songId: null,
  hook: 'Hook 1',
  href: '/models/101',
  buttons: [],
  badges: [],
  cover: {
    id: 301,
    url: LOADABLE_IMAGE_DATA_URI,
    type: 'image',
    width: 512,
    height: 512,
    hash: null,
    metadata: null,
  },
};

const io = {
  hidden: [] as ModelsLandingSection[],
  /** Leave the settings unanswered, as before they load. */
  settingsPending: false,
  /** Leave `getLanding` unanswered, so a shown Hot shelf stays on its skeleton. */
  landingPending: false,
  reads: new Set<string>(),
};

const answer = (path: string): unknown => {
  io.reads.add(path);
  switch (path) {
    case 'user.getSettings':
      return io.settingsPending ? undefined : { modelsLanding: { hidden: io.hidden } };
    case 'model.getLanding':
      return io.landingPending ? undefined : { hot: [] };
    case 'landingSpotlight.getCards':
      return [FEATURED];
    case 'model.getForYouShelf':
    case 'model.getRecentShelf':
      return [];
    default:
      return undefined;
  }
};

beforeEach(() => {
  io.hidden = [];
  io.settingsPending = false;
  io.landingPending = false;
  io.reads = new Set();
  useRecentModelsStore.setState({ ids: [1, 2] });
});

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
/** A few frames for every request the last render made to reach the scripted network. */
const settle = async () => {
  for (let i = 0; i < 4; i++) await frame();
};
const reads = (path: string) => io.reads.has(path);

function render(ui: React.ReactNode, flags: Partial<FeatureAccess> = {}) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={flags as FeatureAccess}>
        <BrowserSettingsProvider>{ui}</BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1, username: 'me' } }
  );
}

async function landWith(hidden: ModelsLandingSection[]) {
  io.hidden = hidden;
  render(
    // Its queries go unanswered, so the model shelves stay empty; Featured and the Hot skeleton
    // do not go through it.
    <HiddenPreferencesProvider>
      <ModelsLanding feedLoaded />
    </HiddenPreferencesProvider>
  );
  await expect.poll(() => reads('user.getSettings')).toBe(true);
}

const featured = () => page.getByRole('region', { name: 'Featured' });
const hotHeading = () => page.getByRole('heading', { name: 'Hot' });

describe('ModelsLanding hidden sections', () => {
  test('control: with nothing hidden every section is fetched and Featured shows', async () => {
    await landWith([]);
    await expect.element(featured()).toBeVisible();
    await expect.poll(() => reads('model.getForYouShelf')).toBe(true);
    await expect.poll(() => reads('model.getRecentShelf')).toBe(true);
  });

  test('hiding For you and Recently viewed skips their requests', async () => {
    await landWith(['forYou', 'recent']);
    await expect.element(featured()).toBeVisible();
    await settle();
    expect(reads('model.getForYouShelf')).toBe(false);
    expect(reads('model.getRecentShelf')).toBe(false);
  });

  test('hidden Featured is neither shown nor fetched; Hot still needs the landing call', async () => {
    await landWith(['featured']);
    await expect.poll(() => reads('model.getLanding')).toBe(true);
    await settle();
    await expect.element(featured()).not.toBeInTheDocument();
    expect(reads('landingSpotlight.getCards')).toBe(false);
  });

  test('hidden Hot is neither shown, not even as its loading skeleton, nor fetched', async () => {
    io.landingPending = true;
    await landWith(['hot']);
    await expect.poll(() => reads('landingSpotlight.getCards')).toBe(true);
    await settle();
    await expect.element(hotHeading()).not.toBeInTheDocument();
    expect(reads('model.getLanding')).toBe(false);
  });

  test('control: a shown Hot keeps its loading skeleton', async () => {
    io.landingPending = true;
    await landWith([]);
    await expect.element(hotHeading()).toBeVisible();
  });

  test('hiding Featured and Hot skips the landing call', async () => {
    await landWith(['featured', 'hot']);
    await expect.poll(() => reads('model.getForYouShelf')).toBe(true);
    await settle();
    expect(reads('model.getLanding')).toBe(false);
  });

  test('nothing is shown or fetched before the settings arrive', async () => {
    io.settingsPending = true;
    await landWith([]);
    await settle();
    expect(reads('model.getLanding')).toBe(false);
    expect(reads('landingSpotlight.getCards')).toBe(false);
    expect(reads('model.getForYouShelf')).toBe(false);
    expect(reads('model.getRecentShelf')).toBe(false);
    await expect.element(hotHeading()).not.toBeInTheDocument();
  });
});

describe('TrackRecentModel', () => {
  const track = () => render(<TrackRecentModel modelId={5} />, { modelsLanding: true });

  test('control: records a model page view', async () => {
    track();
    await expect.poll(() => useRecentModelsStore.getState().ids[0]).toBe(5);
  });

  test('records nothing while Recently viewed is hidden', async () => {
    io.hidden = ['recent'];
    track();
    await expect.poll(() => reads('user.getSettings')).toBe(true);
    await settle();
    expect(useRecentModelsStore.getState().ids).toEqual([1, 2]);
  });

  test('records nothing before the settings arrive', async () => {
    io.settingsPending = true;
    track();
    await settle();
    expect(useRecentModelsStore.getState().ids).toEqual([1, 2]);
  });
});
