import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { DRAFT_WORKFLOW } from '~/shared/constants/generation.constants';
import type { GenerationCtx } from '~/shared/generation/context';

const FAMILIES = [
  { baseModel: 'SD 1.5', modelId: 128713 },
  { baseModel: 'SDXL 1.0', modelId: 128078 },
];

function validate(
  { baseModel, modelId }: (typeof FAMILIES)[number],
  {
    count,
    maxResources,
    workflow = DRAFT_WORKFLOW,
  }: { count: number; maxResources: number; workflow?: string }
) {
  const isMember = maxResources > 9;
  const ext: GenerationCtx = {
    limits: { maxQuantity: 8, maxResources, vidQuantity: 4 },
    user: { isMember, tier: isMember ? 'gold' : 'free' },
    flags: {},
    gateRules: [],
  };
  const store = generationHub.createStore({ ext });
  store.set({
    workflow,
    baseModel,
    model: { id: modelId, baseModel, model: { id: 1, type: 'Checkpoint' } },
    resources: Array.from({ length: count }, (_, i) => ({
      id: 9000001 + i,
      baseModel,
      model: { id: 8000001 + i, type: i % 2 ? 'LORA' : 'TextualInversion' },
      strength: 1,
    })),
    prompt: 'x',
  });
  const field = store.getField('resources');
  // Guards the setup: a dropped resource or a corrected workflow would pass for the wrong reason.
  expect(field?.value).toHaveLength(count);
  expect(store.getSnapshot().state).toMatchObject({ workflow });
  const result = store.validate();
  return {
    limit: (field?.meta as { limit?: number } | undefined)?.limit,
    errors: result.success ? {} : (result.errors as Record<string, { message?: string }>),
  };
}

describe.each(FAMILIES)('Draft resource limit for $baseModel', (family) => {
  it('refuses 12 and says why', () => {
    const { errors, limit } = validate(family, { count: 12, maxResources: 12 });
    expect(errors.resources?.message).toMatch(/Draft mode adds a LoRA of its own.*up to 11/);
    expect(limit).toBe(11);
  });

  it('takes 11', () => {
    expect(validate(family, { count: 11, maxResources: 12 }).errors).toEqual({});
  });

  it("keeps a free member's full 9", () => {
    expect(validate(family, { count: 9, maxResources: 9 })).toEqual({ errors: {}, limit: 9 });
  });

  it('still takes 12 outside Draft', () => {
    const outside = validate(family, { count: 12, maxResources: 12, workflow: 'txt2img' });
    expect(outside).toEqual({ errors: {}, limit: 12 });
  });
});
