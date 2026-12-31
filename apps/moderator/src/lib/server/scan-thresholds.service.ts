import { sql } from 'kysely';
import { normalizeLabel } from '@civitai/shared/moderation-label';
import {
  canRaiseThreshold,
  parseThresholdOverrides,
  THRESHOLD_OVERRIDES_KEY,
} from '@civitai/shared/text-scan-thresholds';
import { dbRead, dbWrite } from './db';
import { insertModActivity } from './mod-activity';
import { usersByIds } from './users.service';

const ACTIVITY = 'setLyricsThreshold';
const HISTORY_LIMIT = 20;

export type LyricsThreshold = {
  label: string;
  threshold: number;
  /** The label may not be raised, so the main app ignores the value. */
  ignored: boolean;
};
export type LyricsThresholdChange = {
  id: number;
  at: Date;
  by: string | null;
  label: string;
  from: number | null;
  to: number | null;
};

// Read through the primary: the page reloads right after a save.
export async function getLyricsThresholds(): Promise<{
  thresholds: LyricsThreshold[];
  /** The stored value is invalid, so the main app applies none of it. */
  malformed: boolean;
}> {
  const row = await dbWrite
    .selectFrom('KeyValue')
    .select('value')
    .where('key', '=', THRESHOLD_OVERRIDES_KEY)
    .executeTakeFirst();
  const overrides = parseThresholdOverrides(row?.value ?? {});
  return {
    thresholds: Object.entries(overrides?.TrackLyrics ?? {})
      .map(([label, threshold]) => ({
        label: normalizeLabel(label),
        threshold,
        ignored: !canRaiseThreshold(label),
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    malformed: !overrides,
  };
}

/**
 * The raisable labels XGuard has triggered on stored lyrics scans, plus any already configured. A threshold drops
 * its label from `triggeredLabels`, so the scanner's own verdict is read too. Text-scan rows carry
 * `labels` instead of `results`, and no threshold here reaches them.
 */
export async function getLyricsScanLabels(): Promise<string[]> {
  const [{ rows }, { thresholds }] = await Promise.all([
    sql<{ label: string }>`
      SELECT DISTINCT unnest(
        "triggeredLabels" || ARRAY(
          SELECT jsonb_array_elements_text(result->'scannerVerdict'->'triggeredLabels')
        )
      ) AS label
      FROM "EntityModeration"
      WHERE "entityType" = 'TrackLyrics' AND result ? 'results'`.execute(dbRead),
    getLyricsThresholds(),
  ]);
  const labels = new Set([...rows, ...thresholds].map((r) => normalizeLabel(r.label)));
  return [...labels].filter(canRaiseThreshold).sort();
}

export async function getLyricsThresholdHistory(): Promise<LyricsThresholdChange[]> {
  const rows = await dbWrite
    .selectFrom('ModActivity')
    .select(['id', 'userId', 'createdAt', 'details'])
    .where('activity', '=', ACTIVITY)
    .orderBy('createdAt', 'desc')
    .limit(HISTORY_LIMIT)
    .execute();
  // `createdAt` is when the transaction began, so a save that waited for the lock can read as older.
  rows.sort((a, b) => b.id - a.id);
  const users = await usersByIds(rows.flatMap((r) => r.userId ?? []));
  return rows.map((r) => ({
    id: r.id,
    at: r.createdAt,
    by: (r.userId && users.get(r.userId)?.username) || null,
    ...(r.details as Pick<LyricsThresholdChange, 'label' | 'from' | 'to'>),
  }));
}

/**
 * Sets one label's threshold, or removes it with `threshold: null`, and logs the change in the same
 * transaction. The row lock keeps two moderators' saves from dropping each other's label. Refuses to set
 * one for a label that may not be raised; removing it is always allowed.
 */
export async function setLyricsThreshold({
  label: rawLabel,
  threshold,
  userId,
}: {
  label: string;
  threshold: number | null;
  userId: number;
}): Promise<{ changed: boolean }> {
  const label = normalizeLabel(rawLabel);
  if (threshold !== null && !canRaiseThreshold(label))
    throw new Error('This label keeps its own threshold');
  return dbWrite.transaction().execute(async (trx) => {
    await trx
      .insertInto('KeyValue')
      .values({ key: THRESHOLD_OVERRIDES_KEY, value: sql`'{}'::jsonb` })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
    const row = await trx
      .selectFrom('KeyValue')
      .select('value')
      .where('key', '=', THRESHOLD_OVERRIDES_KEY)
      .forUpdate()
      .executeTakeFirstOrThrow();

    const current = parseThresholdOverrides(row.value)?.TrackLyrics ?? {};
    const from = current[label] ?? null;
    if (from === threshold) return { changed: false };

    const { [label]: _previous, ...others } = current;
    const next = { TrackLyrics: threshold === null ? others : { ...others, [label]: threshold } };
    await trx
      .updateTable('KeyValue')
      .set({ value: sql`${JSON.stringify(next)}::jsonb` })
      .where('key', '=', THRESHOLD_OVERRIDES_KEY)
      .execute();
    await insertModActivity(
      {
        userId,
        entityType: null,
        entityId: null,
        activity: ACTIVITY,
        details: { label, from, to: threshold },
      },
      trx
    );
    return { changed: true };
  });
}
