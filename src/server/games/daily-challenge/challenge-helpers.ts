import { Prisma } from '@prisma/client';
import { challengeCoverSql, imageNotRestrictedSql } from '~/server/common/image-visibility';
import { dbRead, dbWrite } from '~/server/db/client';
import {
  getReportListedHiddenImageIds,
  SIGNED_OUT_REPORT_LISTED,
} from '~/server/services/report-listed-visibility';
import { logToAxiom } from '~/server/logging/client';
import {
  recordChallengeOperationSpentBuzz,
  recordChallengeWinnerConflictUnresolved,
  recordChallengeWinnerPlaceDivergence,
} from '~/server/prom/challenge.metrics';
import { isPrismaRawUniqueViolation, isPrismaUniqueViolation } from '~/server/utils/errorHandling';
import { backoffDelay } from '~/utils/backoff';
import { removeTags } from '~/utils/string-helpers';
import type { ChallengeBuzzType } from '~/server/games/daily-challenge/challenge-currency';
import {
  isImageHiddenFromGreenViewer,
  winnerImageFields,
  winnerImageStateSql,
} from '~/server/games/daily-challenge/challenge-visibility';
import type { PersistedChallengeWinner } from '~/server/games/daily-challenge/challenge-winner-reconcile';
import {
  challengeJudgingCategoriesSchema,
  type ChallengeJudgingCategory,
} from '~/server/schema/challenge.schema';
import { challengeJudgingEngineForCreate } from '~/server/services/challenge-judge.service';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { usesNsfwRubrics } from '~/server/services/challenge-category.service';
import {
  CHALLENGE_JOB_BATCH_SIZE,
  DEFAULT_CATEGORY_ROWS,
} from '~/shared/constants/challenge.constants';
import type { ImageIngestionStatus, PoolTrigger } from '~/shared/utils/prisma/enums';
import {
  ChallengeReviewCostType,
  ChallengeIngestionStatus,
  ChallengeSource,
  ChallengeStatus,
  CollectionMode,
  PrizeMode,
} from '~/shared/utils/prisma/enums';
import {
  deriveChallengeNsfwLevel,
  parseJudgeScore,
  type JudgeScore,
  type Prize,
} from './daily-challenge.utils';

// Re-export pure pool computation (lives in separate file to avoid pulling
// DB/Redis into client bundles)
export { computeDynamicPool, distributePrizes } from './challenge-pool';

// Author-supplied text sent to the text-moderation scan. Description is RTE HTML, so tags are
// stripped.
export function buildChallengeModerationText(challenge: {
  title: string | null;
  theme: string | null;
  themeElements?: string[] | null;
  description: string | null;
  invitation: string | null;
}) {
  const themeElementsLine = challenge.themeElements?.length
    ? challenge.themeElements.join(', ')
    : null;

  return [
    challenge.title,
    challenge.theme,
    themeElementsLine,
    challenge.description ? removeTags(challenge.description) : null,
    challenge.invitation,
  ]
    .filter(Boolean)
    .join('\n');
}

// =============================================================================
// Challenge Table Helpers (New System)
// =============================================================================
// Note: Challenge entries are stored as CollectionItems in the challenge's collection.
// Use collection service methods for entry management.

export type ChallengeDetails = {
  id: number;
  startsAt: Date;
  endsAt: Date;
  visibleAt: Date;
  title: string;
  description: string | null;
  theme: string | null;
  invitation: string | null;
  coverImageId: number | null;
  coverUrl: string | null;
  coverImageHash: string | null;
  coverImageWidth: number | null;
  coverImageHeight: number | null;
  nsfwLevel: number;
  allowedNsfwLevel: number; // Bitwise NSFW levels allowed for entries
  modelVersionIds: number[]; // Array of allowed model version IDs
  collectionId: number | null; // Collection for entries (null if not yet created)
  judgeId: number | null; // ChallengeJudge ID (null if no judge assigned)
  judgingPrompt: string | null;
  judgingEngine: string;
  reviewPercentage: number;
  maxReviews: number | null;
  maxEntriesPerUser: number;
  prizes: Prize[];
  entryPrize: Prize | null;
  entryPrizeRequirement: number; // Min entries for participation prize
  prizePool: number;
  prizeMode: PrizeMode;
  basePrizePool: number;
  buzzPerAction: number;
  poolTrigger: PoolTrigger | null;
  maxPrizePool: number | null;
  prizeDistribution: number[] | null;
  operationBudget: number;
  operationSpent: number;
  reviewCostType: ChallengeReviewCostType;
  reviewCost: number;
  createdById: number | null; // nullable: creator account deletion sets this NULL (FK ON DELETE SET NULL)
  source: ChallengeSource;
  buzzType: ChallengeBuzzType;
  status: ChallengeStatus;
  ingestion: ChallengeIngestionStatus;
  scannedAt: Date | null;
  entryFee: number;
  maxParticipants: number | null;
  judgingCategories: unknown; // raw JSON; parse with challengeJudgingCategoriesSchema
  eventId: number | null;
  metadata: Record<string, unknown> | null;
};

type ChallengeDbRow = Omit<
  ChallengeDetails,
  | 'modelVersionIds'
  | 'coverImageId'
  | 'coverUrl'
  | 'coverImageHash'
  | 'coverImageWidth'
  | 'coverImageHeight'
  | 'prizes'
  | 'entryPrize'
  | 'prizeDistribution'
  | 'judgeId'
> & {
  modelVersionIds: number[] | null; // Can be null from DB
  coverImageId: number | null;
  coverUrl: string | null;
  coverImageHash: string | null;
  coverImageWidth: number | null;
  coverImageHeight: number | null;
  prizes: Prize[] | string; // JSON comes as string or parsed
  entryPrize: Prize | string | null;
  prizeDistribution: number[] | string | null; // JSON comes as string or parsed; null for Fixed mode
  judgeId: number | null;
};

export const challengeCoverImageSql = Prisma.sql`${imageNotRestrictedSql()} AND ${challengeCoverSql()}`;

