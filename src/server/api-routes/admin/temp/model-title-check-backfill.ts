/**
 * One-off backfill for the civitai.com title check: a mature model shows its own title on civitai.com
 * only where the title (or, for a version, its name) has a recorded clean check. This reads the stored
 * text of published mature models and their versions through the app's managed profanity filter, and
 * stamps each clean one. Deleted once the backfill is applied.
 *
 * POST /api/admin/temp/model-title-check-backfill   (moderator session or `Authorization: Bearer <moderator API key>`)
 *   { "target": "models" | "versions", "dryRun"?: true, "limit"?: 500, "afterId"?: 0 }
 *     Walks one id range a call: `limit` rows after `afterId`, in id order (page with `nextAfterId`
 *     until it is null). Dry run (the default) reads the replica and writes nothing; it returns counts
 *     and a few ids, never text. A write run stamps the range's clean rows in one transaction and reads
 *     them back, rolling the batch back if the readback does not match.
 *
 * Stamps (merged into the row's meta; nothing else is written, not the rating, the lock or `updatedAt`):
 * - models: `meta.comTitleChecked = { name, at }`
 * - versions: `meta.comNameChecked = { name, at }`
 * A stamp is keyed to the exact text read, and the write re-checks that the text is unchanged, so a
 * rename since the read is skipped, and a later rename makes the stamp stale.
 *
 * A text the filter matches is left unstamped (so the title stays neutral) and counted as `hit`. A
 * model already held for its title (the listing intent check's lock or a stored detection nobody
 * overturned, a title-field marker, recorded profanity matches, a removed .com face) is counted as `alreadyHeld` and left alone for the same reason.
 */
import { Prisma } from '@prisma/client';
import * as z from 'zod';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { getServerProfanityFilter } from '~/server/services/profanity-list.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export const MODEL_STAMP_KEY = 'comTitleChecked';
export const VERSION_STAMP_KEY = 'comNameChecked';
const COM_FACE_INTENT_LOCK_SOURCE = 'com-face-intent';
const SAMPLE_IDS = 10;

export const titleBackfillSchema = z.object({
  target: z.enum(['models', 'versions']),
  dryRun: z.boolean().default(true),
  limit: z.number().int().min(1).max(1000).default(500),
  afterId: z.number().int().min(0).default(0),
});
export type TitleBackfillInput = z.infer<typeof titleBackfillSchema>;

type Row = { id: number; name: string | null; meta: unknown };
type TextCheck = (text: string) => boolean;

/** A mature model held back from showing its title, for a reason other than never having been checked. */
export function isTitleHeld(meta: unknown): boolean {
  const m = meta as {
    systemNsfwLock?: { source?: unknown; fields?: unknown } | null;
    comFaceIntent?: { detected?: unknown; overturnedAt?: unknown } | null;
    profanityMatches?: unknown;
    comFaceRemoved?: unknown;
  } | null;
  if (!m || typeof m !== 'object') return false;
  const marker = m.systemNsfwLock;
  if (marker && typeof marker === 'object') {
    if (marker.source === COM_FACE_INTENT_LOCK_SOURCE) return true;
    if (Array.isArray(marker.fields) && marker.fields.includes('name')) return true;
  }
  if (m.comFaceIntent?.detected === true && !m.comFaceIntent.overturnedAt) return true;
  if (Array.isArray(m.profanityMatches) ? m.profanityMatches.length > 0 : !!m.profanityMatches)
    return true;
  return !!m.comFaceRemoved;
}

const stampedName = (meta: unknown, key: string) =>
  (meta as Record<string, { name?: unknown } | null> | null)?.[key]?.name;

/** Sorts a range's rows into the ones to stamp and the counts the dry run reports. */
export function classifyRows(rows: Row[], target: TitleBackfillInput['target'], hits: TextCheck) {
  const key = target === 'models' ? MODEL_STAMP_KEY : VERSION_STAMP_KEY;
  const stamp: { id: number; name: string }[] = [];
  const counts = { scanned: rows.length, alreadyStamped: 0, alreadyHeld: 0, hit: 0, clean: 0 };
  const hitIds: number[] = [];
  for (const row of rows) {
    if (typeof row.name !== 'string' || !row.name.trim()) {
      counts.hit++; // nothing to show: stays neutral
      continue;
    }
    if (target === 'models' && isTitleHeld(row.meta)) {
      counts.alreadyHeld++;
      continue;
    }
    if (stampedName(row.meta, key) === row.name) {
      counts.alreadyStamped++;
      continue;
    }
    if (hits(row.name)) {
      counts.hit++;
      hitIds.push(row.id);
      continue;
    }
    counts.clean++;
    stamp.push({ id: row.id, name: row.name });
  }
  return { counts, stamp, hitIds };
}

const maturePublishedSql = Prisma.sql`m.status = 'Published' AND m.nsfw AND m."deletedAt" IS NULL`;

