import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { POST_PENDING_DELETE_REASON } from './content-deletion.db';

/** `rules`: the post broke a rule. `other`: taken down for another reason, such as a broken upload. */
export type PostTakedownKind = 'rules' | 'other';

/**
 * One source of a takedown, kept under `Post.metadata.takedown[<key>]`: `manual` for a moderator's own
 * takedown, `hold:<id>` for a hold's. The table refuses to publish a post carrying any
 * (trg_post_a_takedown_keep_unpublished); only a moderator's republish gets past it, and not while
 * a hold stands (`hasStandingHoldTakedown`).
 */
export type PostTakedownEntry = { kind: PostTakedownKind; at: string; by: number; reason: string };

export const MANUAL_TAKEDOWN_KEY = 'manual';
export const holdTakedownKey = (holdId: number) => `hold:${holdId}`;

/**
 * Written when clearing the last entry also strips the unpublish stamps, so the owner's page reads
 * as a plain unpublished post.
 */
export const TAKEDOWN_CLEARED_KEY = 'takedownClearedAt';

/**
 * The entry the stamps show: a hold's first (its reason is what keeps the post's media held), then a
 * broken rule, then the newest.
 */
const shownEntry = (takedown: RawBuilder<unknown>) => sql`(
  SELECT e.value FROM jsonb_each(${takedown}) e
  ORDER BY e.key LIKE 'hold:%' DESC, e.value->>'kind' = 'rules' DESC, e.value->>'at' DESC LIMIT 1
)`;
const stampsOf = (entry: RawBuilder<unknown>) => sql`jsonb_build_object(
  'unpublishedAt', ${entry}->'at',
  'unpublishedBy', ${entry}->'by',
  'unpublishedReason', ${entry}->'reason'
)`;
/** Whether the post's stamps are a takedown's, not an earlier unpublish's it was taken down on top of. */
const stampsAreTakedowns = (metadata: RawBuilder<unknown>, takedown: RawBuilder<unknown>) => sql`
  EXISTS (SELECT 1 FROM jsonb_each(${takedown}) e
    WHERE e.value->'at' = ${metadata}->'unpublishedAt' AND e.value->'by' = ${metadata}->'unpublishedBy')`;

/**
 * Takes a post down for one source. A published post is unpublished with the stamps of the entry
 * shown and its `prevPublishedAt`; a post already down keeps the stamps of whatever unpublished it.
 * The same source taken down again replaces its entry, except that `rules` never becomes `other`.
 */
export async function takeDownPost(
  db: Kysely<DB>,
  args: { postId: number; key: string; kind: PostTakedownKind; by: number; reason: string }
) {
  const at = new Date().toISOString();
  const o = { m: sql`o.m`, t: sql`o.t` };
  const n = { m: sql`n.m`, t: sql`n.t` };
  const { rows } = await sql<{ id: number; userId: number; wasPublic: boolean }>`
    WITH locked AS (SELECT id, "publishedAt" FROM "Post" WHERE id = ${args.postId} FOR UPDATE)
    UPDATE "Post" p SET
      "publishedAt" = NULL,
      "metadata" = (
        SELECT CASE
          WHEN p."publishedAt" IS NOT NULL
            THEN ${n.m} || jsonb_build_object('prevPublishedAt', p."publishedAt") || ${stampsOf(
    shownEntry(n.t)
  )}
          WHEN ${stampsAreTakedowns(o.m, o.t)} THEN ${n.m} || ${stampsOf(shownEntry(n.t))}
          ELSE ${n.m}
        END
        FROM (SELECT COALESCE(p."metadata", '{}'::jsonb) AS m,
                COALESCE(p."metadata"->'takedown', '{}'::jsonb) AS t) o,
          LATERAL (SELECT ${o.t} || jsonb_build_object(${args.key}::text, jsonb_build_object(
            'kind', CASE WHEN ${o.t}->${args.key}::text->>'kind' = 'rules' THEN 'rules' ELSE ${
    args.kind
  }::text END,
            'at', ${at}::text,
            'by', ${args.by}::int,
            'reason', ${args.reason}::text
          )) AS t) nt,
          LATERAL (SELECT (${o.m} - ${TAKEDOWN_CLEARED_KEY}::text)
            || jsonb_build_object('takedown', nt.t) AS m, nt.t AS t) n
      )
    FROM locked
    WHERE p.id = locked.id
    RETURNING p.id, p."userId", locked."publishedAt" IS NOT NULL AS "wasPublic"
  `.execute(db);
  return rows[0];
}

/**
 * Whether the post carries the entry of a hold that stands, i.e. is Pending or Confirmed. A confirm
 * writes the entry before the hold turns Confirmed, so a Pending hold's entry stands too; dismissing
 * or reversing the hold removes it. Neither a clear nor a moderator's republish lifts one.
 */