// Shared column list for both the single-row and batched challenge lookups — keeps the two
// queries (and their cover-image subquery hydration) from drifting apart.
const challengeSelectFragment = Prisma.sql`
  c.id,
  c."startsAt",
  c."endsAt",
  c."visibleAt",
  c.title,
  c.description,
  c.theme,
  c.invitation,
  c."coverImageId",
  (SELECT url FROM "Image" i WHERE i.id = c."coverImageId" AND ${challengeCoverImageSql}) as "coverUrl",
  (SELECT hash FROM "Image" i WHERE i.id = c."coverImageId" AND ${challengeCoverImageSql}) as "coverImageHash",
  (SELECT width FROM "Image" i WHERE i.id = c."coverImageId" AND ${challengeCoverImageSql}) as "coverImageWidth",
  (SELECT height FROM "Image" i WHERE i.id = c."coverImageId" AND ${challengeCoverImageSql}) as "coverImageHeight",
  c."nsfwLevel",
  c."allowedNsfwLevel",
  c."modelVersionIds",
  c."collectionId",
  c."judgeId",
  c."judgingPrompt",
  c."judgingEngine",
  c."reviewPercentage",
  c."maxReviews",
  c."maxEntriesPerUser",
  c.prizes,
  c."entryPrize",
  c."entryPrizeRequirement",
  c."prizePool",
  c."prizeMode",
  c."basePrizePool",
  c."buzzPerAction",
  c."poolTrigger",
  c."maxPrizePool",
  c."prizeDistribution",
  c."operationBudget",
  c."operationSpent",
  c."reviewCostType",
  c."reviewCost",
  c."createdById",
  c.source,
  c."buzzType",
  c.status,
  c."ingestion",
  c."scannedAt",
  c."entryFee",
  c."maxParticipants",
  c."judgingCategories",
  c."eventId",
  c.metadata
`;

function hydrateChallengeRow(result: ChallengeDbRow): ChallengeDetails {
  return {
    ...result,
    // $queryRaw returns the TEXT column as an arbitrary string; narrow to the union (app only ever
    // writes 'green'/'yellow', default 'yellow') so the typed contract holds downstream.
    buzzType: result.buzzType === 'green' ? 'green' : 'yellow',
    modelVersionIds: result.modelVersionIds ?? [],
    prizes: typeof result.prizes === 'string' ? JSON.parse(result.prizes) : result.prizes,
    entryPrize:
      typeof result.entryPrize === 'string' ? JSON.parse(result.entryPrize) : result.entryPrize,
    prizeDistribution:
      result.prizeDistribution == null
        ? null
        : typeof result.prizeDistribution === 'string'
        ? JSON.parse(result.prizeDistribution)
        : result.prizeDistribution,
  };
}

/**
 * Batched version of `getChallengeById` — fetches N challenges (incl. cover-image hydration)
 * in a single set-based query instead of N correlated round-trips. Order is not guaranteed;
 * callers should map results by id. Returns `[]` immediately (no query) for an empty input.
 */
export async function getChallengesByIds(challengeIds: number[]): Promise<ChallengeDetails[]> {
  if (challengeIds.length === 0) return [];

  // Note: Using dbRead directly since 'challenge' isn't in LaggingType yet
  const rows = await dbRead.$queryRaw<ChallengeDbRow[]>`
    SELECT ${challengeSelectFragment}
    FROM "Challenge" c
    WHERE c.id = ANY(${challengeIds}::int[])
  `;

  const listed = await getReportListedHiddenImageIds(
    rows.map((row) => row.coverImageId).filter((id): id is number => id != null),
    SIGNED_OUT_REPORT_LISTED
  );
  return rows.map((row) =>
    hydrateChallengeRow(
      row.coverImageId != null && listed.has(row.coverImageId)
        ? {
            ...row,
            coverUrl: null,
            coverImageHash: null,
            coverImageWidth: null,
            coverImageHeight: null,
          }
        : row
    )
  );
}

export async function getChallengeById(challengeId: number): Promise<ChallengeDetails | null> {
  const [result] = await getChallengesByIds([challengeId]);
  return result ?? null;
}

export async function getActiveChallengeFromDb(): Promise<ChallengeDetails | null> {
  const [row] = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Active}::"ChallengeStatus"
    ORDER BY "startsAt" DESC
    LIMIT 1
  `;
  if (!row) return null;
  return getChallengeById(row.id);
}

/**
 * Gets ALL active challenges (supports multiple concurrent challenges).
 * Ordered by least-recently-reviewed first (never-reviewed challenges first via NULLS FIRST,
 * then oldest reviewedAt) so a batch of >CHALLENGE_JOB_BATCH_SIZE actives rotates through the
 * full set across consecutive runs instead of starving later-started challenges (spec C1).
 */
export async function getActiveChallengesFromDb(
  limit = CHALLENGE_JOB_BATCH_SIZE
): Promise<ChallengeDetails[]> {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Active}::"ChallengeStatus"
    ORDER BY cast(metadata->>'reviewedAt' as bigint) ASC NULLS FIRST, "startsAt" ASC, id ASC
    LIMIT ${limit}
  `;
  return getChallengesByIds(rows.map((row) => row.id));
}

export const OWED_REVIEW_GRACE_HOURS = 2;

/**
 * Gets active challenges that have ENDED (endsAt <= now).
 * These challenges need winner picking and status transition. One still owed reviews waits, up to
 * OWED_REVIEW_GRACE_HOURS past its end, so an entry a re-judge or an outage left unscored can place;
 * it stays Active meanwhile, so the review job keeps working through the list.
 * Returns challenges ordered by endsAt ASC (oldest first, id tiebreak), bounded to
 * CHALLENGE_JOB_BATCH_SIZE per run.
 */
export async function getEndedActiveChallengesFromDb(): Promise<ChallengeDetails[]> {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Active}::"ChallengeStatus"
    AND "endsAt" <= now()
    AND (
      COALESCE(metadata->'pendingReview', '{}'::jsonb) = '{}'::jsonb
      OR "endsAt" <= now() - make_interval(hours => ${Prisma.raw(String(OWED_REVIEW_GRACE_HOURS))})
    )
    ORDER BY "endsAt" ASC, id ASC
    LIMIT ${CHALLENGE_JOB_BATCH_SIZE}
  `;
  return getChallengesByIds(rows.map((row) => row.id));
}

/**
 * Gets recently-completed challenges that still have stuck REVIEW CollectionItems.
 * Used by the reconciliation pass to re-process challenges that weren't fully settled.
 * Returns challenges whose endsAt is within the last windowHours hours, ordered by endsAt ASC
 * (id tiebreak), bounded to CHALLENGE_JOB_BATCH_SIZE per run.
 */
export async function getChallengesToReconcileFromDb(
  windowHours = 48
): Promise<ChallengeDetails[]> {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT c.id
    FROM "Challenge" c
    WHERE c.status = ${ChallengeStatus.Completed}::"ChallengeStatus"
    AND c."endsAt" > now() - (${windowHours} * interval '1 hour')
    AND EXISTS (
      SELECT 1 FROM "CollectionItem" ci
      WHERE ci."collectionId" = c."collectionId" AND ci.status = 'REVIEW'
    )
    ORDER BY c."endsAt" ASC, c.id ASC
    LIMIT ${CHALLENGE_JOB_BATCH_SIZE}
  `;
  return getChallengesByIds(rows.map((row) => row.id));
}

