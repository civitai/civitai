import { describe, expect, it } from 'vitest';
import type { GateRule } from '~/shared/generation/gates';
import type { GenerationCtx } from '~/shared/generation/context';
import { generationHub } from '../hub.graph';
import { deriveSelectorsFromModel } from '../reconcile';
import { normalizeSelection, storedComputedKeys } from '../base-model';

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
  baseModels: [],
  ecosystems,
  workflows: [],
  modelVersionIds: [],
});

const state = (store: ReturnType<typeof generationHub.createStore>) =>
  store.getSnapshot().state as { baseModel?: string; surface?: string; workflow?: string };

describe('a model pick moves the selection', () => {
  // A remix's legacy `ecosystem` lands as a base model, and the model still wins in one write.
  it('even when a remix writes an ecosystem of another family in the same patch', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set(normalizeSelection({ workflow: 'txt2img', ecosystem: 'Flux1' }));
    store.set(
      normalizeSelection({ ecosystem: 'Flux1', model: { id: 128713, baseModel: 'SD 1.5' } })
    );
    expect(state(store)).toMatchObject({ baseModel: 'SD 1.5', surface: 'SD1' });
    expect((store.getSnapshot().state as { model?: { id?: number } }).model?.id).toBe(128713);
  });

  it("to the model's own base model when it is a sibling of the selection", () => {
    const selection = { workflow: 'txt2img', baseModel: 'SDXL 1.0' };
    expect(deriveSelectorsFromModel({ baseModel: 'SDXL Lightning' }, selection)).toEqual({
      baseModel: 'SDXL Lightning',
    });
    expect(deriveSelectorsFromModel({ baseModel: 'SDXL 1.0' }, selection)).toBeUndefined();
  });

  it('in the store, keeping the family', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0' });
    store.set({ model: { id: 1, baseModel: 'SDXL Lightning', model: { type: 'Checkpoint' } } });
    expect(state(store)).toMatchObject({ baseModel: 'SDXL Lightning', surface: 'SDXL' });
  });
});

// Rules gate base models; an older rule's ecosystem names every base model of it.
describe('gate rules through the base model field', () => {
  const parse = (gateRules: GateRule[], raw: Record<string, unknown>) =>
    generationHub.parse({ workflow: 'txt2img', prompt: 'a cat', ...raw }, { ...EXT, gateRules });

  it('drops a hidden family to the default', () => {
    const result = parse([rule(['Chroma'], 'hidden')], { baseModel: 'Chroma' });
    expect(result.success).toBe(true);
    expect((result as { data?: { baseModel?: string } }).data?.baseModel).toBe('ZImageTurbo');
  });

  it('refuses a disabled family', () => {
    const result = parse([rule(['Chroma'], 'disabled')], { baseModel: 'Chroma' });
    expect(result.success).toBe(false);
    if (!result.success) expect(JSON.stringify(result.errors)).toMatch(/currently unavailable/);
  });

  it('moves a hidden base model to an open one of its entry, and opens the entry on it', () => {
    const hidden = [{ ...rule([], 'hidden'), baseModels: ['SDXL 1.0'] }];
    const store = generationHub.createStore({ ext: { ...EXT, gateRules: hidden } });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0' });
    expect(state(store).baseModel).toBe('SDXL 0.9');
    expect(state(store).surface).toBe('SDXL');
  });

  // Only a surface's default base model names a checkpoint; a sibling must not start on none.
  it("starts a sibling base model on its surface's default checkpoint", () => {
    for (const [baseModel, surfaceDefault] of [
      ['SDXL Lightning', 'SDXL 1.0'],
      ['Flux.1 S', 'Flux.1 D'],
    ]) {
      const fresh = generationHub.createStore({ ext: EXT });
      fresh.set({ workflow: 'txt2img', baseModel: surfaceDefault });
      const expected = (fresh.getSnapshot().state as { model?: { id: number } }).model?.id;
      const store = generationHub.createStore({ ext: EXT });
      store.set({ workflow: 'txt2img', baseModel });
      const snap = store.getSnapshot().state as { baseModel?: string; model?: { id: number } };
      expect(expected).toBeDefined();
      expect(snap.model?.id).toBe(expected);
      expect(snap.baseModel).toBe(baseModel);
    }
  });

  it('moves a hidden default base model to a sibling that still has a checkpoint', () => {
    const hidden = [{ ...rule([], 'hidden'), baseModels: ['SDXL 1.0'] }];
    const store = generationHub.createStore({ ext: { ...EXT, gateRules: hidden } });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0' });
    expect(state(store)).toMatchObject({ baseModel: 'SDXL 0.9', surface: 'SDXL' });
    expect((store.getSnapshot().state as { model?: { id: number } }).model?.id).toBeDefined();
  });

  // Defaults are adopted without the field's input, so the default itself must skip a gated one.
  it('opens a fresh form on an open base model when the default is hidden', () => {
    const hidden = [{ ...rule([], 'hidden'), baseModels: ['ZImageTurbo'] }];
    const store = generationHub.createStore({ ext: { ...EXT, gateRules: hidden } });
    store.set({ workflow: 'txt2img' });
    expect(state(store).baseModel).toBe('ZImageBase');
  });

  it("gates a split family's base model through its own key", () => {
    const result = parse([rule(['ZImageBase'], 'disabled')], { baseModel: 'ZImageBase' });
    expect(result.success).toBe(false);
    expect(parse([rule(['ZImageBase'], 'disabled')], { baseModel: 'ZImageTurbo' }).success).toBe(
      true
    );
  });
});

