import { describe, expect, it } from 'vitest';
import { offeredSearchTargets } from '~/components/AutocompleteSearch/autocomplete-filters';
import { buildFeedSearchUrl } from '~/components/AutocompleteSearch/autocomplete-query';
import {
  feedSearchPathname,
  pageSearchFor,
  searchSectionFor,
} from '~/components/Search/search-target';

// The header search's 3D Models target: its dropdown answers from `semanticModel3DSearch.search`,
// and Enter lands on /3d-models, whose feed answers `?query=`.
describe('the 3D Models target', () => {
  const values = (semanticModel3DSearch: boolean) =>
    offeredSearchTargets({ semanticModel3DSearch, comicSearch: true }, true).map((t) => t.value);

  it('is offered with the semanticModel3DSearch flag, and not without it', () => {
    expect(values(true)).toContain('model3d');
    expect(values(false)).not.toContain('model3d');
    // Control: the flag narrows 3D Models only.
    expect(values(false)).toContain('comics');
  });

  it('lands a search on the /3d-models feed while the flag is on, and nowhere without it', () => {
    const on = { semanticModel3DSearch: true };
    const pathname = feedSearchPathname(on, 'model3d');
    expect(pathname).toBe('/3d-models');
    expect(buildFeedSearchUrl(pathname!, 'low poly dragon')).toBe(
      '/3d-models?query=low%20poly%20dragon'
    );
    expect(feedSearchPathname({}, 'model3d')).toBeUndefined();
  });

  // Justin, 2026-12-11: /3d-models gets the category picker every other section has.
  it('gives /3d-models the index search with the 3D Models target picked', () => {
    expect(pageSearchFor({ semanticModel3DSearch: true }, '/3d-models')).toBeUndefined();
    expect(searchSectionFor('/3d-models', { semanticModel3DSearch: true })).toBe('model3d');
    expect(searchSectionFor('/3d-models', {})).toBe('3d-models');
  });
});