/**
 * Gets scheduled challenges that are ready to START (startsAt <= now).
 * These challenges should be activated.
 * Returns challenges ordered by startsAt ASC (oldest first, id tiebreak), bounded to
 * CHALLENGE_JOB_BATCH_SIZE per run.
 */
export async function getScheduledChallengesReadyToStart(): Promise<ChallengeDetails[]> {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Scheduled}::"ChallengeStatus"
    AND "startsAt" <= now()
    AND ("source" != 'User' OR "ingestion" = 'Scanned')
    ORDER BY "startsAt" ASC, id ASC
    LIMIT ${CHALLENGE_JOB_BATCH_SIZE}
  `;
  return getChallengesByIds(rows.map((row) => row.id));
}

/**
 * Gets user-created challenges that are past their start time but never passed moderation scan
 * (Blocked, or stuck Pending/Error). None of these can activate (getScheduledChallengesReadyToStart
 * requires Scanned), so without intervention they sit Scheduled+hidden forever with the creator's
 * initial prize escrowed. Blocked ones are voided; Pending/Error ones get a re-scan attempt and
 * are voided once well past start. Returns id + ingestion ordered by startsAt ASC (id tiebreak),
 * bounded to CHALLENGE_JOB_BATCH_SIZE per run.
 */
export async function getUnscannedUserChallengesPastStart(): Promise<
  { id: number; ingestion: ChallengeIngestionStatus; startsAt: Date }[]
> {
  const rows = await dbRead.$queryRaw<
    { id: number; ingestion: ChallengeIngestionStatus; startsAt: Date }[]
  >`
    SELECT id, "ingestion", "startsAt"
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Scheduled}::"ChallengeStatus"
    AND source = ${ChallengeSource.User}::"ChallengeSource"
    AND "ingestion" != ${ChallengeIngestionStatus.Scanned}::"ChallengeIngestionStatus"
    AND "startsAt" <= now()
    ORDER BY "startsAt" ASC, id ASC
    LIMIT ${CHALLENGE_JOB_BATCH_SIZE}
  `;
  return rows;
}

/**
 * Gets an upcoming system-created challenge (scheduled).
 * Used to determine if auto-generation of a new system challenge is needed.
 * Returns null if no scheduled system challenge exists.
 */
export async function getUpcomingSystemChallengeFromDb(): Promise<ChallengeDetails | null> {
  const [row] = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE source = ${ChallengeSource.System}::"ChallengeSource"
    AND status = ${ChallengeStatus.Scheduled}::"ChallengeStatus"
    ORDER BY "startsAt" ASC
    LIMIT 1
  `;
  if (!row) return null;
  return getChallengeById(row.id);
}

export async function getScheduledChallengeFromDb(): Promise<ChallengeDetails | null> {
  const [row] = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Scheduled}::"ChallengeStatus"
    ORDER BY "startsAt" ASC
    LIMIT 1
  `;
  if (!row) return null;
  return getChallengeById(row.id);
}

export async function getUpcomingChallengesFromDb(limit = 30): Promise<ChallengeDetails[]> {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Scheduled}::"ChallengeStatus"
    AND "startsAt" > now()
    ORDER BY "startsAt" ASC
    LIMIT ${limit}
  `;
  const challenges = await Promise.all(rows.map((row) => getChallengeById(row.id)));
  return challenges.filter((c): c is ChallengeDetails => c !== null);
}

export type CreateChallengeInput = {
  startsAt: Date;
  endsAt: Date;
  visibleAt: Date;
  title: string;
  description?: string;
  theme?: string;
  invitation?: string;
  coverImageId?: number;
  nsfwLevel?: number;
  allowedNsfwLevel?: number; // Bitwise NSFW levels for entries (default 1 = PG only)
  modelVersionIds?: number[]; // Array of allowed model version IDs
  judgingPrompt?: string;
  judgeId?: number | null;
  reviewPercentage?: number;
  maxReviews?: number;
  collectionId?: number; // Optional - auto-created if not provided
  maxEntriesPerUser?: number;
  prizes: Prize[];
  entryPrize?: Prize;
  entryPrizeRequirement?: number; // Min entries for participation prize
  prizePool?: number;
  prizeMode?: PrizeMode;
  basePrizePool?: number;
  buzzPerAction?: number;
  poolTrigger?: PoolTrigger | null;
  maxPrizePool?: number | null;
  prizeDistribution?: number[] | null;
  operationBudget?: number;
  reviewCostType?: ChallengeReviewCostType;
  reviewCost?: number;
  createdById: number;
  source?: ChallengeSource;
  status?: ChallengeStatus;
  metadata?: Record<string, unknown>;
  judgingCategories?: ChallengeJudgingCategory[];
};

/**
 * Creates a Contest Collection for a challenge.
 * Call this before createChallengeRecord to get the collectionId.
 */
export async function createChallengeCollection(input: {
  title: string;
  description?: string;
  judgeId?: number | null;
  startsAt: Date;
  endsAt: Date;
  maxEntriesPerUser: number;
  allowedNsfwLevel?: number; // Bitwise NSFW levels (default 1 = PG only)
}): Promise<number> {
  // Dynamic import: this file -> challenge-collection-owner -> daily-challenge.utils imports
  // closeChallengeCollection etc. back from this file, so a static import here is a require cycle.
  const { resolveChallengeCollectionOwnerId } = await import(
    '~/server/games/daily-challenge/challenge-collection-owner'
  );
  const userId = await resolveChallengeCollectionOwnerId(input.judgeId);

  const collection = await dbWrite.collection.create({
    data: {
      name: `Challenge: ${input.title}`,
      description: input.description || `Entries for challenge: ${input.title}`,
      userId,
      mode: CollectionMode.Contest,
      metadata: {
        maxItemsPerUser: input.maxEntriesPerUser,
        submissionStartDate: input.startsAt,
        submissionEndDate: input.endsAt,
        forcedBrowsingLevel: input.allowedNsfwLevel ?? sfwBrowsingLevelsFlag, // Enforce NSFW restrictions
      },
    },
    select: { id: true },
  });
  return collection.id;
}

