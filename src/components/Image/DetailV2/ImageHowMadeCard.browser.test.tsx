import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// The phone-width case measures layout: both sheets must load or the tab list's classes are inert.
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { ImageGenerationData } from '~/components/Image/DetailV2/ImageGenerationData';
import { ImageHowMadeCard } from '~/components/Image/DetailV2/ImageHowMadeCard';
import { ImageProcess } from '~/components/Image/DetailV2/ImageProcess';
import { ImageRemixOfDetails } from '~/components/Image/DetailV2/ImageRemixOfDetails';
import { ImageSidebarEventsProvider } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { flushTrackEvents, __trackBufferTestHooks } from '~/components/TrackView/trackEventBuffer';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { EMPTY_HIDDEN_CACHE } from '~/shared/hidden-preferences/compact';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { encodeMetadata } from '~/utils/metadata';

const IMAGE_ID = 9;

const resource = (versionId: number) => ({
  imageId: IMAGE_ID,
  versionId,
  modelVersionId: versionId,
  modelId: versionId * 10,
  modelName: `Model ${versionId}`,
  modelType: 'LORA',
  versionName: 'v1',
  strength: 0.8,
});

const promptOnly = {
  meta: { prompt: 'a lighthouse at dusk', negativePrompt: 'blurry', steps: 30 },
  resources: [],
  tools: [],
  techniques: [],
  remixOfIds: [],
  external: null,
  onSite: false,
};
const everything = {
  ...promptOnly,
  resources: [1, 2, 3, 4, 5].map(resource),
  tools: [{ id: 1, name: 'ComfyUI', notes: null, priority: 1 }],
  techniques: [{ id: 2, name: 'Inpainting', notes: null }],
};
const empty = { ...promptOnly, meta: null };

let generationData: Record<string, unknown> = promptOnly;
const publicProcess = {
  tools: [{ id: 1, name: 'ComfyUI', notes: null, priority: 1 }],
  techniques: [],
  remixOfIds: [],
  external: null,
};
let calls: string[] = [];
const answer: ScriptedAnswer = (path) => {
  calls.push(path);
  if (path === 'image.getGenerationData') return generationData;
  if (path === 'image.getPublicProcessData') return publicProcess;
  if (path === 'hiddenPreferences.getHidden') return EMPTY_HIDDEN_CACHE;
  return undefined;
};

// The network is the boundary for events too: the real buffer posts to /api/track/batch.
const posted: unknown[] = [];
const realFetch = window.fetch;

function render(
  ui: React.ReactElement,
  {
    width = 450,
    flags = {},
    signedIn = true,
  }: { width?: number; flags?: Record<string, boolean>; signedIn?: boolean } = {}
) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={flags as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <ImageSidebarEventsProvider imageId={IMAGE_ID} howMade>
              <div style={{ width }}>{ui}</div>
            </ImageSidebarEventsProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    signedIn ? { user: { id: 1, isModerator: false } } : {}
  );
}

const tab = (name: RegExp | string) => page.getByRole('tab', { name });

beforeEach(() => {
  generationData = promptOnly;
  calls = [];
  posted.length = 0;
  __trackBufferTestHooks.reset();
  sessionStorage.setItem('image-sidebar-state-sent', '1');
  sessionStorage.removeItem('showAllImageResources');
  for (const key of [
    'image-detail-tab:how-made',
    'image-detail-section:how-made',
    'image-detail-section:generation-data',
  ])
    localStorage.removeItem(key);
  window.fetch = (async (_url: string, init?: { body?: string }) => {
    if (init?.body) posted.push(...JSON.parse(init.body));
    return new Response(null);
  }) as typeof fetch;
  return () => {
    window.fetch = realFetch;
  };
});

