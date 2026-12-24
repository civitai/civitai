import { describe, expect, it } from 'vitest';
import { getOutputTypeForWorkflow, workflowOptions } from '~/shared/generation/config/workflows';
import { isStandaloneWorkflow } from '~/shared/generation/config/workflow-availability';
import { workflowBaseModelIds } from '~/shared/generation/config/workflow-base-models';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import {
  allBaseModels,
  getDefaultBaseModel,
  isSupported,
  type OutputType,
} from '@civitai/shared/basemodel2';

const EXT = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
} as unknown as GenerationCtx;

describe('workflow lists cover the base models that generate', () => {
  it('every base model that generates offers a workflow, and every listed one generates', () => {
    const generating = allBaseModels.filter((b) => isSupported(b.key, 'generation'));
    const listed = new Set(Object.values(workflowBaseModelIds).flat());
    expect(generating.filter((b) => !listed.has(b.id)).map((b) => b.key)).toEqual([]);
    expect(
      [...listed]
        .filter((id) => !generating.some((b) => b.id === id))
        .map((id) => allBaseModels.find((b) => b.id === id)?.key ?? id)
    ).toEqual([]);
  });

  it('every list names a workflow option', () => {
    const optionIds = new Set(workflowOptions.map((o) => o.id));
    expect(Object.keys(workflowBaseModelIds).filter((id) => !optionIds.has(id))).toEqual([]);
  });
});

describe('the generator opens on the same base model per output type', () => {
  it("each hub opens on the catalogue's default base model", () => {
    const types: OutputType[] = ['image', 'video', 'audio', 'model3d'];
    const mismatches = types.flatMap((type) => {
      const workflow = workflowOptions.find(
        (o) => !isStandaloneWorkflow(o.graphKey) && getOutputTypeForWorkflow(o.graphKey) === type
      )!.graphKey;
      const store = generationHub.createStore({ ext: EXT });
      store.set({ workflow, prompt: 'x' } as never);
      const actual = store.getField('baseModel')?.value;
      const expected = getDefaultBaseModel(type);
      return actual === expected ? [] : [`${type}: catalogue ${expected}, hub ${actual}`];
    });
    expect(mismatches).toEqual([]);
  });
});
