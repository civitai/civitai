import { sql } from '@civitai/db/kysely';

// The recipients are the ones `new-model-version` in src/server/notifications/model.notifications.ts
// selects: followers who have not muted the model, plus everyone with its bell on, less anyone who
// blocks or hides the creator, is blocked by them, or turned that notification off. Change them together.
// Not mirrored: the sender skips a version published within 2 hours of the model itself.
//
// Counted as the follower total adjusted per model, not as a union per model: a creator's followers are
// the same for every model, so one scan of them serves all. It adds up because a person holds at most
// one `ModelEngagement` row per model, so nobody both has the bell on and mutes it.
//
// Takes a list of models because reading every bell row is too slow for a creator with many models
// (4.1 s for 1.66 million rows, production replica, 2026-12-30).
//
// `blocked` is tested with NOT IN, not a join or NOT EXISTS. Postgres expects one row in it, so it would
// loop over the whole list per person; an uncorrelated NOT IN list is hashed instead. With NOT EXISTS the
// follower half ran past 15 s for 54,611 followers and 3,313 blocks, and 0.2 s this way (same replica and
// day). The list can't hold a NULL, which would make NOT IN match nobody. Whether a bell or mute row belongs
// to a follower is a scalar subquery for the same reason: it stays one primary-key lookup per row.
//
// The follower scan relies on `UserEngagement_type_targetUserId_idx`, see `follower-reach.ts`.
//
// No `$lib` imports: the main app's notification tests load this file to hold the two together.
export function notifiedCountsSql(uid: number, modelIds: number[]) {
  const reachable = (person: string) => sql`
    ${sql.ref(person)} NOT IN (SELECT id FROM blocked)
    AND NOT EXISTS (
      SELECT 1 FROM "UserNotificationSettings" uns
      WHERE uns."userId" = ${sql.ref(person)} AND uns.type = 'new-model-version'
    )`;
  const ownPublished = sql`
    m.id IN (${sql.join(modelIds)}) AND m."userId" = ${uid} AND m.status = 'Published'`;

  return sql<{ modelId: number; notified: number | string }>`
    WITH blocked AS MATERIALIZED (
      SELECT "userId" AS id FROM "UserEngagement"
      WHERE "targetUserId" = ${uid} AND type IN ('Block', 'Hide')
      UNION
      SELECT "targetUserId" FROM "UserEngagement"
      WHERE "userId" = ${uid} AND type = 'Block'
    ), engaged AS MATERIALIZED (
      SELECT
        me."modelId",
        me.type,
        (
          SELECT f.type = 'Follow' FROM "UserEngagement" f
          WHERE f."userId" = me."userId" AND f."targetUserId" = ${uid}
        ) IS TRUE AS follows
      FROM "Model" m
      JOIN "ModelEngagement" me ON me."modelId" = m.id AND me.type IN ('Notify', 'Mute')
      WHERE ${ownPublished} AND ${reachable('me.userId')}
    ), adjustments AS (
      SELECT
        "modelId",
        count(*) FILTER (WHERE type = 'Notify' AND NOT follows)
          - count(*) FILTER (WHERE type = 'Mute' AND follows) AS delta
      FROM engaged
      GROUP BY "modelId"
    )
    SELECT
      m.id AS "modelId",
      (
        SELECT count(*) FROM "UserEngagement" ue
        WHERE ue."targetUserId" = ${uid} AND ue.type = 'Follow' AND ${reachable('ue.userId')}
      ) + coalesce(a.delta, 0) AS notified
    FROM "Model" m
    LEFT JOIN adjustments a ON a."modelId" = m.id
    WHERE ${ownPublished}
  `;
}
