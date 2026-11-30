import { Prisma } from '@prisma/client';

type Viewer = { id?: number | null; isModerator?: boolean | null } | null | undefined;

/**
 * Whether `viewer` may see something restricted to its owner and moderators.
 * Fails closed: no viewer, a viewer without an id, or no owner all read as hidden.
 */
export function canViewOwnerOnly(ownerId: number | null | undefined, viewer?: Viewer): boolean {
  if (viewer?.isModerator) return true;

  const viewerId = Number(viewer?.id);
  const owner = Number(ownerId);
  return Number.isInteger(viewerId) && viewerId > 0 && viewerId === owner;
}

/**
 * Whether `viewer` may see a model flagged `poi`: moderators and the model's owner only.
 * SQL twin: `poiModelVisibleSql`.
 */
export function canViewPoiModel(
  poi: boolean | null | undefined,
  ownerId: number | null | undefined,
  viewer?: Viewer
): boolean {
  if (!poi) return true;
  return canViewOwnerOnly(ownerId, viewer);
}

/**
 * `canViewPoiModel` as a SQL condition on the "Model" row aliased `model`.
 * A viewer with no id yields a statement that names no user, so a shared query cache can hold it.
 */
export function poiModelVisibleSql(model: string, viewer?: Viewer): Prisma.Sql {
  if (viewer?.isModerator) return Prisma.sql`TRUE`;

  const m = Prisma.raw(`"${model}"`);
  const viewerId = Number(viewer?.id);
  if (!Number.isInteger(viewerId) || viewerId <= 0) return Prisma.sql`(${m}.poi IS NOT TRUE)`;
  return Prisma.sql`(${m}.poi IS NOT TRUE OR ${m}."userId" = ${viewerId})`;
}

/**
 * Whether `viewer` may see a post on `model`, or its images: as `canViewPoiModel`, and also when the
 * viewer wrote the post (owners always see their own media). The model's own gallery stays its
 * owner's. SQL twin: `postModelVisibleSql`.
 */
export function canViewPostOnModel(
  model: { poi?: boolean | null; userId?: number | null },
  postAuthorId: number | null | undefined,
  viewer?: Viewer
): boolean {
  return canViewPoiModel(model.poi, model.userId, viewer) || canViewOwnerOnly(postAuthorId, viewer);
}

/** `canViewPostOnModel` as a SQL condition; `post` is the "Post" row's alias. A post on no model passes. */
export function postModelVisibleSql(post: string, viewer?: Viewer): Prisma.Sql {
  const p = Prisma.raw(`"${post}"`);
  const onVisibleModel = Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = ${p}."modelVersionId" AND NOT ${poiModelVisibleSql('pm', viewer)}
  )`;
  const viewerId = Number(viewer?.id);
  if (viewer?.isModerator || !Number.isInteger(viewerId) || viewerId <= 0) return onVisibleModel;
  return Prisma.sql`(${p}."userId" = ${viewerId} OR ${onVisibleModel})`;
}

/**
 * `poiModelVisibleSql` for a query where the viewer is a row (`viewerIdColumn`), not a parameter.
 * Moderator status is not looked up, so a moderator is treated as a stranger.
 */
export function poiModelVisibleToColumnSql(model: string, viewerIdColumn: string): string {
  return `("${model}".poi IS NOT TRUE OR "${model}"."userId" = ${viewerIdColumn})`;
}

/** `postModelVisibleSql` for a viewer that is a row (`viewerIdColumn`); moderators as strangers. */
export function postModelVisibleToColumnSql(post: string, viewerIdColumn: string): string {
  const visible = poiModelVisibleToColumnSql('pm', viewerIdColumn);
  return `("${post}"."userId" = ${viewerIdColumn} OR NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "${post}"."modelVersionId" AND NOT ${visible}
  ))`;
}
