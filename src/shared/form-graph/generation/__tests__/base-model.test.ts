import { describe, expect, it } from 'vitest';
import { ecosystemById } from '~/shared/constants/basemodel.constants';
import { getEcosystemsForWorkflow, workflowOptions } from '~/shared/generation/config/workflows';
import { isWorkflowAvailableFor } from '~/shared/generation/config/workflow-availability';
import { normalizeSelection } from '../base-model';

describe('older params naming an ecosystem key', () => {
  // Stored params, presets and links name the old ecosystem key: each one a workflow offered must
  // still land on a base model that offers that workflow, or a remix lands on another workflow.
  it('read every key a workflow offered as a base model offering that workflow', () => {
    const broken = workflowOptions.flatMap((w) =>
      getEcosystemsForWorkflow(w.id)
        .map((id) => ecosystemById.get(id)?.key)
        .filter((key): key is string => !!key)
        .filter((key) => {
          const { baseModel } = normalizeSelection({ ecosystem: key });
          return typeof baseModel !== 'string' || !isWorkflowAvailableFor(w.id, baseModel);
        })
        .map((key) => `${w.id} × ${key}`)
    );
    expect(broken).toEqual([]);
  });
});

describe('normalizeSelection', () => {
  it('reads an ecosystem key, sent alone, as its base model', () => {
    expect(normalizeSelection({ ecosystem: 'SDXL' })).toEqual({ baseModel: 'SDXL 1.0' });
    expect(normalizeSelection({ ecosystem: 'Flux2Klein_4B' })).toEqual({
      baseModel: 'Flux.2 Klein 4B',
    });
  });

  // Older params carry the ecosystem key in the legacy `baseModel` field as well.
  it('prefers a base model key, then `ecosystem`, then a legacy `baseModel`', () => {
    expect(normalizeSelection({ baseModel: 'SDXL Lightning', ecosystem: 'SDXL' })).toEqual({
      baseModel: 'SDXL Lightning',
    });
    expect(normalizeSelection({ baseModel: 'SD1', ecosystem: 'Flux1' })).toEqual({
      baseModel: 'Flux.1 D',
    });
    expect(normalizeSelection({ baseModel: 'SD1' })).toEqual({ baseModel: 'SD 1.5' });
  });
});
