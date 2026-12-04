import { describe, expect, it } from 'vitest';
import { offeredSearchTargets } from '~/components/AutocompleteSearch/autocomplete-filters';
import type { HiddenPreferencesState } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { filterPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';

// The header search's Songs target (docs/features/music.md, Top search bar).
describe('the Songs target', () => {
  const values = (music: boolean) =>
    offeredSearchTargets({ music, comicSearch: true }, true).map((target) => target.value);

  it('is offered with the music flag, and not without it', () => {
    expect(values(true)).toContain('songs');
    expect(values(false)).not.toContain('songs');
    // Control: the flag narrows Songs only.
    expect(values(false)).toContain('comics');
  });
});

const prefs = (hiddenUsers: number[]): HiddenPreferencesState => ({
  hiddenUsers: new Map(hiddenUsers.map((id) => [id, true])),
  blockRelations: new Map(),
  blockedByUsers: new Map(),
  hiddenTags: new Map(),
  hiddenModels: new Map(),
  hiddenModel3Ds: new Map(),
  hiddenImages: new Map(),
  moderatedHiddenImages: new Map(),
  hiddenLoading: false,
  moderatedTags: [],
  systemHiddenTags: new Map(),
});

describe('song hits and hidden preferences', () => {
  it("drops a hidden creator's song and keeps another creator's", () => {
    const song = (id: number, userId: number) => ({
      id,
      user: { id: userId },
      nsfwLevel: 1,
      tagIds: [],
    });
    const { items } = filterPreferences({
      type: 'songs',
      data: [song(1, 8), song(2, 9)],
      hiddenPreferences: prefs([8]),
      browsingLevel: 1,
      currentUser: null,
    } as never);
    expect(items.map((item) => item.id)).toEqual([2]);
  });
});