export async function createChallengeRecord(input: CreateChallengeInput): Promise<number> {
  // Copied from the judge, not referenced: editing a judge must not re-point a live challenge.
  const judgingEngine = await challengeJudgingEngineForCreate(input.judgeId);

  const challenge = await dbWrite.challenge.create({
    data: {
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      visibleAt: input.visibleAt,
      title: input.title,
      description: input.description,
      theme: input.theme,
      invitation: input.invitation,
      coverImageId: input.coverImageId,
      nsfwLevel: input.nsfwLevel ?? deriveChallengeNsfwLevel(input.allowedNsfwLevel ?? 1),
      allowedNsfwLevel: input.allowedNsfwLevel ?? 1,
      modelVersionIds: input.modelVersionIds ?? [],
      judgingPrompt: input.judgingPrompt,
      judgeId: input.judgeId ?? null,
      reviewPercentage: input.reviewPercentage ?? 100,
      maxReviews: input.maxReviews,
      collectionId: input.collectionId, // Optional - can be null
      maxEntriesPerUser: input.maxEntriesPerUser ?? 20,
      prizes: input.prizes as unknown as Prisma.InputJsonValue,
      entryPrize: input.entryPrize as unknown as Prisma.InputJsonValue,
      entryPrizeRequirement: input.entryPrizeRequirement ?? 10,
      prizePool: input.prizePool ?? 0,
      prizeMode: input.prizeMode ?? PrizeMode.Fixed,
      basePrizePool: input.basePrizePool ?? 0,
      buzzPerAction: input.buzzPerAction ?? 0,
      poolTrigger: input.poolTrigger ?? null,
      maxPrizePool: input.maxPrizePool ?? null,
      prizeDistribution: input.prizeDistribution
        ? (input.prizeDistribution as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      operationBudget: input.operationBudget ?? 0,
      reviewCostType: input.reviewCostType ?? ChallengeReviewCostType.None,
      reviewCost: input.reviewCost ?? 0,
      createdById: input.createdById,
      source: input.source ?? ChallengeSource.System,
      status: input.status ?? ChallengeStatus.Scheduled,
      metadata: input.metadata as Prisma.InputJsonValue,
      // Every challenge stores a rubric so scoring and display have exactly one path. Uses the
      // static rows rather than resolveJudgingCategories so an unseeded ChallengeCategory table
      // can't fail the nightly creation cron.
      judgingCategories: (input.judgingCategories ??
        DEFAULT_CATEGORY_ROWS) as unknown as Prisma.InputJsonValue,
      ...judgingEngine,
    },
    select: { id: true },
  });
  return challenge.id;
}

export async function updateChallengeStatus(
  challengeId: number,
  status: ChallengeStatus
): Promise<void> {
  await dbWrite.challenge.update({
    where: { id: challengeId },
    data: { status },
  });
}

/**
 * Conditionally activate a Scheduled challenge. Uses UPDATE ... WHERE status='Scheduled' so
 * overlapping activation ticks can't both flip status — whichever tick's write actually
 * matches the row wins; the rest see `activated: false` and should skip their own activation
 * side effects.
 */
export async function setChallengeActive(challengeId: number): Promise<{ activated: boolean }> {
  const { count } = await dbWrite.challenge.updateMany({
    where: { id: challengeId, status: ChallengeStatus.Scheduled },
    data: { status: ChallengeStatus.Active },
  });
  return { activated: count === 1 };
}

// =============================================================================
// Winner Helpers
// =============================================================================

export type CreateWinnerInput = {
  challengeId: number;
  userId: number;
  imageId: number;
  place: number;
  buzzAwarded: number;
  pointsAwarded: number;
  reason?: string;
};

export type CreateWinnersResult =
  | { written: true; persisted: PersistedChallengeWinner[] }
  | { written: false; reason: 'claim-lost' | 'winners-exist' };

/**
 * Write a challenge's whole podium at once, or none of it, and return the placement that is
 * actually PERSISTED for each input (same order), which is not always the placement passed in.
 *
 * One transaction: a partial podium would be paid as complete by the retry's
 * `getExistingWinnersForRetry` branch. Within it:
 *  - the Challenge row is locked on this run's claim stamp, so two runs serialise and a run whose
 *    claim was taken over writes nothing (`claim-lost`);
 *  - an existing winner row means another run already wrote the podium (`winners-exist`): the
 *    unique key is only (challengeId, userId), so it cannot stop two runs that picked different
 *    users;
 *  - the rows go in as ONE statement. A user named twice in one batch keeps their first row and
 *    the second entry is reconciled onto it, so the payout key follows the stored place (#3470).
 *
 * A unique violation the statement cannot absorb (an `id` sequence behind the table, after a restore
 * or a manual insert) aborts the whole write and is rethrown: no rows and no payout, rather than a
 * prize paid with no row to key it to. The completion retries under backoff and the health check
 * alerts mods once it keeps failing.
 */
export async function createChallengeWinners({
  challengeId,
  claimedAt,
  winners,
}: {
  challengeId: number;
  claimedAt: string;
  winners: Omit<CreateWinnerInput, 'challengeId'>[];
}): Promise<CreateWinnersResult> {
  if (!winners.length) return { written: true, persisted: [] };
  type Row = {
    id: number;
    userId: number;
    place: number;
    buzzAwarded: number;
    pointsAwarded: number;
  };

  let result:
    | { written: false; reason: 'claim-lost' | 'winners-exist' }
    | {
        written: true;
        rows: Row[];
        insertedIds: Set<number>;
      };
  try {
    result = await dbWrite.$transaction(async (tx) => {
      const held = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "Challenge"
        WHERE id = ${challengeId}
          AND status = ${ChallengeStatus.Completing}::"ChallengeStatus"
          AND COALESCE(metadata->>'completingClaimedAt', '') IN ('', ${claimedAt})
        FOR UPDATE
      `;
      if (!held.length) return { written: false as const, reason: 'claim-lost' as const };

      const existing = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "ChallengeWinner" WHERE "challengeId" = ${challengeId} LIMIT 1
      `;
      if (existing.length) return { written: false as const, reason: 'winners-exist' as const };

      const values = Prisma.join(
        winners.map(
          (w) =>
            Prisma.sql`(${challengeId}, ${w.userId}, ${w.imageId}, ${w.place}, ${w.buzzAwarded}, ${
              w.pointsAwarded
            }, ${w.reason ?? null})`
        )
      );
      const inserted = await tx.$queryRaw<{ id: number }[]>`
        INSERT INTO "ChallengeWinner"
          ("challengeId", "userId", "imageId", place, "buzzAwarded", "pointsAwarded", reason)
        VALUES ${values}
        ON CONFLICT ("challengeId", "userId") DO NOTHING
        RETURNING id
      `;
      const rows = await tx.$queryRaw<Row[]>`
        SELECT id, "userId", place, "buzzAwarded", "pointsAwarded"
        FROM "ChallengeWinner" WHERE "challengeId" = ${challengeId}
      `;
      return {
        written: true as const,
        rows,
        insertedIds: new Set(inserted.map((r) => r.id)),
      };
    });
  } catch (error) {
    if (isPrismaUniqueViolation(error) || isPrismaRawUniqueViolation(error)) {
      logToAxiom({
        type: 'warning',
        name: 'challenge-winner-conflict-unresolved',
        message: `Winner insert hit a unique key other than (challengeId, userId); nothing was written or paid: challenge=${challengeId}`,
        challengeId,
      });
      recordChallengeWinnerConflictUnresolved();
    }
    throw error;
  }
  if (!result.written) return result;

  const byUser = new Map(result.rows.map((r) => [r.userId, r]));
  const claimedBy = new Set<number>();
  const persisted = winners.map((input): PersistedChallengeWinner => {
    const row = byUser.get(input.userId);
    if (!row) throw new Error(`Winner row missing after insert: challenge=${challengeId}`);
    const created = result.insertedIds.has(row.id) && !claimedBy.has(row.id);
    claimedBy.add(row.id);
    if (!created && (row.place !== input.place || row.buzzAwarded !== input.buzzAwarded)) {
      const placeDiverged = row.place !== input.place;
      const prizeDiverged = row.buzzAwarded !== input.buzzAwarded;
      logToAxiom({
        type: 'warning',
        name: 'challenge-winner-place-divergence',
        message: `Winner named at a different placement than the one recorded; payout reconciled to the stored place: challenge=${challengeId} user=${input.userId} storedPlace=${row.place} attemptedPlace=${input.place}`,
        challengeId,
        userId: input.userId,
        storedPlace: row.place,
        attemptedPlace: input.place,
        storedBuzzAwarded: row.buzzAwarded,
        attemptedBuzzAwarded: input.buzzAwarded,
      });
      recordChallengeWinnerPlaceDivergence({
        field: placeDiverged && prizeDiverged ? 'both' : placeDiverged ? 'place' : 'prize',
      });
    }
    return {
      id: row.id,
      place: row.place,
      buzzAwarded: row.buzzAwarded,
      pointsAwarded: row.pointsAwarded,
      created,
    };
  });
  return { written: true, persisted };
}

export async function getChallengeWinners(
  challengeId: number,
  // On the green (SFW) site, null out any winner thumbnail whose real image level isn't SFW.
  // Optional for callers with no site viewer, such as the moderator edit view.
  green?: { isGreen?: boolean; viewerId?: number }
): Promise<
  Array<{
    id: number;
    userId: number;
    username: string;
    imageId: number | null;
    imageUrl: string | null;
    imageNsfwLevel: number | null;
    imageHash: string | null;
    place: number;
    buzzAwarded: number;
    pointsAwarded: number;
    reason: string | null;
    judgeScore: JudgeScore | Record<string, number> | null;
  }>
> {
  const rows = await dbRead.$queryRaw<
    Array<{
      id: number;
      userId: number;
      username: string;
      imageId: number | null;
      imageUrl: string | null;
      imageNsfwLevel: number | null;
      imageHash: string | null;
      imageIngestion: ImageIngestionStatus | null;
      imageBlockedFor: string | null;
      imageReviewed: boolean | null;
      imageNotRestricted: boolean | null;
      place: number;
      buzzAwarded: number;
      pointsAwarded: number;
      reason: string | null;
      collectionItemNote: string | null;
    }>
  >`
    SELECT
      cw.id,
      cw."userId",
      u.username,
      cw."imageId",
      i.url as "imageUrl",
      i."nsfwLevel" as "imageNsfwLevel",
      i.hash as "imageHash",
      ${winnerImageStateSql},
      cw.place,
      cw."buzzAwarded",
      cw."pointsAwarded",
      cw.reason,
      ci.note as "collectionItemNote"
    FROM "ChallengeWinner" cw
    JOIN "User" u ON u.id = cw."userId"
    LEFT JOIN "Image" i ON i.id = cw."imageId"
    JOIN "Challenge" c ON c.id = cw."challengeId"
    LEFT JOIN "CollectionItem" ci ON ci."collectionId" = c."collectionId"
      AND ci."imageId" = cw."imageId"
    WHERE cw."challengeId" = ${challengeId}
    ORDER BY cw.place ASC
  `;

  const hideThumbs = green?.isGreen ?? false;
  return rows.map(
    ({
      collectionItemNote,
      imageIngestion,
      imageBlockedFor,
      imageReviewed,
      imageNotRestricted,
      ...row
    }) => {
      const image = winnerImageFields({
        ...row,
        imageIngestion,
        imageBlockedFor,
        imageReviewed,
        imageNotRestricted,
      });
      return {
        ...row,
        ...image,
        imageUrl:
          hideThumbs && isImageHiddenFromGreenViewer(image.imageNsfwLevel, green?.viewerId)
            ? null
            : image.imageUrl,
        judgeScore: parseJudgeScore(collectionItemNote),
      };
    }
  );
}

/**
 * Check if ChallengeWinner records already exist for a challenge.
 * Used to short-circuit LLM winner generation on retry — if winners were already
 * picked in a previous (failed) run, reuse them instead of re-running the LLM.
 *
 * Reads the PRIMARY, deliberately. An empty result here does not abort — it routes straight into a
 * fresh, non-deterministic LLM re-pick, and the challenge's own in-flight winners are still
 * eligible to be picked again (the winner cooldown only excludes Completed challenges). A stale
 * replica read that missed rows written moments earlier therefore ends in a re-pick of the same
 * users at permuted places, i.e. a second payout under a new transaction id. This runs at most a
 * few times a day (once per challenge completion), so there is no load argument for the replica.
 */
export async function getExistingWinnersForRetry(challengeId: number): Promise<
  Array<{
    userId: number;
    imageId: number | null;
    place: number;
    buzzAwarded: number;
    pointsAwarded: number;
    reason: string | null;
  }>
> {
  return dbWrite.$queryRaw`
    SELECT
      cw."userId",
      cw."imageId",
      cw.place,
      cw."buzzAwarded",
      cw."pointsAwarded",
      cw.reason
    FROM "ChallengeWinner" cw
    WHERE cw."challengeId" = ${challengeId}
    ORDER BY cw.place ASC
  `;
}

// =============================================================================
// Collection Helpers
// =============================================================================

export async function closeChallengeCollection(challenge: { collectionId: number | null }) {
  if (!challenge.collectionId) return; // No collection to close

  await dbWrite.$executeRaw`
    UPDATE "Collection"
    SET write = 'Private'::"CollectionWriteConfiguration"
    WHERE id = ${challenge.collectionId};
  `;

  await dbWrite.$executeRaw`
    DELETE FROM "CollectionContributor"
    WHERE "collectionId" = ${challenge.collectionId}
  `;
}

/**
 * Creates a challenge with an auto-created collection.
 * This is the preferred way to create challenges.
 */
export async function createChallengeWithCollection(
  input: Omit<CreateChallengeInput, 'collectionId'>
): Promise<{ challengeId: number; collectionId: number }> {
  // Create the collection first
  const collectionId = await createChallengeCollection({
    title: input.title,
    description: input.description,
    judgeId: input.judgeId,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    maxEntriesPerUser: input.maxEntriesPerUser ?? 20,
    allowedNsfwLevel: input.allowedNsfwLevel,
  });

  // Create the challenge with the collection
  const challengeId = await createChallengeRecord({
    ...input,
    collectionId,
  });

  return { challengeId, collectionId };
}

/**
 * Get entry count for a challenge from its collection
 */
export async function getChallengeEntryCount(collectionId: number | null): Promise<number> {
  if (!collectionId) return 0;

  const [result] = await dbRead.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*) as count
    FROM "CollectionItem"
    WHERE "collectionId" = ${collectionId}
  `;
  return Number(result.count);
}

// =============================================================================
// Utility Helpers
// =============================================================================

export async function updateChallengeField<K extends keyof CreateChallengeInput>(
  challengeId: number,
  field: K,
  value: CreateChallengeInput[K]
): Promise<void> {
  await dbWrite.challenge.update({
    where: { id: challengeId },
    data: { [field]: value },
  });
}

/**
 * Buzz this challenge may still spend on judging, or `null` when it is unbounded.
 *
 * 🔴 `operationBudget = 0` means UNBOUNDED, not "spend nothing". The column is `Int @default(0)` and
 * is 0 on every challenge in production, so reading 0 as a zero ceiling would stop judging on all of
 * them the moment this shipped. Enforcement therefore only bites once somebody sets a budget, and
 * until they do this returns null and nothing is capped — which is a real limitation, not a fix
 * hiding behind a helper.
 *
 * The number is also a floor rather than a true remaining balance: `operationSpent` records 0 for
 * Civitai-hosted model calls, and spend recorded before #3815 under-counts the permissive route's
 * undeclared reasoning tokens. A budget set here can be overshot by the unrecorded spend.
 */
export async function operationBudgetRemaining(
  challengeId: number
): Promise<{ remaining: number | null; spent: number }> {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: { operationBudget: true, operationSpent: true },
  });
  const budget = challenge?.operationBudget ?? 0;
  const spent = challenge?.operationSpent ?? 0;
  if (budget <= 0) return { remaining: null, spent };
  return { remaining: Math.max(0, budget - spent), spent };
}

export async function incrementOperationSpent(challengeId: number, amount: number): Promise<void> {
  // Use atomic increment to avoid race conditions
  await dbWrite.$executeRaw`
    UPDATE "Challenge"
    SET "operationSpent" = "operationSpent" + ${amount}
    WHERE id = ${challengeId}
  `;

  // Economy telemetry (fully guarded — a metrics failure must never break the spend increment).
  // A cheap PK read supplies the source/buzzType labels; operation-spend events are infrequent
  // (judging batches), so the extra lookup is negligible.
  try {
    const challenge = await dbRead.challenge.findUnique({
      where: { id: challengeId },
      select: { source: true, buzzType: true },
    });
    recordChallengeOperationSpentBuzz({
      source: challenge?.source,
      buzzType: challenge?.buzzType,
      amount,
    });
  } catch {
    /* never throw from telemetry */
  }
}

// =============================================================================
// Atomic Claim Helpers (Race Condition Prevention)
// =============================================================================

/**
 * Atomically claim a challenge for completion processing.
 * Uses UPDATE ... WHERE status='Active' to prevent duplicate processing.
 *
 * Returns the claim stamp written to `metadata.completingClaimedAt` when this process owns the
 * challenge, or `null` when the row was already claimed. The stamp is always a non-empty ISO
 * string, so the historical `if (!claimed)` boolean reading is preserved exactly.
 *
 * Why the stamp is returned rather than a bare boolean: the claim is NOT held for the lifetime of
 * the run. `resetStuckCompletingChallenges` below revokes a `Completing` claim purely on elapsed
 * time — no liveness check, no ownership token — so a slow-but-alive run can have its claim taken
 * over by a second run while it is still executing. A re-claim overwrites the stamp, so a run that
 * re-reads the row and finds a DIFFERENT stamp knows it no longer owns the completion — see
 * `challengeClaimStillHeld` and `completeChallengeIfClaimHeld` below.
 */
export async function claimChallengeForCompletion(challengeId: number): Promise<string | null> {
  const claimedAt = new Date().toISOString();
  // `completion.attempts` counts claims, so a process that dies without reaching a catch still
  // counts. Only a JSON number is read, clamped, so no stored value can make this UPDATE throw: a
  // claim that errors here would leave the challenge Active and never completed.
  const result = await dbWrite.$executeRaw`
    UPDATE "Challenge"
    SET status = ${ChallengeStatus.Completing}::"ChallengeStatus",
        metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'completingClaimedAt', ${claimedAt}::text,
          'completion', jsonb_build_object(
            'attempts',
            CASE WHEN jsonb_typeof(metadata->'completion'->'attempts') = 'number'
              THEN GREATEST(0, LEAST((metadata->'completion'->>'attempts')::numeric, 1000))::int
              ELSE 0
            END + 1,
            'lastAttemptAt', ${claimedAt}::text
          )
        )
    WHERE id = ${challengeId}
    AND status = ${ChallengeStatus.Active}::"ChallengeStatus"
  `;
  return result > 0 ? claimedAt : null;
}

/** A claim younger than this may belong to a live run. */
export const COMPLETION_LIVENESS_MS = 40 * 60 * 1000;
/** Capped under 24h so a retry never slips a whole tick past its due hour. */
const COMPLETION_BACKOFF_MAX_MS = 23.5 * 60 * 60 * 1000;
/** Attempts after which the health check tells mods the challenge needs a human. */
export const COMPLETION_ALERT_AFTER_ATTEMPTS = 3;

/** The attempt count the claim wrote, or 1 for a missing or malformed value. */
export function completionAttempts(metadata: unknown): number {
  const attempts = (metadata as { completion?: { attempts?: unknown } } | null)?.completion
    ?.attempts;
  return typeof attempts === 'number' && Number.isFinite(attempts) && attempts >= 1
    ? Math.floor(attempts)
    : 1;
}

/** The claim's attempt count, for the failure log. Never throws: it runs inside a catch. */
export async function readCompletionAttempt(challengeId: number): Promise<number | null> {
  try {
    const [row] = await dbWrite.$queryRaw<{ metadata: unknown }[]>`
      SELECT metadata FROM "Challenge" WHERE id = ${challengeId}
    `;
    return row ? completionAttempts(row.metadata) : null;
  } catch {
    return null;
  }
}

/** When a Completing claim stamped at `claimedAt` after `attempts` claims may be retried. */
export function completionRetryAt(claimedAt: string, attempts: number): number {
  const stamp = Date.parse(claimedAt);
  if (!Number.isFinite(stamp)) return 0;
  return (
    stamp +
    backoffDelay(attempts - 1, { baseMs: COMPLETION_LIVENESS_MS, maxMs: COMPLETION_BACKOFF_MAX_MS })
  );
}

export function isCompletionRetryDue(claimedAt: string, attempts: number, now = Date.now()) {
  return now >= completionRetryAt(claimedAt, attempts);
}

/**
 * Move a Completing challenge back to Active, only while it still carries the claim stamp that was
 * read. Shared by the backoff reset and the moderator retry, so neither can release a claim another
 * run took in between.
 */
export async function releaseCompletionClaim(challengeId: number, claimedAt: string) {
  const result = await dbWrite.$executeRaw`
    UPDATE "Challenge"
    SET status = ${ChallengeStatus.Active}::"ChallengeStatus"
    WHERE id = ${challengeId}
      AND status = ${ChallengeStatus.Completing}::"ChallengeStatus"
      AND metadata->>'completingClaimedAt' = ${claimedAt}
  `;
  return result > 0;
}

/**
 * A stamp that is present AND different is the only proof of a takeover: an absent stamp reads the
 * same whether nothing has claimed the row or the claim write is simply not visible yet, so it is
 * treated as still held. Consequence: this can only ever stop a run that has demonstrably lost the
 * challenge, never one that still owns it.
 */
export async function challengeClaimStillHeld(
  challengeId: number,
  claimedAt: string
): Promise<boolean> {
  const [row] = await dbWrite.$queryRaw<[{ held: boolean }?]>`
    SELECT COALESCE(metadata->>'completingClaimedAt', '') IN ('', ${claimedAt}) AS held
    FROM "Challenge"
    WHERE id = ${challengeId}
    LIMIT 1
  `;
  return row?.held ?? true;
}

/**
 * Mark a challenge Completed only while this run still holds the claim it took, so a run that was
 * evicted mid-flight cannot write an outcome over the run that replaced it. Same fail-open reading
 * of a missing stamp as `challengeClaimStillHeld`.
 *
 * Returns whether the write landed; a `false` means some other run owns the completion, and the
 * caller's completion side effects (telemetry, notifications) belong to that run instead.
 */
export async function completeChallengeIfClaimHeld({
  challengeId,
  claimedAt,
  metadata,
}: {
  challengeId: number;
  claimedAt: string;
  metadata?: Prisma.InputJsonValue;
}): Promise<boolean> {
  const metadataUpdate =
    metadata === undefined
      ? Prisma.empty
      : Prisma.sql`, metadata = ${JSON.stringify(metadata)}::jsonb`;
  const result = await dbWrite.$executeRaw`
    UPDATE "Challenge"
    SET status = ${ChallengeStatus.Completed}::"ChallengeStatus"${metadataUpdate}
    WHERE id = ${challengeId}
    AND COALESCE(metadata->>'completingClaimedAt', '') IN ('', ${claimedAt})
  `;
  return result > 0;
}

/** How a completion settles a challenge's money: winners are paid, or the pool is refunded. */
export type ChallengeSettlement = 'payout' | 'refund';

// Every settlement write carries this: once either kind is recorded, the other never lands.
const settlementKindAllowedSql = (kind: ChallengeSettlement) =>
  Prisma.sql`COALESCE(metadata->>'settlement', ${kind}) = ${kind}`;

/**
 * Records `kind` as the challenge's settlement before any money moves, under the run's held claim.
 * Once one kind is recorded the other never lands, so a challenge is never both paid and refunded.
 * The same kind recorded by an earlier, crashed run lets this run finish it: payouts and refunds
 * are each idempotent.
 */
export async function claimChallengeSettlement({
  challengeId,
  claimedAt,
  kind,
}: {
  challengeId: number;
  claimedAt: string;
  kind: ChallengeSettlement;
}): Promise<boolean> {
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    UPDATE "Challenge"
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{settlement}', to_jsonb(${kind}::text))
    WHERE id = ${challengeId}
      AND status = ${ChallengeStatus.Completing}::"ChallengeStatus"
      AND COALESCE(metadata->>'completingClaimedAt', '') IN ('', ${claimedAt})
      AND ${settlementKindAllowedSql(kind)}
      AND (
        ${kind} = 'payout'
        OR metadata->>'settlement' = 'refund'
        OR NOT EXISTS (SELECT 1 FROM "ChallengeWinner" w WHERE w."challengeId" = ${challengeId})
      )
    RETURNING id
  `;
  return rows.length > 0;
}

