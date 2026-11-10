import { describe, expect, it } from 'vitest';
import { ecosystemById } from '~/shared/constants/basemodel.constants';
import { getEcosystemsForWorkflow, workflowOptions } from '~/shared/generation/config/workflows';
import { getSelectableBaseModels } from '@civitai/shared/basemodel2';
import { familyKeyFor, normalizeSelection } from '../base-model';
import { ecosystemKeyForBaseModel } from '../checkpoint';

describe('the family key derived from the base model', () => {
  // `legacyEcosystemKey` is rendered from the constants into data.ts: a split base model added
  // there without a re-render would get its surface's key.
  it("agrees with the constants' ecosystem for every base model they file", () => {
    const differing = getSelectableBaseModels(true)
      .map((b) => b.key)
      .filter((key) => {
        const ecosystem = ecosystemKeyForBaseModel(key);
        return ecosystem && familyKeyFor(key) !== ecosystem;
      });
    expect(differing).toEqual([]);
  });

  // A split base model without its legacy key would land on its surface's arm, or none.
  it('round-trips every key a workflow offers through a base model', () => {
    const keys = new Set(
      workflowOptions.flatMap((w) =>
        getEcosystemsForWorkflow(w.id).map((id) => ecosystemById.get(id)?.key)
      )
    );
    keys.delete(undefined);
    const broken = [...keys].filter((key) => familyKeyFor(key) !== key);
    expect(broken).toEqual([]);
  });
});

describe('normalizeSelection', () => {
  it('reads an ecosystem key, sent alone, as its base model', () => {
    expect(normalizeSelection({ ecosystem: 'SDXL' })).toMatchObject({
      baseModel: 'SDXL 1.0',
      ecosystem: 'SDXL',
    });
    expect(normalizeSelection({ ecosystem: 'Flux2Klein_4B' })).toMatchObject({
      baseModel: 'Flux.2 Klein 4B',
    });
  });

  // Older params carry the ecosystem key in the legacy `baseModel` field as well.
  it('prefers a base model key, then `ecosystem`, then a legacy `baseModel`', () => {
    expect(normalizeSelection({ baseModel: 'SDXL Lightning', ecosystem: 'SDXL' })).toMatchObject({
      baseModel: 'SDXL Lightning',
      ecosystem: 'SDXL',
    });
    expect(normalizeSelection({ baseModel: 'SD1', ecosystem: 'Flux1' })).toMatchObject({
      baseModel: 'Flux.1 D',
    });
    expect(normalizeSelection({ baseModel: 'SD1' })).toMatchObject({ baseModel: 'SD 1.5' });
  });
});
