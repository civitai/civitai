import { sql } from '@civitai/db/kysely';
import { isTrainingDataRestricted } from '@civitai/db-queries/training-data-restricted';
import { isWeightsLocked } from '@civitai/shared';
import type { TrainingCaptions } from '$lib/training-captions';
import type { SessionUser } from '@civitai/auth';
import { logToAxiom } from './axiom';
import { dbWrite } from './db';
import { holdsCsamReview } from './held-media';
import { insertModActivity } from './mod-activity';
import { readZipCaptions } from './training-captions/zip-captions';
import { pickBestTrainingFile } from './training-moderation.service';
import { callModEndpoint } from './user-actions.service';

export const CAPTIONS_ACTIVITY = 'trainingData:captions';
export const DOWNLOAD_ACTIVITY = 'trainingData:download';

/**
 * Whether a version's captions are withheld from a viewer without the CSAM review grant. The same
 * check the dataset download and the main app's resolver apply; it fails closed.
 */
export async function isCaptionsRestricted(versionId: number): Promise<boolean> {
  return isTrainingDataRestricted(dbWrite, versionId, (e) =>
    logToAxiom({
      type: 'error',
      name: 'training-captions-check',
      message: e instanceof Error ? e.message : String(e),
      versionId,
    })
  );
}

/**
 * Whether `user` may see this version's caption text, or tags derived from it. Writes the audit row
 * first, so every view has one, restricted or not; a failed write is a no. Then a restricted version is
 * a no without the CSAM review grant. Every such view passes this before reading anything.
 */
export const mayViewCaptions = (versionId: number, user: Pick<SessionUser, 'id' | 'roles'>) =>
  mayReadTrainingData(versionId, user, CAPTIONS_ACTIVITY);

/** `mayViewCaptions` for a download of the dataset itself, audited as one. */
export const mayDownloadTrainingData = (
  versionId: number,
  user: Pick<SessionUser, 'id' | 'roles'>
) => mayReadTrainingData(versionId, user, DOWNLOAD_ACTIVITY);

async function mayReadTrainingData(
  versionId: number,
  user: Pick<SessionUser, 'id' | 'roles'>,
  activity: string
): Promise<boolean> {
  try {
    await insertModActivity({
      userId: user.id,
      entityType: 'modelVersion',
      entityId: versionId,
      activity,
    });
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'training-captions-audit',
      message: `${activity}: ${e instanceof Error ? e.message : String(e)}`,
      versionId,
    });
    return false;
  }
  return holdsCsamReview(user) || !(await isCaptionsRestricted(versionId));
}

/**
 * A version's training captions for the moderator `user`, read straight from the dataset zip. A
 * version `mayViewCaptions` refuses reads as `unavailable`, like one with no dataset, before any file
 * lookup or storage request.
 */
export async function readTrainingCaptions(
  versionId: number,
  user: Pick<SessionUser, 'id' | 'roles'>,
  fetchFn: typeof fetch
): Promise<TrainingCaptions> {
  if (!(await mayViewCaptions(versionId, user))) return { status: 'unavailable' };
  return readCaptionsAfterGate(versionId, fetchFn);
}

