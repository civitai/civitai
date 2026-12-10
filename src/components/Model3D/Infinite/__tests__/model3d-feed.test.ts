import { describe, expect, it } from 'vitest';
import { model3dSearchText } from '~/components/Model3D/Infinite/model3d-feed';

describe('model3dSearchText', () => {
  it('searches ?query= only while semanticModel3DSearch is on', () => {
    expect(model3dSearchText(true, 'dragon')).toBe('dragon');
    expect(model3dSearchText(false, 'dragon')).toBeUndefined();
    expect(model3dSearchText(undefined, 'dragon')).toBeUndefined();
    expect(model3dSearchText(true, undefined)).toBeUndefined();
  });
});
