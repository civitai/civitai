import { describe, expect, it } from 'vitest';
import { baseModelRecords, ecosystems } from '~/shared/constants/basemodel.constants';
import {
  getDefaultEcosystemForWorkflow,
  getOutputTypeForWorkflow,
  getWorkflowModes,
  getWorkflowsForEcosystem,
  isWorkflowAvailable,
  workflowConfigsArray,
  workflowGroups,
  workflowOptions,
} from '~/shared/generation/config/workflows';
import {
  getDefaultBaseModelForWorkflow,
  getWorkflowModesFor,
  getWorkflowsFor,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { workflowBaseModelIds } from '~/shared/generation/config/workflow-base-models';
import { data } from '../../../../packages/civitai-shared/src/catalogue/explicit/data';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import type { OutputType } from '../../../../packages/civitai-shared/src/catalogue/explicit/model';
import { catalogue, getDefaultBaseModel } from '../../../../packages/civitai-shared/src/basemodel2';
const EXT = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
} as unknown as GenerationCtx;
const generating = data.baseModel.filter((b) => catalogue.isSupported(b.id, 'generation'));
// The constants' base models answer through their ecosystem; new ones have none to compare with.
const today = generating.flatMap((b) => {
  const record = baseModelRecords.find((r) => r.name === b.key);
  const ecosystem = record && ecosystems.find((e) => e.id === record.ecosystemId);
  return ecosystem ? [{ key: b.key, ecosystem }] : [];
});
const workflowIds = workflowConfigsArray.map((w) => w.key);
// A group override shows these workflows on an ecosystem its own lists leave out (Wan);
// the base model lists carry them instead.
const overridden = (workflowId: string, ecosystemId: number) =>
  workflowGroups.some((g) =>
    g.overrides?.some(
      (o) => o.ecosystemIds.includes(ecosystemId) && o.workflows.includes(workflowId)
    )
  );
const availableToday = (workflowId: string, ecosystemId: number) =>
  isWorkflowAvailable(workflowId, ecosystemId) || overridden(workflowId, ecosystemId);

describe('workflow availability follows the base model', () => {
  // The comparisons below run over `today`; an empty one would compare nothing.
  it('has base models to compare', () => {
    expect(today.length).toBeGreaterThan(0);
  });

  it('a base model offers the workflows its ecosystem offers in the constants', () => {
    const mismatches = today.flatMap(({ key, ecosystem }) =>
      workflowIds
        .filter((w) => isWorkflowAvailableFor(w, key) !== availableToday(w, ecosystem.id))
        .map((w) => `${key} ${w}: today ${availableToday(w, ecosystem.id)}`)
    );
    expect(mismatches).toEqual([]);
  });

  it('lists the same workflow options and modes', () => {
    const modes = (m: { value: string }[]) => m.map((x) => x.value);
    const mismatches = today.flatMap(({ key, ecosystem }) => {
      // Overridden workflows were offered through the mode control only.
      const ids = (options: { id: string }[]) =>
        options.map((o) => o.id).filter((w) => !overridden(w, ecosystem.id));
      return [
        ...(JSON.stringify(ids(getWorkflowsFor(key))) ===
        JSON.stringify(ids(getWorkflowsForEcosystem(ecosystem.id)))
          ? []
          : [`${key}: options differ`]),
        ...workflowIds
          .filter(
            (w) =>
              JSON.stringify(modes(getWorkflowModesFor(w, key))) !==
              JSON.stringify(modes(getWorkflowModes(w, ecosystem.key)))
          )
          .map((w) => `${key} ${w}: modes differ`),
      ];
    });
    expect(mismatches).toEqual([]);
  });

  it("a workflow opens on its default ecosystem's first base model", () => {
    const mismatches = workflowIds.flatMap((w) => {
      const ecosystemId = getDefaultEcosystemForWorkflow(w);
      const expected = ecosystemId
        ? baseModelRecords.find((r) => r.ecosystemId === ecosystemId)?.name
        : undefined;
      const actual = getDefaultBaseModelForWorkflow(w);
      return actual === expected ? [] : [`${w}: today ${expected}, new ${actual}`];
    });
    expect(mismatches).toEqual([]);
  });

  it('every base model that generates offers a workflow, and every listed one generates', () => {
    const listed = new Set(Object.values(workflowBaseModelIds).flat());
    expect(generating.filter((b) => !listed.has(b.id)).map((b) => b.key)).toEqual([]);
    expect(
      [...listed]
        .filter((id) => !generating.some((b) => b.id === id))
        .map((id) => data.baseModel.find((b) => b.id === id)?.key)
    ).toEqual([]);
  });
});

describe('the generator opens on the same base model per output type', () => {
  it("each hub opens on the catalogue's default base model", () => {
    const types: OutputType[] = ['image', 'video', 'audio', 'model3d'];
    const mismatches = types.flatMap((type) => {
      const workflow = workflowOptions.find(
        (o) => o.ecosystemIds.length && getOutputTypeForWorkflow(o.graphKey) === type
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
