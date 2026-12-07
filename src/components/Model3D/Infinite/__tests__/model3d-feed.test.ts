import { describe, expect, it } from 'vitest';
import {
  model3dBrowsingLevel,
  model3dSearchText,
} from '~/components/Model3D/Infinite/model3d-feed';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

describe('model3dSearchText', () => {
  it('searches ?query= only while semanticModel3DSearch is on', () => {
    expect(model3dSearchText(true, 'dragon')).toBe('dragon');
    expect(model3dSearchText(false, 'dragon')).toBeUndefined();
    expect(model3dSearchText(undefined, 'dragon')).toBeUndefined();
    expect(model3dSearchText(true, undefined)).toBeUndefined();
  });
});

describe('model3dBrowsingLevel', () => {
  it('caps the green domain at PG unless the viewer includes PG-13', () => {
    const browsingLevel = allBrowsingLevelsFlag;
    expect(model3dBrowsingLevel({ browsingLevel, domainColor: 'green', includePG13: false })).toBe(
      publicBrowsingLevelsFlag
    );
    expect(model3dBrowsingLevel({ browsingLevel, domainColor: 'green', includePG13: true })).toBe(
      browsingLevel
    );
    expect(model3dBrowsingLevel({ browsingLevel, domainColor: 'red', includePG13: false })).toBe(
      browsingLevel
    );
  });
});
