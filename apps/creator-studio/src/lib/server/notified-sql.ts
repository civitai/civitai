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
// `blocked` and `followers` are tested with IN / NOT IN, not a join or NOT EXISTS. Postgres expects one row
// in each, so it would loop over the whole list per person; an uncorrelated IN list is hashed instead. With
// NOT EXISTS the follower half ran past 15 s for 54,611 followers and 3,313 blocks, and 0.2 s this way
// (production replica, 2026-12-30). Neither list can hold a NULL, which would make NOT IN match nobody.
//
// The follower scan relies on `UserEngagement_type_targetUserId_idx`, see `follower-reach.ts`.
//
// No `$lib` imports: the main app's notification tests load this file to hold the two together.
export function notifiedCountsSql(uid: number) {
  const reachable = (person: string) => sql`
    ${sql.ref(person)} NOT IN (SELECT id FROM blocked)
    AND NOT EXISTS (
      SELECT 1 FROM "UserNotificationSettings" uns
      WHERE uns."userId" = ${sql.ref(person)} AND uns.type = 'new-model-version'
    )`;

  return sql<{ modelId: number; notified: number | string }>`
    WITH blocked AS MATERIALIZED (
      SELECT "userId" AS id FROM "UserEngagement"
      WHERE "targetUserId" = ${uid} AND type IN ('Block', 'Hide')
      UNION
      SELECT "targetUserId" FROM "UserEngagement"
      WHERE "userId" = ${uid} AND type = 'Block'
    ), followers AS MATERIALIZED (
      SELECT ue."userId" FROM "UserEngagement" ue
      WHERE ue."targetUserId" = ${uid} AND ue.type = 'Follow' AND ${reachable('ue.userId')}
    ), adjustments AS (
      SELECT
        me."modelId",
        count(*) FILTER (WHERE me.type = 'Notify' AND me."userId" NOT IN (SELECT "userId" FROM followers))
          - count(*) FILTER (WHERE me.type = 'Mute' AND me."userId" IN (SELECT "userId" FROM followers)) AS delta
      FROM "Model" m
      JOIN "ModelEngagement" me ON me."modelId" = m.id AND me.type IN ('Notify', 'Mute')
      WHERE m."userId" = ${uid} AND m.status = 'Published' AND ${reachable('me.userId')}
      GROUP BY me."modelId"
    )
    SELECT m.id AS "modelId", (SELECT count(*) FROM followers) + coalesce(a.delta, 0) AS notified
    FROM "Model" m
    LEFT JOIN adjustments a ON a."modelId" = m.id
    WHERE m."userId" = ${uid} AND m.status = 'Published'
  `;
}
