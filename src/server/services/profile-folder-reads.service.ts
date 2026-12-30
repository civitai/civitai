import { Prisma } from '@prisma/client';
import { sql } from 'kysely';
import { CacheTTL } from '~/server/common/constants';
import { fromPrismaSql } from '~/server/db/prisma-sql-kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { REDIS_KEYS } from '~/server/redis/client';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import type { FolderItemType } from '~/server/services/profile-folder-guard';
import { isCollectionReadShared } from '~/server/services/collection-item-access';
import {
  publishedArticleSql,
  publishedModelSql,
  publishedPostSql,
} from '~/server/services/collection-cover-visibility';
import { countableImageSql } from '~/server/services/image-visibility.service';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { Flags } from '~/shared/utils/flags';
import {
  CollectionMode,
  CollectionReadConfiguration,
  CollectionType,
} from '~/shared/utils/prisma/enums';

export type FolderItemRef = { type: FolderItemType; id: number };
export type FolderCounts = {
  Model: number;
  Image: number;
  Article: number;
  Post: number;
  total: number;
};

type ItemRow = {
  modelId: number | null;
  imageId: number | null;
  articleId: number | null;
  postId: number | null;
};

const itemRef = (row: ItemRow): FolderItemRef | null =>
  row.modelId
    ? { type: CollectionType.Model as FolderItemType, id: row.modelId }
    : row.imageId
    ? { type: CollectionType.Image as FolderItemType, id: row.imageId }
    : row.articleId
    ? { type: CollectionType.Article as FolderItemType, id: row.articleId }
    : row.postId
    ? { type: CollectionType.Post as FolderItemType, id: row.postId }
    : null;

/** A folder card's order, cover first: showcased by `showcasedAt`, then the newest. */
export const folderCardOrder = (table?: string) => {
  const column = (name: string) => sql.ref(table ? `${table}.${name}` : name);
  return sql`${column('showcasedAt')} ASC NULLS LAST, ${column('id')} DESC`;
};

export const emptyFolderCounts = (): FolderCounts => ({
  Model: 0,
  Image: 0,
  Article: 0,
  Post: 0,
  total: 0,
});

/**
 * A folder's visible items by type and rating, and its card candidates in card order (showcased
 * oldest first, then newest), with their ratings: up to a card's worth at each rating, so the card
 * at any browsing level is among them.
 */
export type FolderLevelSummary = {
  levels: { type: FolderItemType; nsfwLevel: number; count: number }[];
  preview: (FolderItemRef & { nsfwLevel: number; showcased: boolean })[];
};

/**
 * Per folder, the same for every viewer: its accepted items anyone may see, counted by type and
 * rating, and its card candidates — the owner's showcased items (oldest first), else its newest.
 * Visibility is the add-to-collection gate for models, posts and articles and the signed-out
 * gallery's for images; rating (a post's is its `nsfwLevel`) is left to `folderSummaryAtLevel`. One statement: the joined set is
 * built once for both.
 */
