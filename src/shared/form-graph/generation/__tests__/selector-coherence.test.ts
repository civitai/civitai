import { describe, expect, it } from 'vitest';
import {
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { getOutputTypeForWorkflow, workflowOptions } from '~/shared/generation/config/workflows';
import { generationHub } from '../hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const makeStore = () => generationHub.createStore({ ext: EXT });
const state = (store: ReturnType<typeof makeStore>) =>
  store.getSnapshot().state as {
    workflow?: string;
    baseModel?: string;
    surface?: string;
    output?: string;
  };

describe('selector coherence rules', () => {
  it('a base model write from an incompatible workflow retargets the workflow (no throw)', () => {
    const store = makeStore();
    store.set({ workflow: 'txt2vid' });
    store.set({ baseModel: 'Seedance' });
    store.set({ baseModel: 'Illustrious' }); // the gesture that used to crash the branch
    expect(state(store)).toMatchObject({
      baseModel: 'Illustrious',
      surface: 'Illustrious',
      output: 'image',
      workflow: 'txt2img',
    });
  });

  it('a stored workflow that fits the new base model is untouched', (ctx) => {
    // a non-default image workflow Illustrious offers, from config
    const shared = ['txt2img:hires-fix', 'txt2img:face-fix', 'img2img'].find((w) =>
      isWorkflowAvailableFor(w, 'Illustrious')
    );
    // a visible skip, not a silent pass — re-derive the fixture if this fires
    if (!shared) return ctx.skip('config offers no shared workflow to pin');
    const store = makeStore();
    store.set({ workflow: shared, baseModel: 'SDXL 1.0' });
    store.set({ baseModel: 'Illustrious' });
    expect(state(store).workflow).toBe(shared);
    expect(state(store).baseModel).toBe('Illustrious');
  });

  it('a coherent two-key write is applied verbatim', () => {
    const store = makeStore();
    store.set({ workflow: 'txt2vid', baseModel: 'Seedance' });
    expect(state(store).workflow).toBe('txt2vid');
    expect(state(store).baseModel).toBe('Seedance');
  });

  it('a same-output workflow switch keeps the DISPLAYED base model, default-derived or not', () => {
    // the field-report case: the migration carried only the workflow; Qwen is
    // merely img2img:edit's default — switching to txt2img must keep it
    const store = generationHub.createStore({
      ext: EXT,
      storage: { load: () => ({ workflow: 'img2img:edit' }), save: () => undefined },
    });
    expect(state(store).baseModel).toBe('Qwen');
    store.set({ workflow: 'txt2img' });
    expect(state(store).workflow).toBe('txt2img');
    expect(state(store).baseModel).toBe('Qwen');
  });

  it('a cross-output switch does NOT clobber the target bucket memory', () => {
    const store = makeStore();
    store.set({ workflow: 'txt2vid' });
    store.set({ baseModel: 'Kling' });
    store.set({ workflow: 'txt2img' });
    store.set({ baseModel: 'Illustrious' });
    store.set({ workflow: 'txt2vid' });
    expect(state(store).baseModel).toBe('Kling'); // remembered, not the video default
    store.set({ workflow: 'txt2img' });
    expect(state(store).baseModel).toBe('Illustrious');
  });

  it('a workflow write whose base model no longer fits redirects the base model', (ctx) => {
    const store = makeStore();
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0' });
    // a listed image workflow that excludes SDXL, found from config
    const restricted = workflowOptions
      .map((w) => w.id)
      .find(
        (w) =>
          getOutputTypeForWorkflow(w) === 'image' &&
          getDefaultBaseModelForWorkflow(w) !== undefined &&
          !isWorkflowAvailableFor(w, 'SDXL 1.0')
      );
    // a visible skip, not a silent pass — re-derive the fixture if this fires
    if (!restricted) return ctx.skip('config offers no SDXL-excluding image workflow to pin');
    store.set({ workflow: restricted });
    const { baseModel } = state(store);
    // the rule's invariant: the pair is compatible
    expect(baseModel).toBeTruthy();
    expect(isWorkflowAvailableFor(restricted, baseModel!)).toBe(true);
  });
});
