import { env } from '$env/dynamic/private';
import { sql } from '@civitai/db/kysely';
import { isWeightsLocked } from '@civitai/shared';
import { dbRead, dbWrite } from './db';
import {
  getManagerWorkflow,
  isOrchestratorConfigured,
  probeOrchestratorBlob,
  type BlobProbe,
  releaseModerationGate,
} from './orchestrator';
import { trainingMediaOf, type TrainingAssetKind } from '$lib/training-media';
import { syncSearchIndex } from './search-index';
import { civitaiWebhookUrl } from './civitai-url';
import { callModEndpoint, type ActionResult } from './user-actions.service';
import { recordModActivity } from './mod-activity';
import { logToAxiom } from './axiom';
import { getClickhouse } from './clickhouse';
import { TRAINING_STEP_TYPES } from './training-orchestration.service';
import { usersByIds } from './users.service';
import { withheldUrls } from './retracted-media';
import { mapBounded, someBounded } from './bounded';
import { MAX_INT4, parseWorkflowId, type ParsedWorkflowId } from './workflow-id';
export { parseWorkflowId, type ParsedWorkflowId };

export const TRAINING_DATA_FILE_TYPE = 'Training Data';
const ANNOUNCEMENT_KEY = 'training-announcement';

export type TrainingResults = {
  version?: number;
  workflowId?: string;
  jobId?: string | null;
  startedAt?: string;
  submittedAt?: string;
  completedAt?: string;
  epochs?: unknown[];
  history?: unknown[];
};

type FileMetadata = {
  numImages?: number;
  numCaptions?: number;
  trainingResults?: TrainingResults;
};

/**
 * A version's current files, or all of them when none is current. A soft-deleted dataset stays a
 * fallback for moderators but never outranks its replacement.
 */
function preferCurrentFiles<T extends { deletedAt?: Date | null }>(files: T[]): T[] {
  const current = files.filter((file) => file.deletedAt == null);
  if (current.length) return current;
  // Latest removal first, so a score tie goes to the dataset that replaced the others.
  return [...files].sort((a, b) => Number(b.deletedAt) - Number(a.deletedAt));
}

/**
 * A version can carry several `Training Data` files and only one of them holds the run that matters.
 * Ported from the main app's `pickBestTrainingFile` — the scoring, not just "the first row": picking
 * differently shows a moderator a workflow id that belongs to a different attempt.
 */
export function pickBestTrainingFile<T extends { metadata: unknown; deletedAt?: Date | null }>(
  all: T[]
): T | undefined {
  const files = preferCurrentFiles(all);
  if (files.length <= 1) return files[0];

  let best: T | undefined;
  let bestScore = -1;
  for (const file of files) {
    const tr = (file.metadata as FileMetadata | null)?.trainingResults;
    let score = 0;
    if (tr) {
      score += 1;
      if (tr.workflowId) score += 2;
      if (tr.history?.length) score += 1;
      if (tr.epochs?.length) score += 2;
      if (tr.submittedAt) score += 1;
      if (tr.startedAt) score += 1;
      if (tr.completedAt) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = file;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Training models feed
// ---------------------------------------------------------------------------------------------

export type TrainingFeedQuery = {
  limit: number;
  cursor?: number;
  modelId?: number;
  username?: string;
  workflowId?: string;
  dateFrom?: Date;
  dateTo?: Date;
  cannotPublish?: boolean;
  /** Whose view this is: an owner's legacy profile image withheld from them is sent as null. */
  viewer: App.Locals['user'] | undefined;
};

export type TrainingFeedFile = {
  id: number;
  name: string;
  sizeKB: number;
  createdAt: Date;
  numImages: number | null;
  numCaptions: number | null;
};

export type TrainingFeedVersion = {
  id: number;
  name: string;
  status: string;
  baseModel: string;
  trainingStatus: string | null;
  createdAt: Date;
  files: TrainingFeedFile[];
};

export type TrainingFeedModel = {
  id: number;
  name: string;
  type: string;
  nsfw: boolean;
  poi: boolean;
  minor: boolean;
  tosViolation: boolean;
  status: string;
  createdAt: Date;
  publishedAt: Date | null;
  cannotPublish: boolean;
  userId: number;
  username: string | null;
  userImage: string | null;
  versions: TrainingFeedVersion[];
};

export async function getTrainingModelsFeed(query: TrainingFeedQuery): Promise<{
  items: TrainingFeedModel[];
  nextCursor?: number;
}> {
  const { limit, cursor, modelId, username, workflowId, dateFrom, dateTo, cannotPublish } = query;

  const models = await dbRead
    .selectFrom('Model as m')
    .innerJoin('User as u', 'u.id', 'm.userId')
    .where('m.uploadType', '=', 'Trained')
    .where('m.deletedAt', 'is', null)
    .$if(cursor != null, (qb) => qb.where('m.id', '<', cursor!))
    .$if(modelId != null, (qb) => qb.where('m.id', '=', modelId!))
    // Exact match, as the main app's feed does — a `contains` here would quietly widen a moderator's
    // "show me this account" into every account whose name contains it.
    .$if(!!username, (qb) => qb.where('u.username', '=', username!))
    .$if(!!dateFrom, (qb) => qb.where('m.createdAt', '>=', dateFrom!))
    .$if(!!dateTo, (qb) => qb.where('m.createdAt', '<=', dateTo!))
    .$if(cannotPublish === true, (qb) =>
      qb.where(sql<boolean>`m.meta->'cannotPublish' = 'true'::jsonb`)
    )
    .$if(cannotPublish === false, (qb) =>
      qb.where(sql<boolean>`m.meta->'cannotPublish' IS DISTINCT FROM 'true'::jsonb`)
    )
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ModelVersion as mv')
          .innerJoin('ModelFile as mf', 'mf.modelVersionId', 'mv.id')
          .select(sql<number>`1`.as('one'))
          .whereRef('mv.modelId', '=', 'm.id')
          .where('mf.type', '=', TRAINING_DATA_FILE_TYPE)
          .where('mf.dataPurged', '=', false)
          .$if(!!workflowId, (qb) =>
            qb.where(sql<boolean>`mf.metadata->'trainingResults'->>'workflowId' = ${workflowId}`)
          )
      )
    )
    .select([
      'm.id',
      'm.name',
      'm.type',
      'm.nsfw',
      'm.poi',
      'm.minor',
      'm.tosViolation',
      'm.status',
      'm.createdAt',
      'm.publishedAt',
      'm.userId',
      'u.username',
      'u.image as userImage',
      sql<boolean>`COALESCE(m.meta->'cannotPublish' = 'true'::jsonb, false)`.as('cannotPublish'),
    ])
    .orderBy('m.id', 'desc')
    .limit(limit)
    .execute();

  const modelIds = models.map((m) => m.id);
  const versions = modelIds.length
    ? await dbRead
        .selectFrom('ModelVersion as mv')
        .select([
          'mv.id',
          'mv.modelId',
          'mv.name',
          'mv.status',
          'mv.baseModel',
          'mv.trainingStatus',
          'mv.createdAt',
        ])
        .where('mv.modelId', 'in', modelIds)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('ModelFile as mf')
              .select(sql<number>`1`.as('one'))
              .whereRef('mf.modelVersionId', '=', 'mv.id')
              .where('mf.type', '=', TRAINING_DATA_FILE_TYPE)
              .where('mf.dataPurged', '=', false)
          )
        )
        .orderBy('mv.createdAt', 'desc')
        .execute()
    : [];

  const versionIds = versions.map((v) => v.id);
  const files = versionIds.length
    ? await dbRead
        .selectFrom('ModelFile as mf')
        .select([
          'mf.id',
          'mf.modelVersionId',
          'mf.name',
          'mf.sizeKB',
          'mf.createdAt',
          sql<number | null>`(mf.metadata->>'numImages')::int`.as('numImages'),
          sql<number | null>`(mf.metadata->>'numCaptions')::int`.as('numCaptions'),
        ])
        .where('mf.modelVersionId', 'in', versionIds)
        .where('mf.type', '=', TRAINING_DATA_FILE_TYPE)
        .where('mf.dataPurged', '=', false)
        .orderBy('mf.id', 'asc')
        .execute()
    : [];

  const filesByVersion = new Map<number, TrainingFeedFile[]>();
  for (const { modelVersionId, ...file } of files) {
    const list = filesByVersion.get(modelVersionId) ?? [];
    list.push(file);
    filesByVersion.set(modelVersionId, list);
  }

  const versionsByModel = new Map<number, TrainingFeedVersion[]>();
  for (const { modelId, ...version } of versions) {
    const list = versionsByModel.get(modelId) ?? [];
    list.push({ ...version, files: filesByVersion.get(version.id) ?? [] });
    versionsByModel.set(modelId, list);
  }

  const withheldAvatars = await withheldUrls(
    models.map((m) => m.userImage),
    query.viewer,
    'training-models'
  );
  return {
    items: models.map((m) => ({
      ...m,
      userImage: m.userImage && withheldAvatars.has(m.userImage) ? null : m.userImage,
      versions: versionsByModel.get(m.id) ?? [],
    })),
    nextCursor: models.length === limit ? models[models.length - 1].id : undefined,
  };
}