describe('How it was made', () => {
  test('an image with only a prompt shows one tab', async () => {
    render(<ImageHowMadeCard imageId={IMAGE_ID} />);
    await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
    expect(
      page
        .getByRole('tab')
        .elements()
        .map((t) => t.textContent)
    ).toEqual(['Generation data']);
  });

  // A Resources tab of its own put the models an image was made with a click away, where the old
  // Generation data card showed them above the prompt.
  test('resources show above the prompt on the first tab, with no click; other tabs mount on a click', async () => {
    generationData = everything;
    render(<ImageHowMadeCard imageId={IMAGE_ID} />);
    await expect.element(page.getByText('Model 1')).toBeVisible();
    await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
    expect(page.getByText(/^Model \d$/).elements()).toHaveLength(3);
    await expect.element(page.getByText('Show 2 more')).toBeVisible();
    expect(
      page
        .getByRole('tab')
        .elements()
        .map((t) => t.textContent)
    ).toEqual(['Generation data', 'Process']);
    expect(document.body.textContent).not.toContain('ComfyUI');

    await tab('Process').click();
    await expect.element(page.getByText('ComfyUI')).toBeVisible();
    expect(document.body.textContent).not.toContain('a lighthouse at dusk');
    expect(localStorage.getItem('image-detail-tab:how-made')).toBe('"process"');
  });

  test('a remembered tab that is empty on this image falls back to Generation data', async () => {
    localStorage.setItem('image-detail-tab:how-made', '"process"');
    render(<ImageHowMadeCard imageId={IMAGE_ID} />);
    await expect.element(page.getByText('a lighthouse at dusk')).toBeVisible();
    await expect.element(tab('Generation data')).toHaveAttribute('aria-selected', 'true');
  });

  test('renders nothing when every tab is empty', async () => {
    generationData = empty;
    render(
      <>
        <span>sidebar</span>
        <ImageHowMadeCard imageId={IMAGE_ID} />
      </>
    );
    await expect.poll(() => calls.includes('image.getGenerationData')).toBe(true);
    await expect.element(page.getByText('sidebar')).toBeVisible();
    expect(document.body.textContent).not.toContain('How it was made');
  });

  test('Copy all copies what Generation data copies, and reports it', async () => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void (copied = text) },
    });
    render(<ImageHowMadeCard imageId={IMAGE_ID} />);
    await page.getByRole('button', { name: 'COPY ALL' }).click();

    await expect.poll(() => copied).toBe(encodeMetadata(promptOnly.meta as never));
    flushTrackEvents();
    await expect
      .poll(() => posted)
      .toContainEqual({
        kind: 'imageSidebar',
        data: { imageId: IMAGE_ID, card: 'howMade', action: 'copyAll' },
      });
  });

  test('starts folded when the reader had folded Generation data', async () => {
    localStorage.setItem('image-detail-section:generation-data', 'false');
    render(<ImageHowMadeCard imageId={IMAGE_ID} />);
    await expect
      .element(page.getByRole('button', { name: 'Expand How it was made' }))
      .toBeVisible();
  });

  test('the whole old sidebar set and the new card send one generation-data request', async () => {
    generationData = everything;
    render(
      <>
        <ImageHowMadeCard imageId={IMAGE_ID} />
        <ImageProcess imageId={IMAGE_ID} />
      </>
    );
    await expect.element(page.getByText('Model 1')).toBeVisible();
    expect(calls.filter((path) => path === 'image.getGenerationData')).toHaveLength(1);
  });
});

describe('How it was made, narrow and signed out', () => {
  test('at phone width the tabs stay on one row and scroll sideways', async () => {
    generationData = { ...everything, remixOfIds: [] };
    render(<ImageHowMadeCard imageId={IMAGE_ID} />, { width: 300 });
    await expect.element(tab('Process')).toBeVisible();

    const list = page.getByRole('tablist').element() as HTMLElement;
    const tops = page
      .getByRole('tab')
      .elements()
      .map((t) => Math.round(t.getBoundingClientRect().top));
    expect(new Set(tops).size).toBe(1);
    expect(getComputedStyle(list).overflowX).toBe('auto');
  });

  test('signed out while generation data needs sign-in: a sign-in prompt, and Process from the public read', async () => {
    generationData = everything;
    render(<ImageHowMadeCard imageId={IMAGE_ID} />, {
      flags: { generationDataRequiresLogin: true },
      signedIn: false,
    });
    await expect.element(page.getByText('Sign in to see generation data')).toBeVisible();
    expect(calls).not.toContain('image.getGenerationData');
    expect(
      page
        .getByRole('tab')
        .elements()
        .map((t) => t.textContent)
    ).toEqual(['Generation data', 'Process']);

    await tab('Process').click();
    await expect.element(page.getByText('ComfyUI')).toBeVisible();
  });
});

describe('with the flag off', () => {
  test('the Process card still renders', async () => {
    generationData = everything;
    render(<ImageProcess imageId={IMAGE_ID} />);
    await expect.element(page.getByText('ComfyUI')).toBeVisible();
  });

  test('the Process and Remixed-from cards hide when empty', async () => {
    render(
      <>
        <span>sidebar</span>
        <ImageProcess imageId={IMAGE_ID} />
        <ImageRemixOfDetails imageId={IMAGE_ID} />
      </>
    );
    await expect.poll(() => calls.includes('image.getGenerationData')).toBe(true);
    await expect.element(page.getByText('sidebar')).toBeVisible();
    expect(document.body.textContent).not.toContain('Process');
    expect(document.body.textContent).not.toContain('Remixed from');
  });

  test('Generation data still shows three resources and Show more', async () => {
    generationData = everything;
    await render(<ImageGenerationData imageId={IMAGE_ID} collapsible />);
    await expect.element(page.getByText('Show 2 more')).toBeVisible();
    expect(page.getByText(/^Model \d$/).elements()).toHaveLength(3);
  });
});
