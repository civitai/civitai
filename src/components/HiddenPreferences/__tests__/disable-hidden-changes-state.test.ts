import { describe, expect, it } from 'vitest';
import {
  buildHiddenPreferencesState,
  disableHiddenChangesState,
} from '~/components/HiddenPreferences/hidden-preferences-state';

/**
 * `disableHiddenChangesState` lets the model page's shell preload skip its second hidden-preferences
 * pass (`modelDetailMainImageFor`). That is only sound if, whenever it says "no", the state built
 * with `disableHidden` on is the state built with it off — pinned here on the builder itself.
 */

const base = {
  hiddenUsers: [{ id: 1, username: 'a' }],
  blockedUsers: [{ id: 2, username: 'b' }],
  blockedByUsers: [],
  hiddenModels: [{ id: 3, hidden: true }],
  hiddenModel3Ds: [],
  hiddenImages: [
    { id: 10, hidden: true },
    { id: 11, hidden: true, tagId: 55 },
  ],
  hiddenTags: [] as { id: number; name: string; hidden: boolean; nsfwLevel?: number }[],
};

const build = (data: typeof base, disableHidden: boolean) =>
  buildHiddenPreferencesState(data as never, {
    isModerator: false,
    disableHidden,
    excludedTagIds: [7],
    hiddenLoading: false,
  });

describe('disableHiddenChangesState', () => {
  it.each([
    ['no hidden tags', base],
    [
      'only tags that are not hidden',
      { ...base, hiddenTags: [{ id: 55, name: 'spiders', hidden: false, nsfwLevel: 4 }] },
    ],
  ])('%s: "no", and the state is the same either way', (_, data) => {
    expect(disableHiddenChangesState(data)).toBe(false);
    expect(build(data, true)).toEqual(build(data, false));
  });

  it('a hidden tag: "yes", and the state differs (control)', () => {
    const data = { ...base, hiddenTags: [{ id: 55, name: 'spiders', hidden: true }] };
    expect(disableHiddenChangesState(data)).toBe(true);
    expect(build(data, true)).not.toEqual(build(data, false));
  });
});
