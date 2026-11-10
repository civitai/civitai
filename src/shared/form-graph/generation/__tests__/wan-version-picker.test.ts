import { describe, expect, it } from 'vitest';
import { familyKeyFor } from '../base-model';
import { ecosystemToVersionDef, wanBaseModelFor, wanVersionDefs } from '../video/wan.graph';

describe('the Wan version picker', () => {
  // A version whose key has no base model would make its button do nothing.
  it('sets a base model of that version for every version and workflow', () => {
    const broken = wanVersionDefs.flatMap((def) =>
      ['txt2vid', 'img2vid'].flatMap((workflow) => {
        const baseModel = wanBaseModelFor(def.version, workflow);
        const version = ecosystemToVersionDef.get(familyKeyFor(baseModel) ?? '')?.version;
        return version === def.version ? [] : [`${def.version} ${workflow} -> ${baseModel}`];
      })
    );
    expect(broken).toEqual([]);
  });

  it('opens 2.1 image-to-video on its default 480p build, not text-to-video', () => {
    expect(wanBaseModelFor('v2.1', 'img2vid')).toBe('Wan Video 14B i2v 480p');
    expect(wanBaseModelFor('v2.1', 'txt2vid')).toBe('Wan Video 14B t2v');
  });
});