/** The account a model belongs to. Read server-side so a ban can never target a posted id. */
export async function getModelOwner(modelId: number): Promise<{ userId: number } | null> {
  const row = await dbRead
    .selectFrom('Model')
    .select('userId')
    .where('id', '=', modelId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  return row ?? null;
}

/** The jsonb `||` merge that sets `meta.cannotPublish` and leaves the rest of `meta` — minor-flag
 *  snapshots, scan state — as it was. */
const withCannotPublish = (value: boolean) =>
  sql`COALESCE("meta", '{}'::jsonb) || jsonb_build_object('cannotPublish', ${value}::boolean)`;

/** Toggles `meta.cannotPublish`, which the main app's publish path reads. */
export async function toggleCannotPublish(
  modelId: number
): Promise<{ ok: true; cannotPublish: boolean } | { ok: false; error: string }> {
  const model = await dbWrite
    .selectFrom('Model')
    .select(
      sql<boolean>`COALESCE(meta->'cannotPublish' = 'true'::jsonb, false)`.as('cannotPublish')
    )
    .where('id', '=', modelId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!model) return { ok: false, error: 'Model not found.' };

  const next = !model.cannotPublish;
  const result = await dbWrite
    .updateTable('Model')
    .set({ meta: withCannotPublish(next) })
    .where('id', '=', modelId)
    .executeTakeFirst();

  if (Number(result.numUpdatedRows) === 0) return { ok: false, error: 'Model not found.' };

  await syncSearchIndex({ entityType: 'model', entityId: modelId, action: 'update' });
  return { ok: true, cannotPublish: next };
}

/**
 * Sets `meta.cannotPublish` to `value`, in one UPDATE that matches only when the stored state differs,
 * so two writers asking for the same state cannot both think they made the change. Returns whether a
 * write happened: false when the model is deleted or missing, or already in that state.
 */
export async function setCannotPublish(modelId: number, value: boolean): Promise<boolean> {
  const result = await dbWrite
    .updateTable('Model')
    .set({ meta: withCannotPublish(value) })
    .where('id', '=', modelId)
    .where('deletedAt', 'is', null)
    .where(
      sql<boolean>`COALESCE("meta"->'cannotPublish' = 'true'::jsonb, false) <> ${value}::boolean`
    )
    .executeTakeFirst();

  if (Number(result.numUpdatedRows) === 0) return false;

  await syncSearchIndex({ entityType: 'model', entityId: modelId, action: 'update' });
  return true;
}

// ---------------------------------------------------------------------------------------------
// Training page announcement
// ---------------------------------------------------------------------------------------------

export const ANNOUNCEMENT_COLORS = ['yellow', 'red', 'blue', 'green', 'gray'] as const;
export type AnnouncementColor = (typeof ANNOUNCEMENT_COLORS)[number];
export type TrainingAnnouncement = { message: string; color: AnnouncementColor };

// Read through the primary: the panel reloads immediately after saving, and on replica lag it would
// show the operator the text they just replaced.
export async function getTrainingAnnouncement(): Promise<TrainingAnnouncement | null> {
  const row = await dbWrite
    .selectFrom('KeyValue')
    .select('value')
    .where('key', '=', ANNOUNCEMENT_KEY)
    .executeTakeFirst();
  const value = row?.value as Partial<TrainingAnnouncement> | undefined;
  if (!value || typeof value.message !== 'string') return null;
  const color = ANNOUNCEMENT_COLORS.includes(value.color as AnnouncementColor)
    ? (value.color as AnnouncementColor)
    : 'yellow';
  return { message: value.message, color };
}

export async function setTrainingAnnouncement(value: TrainingAnnouncement): Promise<void> {
  await dbWrite
    .insertInto('KeyValue')
    .values({ key: ANNOUNCEMENT_KEY, value: sql`${JSON.stringify(value)}::jsonb` })
    .onConflict((oc) =>
      oc.column('key').doUpdateSet({ value: sql`${JSON.stringify(value)}::jsonb` })
    )
    .execute();
}

// ---------------------------------------------------------------------------------------------
// Training data review (paused gate)
// ---------------------------------------------------------------------------------------------

export type PausedTrainingRow = {
  id: number;
  name: string;
  createdAt: Date;
  modelId: number;
  modelName: string;
  workflowId: string | null;
};

export type TrainingReviewRow = PausedTrainingRow & {
  /** The gate's run is waiting on a moderator. */
  underReview: boolean;
  /** False when the run was not read as a training run (no answer, or an unreadable one), so it is
   *  listed as is. */
  checked: boolean;
};

export type ClosedTrainingRow = PausedTrainingRow & {
  /** What the run and its gate report, for the moderator. */
  reason: string;
};

export type TrainingReviewQueue = {
  /** Rows a moderator can act on: under review first, then the unchecked; oldest first within each. */
  items: TrainingReviewRow[];
  /** Paused, but the orchestrator answered that the gate is no longer under review: nothing to rule. */
  closed: ClosedTrainingRow[];
  /** At least one row could not be checked; those are listed unchecked. */
  workflowFilterUnavailable: boolean;
  /** A read did not answer (as opposed to answering with something unreadable): worth retrying. */
  unanswered: boolean;
  /** More Paused versions than one build reads; the oldest were not checked. */
  truncated: boolean;
};

/** Paused versions read from the orchestrator per build. Exported for tests. */
export const MAX_PAUSED_VERSIONS = 300;

/**
 * Every Paused version whose gate's workflow the orchestrator still has, split by whether that gate is
 * still under review: a closed one is listed apart, with nothing to rule on.
 *
 * The orchestrator round-trip is NOT incidental. A paused version whose workflow has expired can never
 * be approved — the gate is gone — so listing it gives the moderator a row whose every button
 * errors. The read is the manager read the gate section uses, not the consumer read, which nudges
 * the orchestrator into reaping jobs: this build runs for the sidebar too, far more often than a page.
 *
 * A row that could not be read is kept, unchecked: dropping rows on a transport failure would render
 * as "nothing to review", which is the one answer this page must never give wrongly.
 */
export function getTrainingReviewQueue(): Promise<TrainingReviewQueue> {
  return reviewQueueCache.get();
}

export function invalidateTrainingReviewQueue(): void {
  reviewQueueCache.clear();
}

async function buildTrainingReviewQueue(): Promise<TrainingReviewQueue> {
  const fetched = await dbWrite
    .selectFrom('ModelVersion as mv')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .select(['mv.id', 'mv.name', 'mv.createdAt', 'm.id as modelId', 'm.name as modelName'])
    .where('mv.trainingStatus', '=', 'Paused')
    // Newest kept when over the cap: rows whose workflow is gone stay Paused forever and pile up at
    // the old end, where they would crowd out every live gate.
    .orderBy('mv.id', 'desc')
    .limit(MAX_PAUSED_VERSIONS + 1)
    .execute();
  const truncated = fetched.length > MAX_PAUSED_VERSIONS;
  const rows = fetched.slice(0, MAX_PAUSED_VERSIONS).sort((a, b) => a.id - b.id);
  if (!rows.length)
    return {
      items: [],
      closed: [],
      workflowFilterUnavailable: false,
      unanswered: false,
      truncated,
    };

  // The gate's picker, as the version route releases with: the scored one returns a version's
  // finished run, and the queue would check a workflow other than the one Approve acts on.
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select(['id', 'modelVersionId', 'metadata', 'deletedAt'])
    .where(
      'modelVersionId',
      'in',
      rows.map((r) => r.id)
    )
    .where('type', '=', TRAINING_DATA_FILE_TYPE)
    .orderBy('id', 'asc')
    .execute();

  const byVersion = new Map<number, typeof files>();
  for (const file of files) {
    const list = byVersion.get(file.modelVersionId) ?? [];
    list.push(file);
    byVersion.set(file.modelVersionId, list);
  }

  const withWorkflow = rows.map((row) => {
    const gated = pickGatedTrainingFile(byVersion.get(row.id) ?? []);
    const results = (gated?.metadata as FileMetadata | null)?.trainingResults;
    return { ...row, workflowId: results?.workflowId ?? null };
  });

  const reads = await mapBounded(
    withWorkflow,
    async (row): Promise<QueueRead | undefined> =>
      row.workflowId ? readForQueue(row.workflowId) : { kind: 'gone' },
    { concurrency: PENDING_READ_CONCURRENCY, budgetMs: PENDING_READ_BUDGET_MS }
  );

  const classified: TrainingReviewRow[] = [];
  const closed: ClosedTrainingRow[] = [];
  withWorkflow.forEach((row, i) => {
    const read = reads[i];
    if (read?.kind === 'gone') return;
    const reading = read?.kind === 'read' ? read.reading : null;
    // Closed only on a run that names this version: the file's workflow id is the owner's to write, and
    // Approve refuses a run that does not belong — that refusal must stay reachable.
    if (reading && !reading.underReview && reading.claimedModelVersionId === row.id)
      closed.push({ ...row, reason: closedGateReason(reading) });
    else
      classified.push({
        ...row,
        underReview: reading?.underReview ?? false,
        checked: reading !== null,
      });
  });
  return {
    items: [
      ...classified.filter((r) => r.underReview),
      ...classified.filter((r) => !r.underReview),
    ],
    closed,
    workflowFilterUnavailable: classified.some((r) => !r.checked),
    unanswered: reads.some((r) => r === undefined),
    truncated,
  };
}

/**
 * The Training Data Review badge: versions under review plus workflow-only gates. Null when either
 * half is partial, so the sidebar shows it as unknown rather than a short count.
 */
export async function countTrainingDataReview(): Promise<number | null> {
  const [queue, gates] = await Promise.all([
    reviewQueueCache.get(BADGE_MAX_AGE_MS),
    pendingCache.get(BADGE_MAX_AGE_MS),
  ]);
  // An unreadable run answered, and is listed not under review; only a read with no answer is partial.
  if (queue.unanswered || queue.truncated) return null;
  if (gates.ledgerUnavailable || gates.workflowFilterUnavailable || gates.truncated) return null;
  return queue.items.filter((r) => r.underReview).length + gates.items.length;
}

export type TrainingVersionDetail = {
  versionId: number;
  versionName: string;
  modelId: number;
  modelName: string;
  userId: number;
  username: string | null;
  workflowId: string | null;
  jobId: string | null;
  trainingResults: TrainingResults;
  /** Set only for a Training Studio run, whose dataset is per-item blobs on this workflow (its
   *  `Training Data` row points at the trained model). Read from version or model meta, not file
   *  metadata, which the owner can edit, and must match this version's own run: the model's other
   *  versions may be ordinary zip runs. */
  studioWorkflowId: string | null;
};

/**
 * Reads through the WRITE connection. `ModelFile.metadata` is TOASTed jsonb, which the logical
 * subscriber feeding the replica drops on UPDATE — on the replica `trainingResults` comes back empty
 * and the review page shows no workflow at all.
 */
export async function getTrainingVersionDetail(
  versionId: number
): Promise<TrainingVersionDetail | null> {
  const version = await dbWrite
    .selectFrom('ModelVersion as mv')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .innerJoin('User as u', 'u.id', 'm.userId')
    .select([
      'mv.id as versionId',
      'mv.name as versionName',
      'm.id as modelId',
      'm.name as modelName',
      'u.id as userId',
      'u.username',
      'mv.flags',
      // The version's own link, else its model's (a draft made before versions carried one).
      sql<
        string | null
      >`COALESCE(mv.meta->>'trainingStudioWorkflowId', m.meta->>'trainingStudioWorkflowId')`.as(
        'linkedStudioWorkflowId'
      ),
    ])
    .where('mv.id', '=', versionId)
    .executeTakeFirst();
  if (!version) return null;

  const stored = await getTrainingResults(versionId);
  const { linkedStudioWorkflowId, flags, ...rest } = version;
  // A weights-locked version's epoch urls reach no one, moderators included.
  const trainingResults =
    stored && isWeightsLocked(flags)
      ? {
          ...stored,
          epochs: stored.epochs?.map((epoch) => {
            if (!epoch || typeof epoch !== 'object') return epoch;
            // `model_url` is the v1 run shape.
            const {
              modelUrl: _modelUrl,
              model_url: _legacyModelUrl,
              ...kept
            } = epoch as Record<string, unknown>;
            return kept;
          }),
        }
      : stored;

  return {
    ...rest,
    studioWorkflowId:
      linkedStudioWorkflowId && trainingResults?.workflowId === linkedStudioWorkflowId
        ? linkedStudioWorkflowId
        : null,
    workflowId: trainingResults?.workflowId ?? null,
    jobId: trainingResults?.jobId ?? null,
    trainingResults: trainingResults ?? {},
  };
}

/**
 * The training file whose run is still AWAITING a gate.
 *
 * NOT `pickBestTrainingFile`: that scores a run UP for completion markers (+2 epochs, +1
 * `completedAt`), which is right for "show me this version's dataset" and exactly backwards for
 * finding a gate — a run waiting on one is by construction the least complete. On a version with two
 * runs the scored picker returns the finished one, and approving would release the wrong workflow.
 */
function pickGatedTrainingFile<T extends { metadata: unknown; deletedAt?: Date | null }>(
  all: T[]
): T | undefined {
  const files = preferCurrentFiles(all);
  const pending = files.filter((file) => {
    const tr = (file.metadata as FileMetadata | null)?.trainingResults;
    return !!tr?.workflowId && !tr?.completedAt;
  });
  return pending[0] ?? files[0];
}

/** The gate's workflow, as opposed to the dataset's — see `pickGatedTrainingFile`. */
async function getGateTrainingResults(versionId: number): Promise<TrainingResults | null> {
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select(['id', 'metadata', 'deletedAt'])
    .where('modelVersionId', '=', versionId)
    .where('type', '=', TRAINING_DATA_FILE_TYPE)
    .orderBy('id', 'asc')
    .execute();
  return (pickGatedTrainingFile(files)?.metadata as FileMetadata | null)?.trainingResults ?? null;
}

async function getTrainingResults(versionId: number): Promise<TrainingResults | null> {
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select(['id', 'metadata', 'deletedAt'])
    .where('modelVersionId', '=', versionId)
    .where('type', '=', TRAINING_DATA_FILE_TYPE)
    .execute();

  const best = pickBestTrainingFile(files);
  return (best?.metadata as FileMetadata | null)?.trainingResults ?? null;
}

/**
 * Releases the orchestrator's moderation gate for a paused training run.
 *
 * The webhook POST afterwards is not belt-and-braces: the orchestrator does not reliably fire it
 * itself, so without it an approved run stays Paused in our database.
 */
export async function moderateTrainingData(input: {
  modelVersionId: number;
  approve: boolean;
  moderatorId: number;
}): Promise<ActionResult> {
  if (!isOrchestratorConfigured()) return { ok: false, error: 'Orchestrator is not configured.' };

  const trainingResults = await getGateTrainingResults(input.modelVersionId);
  const workflowId = trainingResults?.workflowId;
  if (!workflowId) return { ok: false, error: 'No workflow id on this version.' };

  const loaded = await getManagerWorkflow(workflowId);
  if (!loaded.ok)
    return { ok: false, error: `Could not load workflow ${workflowId}: ${loaded.error}` };
  const workflow = (loaded.workflow ?? {}) as RawWorkflow;
  // The manager API writes PascalCase; the webhook takes the consumer API's camelCase, and every
  // workflow status is one word.
  const status = str(workflow.status)?.toLowerCase();

  // Checked BEFORE the gate is released, because both are knowable from what we already hold and
  // neither is recoverable afterwards: releasing a gate we cannot then record leaves the version Paused
  // with its job already approved, which is an incident per row rather than a retryable failure.
  if (!env.WEBHOOK_TOKEN)
    return {
      ok: false,
      error:
        'WEBHOOK_TOKEN is not configured, so the approval could not be recorded. Nothing was changed.',
    };
  if (!status)
    return {
      ok: false,
      error: `Workflow ${workflowId} reports no status, so the approval could not be recorded. Nothing was changed.`,
    };
  // The workflow id lives in ModelFile.metadata, which the model's OWNER can write, so on its own it
  // does not establish that this workflow is the one this version submitted. The tag is written by
  // the main app at submit time and the reviewed user cannot set it.
  if (!tagsOf(workflow).includes(`modelVersion:${input.modelVersionId}`))
    return {
      ok: false,
      error: `Workflow ${workflowId} does not belong to model version ${input.modelVersionId}, so the gate was not touched. Escalate this — it should not happen.`,
    };
  // After the tag check, so a reading of some other version's run cannot pass for this gate.
  // Refused only when the orchestrator says the gate is closed: a run it answered unreadably goes on
  // to the release, which refuses a closed gate itself.
  const read = readTrainingWorkflow(workflowId, workflow);
  if (read.ok && !read.reading.underReview)
    return { ok: false, error: `${closedGateReason(read.reading)} Nothing was changed.` };

  const released = await releaseModerationGate(workflowId, input.approve);
  if (!released.ok) return released;
  invalidatePendingWorkflowGates();
  invalidateTrainingReviewQueue();

  await recordModActivity({
    userId: input.moderatorId,
    entityType: 'modelVersion',
    entityId: input.modelVersionId,
    activity: input.approve ? 'trainingData:approve' : 'trainingData:deny',
  });
  logToAxiom({
    name: 'training-data-moderation',
    type: 'info',
    modelVersionId: input.modelVersionId,
    workflowId,
    approved: input.approve,
    moderatorId: input.moderatorId,
  });

  const synced = await notifyTrainingWebhook(input.modelVersionId, workflowId, status);
  // Again: a build during the webhook still saw the version Paused and under review.
  invalidateTrainingReviewQueue();
  if (!synced) {
    logToAxiom({
      name: 'training-data-moderation',
      type: 'error',
      important: true,
      message: 'gate released but the webhook did not land',
      modelVersionId: input.modelVersionId,
      workflowId,
      moderatorId: input.moderatorId,
    });
    return {
      ok: false,
      error: `The gate was ${
        input.approve ? 'approved' : 'denied'
      } at the orchestrator, but this version could not be taken out of Paused. Do NOT repeat the action — tell an infra owner.`,
    };
  }
  return { ok: true };
}

export const CSAM_CONTENTS = {
  nonRealMinors: 'AI-generated images/videos of non-real minors',
  realMinors: 'AI-edited images/videos of real minors',
  variations: 'AI-generated variations of uploaded CSAM',
  other: 'AI-generated sexualization of uploaded images/videos of minors',
} as const;
export type CsamContent = keyof typeof CSAM_CONTENTS;
export const CSAM_CONTENT_KEYS = Object.keys(CSAM_CONTENTS) as CsamContent[];

/**
 * Filing the report is the action, not a flag: the endpoint also denies the run and soft-deletes the
 * account. It stays in the main app because that fan-out — the NCMEC report row, the deny, the
 * soft-delete — is one transaction the spoke would have to re-derive.
 */
export async function reportTrainingDataCsam(input: {
  userId: number;
  modelVersionId: number;
  minorDepiction: 'real' | 'non-real';
  contents: CsamContent[];
}): Promise<ActionResult | { ok: true; warning: string }> {
  const result = await callModEndpoint('csam/training-data-report', input, 'CSAM report');
  if (!result.ok) return result;
  // 200 with a `warning` body means a leg of the fan-out failed (the report and soft-delete landed
  // anyway). Dropping it reports a live training run as fully handled.
  const warning = typeof result.body?.warning === 'string' ? result.body.warning : undefined;
  return warning ? { ok: true, warning } : { ok: true };
}

/**
 * Returns whether our side of the approval landed. The gate is already released at this point, so a
 * failure here is NOT a failed action — it is a half-done one, and reporting it as success is what
 * leaves a moderator re-approving the same rows every load while every gate is already open.
 */
async function notifyTrainingWebhook(
  modelVersionId: number,
  workflowId: string,
  status: string | undefined
): Promise<boolean> {
  const token = env.WEBHOOK_TOKEN;
  if (!token || !status) return false;

  const base = civitaiWebhookUrl();

  try {
    const res = await fetch(
      `${base}/webhooks/resource-training-v2/${modelVersionId}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowId, status }),
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!res.ok) console.error('[training-moderation] training webhook returned', res.status);
    return res.ok;
  } catch (e) {
    console.error('[training-moderation] training webhook failed', e);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Workflow-only training runs (no ModelVersion)
// ---------------------------------------------------------------------------------------------
//
// Training Studio and App Block trainings are submitted straight to the orchestrator, so no
// `ModelVersion` row exists and nothing above can reach them: the Paused queue is a Postgres query, and
// `moderateTrainingData` refuses a workflow without a `modelVersion:<id>` tag. Everything here is keyed
// by the WORKFLOW id instead, and reads the run from the orchestrator rather than from our database.

/**
 * Step types that are a training run, as the workflow JSON names them (`$type`). Not the ClickHouse
 * step-type names in `TRAINING_STEP_TYPES`, which were renamed on 2026-07-16 — the JSON kept these
 * (a live manager read on 2026-10-05 still returned `training`).
 */
const WORKFLOW_TRAINING_STEP_TYPES = ['training', 'imageResourceTraining'] as const;
type TrainingStepType = (typeof WORKFLOW_TRAINING_STEP_TYPES)[number];

/**
 * How long the orchestrator holds a gate when the step sets no timeout, per step type. Past it the gate
 * expires and the run is refunded, so a review that lands later does nothing.
 */
const DEFAULT_GATE_WINDOW_MS: Record<TrainingStepType, number> = {
  training: 48 * 3_600_000,
  imageResourceTraining: 24 * 3_600_000,
};

type RawStep = {
  $type?: unknown;
  timeout?: unknown;
  startedAt?: unknown;
  input?: unknown;
  output?: unknown;
};
type TrainingStep = RawStep & { $type: TrainingStepType };
type RawWorkflow = {
  id?: unknown;
  status?: unknown;
  createdAt?: unknown;
  tags?: unknown;
  steps?: unknown;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function trainingStepOf(workflow: RawWorkflow): TrainingStep | null {
  const steps = Array.isArray(workflow.steps) ? (workflow.steps as RawStep[]) : [];
  const step = steps.find(
    (s) =>
      !!s &&
      typeof s === 'object' &&
      (WORKFLOW_TRAINING_STEP_TYPES as readonly unknown[]).includes(s.$type)
  );
  return (step as TrainingStep | undefined) ?? null;
}

/** Lower-cased: the manager API writes `UnderReview`, the consumer API `underReview`. */
function moderationStatusOf(step: RawStep | null): string | null {
  const output = step?.output as { moderationStatus?: unknown } | null | undefined;
  const status = str(output?.moderationStatus);
  return status ? status.toLowerCase() : null;
}

const UNDER_REVIEW = 'underreview';

function tagsOf(workflow: RawWorkflow): string[] {
  return Array.isArray(workflow.tags)
    ? workflow.tags.filter((t): t is string => typeof t === 'string')
    : [];
}

/** The version a `modelVersion:<id>` tag CLAIMS; -1 when such a tag is present but unreadable. A claim
 *  only — see `confirmVersionClaims`. */
function claimedModelVersionOf(tags: string[]): number | null {
  for (const tag of tags) {
    const match = /^modelVersion:(\d{1,10})$/.exec(tag);
    if (match && Number(match[1]) <= MAX_INT4) return Number(match[1]);
  }
  return tags.some((t) => t.startsWith('modelVersion:')) ? -1 : null;
}

export type WorkflowOrigin =
  | { kind: 'app-block'; appId: string }
  | { kind: 'studio' }
  | { kind: 'other' };

/** Display only — the submitter writes these tags, so nothing is decided on them. */
function originOf(tags: string[]): WorkflowOrigin {
  const app = tags.find((t) => t.startsWith('app-block:'));
  if (app && app.length > 'app-block:'.length)
    return { kind: 'app-block', appId: app.slice('app-block:'.length) };
  if (tags.includes('training')) return { kind: 'studio' };
  return { kind: 'other' };
}

/** A .NET `TimeSpan` as the orchestrator serialises it — `[d.]hh:mm:ss[.fffffff]` — in ms. */
export function parseTimeSpanMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(value);
  if (!match) return null;
  const [, d, h, m, s] = match;
  return ((Number(d ?? 0) * 24 + Number(h)) * 60 + Number(m)) * 60_000 + Number(s) * 1000;
}

/**
 * When the gate stops accepting a ruling: the step's start plus its timeout, or the per-type default.
 * Approximate — the orchestrator stamps the deadline when it builds the jobs, a moment after start.
 */
function gateExpiresAt(workflow: RawWorkflow, step: TrainingStep, submittedAt: Date): string {
  const startMs = [str(step.startedAt), str(workflow.createdAt)]
    .map((v) => (v ? Date.parse(v) : NaN))
    .find((ms) => !Number.isNaN(ms));
  const start = startMs ?? submittedAt.getTime();
  const window = parseTimeSpanMs(step.timeout) ?? DEFAULT_GATE_WINDOW_MS[step.$type];
  return new Date(start + window).toISOString();
}

const BLOB_KEY_PATTERN = /^[0-9a-fA-F]{32}\.[A-Za-z0-9]{2,5}$/;
const BLOB_AIR_PREFIX = 'urn:air:other:other:orchestrator:blob@';

/** The blob key an item's `air` names. The orchestrator normalises items to the AIR form at submit, so
 *  the bare key is accepted only as a fallback; anything else is not served. */
function blobKeyOf(air: unknown): string | null {
  const value = str(air);
  if (!value) return null;
  const key = value.startsWith(BLOB_AIR_PREFIX) ? value.slice(BLOB_AIR_PREFIX.length) : value;
  return BLOB_KEY_PATTERN.test(key) ? key : null;
}

export type WorkflowDatasetItem = {
  index: number;
  /** Null when the item names something other than an orchestrator blob; such an item is not served. */
  blobKey: string | null;
  caption: string | null;
  /** Null when the key's extension is not renderable training media. */
  media: { mimeType: string; kind: TrainingAssetKind } | null;
};

export type WorkflowDataset =
  | { kind: 'blobs'; items: WorkflowDatasetItem[] }
  /** A packaged dataset (a zip). Its contents are not previewable here. */
  | { kind: 'archive'; count: number | null }
  | { kind: 'unknown' };

function datasetOf(step: RawStep): WorkflowDataset {
  const input = step.input as { trainingData?: unknown; trainingDataImagesCount?: unknown } | null;
  const data = input?.trainingData;
  if (data && typeof data === 'object') {
    const d = data as { type?: unknown; items?: unknown; count?: unknown };
    if (d.type === 'blobs' && Array.isArray(d.items))
      return {
        kind: 'blobs',
        items: d.items.map((raw, index) => {
          const item = (raw ?? {}) as { air?: unknown; caption?: unknown };
          const blobKey = blobKeyOf(item.air);
          return {
            index,
            blobKey,
            caption: str(item.caption),
            media: blobKey ? trainingMediaOf(blobKey) : null,
          };
        }),
      };
    if (d.type === 'zip')
      return { kind: 'archive', count: typeof d.count === 'number' ? d.count : null };
  }
  // imageResourceTraining's original shape: a URL to an archive plus a count beside it.
  if (typeof data === 'string')
    return {
      kind: 'archive',
      count:
        typeof input?.trainingDataImagesCount === 'number' ? input.trainingDataImagesCount : null,
    };
  return { kind: 'unknown' };
}

/** A run as read from its workflow JSON alone — before the model-version claim is checked. */
export type WorkflowReading = {
  workflowId: string;
  ownerId: number;
  submittedAt: string;
  status: string | null;
  stepType: TrainingStepType;
  /** Lower-cased (`underreview`, `approved`, …); null when the step reports none yet. */
  moderationStatus: string | null;
  underReview: boolean;
  origin: WorkflowOrigin;
  /** What a `modelVersion:` tag claims (-1 unreadable), unverified. */
  claimedModelVersionId: number | null;
  expiresAt: string;
  dataset: WorkflowDataset;
};

export type TrainingWorkflowDetail = WorkflowReading & {
  username: string | null;
  /** Set only when the claimed version's GATED training file (`pickGatedTrainingFile`) names THIS
   *  workflow: the run is then the one the version route releases, and is reviewed there, which also
   *  takes the version out of Paused. */
  modelVersionId: number | null;
  /** A `modelVersion:` tag that is unreadable, or names a version whose review would not release
   *  this run. The run is treated as workflow-only, and the page says why. */
  versionClaimUnconfirmed: boolean;
};

/**
 * One run, read for review. Pure over the workflow JSON so the ruling, the page, the queue and the blob
 * route all decide "which run, whose, what state" from the same reading.
 */
export function readTrainingWorkflow(
  workflowId: string,
  raw: unknown
): { ok: true; reading: WorkflowReading } | { ok: false; error: string } {
  const parsed = parseWorkflowId(workflowId);
  if (!parsed) return { ok: false, error: 'Not a workflow id.' };
  if (!raw || typeof raw !== 'object')
    return { ok: false, error: `Workflow ${workflowId} could not be read.` };
  const workflow = raw as RawWorkflow;
  // The read is keyed by the id we asked for; a body naming a different one is not this run.
  // Lenient on an absent id (the field is optional in the generated type), strict on a different one.
  if (str(workflow.id) && workflow.id !== workflowId)
    return {
      ok: false,
      error: `The orchestrator returned a different workflow for ${workflowId}.`,
    };

  const step = trainingStepOf(workflow);
  if (!step) return { ok: false, error: `Workflow ${workflowId} has no training step.` };

  const tags = tagsOf(workflow);
  const moderationStatus = moderationStatusOf(step);
  return {
    ok: true,
    reading: {
      workflowId,
      ownerId: parsed.ownerId,
      submittedAt: parsed.submittedAt.toISOString(),
      status: str(workflow.status),
      stepType: step.$type,
      moderationStatus,
      underReview: moderationStatus === UNDER_REVIEW,
      origin: originOf(tags),
      claimedModelVersionId: claimedModelVersionOf(tags),
      expiresAt: gateExpiresAt(workflow, step, parsed.submittedAt),
      dataset: datasetOf(step),
    },
  };
}

/**
 * Which of these runs really belong to the version their tag names: the training file that version's
 * gate review acts on (`pickGatedTrainingFile`) must carry the workflow id. The tag alone is the
 * submitter's to write, and trusting it would let any run hide from this queue behind a version that
 * never heard of it — or behind one whose review releases a different run.
 *
 * Read through the WRITE connection for the reason `getTrainingVersionDetail` gives: on the replica the
 * TOASTed `trainingResults` comes back empty. Throws on a database failure — callers decide whether
 * that is a refusal or an unchecked row.
 */
async function confirmVersionClaims(
  claims: { workflowId: string; versionId: number }[]
): Promise<Set<string>> {
  const real = claims.filter((c) => c.versionId > 0);
  if (!real.length) return new Set();
  const files = await dbWrite
    .selectFrom('ModelFile')
    .select(['id', 'modelVersionId', 'metadata', 'deletedAt'])
    .where(
      'modelVersionId',
      'in',
      real.map((c) => c.versionId)
    )
    .where('type', '=', TRAINING_DATA_FILE_TYPE)
    .orderBy('id', 'asc')
    .execute();
  const byVersion = new Map<number, typeof files>();
  for (const file of files) {
    const list = byVersion.get(file.modelVersionId) ?? [];
    list.push(file);
    byVersion.set(file.modelVersionId, list);
  }
  // The SAME picker the version route releases with. "Any file names this workflow" would hand the
  // moderator to a version page whose Approve releases a different run of that version.
  return new Set(
    real
      .filter((c) => {
        const gated = pickGatedTrainingFile(byVersion.get(c.versionId) ?? []);
        const tr = (gated?.metadata as FileMetadata | null)?.trainingResults;
        return tr?.workflowId === c.workflowId;
      })
      .map((c) => c.workflowId)
  );
}

export type WorkflowLoad =
  | { ok: true; detail: Omit<TrainingWorkflowDetail, 'username'> }
  | { ok: false; status: 400 | 404 | 422 | 502; error: string };

/**
 * The one path from a workflow id to a checked reading: parse, read from the orchestrator, read the
 * JSON, confirm any version claim. 400 malformed id, 404 the orchestrator does not have it, 422 not a
 * reviewable training run, 502 something could not be asked.
 */
async function loadTrainingWorkflow(workflowId: string): Promise<WorkflowLoad> {
  if (!parseWorkflowId(workflowId)) return { ok: false, status: 400, error: 'Not a workflow id.' };
  const loaded = await getManagerWorkflow(workflowId);
  if (!loaded.ok) return { ok: false, status: loaded.gone ? 404 : 502, error: loaded.error };
  const read = readTrainingWorkflow(workflowId, loaded.workflow);
  if (!read.ok) return { ok: false, status: 422, error: read.error };

  const { reading } = read;
  if (reading.claimedModelVersionId === null)
    return {
      ok: true,
      detail: { ...reading, modelVersionId: null, versionClaimUnconfirmed: false },
    };
  let confirmed: Set<string>;
  try {
    confirmed = await confirmVersionClaims([
      { workflowId, versionId: reading.claimedModelVersionId },
    ]);
  } catch (e) {
    console.error('[training-moderation] version claim check failed', e);
    return {
      ok: false,
      status: 502,
      error: "This run's model-version tag could not be checked against the database.",
    };
  }
  const owned = confirmed.has(workflowId);
  return {
    ok: true,
    detail: {
      ...reading,
      modelVersionId: owned ? reading.claimedModelVersionId : null,
      versionClaimUnconfirmed: !owned,
    },
  };
}

export async function getTrainingWorkflowDetail(
  workflowId: string
): Promise<
  { ok: true; detail: TrainingWorkflowDetail } | { ok: false; status: number; error: string }
> {
  const loaded = await loadTrainingWorkflow(workflowId);
  if (!loaded.ok) return loaded;
  const users = await usersByIds([loaded.detail.ownerId]).catch(() => new Map());
  return {
    ok: true,
    detail: { ...loaded.detail, username: users.get(loaded.detail.ownerId)?.username ?? null },
  };
}

const MAX_RULING_MESSAGE = 1000;

/** Delays between re-reads after a release. The release returns before the run's status reflects it,
 *  so the first read can still say under review for a ruling that is about to land. */
const RECHECK_DELAYS_MS = [750, 1500, 3000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Approve or deny the moderation gate of a workflow-only training run.
 *
 * Every refusal happens BEFORE the gate is touched, from a read this call made itself. The release is
 * the one irreversible step, so it is recorded the moment the orchestrator accepts it — as the version
 * path does — whatever the re-read says next. An accepted release is not proof the ruling took effect,
 * so the run is re-read and only a status that moved is reported as done; one that has not is reported
 * as not applied. Refunds on deny/expiry are the orchestrator's.
 */
export async function moderateTrainingWorkflow(
  input: {
    workflowId: string;
    approve: boolean;
    message?: string | null;
    moderatorId: number;
    /** The moderator confirmed reviewing a dataset this app cannot preview. Required to approve one. */
    reviewedElsewhere?: boolean;
  },
  options: { recheckDelaysMs?: number[]; probeBudgetMs?: number } = {}
): Promise<{ ok: true; moderationStatus: string } | { ok: false; error: string; needsAck?: true }> {
  const { workflowId, approve, moderatorId } = input;
  // A malformed id is refused inside the load, before anything is asked of the orchestrator.
  const loaded = await loadTrainingWorkflow(workflowId);
  if (!loaded.ok) return { ok: false, error: `${loaded.error} Nothing was changed.` };
  const before = loaded.detail;

  if (before.modelVersionId !== null)
    return {
      ok: false,
      error: `This run belongs to model version ${before.modelVersionId} — review it at /audit/training-data/${before.modelVersionId}, which also updates the version. Nothing was changed.`,
    };

  if (!before.underReview)
    return {
      ok: false,
      error: `This run is not awaiting review (moderation status: ${
        before.moderationStatus ?? 'none'
      }). Nothing was changed.`,
    };

  // Approving what nobody here could look at needs the moderator to say they looked at it elsewhere.
  // Decided from this call's own probe of the items — the checkbox is only how the page asks — and
  // the probe answers at the first viewable item: one is all the rule needs.
  if (
    approve &&
    !input.reviewedElsewhere &&
    !(await anyItemViewable(before.dataset, { budgetMs: options.probeBudgetMs }))
  )
    return {
      ok: false,
      needsAck: true,
      error:
        "No item of this run's dataset could be confirmed viewable just now. Approve only after reviewing it another way, and tick that you did. Nothing was changed.",
    };

  const message = approve
    ? undefined
    : input.message?.trim().slice(0, MAX_RULING_MESSAGE) || undefined;
  const released = await releaseModerationGate(workflowId, approve, message);
  if (!released.ok) return { ok: false, error: released.error };
  invalidatePendingWorkflowGates();

  await recordModActivity({
    userId: moderatorId,
    entityType: 'user',
    entityId: before.ownerId,
    activity: approve ? 'trainingWorkflow:approve' : 'trainingWorkflow:deny',
  });

  // Re-read until the status moves. A read that fails is not a verdict either way, so it resets.
  let after: string | null | undefined;
  for (const delay of options.recheckDelaysMs ?? RECHECK_DELAYS_MS) {
    await sleep(delay);
    const again = await getManagerWorkflow(workflowId);
    const reread = again.ok ? readTrainingWorkflow(workflowId, again.workflow) : null;
    after = reread?.ok ? reread.reading.moderationStatus : undefined;
    if (after !== undefined && after !== UNDER_REVIEW) break;
  }
  // Again: a build during the re-reads still saw the run under review, and would hold it.
  invalidatePendingWorkflowGates();

  const log = {
    name: 'training-workflow-moderation',
    workflowId,
    ownerId: before.ownerId,
    approved: approve,
    moderatorId,
    after: after ?? null,
    reason: message ?? null,
  };

  if (after === undefined) {
    logToAxiom({ ...log, type: 'error', important: true, message: 'outcome unconfirmed' });
    return {
      ok: false,
      error:
        'The orchestrator accepted the ruling but the run could not be re-read to confirm it. Reload this page to see the outcome before doing anything else.',
    };
  }
  if (after === UNDER_REVIEW) {
    logToAxiom({ ...log, type: 'error', important: true, message: 'accepted but not applied' });
    return {
      ok: false,
      error:
        'The orchestrator accepted the ruling, but the run still reads under review — it was not applied yet. Reload in a moment; if it is still under review then, rule again.',
    };
  }
  const expected = approve ? 'approved' : 'rejected';
  if (after !== expected) {
    logToAxiom({ ...log, type: 'error', important: true, message: 'unexpected end state' });
    return {
      ok: false,
      error: `The run is now "${after}", not ${expected}. It may have expired or been ruled on elsewhere at the same moment.`,
    };
  }

  logToAxiom({ ...log, type: 'info' });
  return { ok: true, moderationStatus: after };
}

/** How far back a pending gate can have been CHARGED. Must exceed the longest `DEFAULT_GATE_WINDOW_MS`:
 *  the gate window runs from the step's start, not from the charge, so queue wait extends it. */
const PENDING_WINDOW_MS = 72 * 3_600_000;
/** Workflows read from the orchestrator per page load. Exported for tests. */
export const MAX_PENDING_CANDIDATES = 300;
const PENDING_READ_CONCURRENCY = 8;
/** The whole fan-out of orchestrator reads gets this long; whatever has not answered is listed as
 *  unchecked rather than holding the page. */
const PENDING_READ_BUDGET_MS = 20_000;
/** How long one build of either queue serves a page load. A ruling clears it in this process only, so
 *  another replica can list a ruled run for up to this long. */
const QUEUE_CACHE_MS = 30_000;
/** The sidebar badge takes a build up to this old rather than start one on every refresh. */
const BADGE_MAX_AGE_MS = 2 * 60_000;
/** The ledger's candidate list. A just-submitted gate can take this long to appear. */
const LEDGER_CACHE_MS = 2 * 60_000;
type QueueRead =
  | { kind: 'gone' }
  | { kind: 'read'; reading: WorkflowReading }
  /** Answered, but not a training run this app can read. */
  | { kind: 'unreadable' };

function closedGateReason(reading: WorkflowReading): string {
  return `The gate is not under review (run: ${
    reading.status?.toLowerCase() ?? 'no status'
  }, gate: ${reading.moderationStatus ?? 'no moderation status'}).`;
}

export type TrainingGateState =
  | { state: 'open' }
  /** The orchestrator says so, or there is no workflow to ask about: Approve and Deny cannot act. */
  | { state: 'closed'; reason: string }
  /** Not confirmed either way. The actions stay available: a failed read must not block a ruling. */
  | { state: 'unknown'; reason: string };

/**
 * Whether a version's gate can still be ruled on, from the file and the manager read Approve acts on.
 * Decided by the orchestrator, not `trainingStatus`, which a webhook copies from it and can lag.
 * Never rejects.
 */
export async function getTrainingGateState(versionId: number): Promise<TrainingGateState> {
  try {
    const workflowId = (await getGateTrainingResults(versionId))?.workflowId;
    if (!workflowId)
      return { state: 'closed', reason: 'This version has no training workflow to rule on.' };
    const read = await readForQueue(workflowId);
    if (!read)
      return {
        state: 'unknown',
        reason: 'The orchestrator did not answer, so the gate could not be confirmed open.',
      };
    if (read.kind === 'gone')
      return {
        state: 'closed',
        reason: `Workflow ${workflowId} is gone: its gate expired or was removed.`,
      };
    if (read.kind === 'unreadable')
      return {
        state: 'unknown',
        reason: `Workflow ${workflowId} could not be read as a training run, so the gate could not be confirmed open.`,
      };
    if (read.reading.underReview) return { state: 'open' };
    // As in the queue: a run that does not name this version is left to Approve to refuse.
    if (read.reading.claimedModelVersionId !== versionId)
      return {
        state: 'unknown',
        reason: `Workflow ${workflowId} does not name this version, so its gate could not be confirmed.`,
      };
    return { state: 'closed', reason: closedGateReason(read.reading) };
  } catch (e) {
    console.error('[training-data] gate check failed', e);
    return { state: 'unknown', reason: 'The gate could not be checked.' };
  }
}

/** One queue row's workflow, through the manager read. Undefined when the orchestrator did not answer. */
async function readForQueue(workflowId: string): Promise<QueueRead | undefined> {
  const loaded = await getManagerWorkflow(workflowId);
  if (!loaded.ok) return loaded.gone ? { kind: 'gone' } : undefined;
  const read = readTrainingWorkflow(workflowId, loaded.workflow);
  return read.ok ? { kind: 'read', reading: read.reading } : { kind: 'unreadable' };
}

export type PendingWorkflowGate = {
  workflowId: string;
  ownerId: number;
  username: string | null;
  submittedAt: string;
  origin: WorkflowOrigin | null;
  expiresAt: string | null;
  /** False when the run could not be fully checked (orchestrator or database), so it is listed as is. */
  verified: boolean;
  /** Carries a `modelVersion:` tag that is unreadable, or names a version whose review would not
   *  release this run. */
  versionClaimUnconfirmed: boolean;
};

export type PendingWorkflowGates = {
  /** Oldest first — the oldest is the closest to expiring. */
  items: PendingWorkflowGate[];
  /** The charge ledger could not be read, so there is no list at all — NOT "nothing to review". */
  ledgerUnavailable: boolean;
  /** At least one run could not be checked; those are listed unverified. */
  workflowFilterUnavailable: boolean;
  /** More candidates than one load reads; the newest were not checked. */
  truncated: boolean;
};

const ymdhms = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Workflow-only training runs waiting on a moderator.
 *
 * The orchestrator offers no "open gates" query, so candidates come from the Buzz ledger: every
 * training charge in the window, less the ones already refunded and the ones whose training step has
 * already ended (a step row is written only at the end — without this every finished run of the window
 * would be read). Each survivor is then read from the orchestrator and kept only if it is under review
 * and not a confirmed model-version run (those are on the version queue above).
 *
 * A run submitted at no charge has no ledger row and does not appear here.
 */
export function getPendingWorkflowGates(
  options: { now?: number; readBudgetMs?: number } = {}
): Promise<PendingWorkflowGates> {
  // A caller shaping the build (tests) gets its own; the cache holds only the default build.
  if (options.now !== undefined || options.readBudgetMs !== undefined)
    return buildPendingWorkflowGates(options);
  return pendingCache.get();
}

type LedgerCandidates = { ok: true; ids: string[] } | { ok: false };

/**
 * One build serves every caller for `ttlMs` (or a caller's own `maxAgeMs`), and concurrent callers
 * share it. A build that failed, or that `discard` rejects, is dropped so the next caller tries again.
 */
function sharedBuild<T>(
  ttlMs: number,
  build: () => Promise<T>,
  discard: (result: T) => boolean = () => false
) {
  let cache: { at: number; result: Promise<T> } | null = null;
  return {
    get(maxAgeMs = ttlMs): Promise<T> {
      const now = Date.now();
      if (cache && now - cache.at < maxAgeMs) return cache.result;
      const entry = { at: now, result: build() };
      cache = entry;
      void entry.result.then(
        (r) => {
          if (discard(r) && cache === entry) cache = null;
        },
        () => {
          if (cache === entry) cache = null;
        }
      );
      return entry.result;
    },
    clear() {
      cache = null;
    },
  };
}

const pendingCache = sharedBuild(
  QUEUE_CACHE_MS,
  () => buildPendingWorkflowGates({}),
  (r) => r.ledgerUnavailable || r.workflowFilterUnavailable
);
const reviewQueueCache = sharedBuild(QUEUE_CACHE_MS, buildTrainingReviewQueue, (r) => r.unanswered);
// Rulings do not clear it: a ruled run is dropped by its re-read, not by the ledger.
const ledgerCache = sharedBuild(
  LEDGER_CACHE_MS,
  () => readLedgerCandidates(Date.now()),
  (r) => !r.ok
);

/** Tests only — the ledger cache outlives a ruling. */
export function resetTrainingQueueCaches(): void {
  ledgerCache.clear();
}

/** Called after any accepted ruling, and by tests. */
export function invalidatePendingWorkflowGates(): void {
  pendingCache.clear();
}

async function readLedgerCandidates(now: number): Promise<LedgerCandidates> {
  const since = ymdhms(now - PENDING_WINDOW_MS);
  // Three queries, not one: the same anti-join written as `NOT IN (subquery)` measured over 20s against
  // under 1s for the three run separately.
  try {
    const ch = getClickhouse();
    const [charges, refunds, ended] = await Promise.all([
      ch.$query<{ workflowId: string }>(`
        SELECT JSONExtractString(details, 'workflowId') AS workflowId
        FROM buzzTransactions
        WHERE type = 'training' AND date >= '${since}' AND workflowId != ''
        GROUP BY workflowId
        ORDER BY min(date) ASC
      `),
      ch.$query<{ workflowId: string }>(`
        SELECT DISTINCT JSONExtractString(details, 'workflowId') AS workflowId
        FROM buzzTransactions
        WHERE type = 'refund' AND date >= '${since}'
      `),
      // The type filter is load-bearing: without it this reads every workflow's steps.
      ch.$query<{ workflowId: string }>(`
        SELECT DISTINCT workflowId
        FROM orchestration.workflowSteps
        WHERE createdAt >= '${since}' AND ${TRAINING_STEP_TYPES}
      `),
    ]);
    const done = new Set([...refunds, ...ended].map((r) => r.workflowId));
    return {
      ok: true,
      ids: charges.map((c) => c.workflowId).filter((id) => !done.has(id) && parseWorkflowId(id)),
    };
  } catch (e) {
    console.error('[training-moderation] pending gate ledger read failed', e);
    return { ok: false };
  }
}

async function buildPendingWorkflowGates(options: {
  now?: number;
  readBudgetMs?: number;
}): Promise<PendingWorkflowGates> {
  const ledger =
    options.now !== undefined ? await readLedgerCandidates(options.now) : await ledgerCache.get();
  if (!ledger.ok)
    return {
      items: [],
      ledgerUnavailable: true,
      workflowFilterUnavailable: false,
      truncated: false,
    };
  const candidates = ledger.ids;

  const truncated = candidates.length > MAX_PENDING_CANDIDATES;
  const page = candidates.slice(0, MAX_PENDING_CANDIDATES);

  type Checked = { workflowId: string; reading?: WorkflowReading; unknown: boolean };
  const checked = await mapBounded(
    page,
    async (workflowId): Promise<Checked | null> => {
      const read = await readForQueue(workflowId);
      if (!read) return { workflowId, unknown: true };
      return read.kind === 'read' && read.reading.underReview
        ? { workflowId, reading: read.reading, unknown: false }
        : null;
    },
    {
      concurrency: PENDING_READ_CONCURRENCY,
      budgetMs: options.readBudgetMs ?? PENDING_READ_BUDGET_MS,
    }
  );

  // In ledger order. A read that did not finish within the budget is not an answer: listed, unchecked.
  const kept = page
    .map((workflowId, i) => (checked[i] === undefined ? { workflowId, unknown: true } : checked[i]))
    .filter((c): c is Checked => !!c);

  // Model-version claims, confirmed in one query. A confirmed one is the version queue's; an unconfirmed
  // one stays here, flagged. If the check itself fails the claimed rows stay, unverified.
  const claims = kept.flatMap((c) =>
    c.reading?.claimedModelVersionId != null
      ? [{ workflowId: c.workflowId, versionId: c.reading.claimedModelVersionId }]
      : []
  );
  let owned: Set<string> | null = new Set();
  if (claims.length)
    owned = await confirmVersionClaims(claims).catch((e) => {
      console.error('[training-moderation] version claim check failed', e);
      return null;
    });

  const listed = kept.filter((c) => !owned?.has(c.workflowId));
  const users = await usersByIds(listed.map((c) => parseWorkflowId(c.workflowId)!.ownerId)).catch(
    () => new Map()
  );

  const items = listed.map(({ workflowId, reading, unknown }): PendingWorkflowGate => {
    const parsed = parseWorkflowId(workflowId)!;
    const claimed = reading?.claimedModelVersionId != null;
    return {
      workflowId,
      ownerId: parsed.ownerId,
      username: users.get(parsed.ownerId)?.username ?? null,
      submittedAt: parsed.submittedAt.toISOString(),
      origin: reading?.origin ?? null,
      expiresAt: reading?.expiresAt ?? null,
      verified: !unknown && !(claimed && owned === null),
      versionClaimUnconfirmed: claimed && owned !== null,
    };
  });

  return {
    items,
    ledgerUnavailable: false,
    workflowFilterUnavailable: items.some((i) => !i.verified),
    truncated,
  };
}

const DATASET_CACHE_MS = 60_000;
const DATASET_CACHE_MAX = 50;
const datasetCache = new Map<string, { at: number; dataset: WorkflowDataset; ownerId: number }>();

/** Tests only — the cache is module state. */
export const clearTrainingWorkflowBlobCache = () => datasetCache.clear();

/**
 * The blob key behind item `index` of a run's dataset, resolved from a read of the workflow made here —
 * the browser names a position, never a URL or a key.
 *
 * Deliberately NOT gated on the review state or the version claim: a moderator may need to look at a
 * dataset after the ruling, and the page that links here already decides who can open it.
 */
export async function resolveTrainingWorkflowBlob(
  workflowId: string,
  index: number
): Promise<
  { ok: true; blobKey: string; ownerId: number } | { ok: false; status: number; error: string }
> {
  if (!parseWorkflowId(workflowId)) return { ok: false, status: 400, error: 'Not a workflow id.' };

  // The review page asks once per thumbnail, so the read is held briefly rather than repeated for every
  // item of a large dataset. Still this app's own read of the workflow, keyed by its id.
  const cached = datasetCache.get(workflowId);
  let entry = cached && Date.now() - cached.at < DATASET_CACHE_MS ? cached : undefined;
  if (!entry) {
    const loaded = await getManagerWorkflow(workflowId);
    if (!loaded.ok) return { ok: false, status: loaded.gone ? 404 : 502, error: loaded.error };
    const read = readTrainingWorkflow(workflowId, loaded.workflow);
    if (!read.ok) return { ok: false, status: 422, error: read.error };
    entry = { at: Date.now(), dataset: read.reading.dataset, ownerId: read.reading.ownerId };
    datasetCache.delete(workflowId);
    if (datasetCache.size >= DATASET_CACHE_MAX)
      datasetCache.delete(datasetCache.keys().next().value!);
    datasetCache.set(workflowId, entry);
  }

  const { dataset, ownerId } = entry;
  if (dataset.kind !== 'blobs')
    return { ok: false, status: 404, error: 'This run has no individually stored dataset items.' };
  const item = Number.isInteger(index) && index >= 0 ? dataset.items[index] : undefined;
  if (!item) return { ok: false, status: 404, error: 'No such dataset item.' };
  if (!item.blobKey)
    return { ok: false, status: 404, error: 'This dataset item is not a stored blob.' };
  return { ok: true, blobKey: item.blobKey, ownerId };
}

/**
 * What a moderator can actually see of each stored dataset item: `blocked` was blocked by the
 * orchestrator's screening and is not viewable here (it would otherwise render as a placeholder that
 * reads like the upload), `unavailable` is missing or not yet scanned, `unchecked` got no answer about
 * the item — none within the budget, or the orchestrator was busy, failing, refused this app or is
 * not configured.
 */
export type DatasetItemState = 'viewable' | 'blocked' | 'unavailable' | 'unchecked';

const ITEM_PROBE_CONCURRENCY = 8;
const ITEM_PROBE_BUDGET_MS = 20_000;

export async function getDatasetItemStates(
  dataset: WorkflowDataset,
  options: { budgetMs?: number } = {}
): Promise<Record<number, DatasetItemState>> {
  if (dataset.kind !== 'blobs') return {};
  const stored = dataset.items.filter((item) => item.blobKey);
  const probed = await mapBounded(
    stored,
    async (item): Promise<DatasetItemState> => {
      try {
        const probe = await probeOrchestratorBlob(item.blobKey!);
        if (isViewableProbe(probe)) return 'viewable';
        if (probe.kind === 'unavailable' && isNoAnswer(probe.status)) return 'unchecked';
        return probe.kind;
      } catch {
        return 'unchecked';
      }
    },
    { concurrency: ITEM_PROBE_CONCURRENCY, budgetMs: options.budgetMs ?? ITEM_PROBE_BUDGET_MS }
  );
  return Object.fromEntries(stored.map((item, i) => [item.index, probed[i] ?? 'unchecked']));
}

/** THE rule for "a moderator can see this item": the page's `viewable` state and the approve-time
 *  check both come from it, so `hasViewableItem` on the page and `anyItemViewable` here agree. */
const isViewableProbe = (probe: BlobProbe) => probe.kind === 'content';

/** A probe status that says nothing about the item — the orchestrator was busy, failing, refused this
 *  app, or is not configured (0) — as opposed to an answer that the item is missing or unscanned. */
const isNoAnswer = (status: number) =>
  status === 0 || status === 401 || status === 403 || status === 429 || status >= 500;

/**
 * Whether at least one stored item probes viewable — the approve-time form of `hasViewableItem`, which
 * answers at the first one instead of mapping the whole dataset. `false` includes "none answered in time".
 */
async function anyItemViewable(
  dataset: WorkflowDataset,
  options: { budgetMs?: number } = {}
): Promise<boolean> {
  if (dataset.kind !== 'blobs') return false;
  return someBounded(
    dataset.items.filter((item) => item.blobKey),
    async (item) => isViewableProbe(await probeOrchestratorBlob(item.blobKey!)),
    { concurrency: ITEM_PROBE_CONCURRENCY, budgetMs: options.budgetMs ?? ITEM_PROBE_BUDGET_MS }
  );
}
