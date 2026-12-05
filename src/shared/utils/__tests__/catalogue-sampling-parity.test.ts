import { describe, expect, it } from 'vitest';
import { baseModelRecords } from '~/shared/constants/basemodel.constants';
import { samplingFromGraph } from './graph-sampling';
import { catalogue } from '../../../../packages/civitai-shared/src/basemodel2';
import { data } from '../../../../packages/civitai-shared/src/catalogue/explicit/data';
import { FEW_STEP_BUILDS } from '../../../../packages/civitai-shared/src/catalogue/explicit/from-constants';

describe('sampling follows the generator', () => {
  it('every generating base model carries the sliders its form shows', () => {
    const mismatches: string[] = [];
    for (const b of baseModelRecords) {
      const today = samplingFromGraph(b.name);
      if (today === undefined) continue;
      const derived = catalogue.sampling(b.id);
      if (JSON.stringify(today) !== JSON.stringify(derived))
        mismatches.push(
          `${b.name}: today ${JSON.stringify(today)}, catalogue ${JSON.stringify(derived)}`
        );
    }
    expect(mismatches).toEqual([]);
  });

  it("each few-step build carries the sliders its versions get today, not its source's", () => {
    for (const build of FEW_STEP_BUILDS) {
      const row = data.baseModel.find((b) => b.key === build.name)!;
      for (const versionId of build.versionIds)
        expect(catalogue.sampling(row.id)).toEqual(samplingFromGraph(build.source, versionId));
      expect(catalogue.sampling(row.id)).not.toEqual(samplingFromGraph(build.source));
    }
  });

  it("a few-step label carries its own band, not its family's", () => {
    const id = (name: string) => baseModelRecords.find((b) => b.name === name)!.id;
    expect(catalogue.sampling(id('Krea 2 Turbo'))?.steps).toMatchObject({ max: 15 });
    expect(catalogue.sampling(id('Krea 2'))?.steps).toMatchObject({ max: 60 });
    // An API model with no sliders has no sampling.
    expect(catalogue.sampling(id('Grok'))).toBeNull();
  });
});