async function readRange(
  client: typeof dbRead,
  { target, afterId, limit }: Pick<TitleBackfillInput, 'target' | 'afterId' | 'limit'>
): Promise<Row[]> {
  return target === 'models'
    ? client.$queryRaw<Row[]>`
        SELECT m.id, m.name, m.meta FROM "Model" m
        WHERE m.id > ${afterId} AND ${maturePublishedSql}
        ORDER BY m.id LIMIT ${limit}`
    : client.$queryRaw<Row[]>`
        SELECT v.id, v.name, v.meta FROM "ModelVersion" v
        JOIN "Model" m ON m.id = v."modelId"
        WHERE v.id > ${afterId} AND ${maturePublishedSql}
        ORDER BY v.id LIMIT ${limit}`;
}

/**
 * Stamps `rows` (id and the exact text read) in one transaction, then reads the batch back. The
 * UPDATE is guarded on the text being unchanged, so a row renamed since the read is skipped; the
 * readback counts what carries the stamp now and the batch is rolled back if it is short.
 */
export async function writeStamps(
  target: TitleBackfillInput['target'],
  rows: { id: number; name: string }[]
) {
  if (!rows.length) return { stamped: 0, skippedChanged: 0 };
  const table = Prisma.raw(target === 'models' ? '"Model"' : '"ModelVersion"');
  const key = target === 'models' ? MODEL_STAMP_KEY : VERSION_STAMP_KEY;
  const ids = rows.map((row) => row.id);
  const names = rows.map((row) => row.name);
  return dbWrite.$transaction(async (tx) => {
    const changed = await tx.$queryRaw<{ id: number }[]>`
      UPDATE ${table} t
      SET meta = (CASE WHEN jsonb_typeof(t.meta) = 'object' THEN t.meta ELSE '{}'::jsonb END)
        || jsonb_build_object(${key}::text, jsonb_build_object('name', r.name, 'at', now()))
      FROM unnest(${ids}::int[], ${names}::text[]) AS r(id, name)
      WHERE t.id = r.id AND t.name = r.name
      RETURNING t.id`;
    const [readback] = await tx.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM ${table} t
      JOIN unnest(${ids}::int[], ${names}::text[]) AS r(id, name) ON t.id = r.id
      WHERE t.meta->${key}::text->>'name' = r.name`;
    if (readback.count < changed.length)
      throw new Error(
        `readback found ${readback.count} stamped, the write changed ${changed.length}; batch rolled back`
      );
    return { stamped: changed.length, skippedChanged: rows.length - changed.length };
  });
}

export async function runTitleBackfill(input: TitleBackfillInput, deps: { hits?: TextCheck } = {}) {
  const { target, dryRun, limit, afterId } = input;
  const check: TextCheck = deps.hits ?? (await titleCheck());
  const rows = await readRange(dryRun ? dbRead : dbWrite, { target, afterId, limit });
  const { counts, stamp, hitIds } = classifyRows(rows, target, check);
  const nextAfterId = rows.length === limit ? rows[rows.length - 1].id : null;
  const written = dryRun ? undefined : await writeStamps(target, stamp);
  if (!dryRun)
    logToAxiom({
      type: 'info',
      name: 'model-title-check-backfill',
      message: 'stamped',
      payload: { target, afterId, ...counts, ...written },
    });
  return {
    target,
    dryRun,
    limit,
    afterId,
    counts,
    wouldStamp: dryRun ? stamp.length : undefined,
    written,
    sampleHitIds: hitIds.slice(0, SAMPLE_IDS),
    nextAfterId,
  };
}

/**
 * A stamp is never re-read, so only the moderators' managed list may clear a title. The shipped
 * list is also what the service serves when the flag service cannot be reached, so it does not
 * clear one; a fallback or stale copy aborts the run too.
 */
export function assertListCanClear(source: string) {
  if (source !== 'managed')
    throw new Error(`profanity list source is ${source}, not the managed list; nothing stamped`);
}

/** The save-time checks' own reading of a text: a match of any kind holds it. */
async function titleCheck(): Promise<TextCheck> {
  const { filter, source } = await getServerProfanityFilter();
  assertListCanClear(source);
  return (text) => {
    const evaluation = filter.evaluateContent(text);
    return evaluation.shouldMarkNSFW || evaluation.metrics.matchCount > 0;
  };
}

export default defineModeratorEndpoint('model.titleCheckBackfill', {
  summary:
    'One-off: stamp the clean titles and version names of published mature models so civitai.com can show them.',
  returns:
    '{ target, dryRun, limit, afterId, counts, wouldStamp?, written?, sampleHitIds, nextAfterId }',
  notes: [
    'dryRun defaults to true and reads the replica; it writes nothing and returns counts and ids only, never text.',
    'One id range a call: limit rows after afterId in id order; page with nextAfterId until it is null and add the counts.',
    'A write run stamps the clean rows of the range in one transaction and reads them back, rolling the batch back on a short readback.',
    'A text the filter matches, a blank name, and a model already held for its title are left unstamped, so they stay neutral.',
  ],
  rateLimit: { max: 60, windowSeconds: 60 },
  input: titleBackfillSchema,
  handler: (input) => runTitleBackfill(input),
});