// The server builds the same context in buildGenerationContext, so this is the submit-time refusal.
// docs/features/self-hosted-generation-toggle.md
describe('the self-hosted toggle through the base model field', () => {
  const parse = (ext: Partial<GenerationCtx>, baseModel: string) =>
    generationHub.parse({ workflow: 'txt2img', prompt: 'a cat', baseModel }, { ...EXT, ...ext });

  it('refuses a self-hosted base model it switches off, and only that one', () => {
    const off = { selfHostedMode: 'disabled' as const, selfHostedDisabledBaseModels: ['SDXL 1.0'] };
    expect(parse(off, 'SDXL 1.0').success).toBe(false);
    expect(parse(off, 'Flux.1 D').success).toBe(true);
    expect(parse({}, 'SDXL 1.0').success).toBe(true);
  });
});

describe('the derived surface', () => {
  // The store writes and adopts values without their input schema. A derived field without its
  // `correct` kept the image family it adopted, and the video hub then had no arm for it.
  it('follows the selection across outputs, never the value adopted on another', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'Chroma' });
    expect(state(store).surface).toBe('Chroma');
    store.set({ workflow: 'txt2vid' });
    expect(state(store).surface).toBe('MiniMaxH3');
  });

  it('is read from an ecosystem key written straight into the base model field', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'SDXL' });
    expect(state(store)).toMatchObject({ baseModel: 'SDXL 1.0', surface: 'SDXL' });
  });

  it('falls to a usable base model when the one written names none', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2img', baseModel: 'Not A Base Model' });
    expect(state(store)).toMatchObject({ baseModel: 'SD 1.5', surface: 'SD1' });
  });
});

describe('stored params', () => {
  // LTX and Wan emit their base model from a computed; it stays in stored params so they record
  // it like every other family.
  it('keep a base model a family emits from a computed, and strip the other computed values', () => {
    for (const baseModel of ['LTXV 2.3', 'Wan Video 2.5 T2V']) {
      const result = generationHub.parse({ workflow: 'txt2vid', prompt: 'a cat', baseModel }, EXT);
      expect(result.success).toBe(true);
      const computed = (result as { computedKeys?: string[] }).computedKeys ?? [];
      expect(computed).toContain('baseModel');
      const stripped = storedComputedKeys(computed);
      expect(stripped.has('baseModel')).toBe(false);
      expect(stripped.size).toBe(computed.length - 1);
    }
  });
});