export async function loadFolderLevelSummaries(folderIds: number[], db = kyselyRead) {
  const summaries = new Map<number, FolderLevelSummary>();
  if (!folderIds.length) return summaries;
  for (const id of folderIds) summaries.set(id, { levels: [], preview: [] });

  const { rows } = await fromPrismaSql<
    ItemRow & {
      kind: 'count' | 'preview';
      collectionId: number;
      type: FolderItemType;
      nsfwLevel: number;
      count: number;
      showcasedAt: Date | null;
    }
  >(Prisma.sql`
    WITH visible AS (
      SELECT ci.id, ci."collectionId", ci."modelId", ci."imageId", ci."articleId", ci."postId",
        ci."showcasedAt",
        COALESCE(m."nsfwLevel", i."nsfwLevel", a."nsfwLevel", p."nsfwLevel") AS "nsfwLevel",
        CASE WHEN m.id IS NOT NULL THEN 'Model' WHEN i.id IS NOT NULL THEN 'Image'
          WHEN a.id IS NOT NULL THEN 'Article' ELSE 'Post' END AS type
      FROM "CollectionItem" ci
      LEFT JOIN "Model" m ON m.id = ci."modelId" AND ${publishedModelSql}
      LEFT JOIN "Image" i ON i.id = ci."imageId"
        AND ${countableImageSql()}
        AND EXISTS (SELECT 1 FROM "Post" p WHERE p.id = i."postId" AND ${publishedPostSql})
      LEFT JOIN "Article" a ON a.id = ci."articleId" AND ${publishedArticleSql}
      LEFT JOIN "Post" p ON p.id = ci."postId" AND ${publishedPostSql}
      WHERE ci."collectionId" IN (${Prisma.join(folderIds)}) AND ci.status = 'ACCEPTED'
        AND (m.id IS NOT NULL OR i.id IS NOT NULL OR a.id IS NOT NULL OR p.id IS NOT NULL)
    )
    SELECT 'count' AS kind, "collectionId", type, "nsfwLevel", count(*)::int AS count,
      NULL::int AS "modelId", NULL::int AS "imageId", NULL::int AS "articleId",
      NULL::int AS "postId", NULL::timestamp AS "showcasedAt", 0 AS id
    FROM visible
    GROUP BY "collectionId", type, "nsfwLevel"
    UNION ALL
    SELECT 'preview', "collectionId", type, "nsfwLevel", 1, "modelId", "imageId", "articleId",
      "postId", "showcasedAt", id
    FROM (
      SELECT *, row_number() OVER (
          PARTITION BY "collectionId", "nsfwLevel"
          ORDER BY "showcasedAt" ASC NULLS LAST, id DESC
        ) AS rn
      FROM visible
    ) ranked
    WHERE rn <= ${profileFolderLimits.showcase}
    ORDER BY "collectionId", "showcasedAt" ASC NULLS LAST, id DESC
  `).execute(db);

  for (const row of rows) {
    const summary = summaries.get(row.collectionId);
    if (!summary) continue;
    const nsfwLevel = Number(row.nsfwLevel);
    if (row.kind === 'count') {
      summary.levels.push({ type: row.type, nsfwLevel, count: Number(row.count) });
      continue;
    }
    const ref = itemRef(row);
    if (ref) summary.preview.push({ ...ref, nsfwLevel, showcased: !!row.showcasedAt });
  }
  return summaries;
}

/** A level summary as a viewer at `browsingLevel` sees it: the same bitwise test the feeds use. */
export function folderSummaryAtLevel(summary: FolderLevelSummary, browsingLevel: number) {
  const counts = emptyFolderCounts();
  for (const { type, nsfwLevel, count } of summary.levels) {
    if (!Flags.intersects(nsfwLevel, browsingLevel)) continue;
    counts[type] += count;
    counts.total += count;
  }
  const candidates = summary.preview.filter(({ nsfwLevel }) =>
    Flags.intersects(nsfwLevel, browsingLevel)
  );
  // Once the viewer can see a showcased item, only showcased items are the card.
  const card = candidates.some(({ showcased }) => showcased)
    ? candidates.filter(({ showcased }) => showcased)
    : candidates;
  const preview = card
    .slice(0, profileFolderLimits.showcase)
    .map(({ type, id }): FolderItemRef => ({ type, id }));
  return { counts, preview };
}

/** Per folder: its item counts by type and the items its card shows, at the viewer's level. */
export async function getFolderSummaries(
  folderIds: number[],
  browsingLevel: number,
  db = kyselyRead
) {
  const levels = await loadFolderLevelSummaries(folderIds, db);
  return new Map(
    [...levels].map(([id, summary]) => [id, folderSummaryAtLevel(summary, browsingLevel)])
  );
}

function createFolderSummaryCache() {
  return createCachedObject<FolderLevelSummary & { id: number }>({
    key: REDIS_KEYS.CACHES.PROFILE_FOLDER_SUMMARIES,
    idKey: 'id',
    lookupFn: async (ids) => {
      const summaries = await loadFolderLevelSummaries(ids);
      return Object.fromEntries([...summaries].map(([id, summary]) => [id, { id, ...summary }]));
    },
    ttl: CacheTTL.sm,
    staleWhileRevalidate: false,
  });
}
let folderSummaryCache: ReturnType<typeof createFolderSummaryCache> | undefined;

/** The owner and moderators see every folder of a profile, and read its summaries live. */
export const seesAllFolders = ({
  userId,
  viewerId,
  isModerator,
}: {
  userId: number;
  viewerId?: number;
  isModerator?: boolean;
}) => viewerId === userId || !!isModerator;

/** The folders a profile's Folders tab may list. Visitors also lose the ones hidden in a row. */
export const listableFoldersWhere = ({ userId, seesAll }: { userId: number; seesAll: boolean }) =>
  ({
    userId,
    mode: CollectionMode.Folder,
    ...(seesAll ? {} : { read: CollectionReadConfiguration.Public }),
  } satisfies Prisma.CollectionWhereInput);

/**
 * `getFolderSummaries` for the viewer: the owner and moderators read it live, so their own adds,
 * removes and showcase picks show at once; visitors read the level summaries through a cache that
 * nothing busts, so their cards and counts trail the folder by up to `CacheTTL.sm`. Either way the
 * result is cut at the viewer's browsing level.
 */
