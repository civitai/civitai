import {
  getWorkflow,
  NsfwLevel,
  queryWorkflows,
  submitWorkflow,
} from '@civitai/orchestration-client';
import type { Workflow } from '@civitai/orchestration-client';
import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { challengeCoverImageSql } from '~/server/games/daily-challenge/challenge-helpers';
import {
  generateCoverPrompt,
  pickCoverCandidate,
} from '~/server/games/daily-challenge/generative-content';
import { logToAxiom, safeError } from '~/server/logging/client';
import { claimOnce } from '~/server/redis/claim-once';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import type { CoverGen, CoverGenStatus } from '~/server/schema/challenge.schema';
import { coverGenSchema } from '~/server/schema/challenge.schema';
import { stageGenerationOutputImage } from '~/server/services/blocks/block-image-upload.service';
import type { createImage } from '~/server/services/image.service';
import { assertGenerationAllowedNow } from '~/server/services/generation/generation-status-gate';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import type { SurfaceData } from '~/server/services/orchestrator/form-graph/types';
import { createNanoBananaInput } from '~/server/services/orchestrator/form-graph/nano-banana.handler';
import type { GenerationHandlerCtx } from '~/server/services/orchestrator/orchestration-new.service';
import { normalizeStepOutput } from '~/server/services/orchestrator/step-output';
import { outputImages } from '~/server/services/remix-app-run.service';
import { takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { exceedsNsfwLevel } from '~/shared/constants/orchestrator.constants';

/**
 * Generated covers for system dailies. A daily is created with a copy of its featured model's
 * showcase image as the cover; this job replaces it with a cover drawn for the day's theme, and
 * leaves the current cover in place whenever that does not work out. Each state move only applies
 * from the status the tick read, so an overlapping tick or a retry is a no-op.
 * docs/features/challenge-platform.md → Generated covers.
 */

/** Queued dailies starting before this keep the cover they have. */
export const ADOPT_FROM = new Date('2027-01-01T00:00:00Z');
/** A daily closer than this to going public keeps its cover: a swap must land before visibleAt. */
const LEAD_MS = 2 * 60 * 60 * 1000;
const STUCK_MOVE_MS = 30 * 60 * 1000;
const GENERATING_MAX_MS = 60 * 60 * 1000;
const SCAN_MAX_MS = 2 * 60 * 60 * 1000;

const COVER_IMAGES = 4;
const MAX_SUBMIT_PER_RUN = 3;
const MAX_STAGE_PER_RUN = 3;
/** Submissions per UTC day, outage resubmissions included. */
const DAILY_CEILING = 12;
/** Buzz the job may spend per UTC day, as the orchestrator bills it: outage resubmissions and
 * workflows whose submit reply was lost count too. */
const DAILY_BUZZ_BUDGET = 1_000;
const COVER_TAG = 'daily-challenge-cover';
const BREAKER_FAILURES = 5;
const BREAKER_PAUSE_S = 30 * 60;
const HOUR_S = 60 * 60;
const ALERT_EVERY_S = 15 * 60;
const FALLBACK_ALERT_WINDOW = 20;
const FALLBACK_ALERT_SHARE = 0.3;

export const COVER_MODELS = { first: 'nano-banana-3', outage: 'nano-banana-pro' } as const;
const TERMINAL_WORKFLOW = new Set(['succeeded', 'failed', 'expired', 'canceled']);
const ACTIVE_STATUSES: CoverGenStatus[] = [
  'pending',
  'submitting',
  'generating',
  'staging',
  'scanning',
];

const isOn = () => isFlipt(FLIPT_FEATURE_FLAGS.DAILY_CHALLENGE_GENERATED_COVER);

/** The `coverGen` a new daily starts with, or none when it goes public too soon to swap. */
export function initialCoverGen(coverImageId: number, visibleAt: Date, now: Date) {
  if (visibleAt.getTime() - now.getTime() <= LEAD_MS) return undefined;
  return {
    status: 'pending',
    fallbackImageId: coverImageId,
    expectedCoverId: coverImageId,
    movedAt: now.toISOString(),
  } satisfies CoverGen;
}

/** Creation's `coverGen`: none while the flag is off. */
export async function coverGenForNewDaily(coverImageId: number, visibleAt: Date) {
  if (!(await isOn())) return undefined;
  return initialCoverGen(coverImageId, visibleAt, new Date());
}

type OutputImage = ReturnType<typeof outputImages>[number];

/** How many images came back, and why the others could not be staged. */
type OutputCounts = { returned: number; blocked: string[]; unavailable: number; abovePg: number };

export type GeneratingOutcome =
  | { kind: 'wait' }
  | { kind: 'infra'; reason: string }
  | { kind: 'content'; reason: string; counts: OutputCounts }
  | { kind: 'stage'; images: OutputImage[]; counts: OutputCounts };

/** What a generating row does next, from its workflow (undefined: unreadable). */
export function generatingOutcome(
  coverGen: CoverGen,
  workflow: Pick<Workflow, 'status' | 'steps'> | undefined,
  now: Date
): GeneratingOutcome {
  const status = workflow?.status ?? '';
  if (!TERMINAL_WORKFLOW.has(status)) {
    if (now.getTime() - movedAtMs(coverGen) > GENERATING_MAX_MS)
      return { kind: 'infra', reason: `workflow stuck: ${status || 'unreadable'}` };
    return { kind: 'wait' };
  }
  if (status !== 'succeeded') return { kind: 'infra', reason: `workflow ${status}` };
  // Blocked blobs are already dropped; one the orchestrator rated above PG is never uploaded.
  const usable = outputImages(workflow as Workflow);
  const pg = usable.filter((image) => !exceedsNsfwLevel(image.nsfwLevel, NsfwLevel.PG));
  const returned = (workflow?.steps ?? []).flatMap((step) =>
    normalizeStepOutput(step as Parameters<typeof normalizeStepOutput>[0])
  );
  const blocked = returned.flatMap((blob) => blob.blockedReason || []);
  const counts = {
    returned: returned.length,
    blocked,
    unavailable: returned.length - usable.length - blocked.length,
    abovePg: usable.length - pg.length,
  };
  if (!pg.length) return { kind: 'content', reason: 'no output rated PG', counts };
  return { kind: 'stage', images: pg.slice(0, COVER_IMAGES), counts };
}

export type CandidateRow = { id: number; ingestion: string; passes: boolean };
export type ScanningOutcome =
  | { kind: 'wait' }
  | { kind: 'pick'; ids: number[] }
  | { kind: 'infra'; reason: string }
  | { kind: 'content'; reason: string };

const UNSCANNED = new Set(['Pending', 'Rescan']);

/** What a scanning row does next, from its candidates as the primary has them now. */
export function scanningOutcome(
  coverGen: CoverGen,
  candidates: CandidateRow[],
  now: Date
): ScanningOutcome {
  const unscanned = candidates.filter((c) => UNSCANNED.has(c.ingestion));
  const timedOut = now.getTime() - movedAtMs(coverGen) > SCAN_MAX_MS;
  if (unscanned.length && !timedOut) return { kind: 'wait' };
  const passing = candidates.filter((c) => c.passes).map((c) => c.id);
  if (passing.length) return { kind: 'pick', ids: passing };
  // A scan that never finished is the scanner's failure, not the image's rating.
  if (unscanned.length) return { kind: 'infra', reason: 'scan unfinished' };
  return { kind: 'content', reason: 'no candidate passed the cover gate' };
}

/** After an infrastructure failure: once more on the outage model, else keep the current cover. */
export function afterInfraFailure(coverGen: CoverGen): Partial<CoverGen> {
  if ((coverGen.model ?? COVER_MODELS.first) === COVER_MODELS.first)
    return { status: 'pending', model: COVER_MODELS.outage };
  return { status: 'fallback' };
}

function movedAtMs(coverGen: CoverGen) {
  const ms = coverGen.movedAt ? Date.parse(coverGen.movedAt) : NaN;
  // An unreadable stamp counts as old, so the row times out instead of waiting forever.
  return Number.isFinite(ms) ? ms : 0;
}

const coverGenSql = Prisma.sql`c.metadata->'coverGen'`;

/** The swap's winner test: a cover any viewer may be shown, not a person of interest, scanned PG. */
const coverWinnerSql = () => Prisma.sql`(
  ${challengeCoverImageSql}
  AND i.poi = FALSE
  AND i.ingestion = 'Scanned'::"ImageIngestionStatus"
  AND i."nsfwLevel" = 1
)`;

/**
 * Moves a row's `coverGen` from `from` (and its workflow or `movedAt`, when given), merging `patch`.
 * False when the row is no longer there: another tick or a reschedule moved it first.
 */
export async function moveCoverGen(
  challengeId: number,
  from: { status: CoverGenStatus; workflowId?: string; movedAt?: string },
  patch: Partial<CoverGen> & { status: CoverGenStatus },
  now = new Date()
) {
  const next = { ...patch, movedAt: now.toISOString() };
  const moved = await dbWrite.$executeRaw`
    UPDATE "Challenge" c
    SET metadata = jsonb_set(
      ${asJsonbObjectSql('c.metadata')},
      '{coverGen}',
      ${asJsonbObjectSql(`c.metadata->'coverGen'`)} || ${JSON.stringify(next)}::jsonb
    )
    WHERE c.id = ${challengeId}
      AND ${coverGenSql}->>'status' = ${from.status}
      ${
        from.workflowId
          ? Prisma.sql`AND ${coverGenSql}->>'workflowId' = ${from.workflowId}`
          : Prisma.empty
      }
      ${from.movedAt ? Prisma.sql`AND ${coverGenSql}->>'movedAt' = ${from.movedAt}` : Prisma.empty}
  `;
  return moved === 1;
}

/**
 * Starts `coverGen` on queued system dailies that have none, whose cover is still the copy creation
 * made (no post, owned by the judge's account), that start on or after ADOPT_FROM and go public
 * later than the lead time. A moderator's own cover is left alone.
 */
export async function adoptQueuedDailies(now = new Date()) {
  return dbWrite.$executeRaw`
    UPDATE "Challenge" c
    SET metadata = jsonb_set(
      ${asJsonbObjectSql('c.metadata')},
      '{coverGen}',
      jsonb_build_object(
        'status', 'pending',
        'fallbackImageId', c."coverImageId",
        'expectedCoverId', c."coverImageId",
        'movedAt', ${now.toISOString()}::text
      )
    )
    FROM "Image" i, "ChallengeJudge" cj
    WHERE i.id = c."coverImageId"
      AND cj.id = c."judgeId"
      AND i."postId" IS NULL
      AND i."userId" = cj."userId"
      AND c.source = 'System'
      AND c.status = 'Scheduled'
      AND c."startsAt" >= ${ADOPT_FROM}
      AND c."visibleAt" > ${new Date(now.getTime() + LEAD_MS)}
      AND NOT (${asJsonbObjectSql('c.metadata')} ? 'coverGen')
  `;
}

type ActiveRow = {
  id: number;
  title: string;
  theme: string | null;
  invitation: string | null;
  status: string;
  visibleAt: Date | null;
  coverImageId: number | null;
  judgeUserId: number;
  occasion: string | null;
  coverGen: unknown;
};

async function readActiveRows() {
  // primary: each row's coverGen decides what is submitted or swapped next.
  return dbWrite.$queryRaw<ActiveRow[]>`
    SELECT c.id, c.title, c.theme, c.invitation, c.status::text AS status, c."visibleAt",
      c."coverImageId", COALESCE(cj."userId", c."createdById") AS "judgeUserId",
      c.metadata->'dailyPlan'->>'occasion' AS occasion, ${coverGenSql} AS "coverGen"
    FROM "Challenge" c
    LEFT JOIN "ChallengeJudge" cj ON cj.id = c."judgeId"
    WHERE ${coverGenSql}->>'status' IN (${Prisma.join(ACTIVE_STATUSES)})
    ORDER BY c."visibleAt" NULLS LAST, c.id
    LIMIT 100
  `;
}

export async function readCandidates(ids: number[]) {
  if (!ids.length) return [];
  // primary: the gate must see a moderation flag set since the scan.
  return dbWrite.$queryRaw<CandidateRow[]>`
    SELECT i.id, i.ingestion::text AS ingestion, (${coverWinnerSql()}) AS passes
    FROM "Image" i
    WHERE i.id IN (${Prisma.join(ids)})
  `;
}

/**
 * Swaps the cover in one statement: the challenge's cover and its collection's image, and
 * `coverGen` to done. Refuses unless the winner passes the gate now, the challenge is still
 * Scheduled and not yet public, its cover is still `expectedCoverId`, and the row is still scanning.
 */
export async function swapCover(
  challengeId: number,
  expectedCoverId: number,
  winnerId: number,
  now = new Date()
) {
  const done = JSON.stringify({
    status: 'done',
    expectedCoverId: winnerId,
    movedAt: now.toISOString(),
  });
  const [result] = await dbWrite.$queryRaw<{ swapped: number }[]>`
    WITH winner AS (
      SELECT i.id FROM "Image" i WHERE i.id = ${winnerId} AND ${coverWinnerSql()}
    ), swapped AS (
      UPDATE "Challenge" c
      SET "coverImageId" = w.id,
        metadata = jsonb_set(
          ${asJsonbObjectSql('c.metadata')},
          '{coverGen}',
          ${asJsonbObjectSql(`c.metadata->'coverGen'`)} || ${done}::jsonb
        )
      FROM winner w
      WHERE c.id = ${challengeId}
        AND c.status = 'Scheduled'
        AND c."visibleAt" > now()
        AND c."coverImageId" = ${expectedCoverId}
        AND ${coverGenSql}->>'status' = 'scanning'
      RETURNING c."collectionId", w.id AS "imageId"
    ), collection AS (
      UPDATE "Collection" col SET "imageId" = s."imageId"
      FROM swapped s WHERE col.id = s."collectionId"
      RETURNING col.id
    )
    SELECT (SELECT COUNT(*) FROM swapped)::int AS swapped
  `;
  return (result?.swapped ?? 0) === 1;
}

type AlertType = 'breaker' | 'ceiling' | 'budget' | 'fallbackShare' | 'brakeUnreadable';

async function alert(type: AlertType, details: Record<string, unknown>) {
  // Redis down: alert anyway, a duplicate beats a silent outage.
  const fresh = await claimOnce(
    `${REDIS_KEYS.DAILY_CHALLENGE_COVER.ALERT}:${type}`,
    ALERT_EVERY_S
  ).catch(() => true);
  if (!fresh) return;
  logToAxiom({
    name: 'daily-challenge-cover.alert',
    type: 'error',
    message: `daily challenge cover ${type}`,
    payload: { alertType: type, ...details },
  });
}

function log(message: string, payload: Record<string, unknown>) {
  logToAxiom({ name: 'daily-challenge-cover', type: 'info', message, payload });
}

/** Counts an infrastructure failure toward the breaker, and opens it at BREAKER_FAILURES an hour. */
async function recordInfraFailure(challengeId: number, reason: string) {
  try {
    const n = await takeClusterWindowCount(
      'dailyChallengeCoverFailures',
      REDIS_KEYS.DAILY_CHALLENGE_COVER.FAILURES,
      HOUR_S
    );
    // A reply that is not a number opens the breaker: an outage must not keep spending.
    if (!(n < BREAKER_FAILURES)) {
      await redis.set(REDIS_KEYS.DAILY_CHALLENGE_COVER.BREAKER, '1', { EX: BREAKER_PAUSE_S });
      await alert('breaker', { failedLastHour: n, challengeId, lastReason: reason });
    }
  } catch (error) {
    await alert('brakeUnreadable', { brake: 'breaker', error: safeError(error) });
  }
}

/** Takes one of the day's submissions; false (no submit) when the ceiling is hit or unreadable. */
async function takeDailySubmission(now: Date) {
  const day = now.toISOString().slice(0, 10);
  try {
    const n = await takeClusterWindowCount(
      'dailyChallengeCoverSubmissions',
      `${REDIS_KEYS.DAILY_CHALLENGE_COVER.SUBMISSIONS}:${day}`,
      26 * HOUR_S
    );
    if (n <= DAILY_CEILING) return true;
    await alert('ceiling', { day, ceiling: DAILY_CEILING });
    return false;
  } catch (error) {
    await alert('brakeUnreadable', { brake: 'ceiling', error: safeError(error) });
    return false;
  }
}

/** A cost the orchestrator left null or absent is unreadable: NaN, never the 0 Number(null) gives. */
const buzz = (total: unknown) => (typeof total === 'number' ? total : NaN);

/** Buzz billed today to the job's workflows, read from the orchestrator so no cache eviction resets it. */
async function spentToday(now: Date) {
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const { data } = await queryWorkflows({
    client: internalOrchestratorClient,
    query: { tags: [COVER_TAG], fromDate: dayStart, take: 100 },
  });
  if (!data?.items) throw new Error('workflow query failed');
  // More than a page is far past any budget, and an unreadable cost cannot be counted.
  if (data.next) throw new Error('more cover workflows today than one page');
  return data.items.reduce((sum, workflow) => sum + buzz(workflow.cost?.total), 0);
}

/** The orchestrator's price for this body, from a dry run that bills nothing. */
async function quote(body: CoverWorkflowBody) {
  const { data } = await submitWorkflow({
    client: internalOrchestratorClient,
    body,
    query: { whatif: true },
  });
  return buzz(data?.cost?.total);
}

/** False (no submit) when this workflow would take the day past the budget, or either read fails. */
async function withinDailyBudget(body: CoverWorkflowBody, budget: Budget, now: Date) {
  try {
    const [listed, cost] = await Promise.all([spentToday(now), quote(body)]);
    if (!Number.isFinite(listed) || !Number.isFinite(cost)) throw new Error('cost not a number');
    // Counts this run's submissions twice once the query lists them: the safe side.
    const spent = listed + budget.quoted;
    if (spent + cost <= DAILY_BUZZ_BUDGET) {
      budget.quoted += cost;
      return true;
    }
    await alert('budget', { budget: DAILY_BUZZ_BUDGET, spent, cost });
    return false;
  } catch (error) {
    await alert('brakeUnreadable', { brake: 'budget', error: safeError(error) });
    return false;
  }
}

async function submissionsAllowed() {
  try {
    if (await redis.get(REDIS_KEYS.DAILY_CHALLENGE_COVER.BREAKER)) return false;
    await assertGenerationAllowedNow({});
    return true;
  } catch (error) {
    log('submissions paused', { error: safeError(error) });
    return false;
  }
}

type Row = ActiveRow & { gen: CoverGen };
type CoverWorkflowBody = NonNullable<Parameters<typeof submitWorkflow>[0]>['body'];
/** quoted: Buzz this run has submitted, which a workflow query may not list yet. */
type Budget = { submits: number; stagings: number; canSubmit: boolean; quoted: number };

async function toFallback(row: Row, reason: string, now: Date) {
  const moved = await moveCoverGen(
    row.id,
    { status: row.gen.status, workflowId: row.gen.workflowId },
    { status: 'fallback', reason },
    now
  );
  if (moved)
    log('fallback', {
      challengeId: row.id,
      from: row.gen.status,
      reason,
      workflowId: row.gen.workflowId,
    });
  return moved;
}

async function onInfraFailure(row: Row, reason: string, now: Date) {
  await recordInfraFailure(row.id, reason);
  const next = afterInfraFailure(row.gen);
  if (next.status === 'fallback') return toFallback(row, reason, now);
  await moveCoverGen(
    row.id,
    { status: row.gen.status, workflowId: row.gen.workflowId },
    { ...next, status: 'pending', reason },
    now
  );
}

async function submit(row: Row, budget: Budget, now: Date) {
  if (!budget.canSubmit || budget.submits >= MAX_SUBMIT_PER_RUN) return;
  budget.canSubmit = await submissionsAllowed();
  if (!budget.canSubmit) return;

  const model = row.gen.model ?? COVER_MODELS.first;
  const prompt =
    row.gen.prompt ??
    (await generateCoverPrompt({
      title: row.title,
      theme: row.theme,
      invitation: row.invitation,
      occasion: row.occasion,
    }));
  // movedAt: a theme rewrite since the read restarts the row at pending with a new movedAt, and
  // this prompt is for the old theme.
  if (
    !(await moveCoverGen(
      row.id,
      { status: 'pending', movedAt: row.gen.movedAt },
      { status: 'submitting', prompt, model },
      now
    ))
  )
    return;
  const submitting: Row = { ...row, gen: { ...row.gen, status: 'submitting', prompt, model } };

  const [step] = await createNanoBananaInput(
    {
      surface: 'NanoBanana',
      nanoBananaMode: model === COVER_MODELS.first ? 'v3' : 'pro',
      prompt,
      quantity: COVER_IMAGES,
      aspectRatio: { value: '3:2' },
      resolution: '2K',
    } as unknown as SurfaceData<'NanoBanana'>,
    {} as GenerationHandlerCtx
  );
  const body: CoverWorkflowBody = { tags: [COVER_TAG, `challenge-${row.id}`], steps: [step] };

  if (!(await withinDailyBudget(body, budget, now)) || !(await takeDailySubmission(now))) {
    budget.canSubmit = false;
    await moveCoverGen(row.id, { status: 'submitting' }, { status: 'pending' }, now);
    return;
  }
  budget.submits++;

  const { data, error } = await submitWorkflow({
    client: internalOrchestratorClient,
    body,
  }).catch((e: unknown) => ({ data: undefined, error: e }));
  if (data?.id) {
    const tracked = await moveCoverGen(
      row.id,
      { status: 'submitting' },
      { status: 'generating', workflowId: data.id },
      now
    );
    // Untracked: a reschedule restarted the row meanwhile. Logged so the spend reconciles.
    log(tracked ? 'submitted' : 'submitted untracked', {
      challengeId: row.id,
      model,
      workflowId: data.id,
    });
    return;
  }
  await onInfraFailure(
    submitting,
    `submit failed: ${String((error as { detail?: unknown })?.detail ?? error)}`,
    now
  );
}

/** What a tick reaches outside this module for: storage, the image row and the vision pick. */
export type CoverTickDeps = {
  stageOutputImage: typeof stageGenerationOutputImage;
  createImage: (input: Parameters<typeof createImage>[0]) => Promise<{ id: number }>;
  pickCover: typeof pickCoverCandidate;
};

const productionDeps: CoverTickDeps = {
  stageOutputImage: (input) => stageGenerationOutputImage(input),
  createImage: (input) =>
    import('~/server/services/image.service').then((service) => service.createImage(input)),
  pickCover: (input) => pickCoverCandidate(input),
};

function logOutputs(row: Row, counts: OutputCounts) {
  log('outputs', { challengeId: row.id, workflowId: row.gen.workflowId, ...counts });
}

async function stage(
  row: Row,
  { images, counts }: Extract<GeneratingOutcome, { kind: 'stage' }>,
  budget: Budget,
  now: Date,
  deps: CoverTickDeps
) {
  if (budget.stagings >= MAX_STAGE_PER_RUN) return;
  const from = { status: 'generating' as const, workflowId: row.gen.workflowId };
  if (!(await moveCoverGen(row.id, from, { status: 'staging' }, now))) return;
  budget.stagings++;
  logOutputs(row, counts);

  const candidateIds: number[] = [];
  for (const output of images) {
    try {
      const staged = await deps.stageOutputImage({
        imageUrl: output.url,
        width: output.width ?? null,
        height: output.height ?? null,
        source: 'daily-challenge-cover',
      });
      // No post: a bare image the scan rates, owned by the judge like the showcase copy.
      const image = await deps.createImage({
        url: staged.url,
        type: 'image',
        mimeType: staged.mimeType,
        hash: staged.hash,
        width: staged.width,
        height: staged.height,
        metadata: staged.metadata,
        meta: { prompt: row.gen.prompt },
        userId: row.judgeUserId,
      });
      candidateIds.push(image.id);
    } catch (error) {
      log('stage failed', { challengeId: row.id, error: safeError(error) });
    }
  }
  if (!candidateIds.length) {
    // Our upload failed, not the generation: count it, but a resubmission would not help.
    await recordInfraFailure(row.id, 'no output could be staged');
    return toFallback(
      { ...row, gen: { ...row.gen, status: 'staging' } },
      'no output could be staged',
      now
    );
  }
  await moveCoverGen(row.id, { status: 'staging' }, { status: 'scanning', candidateIds }, now);
}

async function settleScan(row: Row, now: Date, deps: CoverTickDeps) {
  const candidates = await readCandidates(row.gen.candidateIds ?? []);
  const outcome = scanningOutcome(row.gen, candidates, now);
  if (outcome.kind === 'wait') return;
  if (outcome.kind === 'content') return toFallback(row, outcome.reason, now);
  if (outcome.kind === 'infra') {
    await recordInfraFailure(row.id, outcome.reason);
    // One more wait on the same candidates, so a scanner outage neither uses the row up nor pays again.
    if (row.gen.scanRequeued) return toFallback(row, outcome.reason, now);
    return moveCoverGen(
      row.id,
      { status: 'scanning' },
      { status: 'scanning', scanRequeued: true, reason: outcome.reason },
      now
    );
  }

  const winnerId = await deps
    .pickCover({
      title: row.title,
      theme: row.theme,
      candidates: await readCandidateImages(outcome.ids),
    })
    .catch((error: unknown) => {
      log('pick failed', { challengeId: row.id, error: safeError(error) });
      return outcome.ids[0];
    });
  const id = winnerId ?? outcome.ids[0];
  if (await swapCover(row.id, row.gen.expectedCoverId, id, now)) {
    log('swapped', { challengeId: row.id, imageId: id, fallbackImageId: row.gen.fallbackImageId });
    return;
  }
  await toFallback(row, 'swap refused: cover changed, gate failed or challenge public', now);
}

async function readCandidateImages(ids: number[]) {
  // primary: just staged; the replica may not have the rows yet.
  return dbWrite.image.findMany({
    where: { id: { in: ids } },
    select: { id: true, url: true, width: true, height: true },
  });
}

async function advance(row: Row, budget: Budget, now: Date, deps: CoverTickDeps) {
  const { gen } = row;
  if (row.status !== 'Scheduled' || !row.visibleAt || row.visibleAt <= now)
    return toFallback(row, 'no longer scheduled before going public', now);
  // A moderator's cover: the swap would refuse it, so spend nothing more.
  if (row.coverImageId !== gen.expectedCoverId) return toFallback(row, 'cover changed', now);

  switch (gen.status) {
    case 'pending':
      if (row.visibleAt.getTime() - now.getTime() <= LEAD_MS)
        return toFallback(row, 'too close to going public', now);
      return submit(row, budget, now);
    case 'submitting':
    case 'staging':
      // A tick died mid-move. Never resubmitted, so a crash cannot pay twice.
      if (now.getTime() - movedAtMs(gen) > STUCK_MOVE_MS)
        return toFallback(row, `stuck in ${gen.status}`, now);
      return;
    case 'generating': {
      if (!gen.workflowId) return onInfraFailure(row, 'no workflow id', now);
      const { data: workflow } = await getWorkflow({
        client: internalOrchestratorClient,
        path: { workflowId: gen.workflowId },
      }).catch(() => ({ data: undefined }));
      const outcome = generatingOutcome(gen, workflow, now);
      if (outcome.kind === 'wait') return;
      if (outcome.kind === 'infra') return onInfraFailure(row, outcome.reason, now);
      if (outcome.kind === 'content') {
        logOutputs(row, outcome.counts);
        return toFallback(row, outcome.reason, now);
      }
      return stage(row, outcome, budget, now, deps);
    }
    case 'scanning':
      return settleScan(row, now, deps);
  }
}

async function alertOnFallbackShare() {
  // primary: read right after this tick's own moves.
  const [share] = await dbWrite.$queryRaw<{ fallback: number; finished: number }[]>`
    SELECT COUNT(*) FILTER (WHERE s = 'fallback')::int AS fallback, COUNT(*)::int AS finished
    FROM (
      SELECT c.metadata->'coverGen'->>'status' AS s
      FROM "Challenge" c
      WHERE c.metadata->'coverGen'->>'status' IN ('done', 'fallback')
      ORDER BY c.metadata->'coverGen'->>'movedAt' DESC
      LIMIT ${FALLBACK_ALERT_WINDOW}
    ) recent
  `;
  if (!share || share.finished < FALLBACK_ALERT_WINDOW / 2) return;
  if (share.fallback / share.finished > FALLBACK_ALERT_SHARE) await alert('fallbackShare', share);
}

export async function runDailyChallengeCoverTick(
  now = new Date(),
  deps: CoverTickDeps = productionDeps
) {
  if (!(await isOn())) {
    log('tick', { flagOn: false });
    return { skipped: true };
  }

  const adopted = await adoptQueuedDailies(now);
  const rows = await readActiveRows();
  const budget: Budget = { submits: 0, stagings: 0, canSubmit: true, quoted: 0 };
  for (const raw of rows) {
    const parsed = coverGenSchema.safeParse(raw.coverGen);
    if (!parsed.success) continue;
    const row: Row = { ...raw, gen: parsed.data };
    try {
      await advance(row, budget, now, deps);
    } catch (error) {
      log('advance failed', {
        challengeId: row.id,
        status: row.gen.status,
        error: safeError(error),
      });
    }
  }
  if (rows.length) await alertOnFallbackShare();
  const result = { adopted, rows: rows.length, submitted: budget.submits, staged: budget.stagings };
  log('tick', { flagOn: true, ...result });
  return result;
}