/**
 * A void's or a delete's settlement: records `refund` in the same update that moves the challenge
 * from one of `from` to Cancelled (`from` is Cancelled itself when a refund that failed is
 * re-run). Refused once a payout is recorded, so neither ever refunds a challenge that paid its
 * winners. `paid-out` tells the moderator why; `lost` means another process moved the row.
 */
export async function claimChallengeVoidSettlement(
  challengeId: number,
  { from }: { from: ChallengeStatus[] }
): Promise<'claimed' | 'paid-out' | 'lost'> {
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    UPDATE "Challenge"
    SET status = ${ChallengeStatus.Cancelled}::"ChallengeStatus",
        metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{settlement}', to_jsonb('refund'::text))
    WHERE id = ${challengeId}
      AND status::text IN (${Prisma.join(from)})
      AND ${settlementKindAllowedSql('refund')}
    RETURNING id
  `;
  if (rows.length > 0) return 'claimed';
  const [row] = await dbWrite.$queryRaw<{ settlement: string | null }[]>`
    SELECT metadata->>'settlement' AS settlement FROM "Challenge" WHERE id = ${challengeId}
  `;
  return row?.settlement === 'payout' ? 'paid-out' : 'lost';
}

/**
 * Release `Completing` claims whose backoff has run out, so the next completion run retries them.
 * The wait grows with each attempt (`isCompletionRetryDue`): a challenge that fails the same way
 * every time is retried at most daily instead of hourly, and the health check alerts mods past
 * `COMPLETION_ALERT_AFTER_ATTEMPTS`.
 *
 * 🔴 No liveness check: a run slower than its wait is assumed dead. Callers must
 * re-check the claim stamp (see `claimChallengeForCompletion`) before anything that must not happen
 * twice. Each row is released on its own, and a failing row never stops the rest.
 */
export async function resetStuckCompletingChallenges(now = Date.now()): Promise<number> {
  const rows = await dbWrite.$queryRaw<
    { id: number; claimedAt: string | null; metadata: unknown }[]
  >`
    SELECT id, metadata->>'completingClaimedAt' AS "claimedAt", metadata
    FROM "Challenge"
    WHERE status = ${ChallengeStatus.Completing}::"ChallengeStatus"
  `;
  let released = 0;
  for (const row of rows) {
    // A stampless Completing row has no claim to compare against; the completing_stuck gauge
    // counts it, and only a human can say what happened to it.
    if (!row.claimedAt) continue;
    if (!isCompletionRetryDue(row.claimedAt, completionAttempts(row.metadata), now)) continue;
    try {
      if (await releaseCompletionClaim(row.id, row.claimedAt)) released++;
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'challenge-completion-recovery',
        message: `Failed to release a Completing claim: ${(error as Error).message}`,
        challengeId: row.id,
      });
    }
  }
  if (released > 0) {
    logToAxiom({
      type: 'warning',
      name: 'challenge-completion-recovery',
      message: `Reset ${released} stuck Completing challenge(s) back to Active`,
      count: released,
    });
  }
  return released;
}

// =============================================================================
// Shared Query Result Types
// =============================================================================

/** Row shape for collection entry queries (used by processing and testing). */
export type RecentEntry = {
  imageId: number;
  userId: number;
  username: string;
  url: string;
  width?: number | null;
  height?: number | null;
  nsfwLevel: number;
  /** Read by the review shadow's gate; absent means not sendable. */
  ingestion?: string;
  blockedFor?: string | null;
  needsReview?: string | null;
};

/** Row shape for resource selection queries (used by processing and testing). */
export type SelectedResource = {
  modelId: number;
  creator: string;
  title: string;
  /** Creator-authored HTML. Only ever reaches a model through generateResourceConcept. */
  description?: string | null;
  /** Creator-authored, from the model's published versions. Same handling as description. */
  trainedWords?: string[];
};

/** Event context for scoping winner cooldowns. */
export type EventContext = {
  eventId: number | null;
  /** null = use global default, 0 = no cooldown, >0 = custom cooldown days */
  winnerCooldownDays: number | null;
};

/** Resolve event context for a challenge's eventId. */
export async function resolveEventContext(eventId: number | null): Promise<EventContext> {
  let winnerCooldownDays: number | null = null;
  if (eventId != null) {
    const eventRow = await dbRead.challengeEvent.findUnique({
      where: { id: eventId },
      select: { winnerCooldownDays: true },
    });
    winnerCooldownDays = eventRow?.winnerCooldownDays ?? null;
  }
  return { eventId, winnerCooldownDays };
}

/**
 * Resolve the `categories` + `nsfw` inputs generateReview() needs for judging a challenge entry.
 * Every challenge is judged by its stored rubric; only a malformed/corrupt value resolves to
 * `undefined`, which falls back to the fixed theme/wittiness/humor/aesthetic scoring schema.
 * Mirrors reviewEntriesForChallenge (~/server/jobs/daily-challenge-processing.ts).
 */
export async function resolveChallengeReviewInputs(challenge: {
  source: ChallengeSource;
  judgingCategories: unknown;
  allowedNsfwLevel: number;
}): Promise<{
  categories: { key: string; name: string; criteria: string }[] | undefined;
  nsfw: boolean;
}> {
  const userJudgingCategories = challengeJudgingCategoriesSchema.safeParse(
    challenge.judgingCategories
  );
  const userCategories: ChallengeJudgingCategory[] | undefined = userJudgingCategories.success
    ? userJudgingCategories.data
    : undefined;

  return {
    categories: userCategories?.map((c) => ({ key: c.key, name: c.label, criteria: c.criteria })),
    nsfw: usesNsfwRubrics(challenge.allowedNsfwLevel),
  };
}

/**
 * SQL over `CommentV3 cm`: a live top-level comment by the judge. On an entry's image it is the
 * durable "already reviewed" mark: unlike the judged tag, it survives the entry leaving and
 * rejoining the collection, so a re-judge must delete exactly these comments.
 */
export const judgeReviewCommentSql = (judgeUserId: number) => Prisma.sql`
  cm."entityType" = 'image' AND cm."parentId" IS NULL AND cm."deletedAt" IS NULL
  AND cm."userId" = ${judgeUserId}`;

/**
 * Stamps a review tick and settles its owed reviews. Removes only the keys the tick read, so an
 * entry queued after the tick read the list is kept.
 */
export async function saveReviewState({
  challengeId,
  reviewedAt,
  resolved,
  retry,
}: {
  challengeId: number;
  reviewedAt: number;
  resolved: string[];
  retry: Record<string, number>;
}) {
  await dbWrite.$executeRaw`
    UPDATE "Challenge"
    SET metadata = jsonb_set(
      COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('reviewedAt', ${reviewedAt}::bigint),
      '{pendingReview}',
      (COALESCE(metadata->'pendingReview', '{}'::jsonb) - ${resolved}::text[])
        || ${JSON.stringify(retry)}::jsonb
    )
    WHERE id = ${challengeId}
  `;
}
