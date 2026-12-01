import { sql } from 'kysely';
import { CacheTTL } from '~/server/common/constants';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { REDIS_KEYS } from '~/server/redis/client';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import type { FolderItemType } from '~/server/services/profile-folder-guard';
import { isCollectionReadShared } from '~/server/services/collection-item-access';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { CollectionMode, CollectionType } from '~/shared/utils/prisma/enums';

export type FolderItemRef = { type: FolderItemType; id: number };
export type FolderCounts = { Model: number; Image: number; Article: number; total: number };
export type FolderSummary = { counts: FolderCounts; preview: FolderItemRef[] };

type ItemRow = {
  modelId: number | null;
  imageId: number | null;
  articleId: number | null;
};

const itemRef = (row: ItemRow): FolderItemRef | null =>
  row.modelId
    ? { type: CollectionType.Model as FolderItemType, id: row.modelId }
    : row.imageId
    ? { type: CollectionType.Image as FolderItemType, id: row.imageId }
    : row.articleId
    ? { type: CollectionType.Article as FolderItemType, id: row.articleId }
    : null;

/** A folder card's order, cover first: showcased by `showcasedAt`, then the newest. */
export const folderCardOrder = (table?: string) => {
  const column = (name: string) => sql.ref(table ? `${table}.${name}` : name);
  return sql`${column('showcasedAt')} ASC NULLS LAST, ${column('id')} DESC`;
};

const emptyCounts = (): FolderCounts => ({ Model: 0, Image: 0, Article: 0, total: 0 });

/**
 * Per folder: its item counts by type, and the items its card shows. The card shows the owner's
 * showcased items (oldest first); a folder with none shows its newest items instead.
 */
export async function getFolderSummaries(folderIds: number[], db = kyselyRead) {
  const summaries = new Map<number, FolderSummary>();
  if (!folderIds.length) return summaries;
  for (const id of folderIds) summaries.set(id, { counts: emptyCounts(), preview: [] });

  const [counts, preview] = await Promise.all([
    sql<{ collectionId: number; models: number; images: number; articles: number }>`
      SELECT "collectionId",
        count(*) FILTER (WHERE "modelId" IS NOT NULL)::int AS models,
        count(*) FILTER (WHERE "imageId" IS NOT NULL)::int AS images,
        count(*) FILTER (WHERE "articleId" IS NOT NULL)::int AS articles
      FROM "CollectionItem"
      WHERE "collectionId" IN (${sql.join(folderIds)}) AND status = 'ACCEPTED'
      GROUP BY "collectionId"
    `.execute(db),
    sql<ItemRow & { collectionId: number; showcasedAt: Date | null }>`
      SELECT "collectionId", "modelId", "imageId", "articleId", "showcasedAt"
      FROM (
        SELECT "collectionId", "modelId", "imageId", "articleId", "showcasedAt",
          row_number() OVER (
            PARTITION BY "collectionId"
            ORDER BY ${folderCardOrder()}
          ) AS rn
        FROM "CollectionItem"
        WHERE "collectionId" IN (${sql.join(folderIds)}) AND status = 'ACCEPTED'
          AND ("modelId" IS NOT NULL OR "imageId" IS NOT NULL OR "articleId" IS NOT NULL)
      ) ranked
      WHERE rn <= ${profileFolderLimits.showcase}
      ORDER BY "collectionId", rn
    `.execute(db),
  ]);

  for (const row of counts.rows) {
    const summary = summaries.get(row.collectionId);
    if (!summary) continue;
    summary.counts = {
      Model: Number(row.models),
      Image: Number(row.images),
      Article: Number(row.articles),
      total: Number(row.models) + Number(row.images) + Number(row.articles),
    };
  }
  // Rows come showcased first: once a folder has a showcased item, only those are its card.
  const hasShowcase = new Set<number>();
  for (const row of preview.rows) {
    const summary = summaries.get(row.collectionId);
    const ref = itemRef(row);
    if (!summary || !ref) continue;
    if (row.showcasedAt) hasShowcase.add(row.collectionId);
    else if (hasShowcase.has(row.collectionId)) continue;
    summary.preview.push(ref);
  }
  return summaries;
}

function createFolderSummaryCache() {
  return createCachedObject<FolderSummary & { id: number }>({
    key: REDIS_KEYS.CACHES.PROFILE_FOLDER_SUMMARIES,
    idKey: 'id',
    lookupFn: async (ids) => {
      const summaries = await getFolderSummaries(ids);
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

/**
 * `getFolderSummaries` for the viewer: the owner and moderators read it live, so their own adds,
 * removes and showcase picks show at once; visitors read it through a cache that nothing busts,
 * so their cards and counts trail the folder by up to `CacheTTL.sm`.
 */
export async function getViewerFolderSummaries(folderIds: number[], seesAll: boolean) {
  if (seesAll || !folderIds.length) return getFolderSummaries(folderIds);
  const cached = await (folderSummaryCache ??= createFolderSummaryCache()).fetch(folderIds);
  return new Map(Object.values(cached).map(({ id, counts, preview }) => [id, { counts, preview }]));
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
}: {
  folderId: number;
  userId: number;
  viewerId?: number;
  isModerator?: boolean;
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

  const summary = (await getViewerFolderSummaries([folder.id], seesAll)).get(folder.id);
  return { ...folder, counts: summary?.counts ?? emptyCounts(), isOwner: viewerId === userId };
}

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
  const column = type === 'Model' ? 'modelId' : type === 'Image' ? 'imageId' : 'articleId';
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
    .select(['ci.id', 'ci.modelId', 'ci.imageId', 'ci.articleId', 'ci.showcasedAt'])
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
