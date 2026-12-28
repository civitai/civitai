import type { TagsOnTagsType, TagType } from '~/shared/utils/prisma/enums';
import { TRPCError } from '@trpc/server';
import { constants } from '~/server/common/constants';
import type { Context, ProtectedContext } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import type {
  AddTagVotesSchema,
  AdjustTagsSchema,
  DeleteTagsSchema,
  GetTagByNameInput,
  GetTagsInput,
  GetTrendingTagsSchema,
  GetVotableTagsSchema,
  RemoveTagVotesSchema,
} from '~/server/schema/tag.schema';
import { canViewerOpenModel } from '~/server/services/model-visibility.service';
import { isSessionOrFullUserKey, ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { getHomeExcludedTags } from '~/server/services/system-cache';
import {
  addTags,
  addTagVotes,
  deleteTags,
  disableTags,
  getTags,
  getTagWithModelCount,
  getVotableTags,
  removeTagVotes,
} from '~/server/services/tag.service';
import { throwDbError } from '~/server/utils/errorHandling';
import {
  assertPaginationDepth,
  DEFAULT_PAGE_SIZE,
  getPagination,
  getPagingData,
  takeIdCursorPage,
} from '~/server/utils/pagination-helpers';

export const getTagWithModelCountHandler = ({ input: { name } }: { input: GetTagByNameInput }) => {
  try {
    return getTagWithModelCount({ name });
  } catch (error) {
    throw throwDbError(error);
  }
};

type TagListItem = Awaited<ReturnType<typeof getTags>>['items'][number];

export const getAllTagsHandler = async ({ input, ctx }: { input?: GetTagsInput; ctx: Context }) => {
  try {
    const { limit = DEFAULT_PAGE_SIZE, page, cursor } = input || {};
    const { take, skip } = getPagination(limit, page);
    if (cursor === undefined) assertPaginationDepth({ take, skip, page });

    if (
      input?.modelId &&
      !(await canViewerOpenModel(input.modelId, ctx.user, { owner: ownerOrModeratorViewer(ctx) }))
    )
      return getPagingData({ items: [] as TagListItem[] }, take, page);

    const results = await getTags({
      ...input,
      take: cursor === undefined ? take : limit + 1,
      skip: cursor === undefined ? skip : undefined,
      includeAdminTags: ctx.features.adminTags,
    });

    return cursor === undefined
      ? getPagingData(results, take, page)
      : takeIdCursorPage(results.items, limit);
  } catch (error) {
    throw throwDbError(error);
  }
};

type ManageableTagRow = {
  id: number;
  name: string;
  type: TagType;
  target: string[];
  createdAt: Date;
  modelCount: number;
  imageCount: number;
  postCount: number;
};
type TagRelationshipRow = { fromId: number; toId: number; type: TagsOnTagsType; fromName: string };
export const getManagableTagsHandler = async () => {
  const resultsRaw = await dbRead.$queryRaw<ManageableTagRow[]>`
    SELECT
      t.id,
      t.name,
      t.type,
      t.target,
      t."createdAt",
      COALESCE(m."modelCount", 0) AS "modelCount",
      COALESCE(m."imageCount", 0) AS "imageCount",
      COALESCE(m."postCount", 0) AS "postCount"
    FROM "Tag" t
    LEFT JOIN "TagMetric" m ON m."tagId" = t.id AND m.timeframe = 'AllTime'::"MetricTimeframe"
  `;

  const relationships = await dbRead.$queryRaw<TagRelationshipRow[]>`
    SELECT
      "fromTagId" as "fromId",
      "toTagId" as "toId",
      r.type,
      t.name AS "fromName"
    FROM "TagsOnTags" r
    JOIN "Tag" t ON t.id = r."fromTagId"
  `;

  const results = resultsRaw.map((x) => ({
    ...x,
    tags: relationships
      .filter((r) => r.toId === x.id)
      .map((r) => ({ id: r.toId, name: r.fromName, relationship: r.type })),
  }));

  return results;
};

export const getTrendingTagsHandler = async ({ input }: { input: GetTrendingTagsSchema }) => {
  const { items } = await getTags({
    ...input,
    take: input.limit ?? constants.tagFilterDefaults.trendingTagsLimit,
  });

  return items;
};

export const getVotableTagsHandler = async ({
  input,
  ctx,
}: {
  input: GetVotableTagsSchema;
  ctx: Context;
}) => {
  try {
    const results = await getVotableTags({
      ...input,
      userId: ownerOrModeratorViewer(ctx)?.id,
      isModerator: actsAsModerator(ctx),
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
    });

    return results;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const addTagVotesHandler = async ({
  input,
  ctx,
}: {
  input: AddTagVotesSchema;
  ctx: ProtectedContext;
}) => {
  try {
    await addTagVotes({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      csamReview: !!ctx.features?.csamReports,
    });
  } catch (error) {
    throw throwDbError(error);
  }
};

export const removeTagVotesHandler = async ({
  input,
  ctx,
}: {
  input: RemoveTagVotesSchema;
  ctx: ProtectedContext;
}) => {
  try {
    await removeTagVotes({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      csamReview: !!ctx.features?.csamReports,
    });
  } catch (error) {
    throw throwDbError(error);
  }
};

export const addTagsHandler = async ({ input }: { input: AdjustTagsSchema }) => {
  try {
    await addTags(input);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const disableTagsHandler = async ({
  input,
  ctx,
}: {
  input: AdjustTagsSchema;
  ctx: ProtectedContext;
}) => {
  try {
    await disableTags({ ...input, csamReview: !!ctx.features?.csamReports });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const deleteTagsHandler = async ({ input }: { input: DeleteTagsSchema }) => {
  try {
    await deleteTags(input);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getHomeExcludedTagsHandler = async () => {
  try {
    const tags = await getHomeExcludedTags();
    return tags;
  } catch (error) {
    throw throwDbError(error);
  }
};
