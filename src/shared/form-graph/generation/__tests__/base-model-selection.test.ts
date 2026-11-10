import { describe, expect, it } from 'vitest';
import type { GateRule } from '~/shared/generation/gates';
import type { GenerationCtx } from '~/shared/generation/context';
import { generationHub } from '../hub.graph';
import { deriveSelectorsFromModel } from '../reconcile';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const rule = (ecosystems: string[], presentation: GateRule['presentation']): GateRule => ({
  id: `gate-${ecosystems.join('-')}`,
  name: '',
  availableTo: 'moderators',
  presentation,
  ecosystems,
  workflows: [],
  modelVersionIds: [],
});

const state = (store: ReturnType<typeof generationHub.createStore>) =>
  store.getSnapshot().state as { baseModel?: string; ecosystem?: string; workflow?: string };

describe('a model pick moves the selection', () => {
  // The legacy `ecosystem` resolves before the model rule, so the model still wins in one write.
  it('even when a remix writes an ecosystem of another family in the same patch', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', ecosystem: 'Flux1' });
    store.set({ ecosystem: 'Flux1', model: { id: 128713, baseModel: 'SD 1.5' } });
    expect(state(store)).toMatchObject({ baseModel: 'SD 1.5', ecosystem: 'SD1' });
    expect((store.getSnapshot().state as { model?: { id?: number } }).model?.id).toBe(128713);
  });

  it("to the model's own base model when it is a sibling of the selection", () => {
    const selection = { ecosystem: 'SDXL', workflow: 'txt2img', baseModel: 'SDXL 1.0' };
    expect(deriveSelectorsFromModel({ baseModel: 'SDXL Lightning' }, selection)).toEqual({
      baseModel: 'SDXL Lightning',
    });
    expect(deriveSelectorsFromModel({ baseModel: 'SDXL 1.0' }, selection)).toBeUndefined();
  });

  it('in the store, keeping the family', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0' });
    store.set({ model: { id: 1, baseModel: 'SDXL Lightning', model: { type: 'Checkpoint' } } });
    expect(state(store)).toMatchObject({ baseModel: 'SDXL Lightning', ecosystem: 'SDXL' });
  });
});

// The gates name family keys; the field holds base models, so each check maps one to the other.
describe('gate rules through the base model field', () => {
  const parse = (gateRules: GateRule[], raw: Record<string, unknown>) =>
    generationHub.parse({ workflow: 'txt2img', prompt: 'a cat', ...raw }, { ...EXT, gateRules });

  it('drops a hidden family to the default', () => {
    const result = parse([rule(['Chroma'], 'hidden')], { baseModel: 'Chroma' });
    expect(result.success).toBe(true);
    expect((result as { data?: { ecosystem?: string } }).data?.ecosystem).toBe('ZImageTurbo');
  });

  it('refuses a disabled family', () => {
    const result = parse([rule(['Chroma'], 'disabled')], { baseModel: 'Chroma' });
    expect(result.success).toBe(false);
    if (!result.success) expect(JSON.stringify(result.errors)).toMatch(/currently unavailable/);
  });

  it("gates a split family's base model through its own key", () => {
    const result = parse([rule(['ZImageBase'], 'disabled')], { baseModel: 'ZImageBase' });
    expect(result.success).toBe(false);
    expect(parse([rule(['ZImageBase'], 'disabled')], { baseModel: 'ZImageTurbo' }).success).toBe(
      true
    );
  });
});

describe('the derived ecosystem', () => {
  // The store writes and adopts values without their input schema. A derived field without its
  // `correct` kept the image family it adopted, and the video hub then had no arm for it.
  it('follows the selection across outputs, never the value adopted on another', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'Chroma' });
    expect(state(store).ecosystem).toBe('Chroma');
    store.set({ workflow: 'txt2vid' });
    expect(state(store).ecosystem).toBe('MiniMaxH3');
  });

  it('is read from an ecosystem key written straight into the base model field', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL' });
    expect(state(store)).toMatchObject({ baseModel: 'SDXL 1.0', ecosystem: 'SDXL' });
  });

  it('falls to a usable base model when the one written names none', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'Not A Base Model' });
    expect(state(store).ecosystem).toBeTruthy();
    expect(state(store).baseModel).not.toBe('Not A Base Model');
  });
});
