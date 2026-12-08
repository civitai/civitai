import { sql } from '@civitai/db/kysely';
import { liveCsamTextHoldText, MINOR_UNPUBLISH_REASONS } from '@civitai/shared/held-url';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import type { TrainingCaptions } from '$lib/training-captions';
import type { SessionUser } from '@civitai/auth';
import { logToAxiom } from './axiom';
import { dbRead, dbWrite } from './db';
import { holdsCsamReview } from './held-media';
import { insertModActivity } from './mod-activity';
import { readZipCaptions } from './training-captions/zip-captions';
import { callModEndpoint } from './user-actions.service';

export const CAPTIONS_ACTIVITY = 'trainingData:captions';
export const CAPTIONS_CHECK_TIMEOUT_MS = 3_000;

const reasons = MINOR_UNPUBLISH_REASONS.map((r) => `'${r}'`).join(', ');

/**
 * Whether a version's captions are withheld from a viewer without the CSAM review grant. One boolean
 * over the version, its model and its images, read on the primary so a mark the
 * replica has not seen still counts. Anything but a clean `false` (no such version, NULL, an error,
 * the timeout) reads as restricted.
 */
export async function isCaptionsRestricted(versionId: number): Promise<boolean> {
  try {
    const row = await dbWrite.transaction().execute(async (trx) => {
      await sql.raw(`SET LOCAL statement_timeout = ${CAPTIONS_CHECK_TIMEOUT_MS}`).execute(trx);
      const { rows } = await sql<{ restricted: boolean | null }>`
        WITH v AS (
          SELECT mv.id, mv.meta AS vmeta, m.id AS "modelId", m."userId" AS owner, m.meta AS mmeta
          FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId"
          WHERE mv.id = ${versionId}
        )
        SELECT (
          COALESCE(v.vmeta ->> 'unpublishedReason', '') IN (${sql.raw(reasons)})
          OR COALESCE(v.mmeta ->> 'unpublishedReason', '') IN (${sql.raw(reasons)})
          OR EXISTS (SELECT 1 FROM "TextScanHold" cth
            WHERE cth."entityType" = 'Model' AND cth."entityId" = v."modelId"
              AND ${sql.raw(liveCsamTextHoldText('cth'))})
          OR EXISTS (SELECT 1 FROM "CsamReport" r
            WHERE r.type = 'TrainingData'
              AND (r.details -> 'modelVersionIds' @> to_jsonb(v.id)
                OR r.details -> 'modelVersionIds' @> to_jsonb(v.id::text)))
          OR EXISTS (SELECT 1 FROM "CsamReport" r
            WHERE r."userId" = v.owner AND r.type = 'TrainingData'
              AND NOT CASE WHEN jsonb_typeof(r.details -> 'modelVersionIds') = 'array'
                THEN jsonb_array_length(r.details -> 'modelVersionIds') > 0 ELSE false END)
          OR EXISTS (SELECT 1 FROM "Post" p JOIN "Image" i ON i."postId" = p.id
            WHERE p."modelVersionId" = v.id AND p."userId" = v.owner
              AND ${sql.raw(moderatorWithheldSql('i', { csamReview: false }))})
        ) AS restricted
        FROM v
      `.execute(trx);
      return rows[0];
    });
    return row?.restricted !== false;
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'training-captions-check',
      message: e instanceof Error ? e.message : String(e),
      versionId,
    });
    return true;
  }
}

/**
 * A version's training captions for the moderator `user`, read straight from the dataset zip. Every
 * call writes the audit row, whatever it returns. The restriction check runs before any file lookup or
 * storage request, and a restricted version reads as `unavailable`, like one with no dataset.
 */
export async function readTrainingCaptions(
  versionId: number,
  user: Pick<SessionUser, 'id' | 'roles'>,
  fetchFn: typeof fetch
): Promise<TrainingCaptions> {
  // Awaited, and a failed write serves nothing: every view of captions has its audit row.
  try {
    await insertModActivity({
      userId: user.id,
      entityType: 'modelVersion',
      entityId: versionId,
      activity: CAPTIONS_ACTIVITY,
    });
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'training-captions-audit',
      message: e instanceof Error ? e.message : String(e),
      versionId,
    });
    return { status: 'unavailable' };
  }

  if (!holdsCsamReview(user) && (await isCaptionsRestricted(versionId)))
    return { status: 'unavailable' };

  if (await isStudioRun(versionId)) return { status: 'studio' };

  const files = await dbRead
    .selectFrom('ModelFile')
    .select('dataPurged')
    .where('modelVersionId', '=', versionId)
    .where('type', '=', 'Training Data')
    .execute();
  if (!files.length) return { status: 'unavailable' };
  if (files.every((f) => f.dataPurged)) return { status: 'purged' };

  const now = Date.now();
  const hit = zipCache.get(versionId);
  if (hit && now - hit.at < ZIP_CACHE_TTL_MS) return hit.value;
  const value = readFromStorage(versionId, fetchFn);
  zipCache.delete(versionId);
  zipCache.set(versionId, { at: now, value });
  if (zipCache.size > ZIP_CACHE_MAX) zipCache.delete(zipCache.keys().next().value!);
  // A failed read is not kept.
  value.then(
    (v) =>
      v.status !== 'ok' && zipCache.get(versionId)?.value === value && zipCache.delete(versionId),
    () => zipCache.get(versionId)?.value === value && zipCache.delete(versionId)
  );
  return value;
}

/**
 * A Training Studio run keeps its captions in the workflow, not in a zip, and its `Training Data` row
 * points at the trained model. Same link rule as `getTrainingVersionDetail`: the version's (else its
 * model's) Studio workflow id must be this version's own run. The primary, because the replica drops
 * the TOASTed `metadata`.
 */
async function isStudioRun(versionId: number): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('ModelVersion as mv')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .innerJoin('ModelFile as f', (j) =>
      j.onRef('f.modelVersionId', '=', 'mv.id').on('f.type', '=', 'Training Data')
    )
    .select('f.id')
    .where('mv.id', '=', versionId)
    .where(
      sql<boolean>`f.metadata->'trainingResults'->>'workflowId' = COALESCE(mv.meta->>'trainingStudioWorkflowId', m.meta->>'trainingStudioWorkflowId')`
    )
    .executeTakeFirst();
  return !!row;
}

/**
 * The parsed captions per version, held briefly: a tag search asks again per query, and each read is a
 * resolve plus one range request per caption. Only the storage read is held; the restriction check and
 * the audit row above run on every call.
 */
const zipCache = new Map<number, { at: number; value: Promise<TrainingCaptions> }>();
const ZIP_CACHE_TTL_MS = 2 * 60_000;
const ZIP_CACHE_MAX = 32;

async function readFromStorage(
  versionId: number,
  fetchFn: typeof fetch
): Promise<TrainingCaptions> {
  const resolved = await callModEndpoint(
    'training-data/resolve',
    { modelVersionId: versionId },
    'Training data'
  );
  const url = resolved.ok ? (resolved.body as { url?: string }).url : undefined;
  // Only an absolute https URL, which keeps a relative one off this app's own routes; the host is
  // the first-party resolver's choice and is not checked here.
  if (!url || !URL.canParse(url) || new URL(url).protocol !== 'https:')
    return { status: 'unavailable' };

  const out = await readZipCaptions(fetchFn, url);
  if (out.status === 'unavailable') {
    logToAxiom({
      type: 'info',
      name: 'training-captions-unavailable',
      message: out.reason,
      versionId,
    });
    return { status: 'unavailable' };
  }
  return out;
}
