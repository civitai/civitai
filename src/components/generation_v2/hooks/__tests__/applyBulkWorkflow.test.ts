// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import type { BlobData } from '~/shared/orchestrator/workflow-data';
import { useActiveGenerationForm } from '~/store/active-generation-form.store';
import { generationGraphStore } from '~/store/generation-graph.store';
import { sourceMetadataStore } from '~/store/source-metadata.store';
import { applyBulkWorkflow } from '../useGeneratedItemWorkflows';

const UPSCALE = 'img2img:upscale';
const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const url = (n: number) => `https://image.test/${n}.png`;
const image = (n: number) => ({ url: url(n), width: 512, height: 512 });
// Cached dimensions keep the dimension lookup off the network.
const blob = (n: number) => {
  sourceMetadataStore.setMetadata(url(n), { width: 512, height: 512 });
  return { url: url(n) } as BlobData;
};
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

function mountForm() {
  const store = generationHub.createStore({ ext: EXT });
  useActiveGenerationForm.setState({ store });
  return store;
}

const sentUrls = () =>
  (generationGraphStore.getState().data?.params.images as Array<{ url: string }> | undefined)?.map(
    (i) => i.url
  );

afterEach(() => {
  localStorage.clear();
  generationGraphStore.clearData();
  useActiveGenerationForm.setState({ store: undefined });
});

describe('applyBulkWorkflow', () => {
  it('ignores a full v1 per-workflow key when the form has no upscale images', async () => {
    localStorage.setItem(
      `generation-graph.workflow.${UPSCALE}`,
      JSON.stringify({ images: range(100, 10).map(image) })
    );
    mountForm();

    const added = await applyBulkWorkflow(UPSCALE, [blob(1), blob(2)]);

    expect(added.map((b) => b.url)).toEqual([url(1), url(2)]);
    expect(sentUrls()).toEqual([url(1), url(2)]);
  });

  it('counts the images the form holds for the workflow', async () => {
    const store = mountForm();
    store.set({ workflow: UPSCALE });
    store.set({ images: range(1, 9).map(image) });
    expect((store.getSnapshot().state as { images?: unknown[] }).images).toHaveLength(9);

    const added = await applyBulkWorkflow(UPSCALE, [blob(5), blob(20), blob(21)]);

    expect(added.map((b) => b.url)).toEqual([url(20)]);
  });

  it('counts the stored images of the workflow when another one is active', async () => {
    const store = mountForm();
    store.set({ workflow: UPSCALE });
    store.set({ images: range(1, 10).map(image) });
    store.set({ workflow: 'txt2img' });

    const added = await applyBulkWorkflow(UPSCALE, [blob(30)]);

    expect(added).toEqual([]);
    expect(sentUrls()).toBeUndefined();
  });
});