/** `readTrainingCaptions` without the gate, for a caller that has just passed `mayViewCaptions`. */
export async function readCaptionsAfterGate(
  versionId: number,
  fetchFn: typeof fetch
): Promise<TrainingCaptions> {
  if (await isStudioRun(versionId)) return { status: 'studio' };

  // The resolver refuses a weights-locked version too, but a held read below never reaches it.
  const version = await dbWrite
    .selectFrom('ModelVersion')
    .select('flags')
    .where('id', '=', versionId)
    .executeTakeFirst();
  if (!version || isWeightsLocked(version.flags)) return { status: 'unavailable' };

  // Primary: the replica drops the TOASTed `metadata`.
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select([
      'id',
      'url',
      'dataPurged',
      'deletedAt',
      sql<string | null>`md5(metadata->>'trainingResults')`.as('results'),
    ])
    .where('modelVersionId', '=', versionId)
    .where('type', '=', 'Training Data')
    .execute();
  if (!files.length) return { status: 'unavailable' };
  if (files.every((f) => f.dataPurged)) return { status: 'purged' };

  // Keyed on everything the resolver picks a file by, so a replaced or re-picked dataset is read again.
  const key = `${versionId}|${files
    .map((f) => `${f.id}:${f.url}:${f.dataPurged}:${String(f.deletedAt)}:${f.results}`)
    .sort()
    .join('|')}`;
  const now = Date.now();
  const hit = zipCache.get(key);
  if (hit && now < hit.until) return hit.value;
  const read = readFromStorage(versionId, fetchFn);
  const value = read.then((r) => r.captions);
  const held = { until: now + ZIP_CACHE_TTL_MS, value };
  zipCache.delete(key);
  zipCache.set(key, held);
  if (zipCache.size > ZIP_CACHE_MAX) zipCache.delete(zipCache.keys().next().value!);
  // A failed storage read is held briefly, so a retry does not repeat its requests. A failed resolve
  // ran on the caller's own session (refused, rate limited), so it is never held for anyone else.
  read.then(
    ({ captions, storageFailed }) => {
      if (captions.status === 'ok') return;
      if (storageFailed) held.until = Math.min(held.until, Date.now() + FAILED_READ_TTL_MS);
      else if (zipCache.get(key) === held) zipCache.delete(key);
    },
    () => zipCache.get(key) === held && zipCache.delete(key)
  );
  return value;
}

/**
 * A Training Studio run whose dataset is not archived yet: its captions are in the workflow, and its
 * `Training Data` row points at the trained epoch. The resolver's rule (`mod/training-data/resolve`):
 * the server-owned Studio link on version or model meta, and the url still the selected epoch, on the
 * same file it picks. Not the row's `trainingResults`, which the owner can edit. Primary, because the
 * replica drops the TOASTed `metadata`.
 * shortcut: the resolver also counts a trusted orchestrator url; such a row reads `unavailable` here.
 */
async function isStudioRun(versionId: number): Promise<boolean> {
  const link = await dbWrite
    .selectFrom('ModelVersion as mv')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .select(
      sql<
        string | null
      >`COALESCE(mv.meta->>'trainingStudioWorkflowId', m.meta->>'trainingStudioWorkflowId')`.as(
        'workflowId'
      )
    )
    .where('mv.id', '=', versionId)
    .executeTakeFirst();
  if (!link?.workflowId) return false;
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select(['url', 'metadata', 'deletedAt'])
    .where('modelVersionId', '=', versionId)
    .where('type', '=', 'Training Data')
    .where('dataPurged', '=', false)
    .execute();
  const file = pickBestTrainingFile(files);
  const epoch = (file?.metadata as { selectedEpochUrl?: string } | null)?.selectedEpochUrl;
  return !!epoch && file?.url === epoch;
}

/**
 * The parsed captions per version, held briefly: a tag search asks again per query, and a read is a
 * resolve plus up to 1259 range requests (2 end record, 257 directory, 1000 caption; the bounds are
 * in `ZIP_READ_LIMITS`). Held after the access checks, never instead of them.
 */
const zipCache = new Map<string, { until: number; value: Promise<TrainingCaptions> }>();
const ZIP_CACHE_TTL_MS = 2 * 60_000;
const FAILED_READ_TTL_MS = 30_000;
const ZIP_CACHE_MAX = 32;

async function resolveDatasetUrl(versionId: number): Promise<string | null> {
  const resolved = await callModEndpoint(
    'training-data/resolve',
    { modelVersionId: versionId },
    'Training data'
  );
  const url = resolved.ok ? (resolved.body as { url?: string }).url : undefined;
  // Only an absolute https URL, which keeps a relative one off this app's own routes; the host is
  // the first-party resolver's choice and is not checked here.
  if (!url || !URL.canParse(url) || new URL(url).protocol !== 'https:') return null;
  return url;
}

async function readFromStorage(
  versionId: number,
  fetchFn: typeof fetch
): Promise<{ captions: TrainingCaptions; storageFailed: boolean }> {
  const url = await resolveDatasetUrl(versionId);
  if (!url) return { captions: { status: 'unavailable' }, storageFailed: false };
  const out = await readZipCaptions(fetchFn, url);
  if (out.status === 'unavailable') {
    logToAxiom({
      type: 'info',
      name: 'training-captions-unavailable',
      message: out.reason,
      versionId,
    });
    return { captions: { status: 'unavailable' }, storageFailed: true };
  }
  return { captions: out, storageFailed: false };
}
