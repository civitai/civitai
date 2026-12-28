import { describe, expect, it } from 'vitest';

import type { HiddenPreferencesState } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { filterPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';

/**
 * The 'tags' branch is the viewer's hidden-tag filter for `useCategoryTags`. Since that hook
 * reads the viewer-independent `tag.getCategories`, the server no longer removes the viewer's
 * hidden tags — this filter is the only place they are removed. `getTags` used to remove two
 * things for a hidden tag id H: the tag H itself, and any tag whose TagsOnTags `Parent` is H.
 * The second needs `parentIds` on the tag, which `tag.getCategories` sends.
 */

const prefs = (hiddenTagIds: number[]): HiddenPreferencesState => ({
  hiddenUsers: new Map(),
  blockRelations: new Map(),
  hiddenTags: new Map(hiddenTagIds.map((id): [number, boolean] => [id, true])),
  hiddenModels: new Map(),
  hiddenModel3Ds: new Map(),
  hiddenImages: new Map(),
  hiddenLoading: false,
  moderatedTags: [],
  systemHiddenTags: new Map(),
  moderatedHiddenImages: new Map(),
});

const TAGS = [
  { id: 1, name: 'character', nsfwLevel: 1 },
  { id: 2, name: 'style', nsfwLevel: 1, parentIds: [50] },
  { id: 3, name: 'concept', nsfwLevel: 1, parentIds: [60, 61] },
];

const run = (hiddenTagIds: number[]) =>
  filterPreferences({
    type: 'tags',
    data: TAGS,
    hiddenPreferences: prefs(hiddenTagIds),
    browsingLevel: 1,
    currentUser: null as never,
    canViewNsfw: true,
  });

const ids = (r: ReturnType<typeof run>) => (r.items as { id: number }[]).map((t) => t.id);

describe("filterPreferences 'tags': the viewer's hidden tags", () => {
  it('keeps every tag when nothing is hidden', () => {
    expect(ids(run([]))).toEqual([1, 2, 3]);
  });

  it('drops a tag the viewer hid', () => {
    const r = run([1]);
    expect(ids(r)).toEqual([2, 3]);
    expect(r.hidden.tags).toBe(1);
  });

  it('drops a tag whose Parent the viewer hid (any of several parents)', () => {
    expect(ids(run([50]))).toEqual([1, 3]);
    expect(ids(run([61]))).toEqual([1, 2]);
    const r = run([50, 60]);
    expect(ids(r)).toEqual([1]);
    expect(r.hidden.tags).toBe(2);
  });

  it('ignores a hidden id that is neither the tag nor one of its parents', () => {
    expect(ids(run([999]))).toEqual([1, 2, 3]);
  });
});
