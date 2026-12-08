import { sql } from '@civitai/db/kysely';
import type { Kysely, Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { REDIS_KEYS } from '@civitai/redis';
import type { TagSource } from '@civitai/db-schema/enums';
import { NsfwLevel } from '@civitai/shared';
import {
  liveMinorTagOnClearedImageSql,
  MINOR_TAGS_DISABLED_ACTIVITY,
  type MinorTagsDisabledKind,
} from '@civitai/shared/minor-review-activity';
import { notWithheldImage } from './withheld-write';
import { dbRead, dbWrite } from './db';
import { getRedis } from './redis';
import { syncSearchIndexBulk } from './search-index';
import { queueDocumentsForImageMinorChanges } from './image-models-reindex';
import { bustImageTagCaches } from './cache';
import { bustAfterWrite } from './bust-after-write';
import { invalidateThumbnails } from './thumbnail-cache';
import { bustProfilePictures } from './profile-picture-cache';
import { evictHomeBlocks } from './home-blocks';

// Unset fields stay NULL; upsert_tag_on_image preserves the existing value on conflict — so a flip can pass
// just { imageId, tagId, disabled, needsReview } without clobbering source/confidence.
export type TagOnImageArgs = {
  imageId: number;
  tagId: number;
  source?: TagSource;
  confidence?: number;
  automated?: boolean;
  disabled?: boolean;
  needsReview?: boolean;
};

type TagRule = { fromId: number; toId: number; type: string };

// Reads the main app's system:tag-rules cache; falls back to the table on a miss WITHOUT repopulating (the
// main app owns the cache).
async function getTagRules(): Promise<TagRule[]> {
  try {
    const cached = await getRedis().get(REDIS_KEYS.SYSTEM.TAG_RULES);
    if (cached) return JSON.parse(cached) as TagRule[];
  } catch {
    // cache miss / unexpected value — fall back to the source table
  }
  const rows = await dbRead
    .selectFrom('TagsOnTags')
    .select(['fromTagId as fromId', 'toTagId as toId', 'type'])
    .where('type', 'in', ['Replace', 'Append'])
    .execute();
  return rows.map((r) => ({ fromId: r.fromId, toId: r.toId, type: String(r.type) }));
}

function applyTagRules(args: TagOnImageArgs[], rules: TagRule[]): TagOnImageArgs[] {
  let applied = [...args];
  for (const rule of rules) {
    const next: TagOnImageArgs[] = [];
    for (const tag of applied) {
      if (tag.tagId === rule.toId) {
        if (rule.type === 'Replace') {
          next.push({ ...tag, tagId: rule.fromId });
        } else {
          next.push(tag);
          next.push({ ...tag, tagId: rule.fromId, confidence: 70, source: 'Computed' });
        }
      } else {
        next.push(tag);
      }
    }
    applied = next;
  }
  const seen = new Map<string, TagOnImageArgs>();
  for (const t of applied) {
    const key = `${t.imageId}-${t.tagId}`;
    if (!seen.has(key)) seen.set(key, t);
  }
  return [...seen.values()];
}

export type WithheldFor = { csamReview: boolean };

/**
 * With `withheldFor`, each row re-checks inside the write that its image is not withheld from that
 * moderator, so an image withheld after the caller's check keeps its tags as they were.
 */
export async function upsertTagsOnImageNew(
  args: TagOnImageArgs[],
  { withheldFor }: { withheldFor?: WithheldFor } = {}
): Promise<void> {
  if (!args.length) return;
  const items = await withTagRules(args);
  await writeTagRows(dbWrite, items, { withheldFor });
  await afterTagWrite(items);
}

/**
 * A moderator ruled these images do not show a minor: disable their live minor-related tags, so a
 * tag nobody can see in the tag list stops hiding the image. The main app's
 * `disableMinorTagsAfterRuling` is the same rule.
 */
export async function disableMinorTagsAfterRuling({
  imageIds,
  moderatorId,
  kind,
}: {
  imageIds: number[];
  moderatorId: number;
  kind: MinorTagsDisabledKind;
}): Promise<{ imageId: number; tagId: number }[]> {
  if (!imageIds.length) return [];
  const { rows } = await sql<{ imageId: number; tagId: number; attributes: number }>`
    SELECT t."imageId", t."tagId", n.attributes
    FROM "TagsOnImageDetails" t
    JOIN "TagsOnImageNew" n ON n."imageId" = t."imageId" AND n."tagId" = t."tagId"
    JOIN "Image" i ON i.id = t."imageId"
    WHERE t."imageId" = ANY(${imageIds}::int[])
      AND ${sql.raw(liveMinorTagOnClearedImageSql('t', 'i'))}
      AND ${notWithheldImage('t."imageId"', false)}
  `.execute(dbWrite);
  if (!rows.length) return rows;
  // Without the grant: an image withheld from moderators keeps its tags, whoever ruled.
  await upsertTagsOnImageNew(
    rows.map(({ imageId, tagId }) => ({
      imageId,
      tagId,
      automated: false,
      disabled: true,
      needsReview: false,
    })),
    { withheldFor: { csamReview: false } }
  );
  const byImage = new Map<number, { tagId: number; attributes: number }[]>();
  for (const { imageId, tagId, attributes } of rows)
    byImage.set(imageId, [...(byImage.get(imageId) ?? []), { tagId, attributes }]);
  await sql`
    INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity, details, "createdAt")
    VALUES ${sql.join(
      [...byImage].map(
        ([imageId, tags]) =>
          sql`(${moderatorId}, 'image', ${imageId}, ${MINOR_TAGS_DISABLED_ACTIVITY}, ${JSON.stringify(
            {
              kind,
              tags,
            }
          )}::jsonb, clock_timestamp())`
      )
    )}
  `.execute(dbWrite);
  return rows;
}

/** The rows a write of `args` touches once the tag rules (Replace, Append) are applied. */
export async function withTagRules(args: TagOnImageArgs[]): Promise<TagOnImageArgs[]> {
  return applyTagRules(args, await getTagRules());
}

// Bind params are cast (::int / ::"TagSource" / …) so upsert_tag_on_image's overload resolves; NULLs
// preserve existing bits. `db` may be a transaction; the side effects (`afterTagWrite`) run after it commits.
export async function writeTagRows(
  db: Kysely<DB> | Transaction<DB>,
  items: TagOnImageArgs[],
  { withheldFor }: { withheldFor?: WithheldFor } = {}
): Promise<void> {
  if (!items.length) return;
  const values = sql.join(
    items.map(
      (t) =>
        sql`(${t.imageId}::int, ${t.tagId}::int, ${t.source ?? null}::"TagSource", ${
          t.confidence ?? null
        }::integer, ${t.automated ?? null}::boolean, ${t.disabled ?? null}::boolean, ${
          t.needsReview ?? null
        }::boolean)`
    )
  );
  await sql`
    SELECT upsert_tag_on_image(
      t."imageId", t."tagId", t."source", t."confidence", t."automated", t."disabled", t."needsReview"
    )
    FROM (VALUES ${values}) AS t("imageId", "tagId", "source", "confidence", "automated", "disabled", "needsReview")
    ${withheldFor ? sql`WHERE ${notWithheldImage('t."imageId"', withheldFor.csamReview)}` : sql``}
  `.execute(db);
}

/** The rating recompute, cache busts, blocked-tag review and search update that follow a committed tag write. */
export async function afterTagWrite(items: TagOnImageArgs[]): Promise<void> {
  if (!items.length) return;
  const imageIds = [...new Set(items.map((x) => x.imageId))];
  // Bust after the recompute (busting first lets a reader refill the thumbnail entry with the old
  // level), and even when it throws, since the tag rows are already written.
  try {
    // A song is rated only by its own scans, never recomputed from its tags.
    await sql`SELECT update_nsfw_levels_new(ARRAY(SELECT id FROM "Image" WHERE id = ANY(ARRAY[${sql.join(
      imageIds.map((id) => sql`${id}::int`)
    )}]) AND type <> 'audio'))`.execute(dbWrite);
  } finally {
    // Non-throwing, or a Redis failure here would skip the thumbnail and avatar refreshes below.
    await bustAfterWrite('tag-write-cache-bust', () => bustImageTagCaches(imageIds));
    await invalidateThumbnails(imageIds);
    await bustProfilePictures({ imageIds });
    await queueDocumentsForImageMinorChanges({ levelImageIds: imageIds });
  }
  await evictHomeBlocks(await queueBlockedTagReviews(items));
  void syncSearchIndexBulk({ entityType: 'image', entityIds: imageIds, action: 'update' });
}

// Mirrors queueBlockedTagReviews in the main app's tagsOnImageNew.service: update_nsfw_levels_new raises an
// image to Blocked but never queues it, so without this a blocked-level tag would hide it with no review.
// Returns the images it put on hold.
async function queueBlockedTagReviews(items: TagOnImageArgs[]) {
  const written = sql.join(items.map((t) => sql`(${t.imageId}::int, ${t.tagId}::int)`));
  const { rows } = await sql<{ id: number }>`
    WITH written AS (
      SELECT DISTINCT w."imageId", w."tagId"
      FROM (VALUES ${written}) AS w("imageId", "tagId")
      JOIN "Tag" t ON t.id = w."tagId" AND t."nsfwLevel" = ${NsfwLevel.Blocked}
      JOIN "TagsOnImageDetails" toi
        ON toi."imageId" = w."imageId" AND toi."tagId" = w."tagId" AND NOT toi.disabled
    ), flagged AS (
      UPDATE "Image" i SET "needsReview" = 'tag'
      WHERE i.id IN (SELECT "imageId" FROM written)
        AND i."nsfwLevel" = ${NsfwLevel.Blocked}
        AND i."needsReview" IS NULL
        AND i.ingestion = 'Scanned'
        AND i."blockedFor" IS NULL
        AND NOT i."nsfwLevelLocked"
      RETURNING i.id
    ), queued AS (
      INSERT INTO "ImageTagForReview" ("imageId", "tagId")
      SELECT w."imageId", w."tagId" FROM written w JOIN flagged f ON f.id = w."imageId"
      ON CONFLICT DO NOTHING
    )
    SELECT id FROM flagged
  `.execute(dbWrite);
  return rows.map((row) => row.id);
}
