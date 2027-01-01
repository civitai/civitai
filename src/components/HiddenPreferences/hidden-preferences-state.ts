import type { HiddenPreferenceTypes, HiddenTag } from '~/server/services/user-preferences.service';

/*
 * The viewer's hidden preferences as the filters read them (`HiddenPreferencesState`), built from
 * the `hiddenPreferences.getHidden` answer. Pure and React-free: `HiddenPreferencesProvider` builds
 * its context value with `buildHiddenPreferencesState`, and a server module that has to know what
 * the page will show (the model page's shell preload) builds the same value from the same answer.
 */

export type HiddenPreferencesState = {
  hiddenUsers: Map<number, boolean>;
  /** Blocks in either direction; also merged into `hiddenUsers`. Empty for moderators. */
  blockRelations: Map<number, boolean>;
  /** Creators who blocked the viewer, a subset of `blockRelations`. Empty for moderators. */
  blockedByUsers?: Map<number, boolean>;
  hiddenTags: Map<number, boolean>;
  hiddenModels: Map<number, boolean>;
  hiddenModel3Ds: Map<number, boolean>;
  hiddenImages: Map<number, boolean>;
  /** The `hiddenImages` hidden by the viewer's vote on a moderated tag they hide. */
  moderatedHiddenImages: Map<number, boolean>;
  hiddenLoading: boolean;
  moderatedTags: HiddenTag[];
  systemHiddenTags: Map<number, boolean>;
};

type UserRef = { id: number };

export function deriveHiddenUsers(
  data: { hiddenUsers: UserRef[]; blockedUsers: UserRef[]; blockedByUsers: UserRef[] },
  isModerator: boolean
) {
  const blocked = isModerator ? [] : [...data.blockedUsers, ...data.blockedByUsers];
  const toMap = (users: UserRef[]) => new Map(users.map((x): [number, boolean] => [x.id, true]));
  return {
    hiddenUsers: toMap([...data.hiddenUsers, ...blocked]),
    blockRelations: toMap(blocked),
    blockedByUsers: toMap(isModerator ? [] : data.blockedByUsers),
  };
}

/** Hidden images hidden by the viewer's vote on a moderated tag they hide. */
export function deriveModeratedHiddenImages(
  hiddenImages: { id: number; tagId?: number | null }[],
  hiddenTags: Map<number, boolean>,
  moderatedTags: { id: number }[]
) {
  const moderatedIds = new Set(moderatedTags.map((x) => x.id));
  return new Map(
    hiddenImages
      .filter((x) => x.tagId && hiddenTags.get(x.tagId) && moderatedIds.has(x.tagId))
      .map((x): [number, boolean] => [x.id, true])
  );
}

/**
 * Whether the viewer's `disableHidden` setting changes `buildHiddenPreferencesState`'s answer for
 * `data`: only when they hide a tag (it sets aside their hidden tags and the images hidden by them).
 */
export function disableHiddenChangesState(data: Pick<HiddenPreferenceTypes, 'hiddenTags'>) {
  return data.hiddenTags.some((x) => x.hidden);
}

/**
 * The context value `HiddenPreferencesProvider` gives its subtree for the (expanded) `getHidden`
 * answer `data`, the viewer's `disableHidden` browsing setting and the browsing-settings addons'
 * `excludedTagIds`.
 */
export function buildHiddenPreferencesState(
  data: HiddenPreferenceTypes,
  {
    isModerator,
    disableHidden,
    excludedTagIds,
    hiddenLoading,
  }: {
    isModerator: boolean;
    disableHidden: boolean;
    excludedTagIds: number[] | undefined;
    hiddenLoading: boolean;
  }
): HiddenPreferencesState {
  const moderatedTags = data.hiddenTags.filter((x) => !!x.nsfwLevel);
  const tags = new Map(
    data.hiddenTags.filter((x) => !disableHidden && x.hidden).map((x) => [x.id, true])
  );

  const images = new Map(
    data.hiddenImages.filter((x) => !x.tagId || tags.get(x.tagId)).map((x) => [x.id, true])
  );
  const moderatedHiddenImages = deriveModeratedHiddenImages(data.hiddenImages, tags, moderatedTags);

  const { hiddenUsers, blockRelations, blockedByUsers } = deriveHiddenUsers(data, isModerator);

  return {
    hiddenUsers,
    blockRelations,
    blockedByUsers,
    hiddenModels: new Map(data.hiddenModels.map((x) => [x.id, true])),
    hiddenModel3Ds: new Map(data.hiddenModel3Ds.map((x) => [x.id, true])),
    hiddenTags: tags,
    hiddenImages: images,
    moderatedHiddenImages,
    hiddenLoading,
    moderatedTags,
    systemHiddenTags: new Map((excludedTagIds ?? []).map((id) => [id, true])),
  };
}
