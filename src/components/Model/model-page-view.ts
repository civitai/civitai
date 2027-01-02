import { ModelStatus } from '~/shared/utils/prisma/enums';

/*
 * What the model page (`/models/[id]/[[...slug]]`) shows a viewer, outside React: whether it shows
 * the model at all, and which of its versions. The page decides with these, and so does the server
 * when it has to know what the page will show before it renders (the static shell's page data,
 * which names the page's main image).
 */

type PageModel = {
  status: string;
  deletedAt?: Date | string | null;
  user: { id: number };
  modelVersions: unknown[];
};

/** A model its owner deleted: the page says so, or is a NotFound (`modelPageAccess`). */
export function isModelPageDeleted(model: Pick<PageModel, 'deletedAt' | 'status'>) {
  return !!model.deletedAt && model.status === ModelStatus.Deleted;
}

/**
 * Whether the page shows the model (`shown`), says its owner removed it (`removed`), or is a
 * NotFound (`notFound`), for the viewer:
 *
 *  - a moderator: always `shown`;
 *  - its creator: `notFound` when it is deleted, else `shown` (unpublished or versionless too);
 *  - anyone else: `removed` when it is deleted; `notFound` when it is unpublished, has no versions,
 *    or its creator is in a block with the viewer; else `shown`.
 */
export function modelPageAccess({
  model,
  isOwner,
  isModerator,
  blockedUserIds,
}: {
  model: PageModel;
  /** The creator, or a moderator. */
  isOwner: boolean;
  isModerator: boolean;
  /** `hiddenPreferences.getHidden`'s `blockedUsers`. */
  blockedUserIds: number[];
}): 'shown' | 'removed' | 'notFound' {
  const modelDeleted = isModelPageDeleted(model);
  const modelNotVisible =
    !isOwner &&
    !isModerator &&
    (model.status !== ModelStatus.Published || !model.modelVersions.length);
  const isBlocked = blockedUserIds.includes(model.user.id);

  if (modelDeleted && !isOwner && !isModerator) return 'removed';
  if ((modelDeleted || modelNotVisible || isBlocked) && !isModerator) return 'notFound';
  return 'shown';
}

type PageVersion = { id: number; status: string };

/** The versions the page lists: every version to the owner and moderators, the published ones to others. */
export function modelPageVersions<TVersion extends PageVersion>(
  versions: TVersion[] | undefined,
  { isOwner }: { isOwner: boolean }
): TVersion[] {
  return !isOwner
    ? versions?.filter((v) => v.status === ModelStatus.Published) ?? []
    : versions ?? [];
}

/**
 * The rating gate the page puts the model behind (`Gated`, decided by `decideGatedState`). The
 * owner and moderators (`isOwner`) bypass an unrated model's gate.
 */
export function modelPageGate(
  model: { nsfwLevel: number; nsfw: boolean; hasSfwFace?: boolean | null },
  { isOwner }: { isOwner: boolean }
) {
  return {
    contentNsfwLevel: model.nsfwLevel,
    nsfw: model.nsfw && !model.hasSfwFace,
    bypassRating: isOwner,
  };
}

/**
 * The version id the page asks for: the URL's `modelVersionId` (the first one if repeated), else
 * the first of the model's versions. `NaN` when there is neither.
 */
export function modelPageVersionId(
  queryVersionId: string | string[] | undefined,
  allVersions: { id: number }[] | undefined
) {
  return Number(
    (Array.isArray(queryVersionId) ? queryVersionId[0] : queryVersionId) ?? allVersions?.[0]?.id
  );
}

/**
 * The version the page shows: the one `modelVersionId` names when it is `listed`, else the first of
 * them. The querystring is the source of truth — derived, never mirrored into state, so an in-page
 * link to a sibling version is not snapped back.
 */
export function selectModelPageVersion<TVersion extends PageVersion>(
  listed: TVersion[],
  modelVersionId: number
): TVersion | null {
  return listed.find((version) => version.id === modelVersionId) ?? listed[0] ?? null;
}
