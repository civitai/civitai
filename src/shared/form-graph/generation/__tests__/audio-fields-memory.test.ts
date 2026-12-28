import type { StorageAdapter } from 'form-graph';
import { describe, expect, it } from 'vitest';
import { getBaseModelsForWorkflow } from '~/shared/generation/config/workflow-availability';
import { workflowConfigsArray } from '~/shared/generation/config/workflows';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

function form() {
  let saved: Record<string, unknown> = {};
  const storage: StorageAdapter = {
    load: () => saved,
    save: (intent) => {
      saved = intent as Record<string, unknown>;
    },
  };
  const store = generationHub.createStore({ ext: EXT, storage });
  const go = (workflow: string, baseModel: string) => store.set({ workflow, baseModel });
  const value = (key: string) => (store.getSnapshot().state as Record<string, unknown>)[key];
  const has = (key: string) => store.getSnapshot().keys.includes(key);
  const prompt = () => value('prompt');
  return { store, go, prompt, value, has, saved: () => saved };
}

const audioWorkflows = workflowConfigsArray
  .filter((w) => w.category === 'audio')
  .map((w) => ({
    workflow: w.key,
    baseModels: getBaseModelsForWorkflow(w.key),
  }));

/** Every option of each mode-like enum the form shows, so custom modes are covered too. */
function modePatches(store: ReturnType<typeof form>['store']): Record<string, string>[] {
  const patches: Record<string, string>[] = [{}];
  for (const key of store.getSnapshot().keys) {
    if (!/Mode$|Operation$/.test(key)) continue;
    const options = (store.getField(key)?.meta as { options?: { value: string }[] } | undefined)
      ?.options;
    for (const { value } of options ?? []) patches.push({ [key]: value });
  }
  return patches;
}

/** The audio fields stored per workflow (`audio-fields.ts`). */
const TEXT_FIELDS = ['prompt', 'lyrics', 'speechText'];

describe('audio field memory', () => {
  it('an image prompt does not reach an audio form', () => {
    const { store, go, prompt } = form();
    go('txt2img', 'Flux.1 D');
    store.set({ prompt: 'a castle at dusk' });
    go('txt2music', 'ACE Audio');
    expect(prompt()).toBe('');
  });

  it('typing an audio prompt keeps the image prompt', () => {
    const { store, go, prompt } = form();
    go('txt2img', 'Flux.1 D');
    store.set({ prompt: 'a castle at dusk' });
    go('txt2music', 'ACE Audio');
    store.set({ prompt: 'a jazz song about rain' });
    go('txt2img', 'Flux.1 D');
    expect(prompt()).toBe('a castle at dusk');
  });

  describe.each(audioWorkflows)('$workflow', ({ workflow, baseModels }) => {
    it.each(baseModels)('%s saves its text fields per workflow, in every mode', (baseModel) => {
      const { store, go, has, saved } = form();
      go(workflow, baseModel);
      let checked = 0;
      for (const patch of modePatches(store)) {
        store.set(patch);
        for (const field of TEXT_FIELDS.filter(has)) {
          const text = `${baseModel} ${field} ${JSON.stringify(patch)}`;
          store.set({ [field]: text });
          expect(saved()[`${field}@${workflow}`], text).toBe(text);
          expect(saved(), text).not.toHaveProperty([field]);
          expect(saved(), text).not.toHaveProperty([`${field}@text`]);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it('prompt, lyrics and mode follow between its audio models, and not to another workflow', () => {
      const { store, go, prompt, value, has } = form();
      go(workflow, baseModels[0]);
      if (has('musicMode')) store.set({ musicMode: 'custom' });
      store.set({ prompt: `for ${workflow}` });
      if (has('lyrics')) store.set({ lyrics: `sung in ${workflow}` });
      for (const baseModel of baseModels) {
        go(workflow, baseModel);
        expect(prompt(), baseModel).toBe(`for ${workflow}`);
        if (has('musicMode')) expect(value('musicMode'), baseModel).toBe('custom');
        if (has('lyrics')) expect(value('lyrics'), baseModel).toBe(`sung in ${workflow}`);
      }
      const other = audioWorkflows.find((w) => w.workflow !== workflow)!;
      go(other.workflow, other.baseModels[0]);
      expect(prompt()).toBe('');
    });
  });
});
