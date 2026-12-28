import { describe, expect, it } from 'vitest';
import { baseModelKeys, isSupported } from '@civitai/shared/basemodel2';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { getWorkflowsFor } from '~/shared/generation/config/workflow-availability';
import type { GenerationCtx } from '~/shared/generation/context';

/**
 * A generation field def that builds its zod schemas inside the field function rebuilds them
 * on every store pass, which is the dominant cost on the keystroke path. form-graph only
 * warns about it in the browser console, so this walks every base model × workflow (and each
 * `version` option) and fails on any field the store reports as churning.
 *
 * Fix a failure by hoisting the def to module scope, or, when the def depends on graph values,
 * by building it with `cachedFactory` keyed on those values (e.g. `tripoFaceLimitDef`).
 */

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: { model3dGenerator: true, meshyV7Generator: true },
  gateRules: [],
};

// The store flags a key after a few consecutive rebuilt passes; run comfortably past it.
const PASSES = 5;

const generating = baseModelKeys.filter((key) => isSupported(key, 'generation'));

function storeFor(baseModel: string, workflow: string, version?: unknown) {
  const store = generationHub.createStore({ ext: EXT, warnOnCodecChurn: false });
  store.set({ workflow, baseModel } as never);
  // A refused base model falls back to the default generator, which this would walk instead.
  // Utility workflows (upscale, remove background) mount no base model.
  const selected = store.getField('baseModel')?.value;
  if (selected !== undefined) expect(selected, `${baseModel}/${workflow}`).toBe(baseModel);
  if (version !== undefined) store.set({ version } as never);
  for (let i = 0; i < PASSES; i++) store.set({ quantity: (i % 2) + 1 } as never);
  return store;
}

function walk() {
  const found: { field: string; at: string }[] = [];
  for (const key of generating) {
    for (const { graphKey: workflow } of getWorkflowsFor(key)) {
      const base = storeFor(key, workflow);
      const stores: [typeof base, string][] = [[base, `${key}/${workflow}`]];
      const meta = base.getField('version' as never)?.meta as
        | { options?: { value: unknown }[] }
        | undefined;
      for (const option of meta?.options ?? []) {
        stores.push([
          storeFor(key, workflow, option.value),
          `${key}/${workflow}@${String(option.value)}`,
        ]);
      }
      for (const [store, at] of stores) {
        for (const field of store.getCodecChurn()) found.push({ field, at });
      }
    }
  }
  return found;
}

describe('no generation field rebuilds its schemas on every pass', () => {
  const churn = walk();

  it('walks a meaningful number of stores', () => {
    const pairs = generating.flatMap((key) => getWorkflowsFor(key));
    expect(pairs.length).toBeGreaterThan(100);
  });

  it('no field churns', () => {
    expect([...new Set(churn.map((c) => `${c.at}: ${c.field}`))]).toEqual([]);
  });
});
