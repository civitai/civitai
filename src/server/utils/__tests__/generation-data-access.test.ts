import { describe, expect, it } from 'vitest';
import {
  assertGenerationDataAccess,
  imageFeedInputForViewer,
  withoutCollectionItemMeta,
  withoutImageMetaIf,
  withoutProfileCoverMeta,
} from '~/server/utils/generation-data-access';
import {
  generationDataGateActive,
  generationDataSignInRequired,
} from '~/shared/utils/generation-data-access';

/** The one rule every gated read applies: signed out AND `generationDataRequiresLogin` on. */

const ON = { generationDataRequiresLogin: true };

// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('generationDataSignInRequired', () => {
  it.each([
    ['signed out, flag on', false, ON, true],
    ['signed out, flag off', false, {}, false],
    ['signed out, no flags', false, null, false],
    ['signed in, flag on', true, ON, false],
    ['signed in, flag off', true, {}, false],
  ] as const)('%s → %s', (_l, signedIn, features, expected) => {
    expect(generationDataSignInRequired({ signedIn, features })).toBe(expected);
  });

  it('the flag alone: generationDataGateActive', () => {
    expect(generationDataGateActive(ON)).toBe(true);
    expect(generationDataGateActive({})).toBe(false);
    expect(generationDataGateActive(null)).toBe(false);
  });
});

describe('assertGenerationDataAccess', () => {
  it('refuses only a signed-out viewer with the flag on, as UNAUTHORIZED', () => {
    expect(() => assertGenerationDataAccess({ user: undefined, features: ON })).toThrow(
      expect.objectContaining({ code: 'UNAUTHORIZED' })
    );
    expect(() => assertGenerationDataAccess({ user: undefined, features: {} })).not.toThrow();
    expect(() => assertGenerationDataAccess({ user: { id: 1 }, features: ON })).not.toThrow();
  });
});

describe('withoutImageMetaIf', () => {
  const image = { id: 1, url: 'u', meta: { prompt: 'a lighthouse at dusk' } };

  it('withheld: `meta` is null and nothing else changes', () => {
    expect(withoutImageMetaIf(true, image)).toEqual({ id: 1, url: 'u', meta: null });
    expect(image.meta).toEqual({ prompt: 'a lighthouse at dusk' });
  });

  it('not withheld: the same object', () => {
    expect(withoutImageMetaIf(false, image)).toBe(image);
  });
});

describe('withoutProfileCoverMeta', () => {
  const META = { prompt: 'a lighthouse at dusk' };
  it('drops `meta` from every cover the profile carries, and keeps the rest', () => {
    const profile = {
      userId: 5,
      coverImage: { id: 1, url: 'a', meta: META },
      defaultCoverImage: { id: 1, url: 'a', meta: META },
      sfwCoverImage: { id: 2, url: 'b', meta: META },
    };
    expect(withoutProfileCoverMeta(profile)).toEqual({
      userId: 5,
      coverImage: { id: 1, url: 'a', meta: null },
      defaultCoverImage: { id: 1, url: 'a', meta: null },
      sfwCoverImage: { id: 2, url: 'b', meta: null },
    });
  });

  it('leaves an absent cover absent', () => {
    expect(
      withoutProfileCoverMeta({ coverImage: null, defaultCoverImage: null, sfwCoverImage: null })
    ).toEqual({ coverImage: null, defaultCoverImage: null, sfwCoverImage: null });
  });
});

// image.getInfinite reads the input this returns (image.getImagesAsPostsInfinite read it too until
// its Node implementation was deleted; the Go feed service answers that procedure now).
describe('imageFeedInputForViewer', () => {
  const input = { limit: 10, include: ['cosmetics', 'metaSelect', 'tags'] };

  it('signed out, flag on: the input without metaSelect, everything else kept', () => {
    expect(imageFeedInputForViewer(input, { user: undefined, features: ON })).toEqual({
      limit: 10,
      include: ['cosmetics', 'tags'],
    });
    expect(input.include).toEqual(['cosmetics', 'metaSelect', 'tags']);
  });

  it.each([
    ['signed out, flag off', undefined, {}],
    ['signed in, flag on', { id: 1 }, ON],
  ] as const)('%s: the same input', (_l, user, features) => {
    expect(imageFeedInputForViewer(input, { user, features })).toBe(input);
  });
});

// Home blocks (Collection, Featured Collections) map their items through this for every viewer.
describe('withoutCollectionItemMeta', () => {
  const META = { prompt: 'a lighthouse at dusk' };

  it("drops an image item's meta and an article item's cover meta, and keeps the rest", () => {
    expect(
      withoutCollectionItemMeta({ id: 1, type: 'image', data: { id: 2, url: 'i', meta: META } })
    ).toEqual({ id: 1, type: 'image', data: { id: 2, url: 'i', meta: null } });
    expect(
      withoutCollectionItemMeta({
        id: 3,
        type: 'article',
        data: { id: 4, title: 't', coverImage: { id: 5, url: 'c', meta: META } },
      })
    ).toEqual({
      id: 3,
      type: 'article',
      data: { id: 4, title: 't', coverImage: { id: 5, url: 'c', meta: null } },
    });
  });

  it('leaves an item without image meta as it is', () => {
    const model = { id: 6, type: 'model', data: { id: 7, name: 'm' } };
    const coverless = { id: 8, type: 'article', data: { id: 9, coverImage: null } };
    expect(withoutCollectionItemMeta(model)).toBe(model);
    expect(withoutCollectionItemMeta(coverless)).toBe(coverless);
  });
});
