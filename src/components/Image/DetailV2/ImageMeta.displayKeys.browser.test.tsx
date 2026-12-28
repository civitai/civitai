import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { renderWithProviders, viewerWrapper } from '../../../../test/component-setup';
import { GenerationMeta } from '~/components/Image/DetailV2/ImageMeta';

/**
 * An on-site generation's "Other metadata" lists only the keys that are generator inputs. When the
 * `image.getGenerationData` response carries no `displayKeys`, the client computes them (lazily
 * loading the generation graph) instead of listing every meta key.
 */

/** An on-site SDXL txt2img meta: `width`/`height` are stored but are not generator inputs. */
const meta = {
  prompt: 'a lighthouse at dusk',
  negativePrompt: 'blurry',
  cfgScale: 7,
  steps: 30,
  sampler: 'Euler a',
  seed: 123,
  width: 832,
  height: 1216,
  baseModel: 'SDXL',
  workflow: 'txt2img',
  quantity: 1,
  civitaiResources: [{ type: 'checkpoint', modelVersionId: 128078 }],
};

const resources = [
  {
    imageId: 1,
    modelVersionId: 128078,
    strength: undefined,
    modelId: 101055,
    modelName: 'SD XL',
    modelType: 'Checkpoint' as const,
    versionId: 128078,
    versionName: 'v1.0 VAE fix',
    baseModel: 'SDXL 1.0',
  },
];

const generationData = (overrides: Record<string, unknown>) =>
  ({
    type: 'image',
    onSite: true,
    process: 'txt2img',
    meta,
    resources,
    tools: [],
    techniques: [],
    ...overrides,
  } as unknown as Parameters<typeof GenerationMeta>[0]['data']);

const badge = (label: string) => page.getByText(`${label}:`, { exact: true });

/** The badge labels of a component's first render alone: no effect has run, nothing re-rendered. */
function firstRenderLabels(ui: ReactElement) {
  const Viewer = viewerWrapper({});
  const doc = new DOMParser().parseFromString(renderToString(<Viewer>{ui}</Viewer>), 'text/html');
  return [...doc.querySelectorAll('span')]
    .map((span) => span.textContent ?? '')
    .filter((text) => /^\w+:$/.test(text))
    .map((text) => text.slice(0, -1));
}

describe('on-site generation metadata', () => {
  test('computes the display keys on the client when the response has none', async () => {
    renderWithProviders(<GenerationMeta data={generationData({ displayKeys: undefined })} />);

    // The computed keys arrive once the display-keys module has loaded.
    await expect.element(badge('seed')).toBeVisible();
    for (const key of ['workflow', 'baseModel', 'sampler', 'cfgScale', 'steps', 'quantity'])
      await expect.element(badge(key)).toBeVisible();
    // Stored, but not generator inputs: listed only when every key is shown.
    await expect.element(badge('width')).not.toBeInTheDocument();
    await expect.element(badge('height')).not.toBeInTheDocument();
  });

  test('lists every key at once when the server computed null', async () => {
    // No lazy load: the keys are there on the very first render.
    const first = firstRenderLabels(
      <GenerationMeta data={generationData({ displayKeys: null })} />
    );
    expect(first).toEqual(expect.arrayContaining(['width', 'height', 'seed']));

    renderWithProviders(<GenerationMeta data={generationData({ displayKeys: null })} />);
    await expect.element(badge('width')).toBeVisible();
    await expect.element(badge('height')).toBeVisible();
  });

  test('once the module has loaded, a new mount lists the computed keys on its first render', async () => {
    const first = await renderWithProviders(
      <GenerationMeta data={generationData({ displayKeys: undefined })} />
    );
    await expect.element(badge('seed')).toBeVisible();
    first.unmount();

    const second = firstRenderLabels(
      <GenerationMeta data={generationData({ displayKeys: undefined })} />
    );
    expect(second).toContain('seed');
    expect(second).not.toContain('width');
  });

  test("uses the server's display keys when the response has them", async () => {
    renderWithProviders(<GenerationMeta data={generationData({ displayKeys: ['seed'] })} />);

    await expect.element(badge('seed')).toBeVisible();
    await expect.element(badge('steps')).not.toBeInTheDocument();
    await expect.element(badge('width')).not.toBeInTheDocument();
  });

  test('lists every key of off-site metadata', async () => {
    renderWithProviders(
      <GenerationMeta data={generationData({ onSite: false, displayKeys: undefined })} />
    );

    await expect.element(badge('width')).toBeVisible();
    await expect.element(badge('seed')).toBeVisible();
  });
});
