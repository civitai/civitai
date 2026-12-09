import { describe, expect, it } from 'vitest';
import { modelSlugPath, modelSlugRedirect, servedModelUrl } from '~/utils/string-helpers';

const own = { modelId: 5, modelName: 'Real Title', queryString: '' };

describe('modelSlugRedirect', () => {
  it('never redirects a model served the stand-in: a cached 308 to a slug would loop', () => {
    for (const currentSlug of [undefined, 'real-title'])
      expect(
        modelSlugRedirect({ ...own, servedFace: 'neutral', currentSlug, queryString: '?a=1' })
      ).toBeNull();
  });

  it('control: a model served its own name still gets its slug', () => {
    expect(modelSlugRedirect({ ...own, servedFace: 'own' })).toEqual({
      destination: '/models/5/real-title',
      permanent: true,
    });
    expect(modelSlugRedirect({ ...own, servedFace: 'own', currentSlug: 'old' })).toEqual({
      destination: '/models/5/real-title',
      permanent: false,
    });
    expect(modelSlugRedirect({ ...own, servedFace: 'own', currentSlug: 'real-title' })).toBeNull();
  });
});

describe('servedModelUrl', () => {
  it('has no slug for a neutral model, and keeps the version', () => {
    expect(
      servedModelUrl({ modelId: 5, modelName: 'X', servedFace: 'neutral', modelVersionId: 2 })
    ).toBe('/models/5?modelVersionId=2');
    expect(servedModelUrl({ modelId: 5, modelName: 'X', servedFace: 'own' })).toBe('/models/5/x');
  });

  it('is what a notification link uses for a hidden name', () => {
    expect(modelSlugPath({ modelId: 5, modelName: 'X', modelNameHidden: true })).toBe('/models/5');
  });
});