export async function getViewerFolderSummaries(
  folderIds: number[],
  seesAll: boolean,
  browsingLevel: number
) {
  if (seesAll || !folderIds.length) return getFolderSummaries(folderIds, browsingLevel);
  const cached = await (folderSummaryCache ??= createFolderSummaryCache()).fetch(folderIds);
  return new Map(
    Object.values(cached).map(({ id, levels, preview }) => [
      id,
      folderSummaryAtLevel({ levels, preview }, browsingLevel),
    ])
  );
}

/**
 * One folder as this viewer may see it: the owner and moderators see every folder, visitors a
 * Public or Unlisted one (an Unlisted folder opens by link though no list shows it). Anything
 * else, including a collection that is not a folder or a folder of another profile, is not found.
 */
export async function getProfileFolder({
  folderId,
  userId,
  viewerId,
  isModerator,
  browsingLevel,
}: {
  folderId: number;
  userId: number;
  viewerId?: number;
  isModerator?: boolean;
  browsingLevel: number;
}) {
  const seesAll = seesAllFolders({ userId, viewerId, isModerator });
  // primary: only for the owner, whose edit is read back at once.
  const folder = await (viewerId === userId ? kyselyWrite : kyselyRead)
    .selectFrom('Collection')
    .select(['id', 'name', 'description', 'read', 'userId'])
    .where('id', '=', folderId)
    .where('userId', '=', userId)
    .where('mode', '=', CollectionMode.Folder)
    .executeTakeFirst();
  const visible = !!folder && (seesAll || isCollectionReadShared(folder.read));
  if (!folder || !visible) throw throwNotFoundError('Folder not found');

  const summary = (await getViewerFolderSummaries([folder.id], seesAll, browsingLevel)).get(
    folder.id
  );
  return {
    ...folder,
    counts: summary?.counts ?? emptyFolderCounts(),
    isOwner: viewerId === userId,
  };
}

const folderItemColumn = {
  Model: 'modelId',
  Image: 'imageId',
  Article: 'articleId',
  Post: 'postId',
} as const satisfies Record<FolderItemType, string>;

/** The caller's folders, newest first, each saying whether it holds this item. */
export async function getFoldersForItem({
  userId,
  type,
  id,
}: {
  userId: number;
  type: FolderItemType;
  id: number;
}) {
  const column = folderItemColumn[type];
  // primary: the picker reads back the save it just made.
  const rows = await kyselyWrite
    .selectFrom('Collection as c')
    .leftJoin('CollectionItem as ci', (join) =>
      join
        .onRef('ci.collectionId', '=', 'c.id')
        .on(`ci.${column}`, '=', id)
        .on('ci.status', '=', 'ACCEPTED')
    )
    .select(['c.id', 'c.name', 'c.read', 'ci.id as itemId'])
    .where('c.userId', '=', userId)
    .where('c.mode', '=', CollectionMode.Folder)
    .orderBy('c.id', 'desc')
    .execute();
  const folders = new Map<number, { id: number; name: string; read: string; contains: boolean }>();
  for (const row of rows) {
    const folder = folders.get(row.id);
    if (folder) folder.contains ||= row.itemId != null;
    else
      folders.set(row.id, {
        id: row.id,
        name: row.name,
        read: row.read,
        contains: row.itemId != null,
      });
  }
  return [...folders.values()];
}

/**
 * The owner's folder editor: every item with its collection item id. The card's showcased items
 * come first, in card order; the rest newest first.
 */
export async function getFolderItems({ folderId, userId }: { folderId: number; userId: number }) {
  // primary: the editor reads back its own adds and removes.
  const rows = await kyselyWrite
    .selectFrom('CollectionItem as ci')
    .innerJoin('Collection as c', 'c.id', 'ci.collectionId')
    .select(['ci.id', 'ci.modelId', 'ci.imageId', 'ci.articleId', 'ci.postId', 'ci.showcasedAt'])
    .where('ci.collectionId', '=', folderId)
    .where('c.userId', '=', userId)
    .where('c.mode', '=', CollectionMode.Folder)
    .where('ci.status', '=', 'ACCEPTED')
    .orderBy(folderCardOrder('ci'))
    .limit(profileFolderLimits.editorItems)
    .execute();
  return rows.flatMap((row) => {
    const ref = itemRef(row);
    return ref ? [{ ...ref, collectionItemId: row.id, showcased: !!row.showcasedAt }] : [];
  });
}
