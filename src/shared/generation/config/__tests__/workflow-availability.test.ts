import { describe, expect, it } from 'vitest';
import { getSurfaceBaseModels, getSurfaces, resolveBaseModel } from '@civitai/shared/basemodel2';
import {
  isWorkflowAvailableFor,
  pickSurfaceBaseModel,
} from '~/shared/generation/config/workflow-availability';
import { workflowOptions } from '~/shared/generation/config/workflows';

const workflows = [...new Set(workflowOptions.map((w) => w.graphKey))];

describe('pickSurfaceBaseModel', () => {
  // Picking a surface that offers the current workflow must land on a base model that offers it,
  // or the form switches the user's workflow.
  it('lands on a base model offering the workflow wherever the surface offers it', () => {
    const pairs = getSurfaces().flatMap(({ key }) =>
      workflows
        .filter((w) => getSurfaceBaseModels(key).some((b) => isWorkflowAvailableFor(w, b)))
        .map((w) => [key, w] as const)
    );
    expect(
      pairs.filter(([s, w]) => !isWorkflowAvailableFor(w, resolveBaseModel(s) ?? '')).length
    ).toBeGreaterThan(0);
    const broken = pairs
      .filter(([s, w]) => !isWorkflowAvailableFor(w, pickSurfaceBaseModel(s, w) ?? ''))
      .map(([s, w]) => `${s} × ${w}`);
    expect(broken).toEqual([]);
  });

  it('passes over a last used base model that lacks the workflow', () => {
    const [surface, workflow, lacking] = getSurfaces()
      .flatMap(({ key }) =>
        workflows.flatMap((w) => {
          const members = getSurfaceBaseModels(key);
          const lacks = members.find((b) => !isWorkflowAvailableFor(w, b));
          return lacks && members.some((b) => isWorkflowAvailableFor(w, b))
            ? [[key, w, lacks] as const]
            : [];
        })
      )
      .at(0)!;
    const picked = pickSurfaceBaseModel(surface, workflow, lacking);
    expect(picked).not.toBe(lacking);
    expect(isWorkflowAvailableFor(workflow, picked ?? '')).toBe(true);
  });

  it('returns to the last used base model', () => {
    const surface = getSurfaces().find((s) => getSurfaceBaseModels(s.key).length > 1)!;
    const [first, second] = getSurfaceBaseModels(surface.key);
    const other = resolveBaseModel(surface.key) === first ? second : first;
    expect(pickSurfaceBaseModel(surface.key, undefined, other)).toBe(other);
  });

  it('ignores a last used base model from another surface', () => {
    const [a, b] = getSurfaces().filter((s) => getSurfaceBaseModels(s.key).length > 0);
    expect(pickSurfaceBaseModel(a.key, undefined, resolveBaseModel(b.key))).toBe(
      resolveBaseModel(a.key)
    );
  });
});
