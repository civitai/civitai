import { dbWrite } from '../db';
import { withModerators } from '../mod-activity';

/** A config's audit stream: `ModActivity` rows with this entity pair whose activity is `<activity> {before, after}`. */
export type ConfigAuditEntity = { type: string; id: number; activity: string };

export type ConfigChange<T> = {
  at: Date;
  moderatorId: number | null;
  moderatorUsername: string | null;
  before: T | null;
  after: T | null;
};

/** A config save's result: `changed` is false when the save matched what was stored and wrote nothing. */
export type SaveOutcome = { ok: true; changed: boolean } | { ok: false; error: string };

export const configAuditActivity = (entity: ConfigAuditEntity, before: unknown, after: unknown) =>
  `${entity.activity} ${JSON.stringify({ before, after })}`;

function parseChange<T>(
  entity: ConfigAuditEntity,
  activity: string,
  shape: (value: unknown) => T
): Pick<ConfigChange<T>, 'before' | 'after'> | null {
  if (!activity.startsWith(`${entity.activity} `)) return null;
  try {
    const parsed = JSON.parse(activity.slice(entity.activity.length + 1)) as {
      before?: unknown;
      after?: unknown;
    };
    const read = (value: unknown) => (value && typeof value === 'object' ? shape(value) : null);
    return { before: read(parsed.before), after: read(parsed.after) };
  } catch {
    return null;
  }
}

/** The latest change, read from the primary so a save shows on the reload that follows it. */
export async function getLastConfigChange<T>(
  entity: ConfigAuditEntity,
  shape: (value: unknown) => T
): Promise<ConfigChange<T> | null> {
  const rows = await dbWrite
    .selectFrom('ModActivity')
    .select(['activity', 'createdAt', 'userId'])
    .where('entityType', '=', entity.type)
    .where('entityId', '=', entity.id)
    .orderBy('createdAt', 'desc')
    .limit(1)
    .execute();
  const [row] = await withModerators(rows);
  const change = row ? parseChange(entity, row.activity, shape) : null;
  return row && change
    ? {
        at: row.createdAt,
        moderatorId: row.moderatorId,
        moderatorUsername: row.moderatorUsername,
        ...change,
      }
    : null;
}
