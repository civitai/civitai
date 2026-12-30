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
// `blocked` is read once up front: checked per person against both directions, Postgres can compare every
// follower with every block.
//
// The follower scan relies on `UserEngagement_type_targetUserId_idx`, see `follower-reach.ts`.
//
// No `$lib` imports: the main app's notification tests load this file to hold the two together.
export function notifiedCountsSql(uid: number) {
  const reachable = (person: string) => sql`
    NOT EXISTS (SELECT 1 FROM blocked b WHERE b.id = ${sql.ref(person)})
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
        count(*) FILTER (WHERE me.type = 'Notify' AND f."userId" IS NULL)
          - count(*) FILTER (WHERE me.type = 'Mute' AND f."userId" IS NOT NULL) AS delta
      FROM "Model" m
      JOIN "ModelEngagement" me ON me."modelId" = m.id AND me.type IN ('Notify', 'Mute')
      LEFT JOIN followers f ON f."userId" = me."userId"
      WHERE m."userId" = ${uid} AND m.status = 'Published' AND ${reachable('me.userId')}
      GROUP BY me."modelId"
    )
    SELECT m.id AS "modelId", (SELECT count(*) FROM followers) + coalesce(a.delta, 0) AS notified
    FROM "Model" m
    LEFT JOIN adjustments a ON a."modelId" = m.id
    WHERE m."userId" = ${uid} AND m.status = 'Published'
  `;
}