export async function hasStandingHoldTakedown(db: Kysely<DB>, postId: number) {
  const { rows } = await sql<{ id: number }>`
    SELECT h.id FROM "Post" p
    CROSS JOIN LATERAL jsonb_object_keys(COALESCE(p."metadata"->'takedown', '{}'::jsonb)) k(key)
    JOIN "TextScanHold" h ON k.key = 'hold:' || h.id
    WHERE p.id = ${postId} AND h.status::text IN ('Pending', 'Confirmed')
    LIMIT 1
  `.execute(db);
  return rows.length > 0;
}

export type ClearPostTakedownResult =
  | { cleared: true; id: number; userId: number; stillDown: boolean }
  | { cleared: false; refused: 'no-entry' | 'standing-hold' };

/**
 * Removes the named entries in one UPDATE. Another entry left keeps the post down and its stamps
 * come from that one; with none left the takedown's stamps go too (and a parent unpublish's once its
 * model and version are published again), `prevPublishedAt` stays so a publish restores the original
 * date, and the owner may publish again. A hold's entry is refused
 * while that hold stands (see `hasStandingHoldTakedown`).
 */
export async function clearPostTakedown(
  db: Kysely<DB>,
  args: { postId: number; keys: string[] }
): Promise<ClearPostTakedownResult> {
  if (!args.keys.length) return { cleared: false, refused: 'no-entry' };
  const holdIds = args.keys.flatMap((key) => {
    const match = /^hold:(\d+)$/.exec(key);
    return match ? [Number(match[1])] : [];
  });
  const { rows: standing } = await sql<{ id: number }>`
    SELECT id FROM "TextScanHold" WHERE id = ANY(${holdIds}::int[]) AND status::text IN ('Pending', 'Confirmed')
  `.execute(db);
  if (standing.length) return { cleared: false, refused: 'standing-hold' };

  const clearedAt = new Date().toISOString();
  const o = { m: sql`o.m`, t: sql`o.t` };
  const { rows } = await sql<{ id: number; userId: number; stillDown: boolean }>`
    UPDATE "Post" p SET "metadata" = (
      SELECT CASE
        WHEN n.t = '{}'::jsonb THEN CASE
          -- A parent unpublish's stamps stay only while its model or version is down. A collection
          -- hide writes no unpublishedAt and must keep no takedownClearedAt, which its restore skips.
          WHEN ${stampsAreTakedowns(o.m, o.t)} OR (
            ${o.m} ?& array['prevPublishedAt', 'unpublishedAt']
            AND ${o.m}->>'unpublishedReason' IS DISTINCT FROM ${POST_PENDING_DELETE_REASON}
            AND EXISTS (
              SELECT 1 FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId"
              WHERE mv.id = p."modelVersionId" AND mv.status = 'Published' AND m.status = 'Published'
            )
          )
            THEN (${o.m} - 'takedown' - 'unpublishedAt' - 'unpublishedBy' - 'unpublishedReason')
              || jsonb_build_object(${TAKEDOWN_CLEARED_KEY}::text, ${clearedAt}::text)
          ELSE ${o.m} - 'takedown'
        END
        WHEN ${stampsAreTakedowns(o.m, o.t)}
          THEN ${o.m} || jsonb_build_object('takedown', n.t) || ${stampsOf(shownEntry(sql`n.t`))}
        ELSE ${o.m} || jsonb_build_object('takedown', n.t)
      END
      FROM (SELECT p."metadata" AS m, p."metadata"->'takedown' AS t) o,
        LATERAL (SELECT ${o.t} - ${args.keys}::text[] AS t) n
    )
    WHERE p.id = ${args.postId}
      AND p."metadata"->'takedown' ?| ${args.keys}::text[]
      AND NOT EXISTS (
        SELECT 1 FROM "TextScanHold" h WHERE h.id = ANY(${holdIds}::int[]) AND h.status::text IN ('Pending', 'Confirmed')
      )
    RETURNING p.id, p."userId", p."metadata" ? 'takedown' AS "stillDown"
  `.execute(db);
  const row = rows[0];
  return row ? { cleared: true, ...row } : { cleared: false, refused: 'no-entry' };
}

/**
 * Splits a republish's `RETURNING id, "publishedAt"` rows: a takedown or a queued delete keeps a post
 * down (their triggers null the publish), so it gets none of the after-publish work.
 */
export function splitRepublishedPosts(rows: { id: number; publishedAt: Date | null }[]) {
  return {
    movedPostIds: rows.filter((post) => post.publishedAt).map((post) => post.id),
    keptDownPostIds: rows.filter((post) => !post.publishedAt).map((post) => post.id),
  };
}

/** What a post's takedown mark says, from its metadata: the kind shown, or null when it carries none. */
export function postTakedownKindOf(metadata: unknown): PostTakedownKind | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const takedown = (metadata as Record<string, unknown>).takedown;
  if (!takedown || typeof takedown !== 'object') return null;
  const kinds = Object.values(takedown as Record<string, { kind?: unknown }>).map((e) => e?.kind);
  if (!kinds.length) return null;
  return kinds.includes('rules') ? 'rules' : 'other';
}
