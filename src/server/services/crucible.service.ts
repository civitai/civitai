import { fallbackUserImageColumn } from '~/server/services/profile-picture-fallback.sql';
import type { DB } from '@civitai/db-schema/kysely';
import type { Selectable } from 'kysely';
import { randomUUID } from 'crypto';
import { chunk } from 'lodash-es';
import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import {
  chargeByPrefix,
  PAYMENT_REFUNDED_MESSAGE,
  prefixWasRefunded,
} from '~/server/services/buzz-keyed-charge';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import {
  CHARGE_LOCKED_READ,
  CHARGE_LOCKED_REFUND,
  CHARGE_REFUND_RETRY_PAUSE_MS,
  recordKeyedCharge,
  refundUnlessRecorded,
  ROUTINE_REFUSAL_REFUND_ATTEMPTS,
} from '~/server/services/buzz-charge-lock';
import { isDefined } from '~/utils/type-guards';
import dayjs from '~/shared/utils/dayjs';
import plimit from 'p-limit';
import {
  Availability,
  CrucibleEngagementType,
  CrucibleIngestionStatus,
  CrucibleStatus,
  HomeBlockType,
  ImageIngestionStatus,
  MediaType,
  ModelStatus,
  ModelType,
  PrizeSourceType,
} from '~/shared/utils/prisma/enums';
import { homeBlockCacheBust } from '~/server/services/home-block-cache.service';
import {
  crucibleCoverListedSql,
  crucibleCoverListedWhere,
  crucibleCoverScanSelect,
  crucibleScannedSql,
  isCrucibleCoverListed,
  isCrucibleImageWithheld,
  levelsIntersecting,
} from '~/server/services/crucible-visibility.sql';
import type { HomeBlockMetaSchema } from '~/server/schema/home-block.schema';
import { CrucibleSort } from '../schema/crucible.schema';
import { dbRead, dbWrite } from '../db/client';
import { Flags } from '~/shared/utils/flags';
import {
  throwBadRequestError,
  throwNotFoundError,
  throwInsufficientFundsError,
  throwAuthorizationError,
  sleep,
} from '~/server/utils/errorHandling';
import {
  createMultiAccountBuzzTransaction,
  getUserBuzzAccount,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import { TransactionType } from '~/shared/constants/buzz.constants';
import type {
  CheckCrucibleEntryEligibilitySchema,
  CreateEntryPostSchema,
  GetCrucibleEntriesSchema,
  UpdateCrucibleSchema,
  GetCruciblesInfiniteSchema,
  GetCrucibleByIdSchema,
  CreateCrucibleInputSchema,
  SubmitEntrySchema,
  GetJudgingPairSchema,
  GetJudgingProgressSchema,
  GetJudgingSuggestionsSchema,
  SubmitVoteSchema,
  CancelCrucibleSchema,
  TakeDownCrucibleSchema,
  RemoveCrucibleEntrySchema,
  OwnerRemoveCrucibleEntrySchema,
  WithdrawCrucibleEntrySchema,
  SetCrucibleEventTagsSchema,
  StartingImageInput,
  GetCrucibleStartingImagesSchema,
} from '../schema/crucible.schema';
import { calculateCrucibleSetupCost } from '../schema/crucible.schema';
import type { CrucibleJudgingStatus, GetJudgingStatusesSchema } from '../schema/crucible.schema';
import {
  clipDisplaySeconds,
  clipLengthAllowed,
  CRUCIBLE_ENTRIES_CLOSED_MESSAGE,
  crucibleHasEnded,
  CRUCIBLE_ENTRY_CUTOFF_PERCENT,
  CRUCIBLE_ENTRY_WARNING_PERCENT,
  CRUCIBLE_JUDGING_SUGGESTION_CANDIDATES,
  CRUCIBLE_MAX_VOTES_PER_JUDGE_PER_ENTRY,
  CRUCIBLE_MODERATOR_RUNNING_FIELDS,
  CRUCIBLE_TAKEDOWN_CREATOR_FUNDS,
  canChooseStartingImageMode,
  crucibleRankingsAreFinal,
  crucibleSupportsVideoSettings,
  hasCrucibleStarted,
  isCustomPrizeDistribution,
  STARTING_IMAGE_ENFORCE_MOD_ONLY,
  type CrucibleReviewCheck,
} from '~/shared/constants/crucible.constants';
import type { VideoMetadata } from '~/server/schema/media.schema';
import { probeVideoDimensions } from '~/server/services/video-dimensions';
import { asOrdinal, formatDuration } from '~/utils/number-helpers';
import {
  crucibleDetailSelect,
  type CrucibleDetailRow,
  crucibleEntrySelect,
  type CrucibleEntryRow,
  crucibleListSelect,
  hasEntryImage,
} from '~/server/selectors/crucible.selector';
import {
  CRUCIBLE_ENTRY_DRAFT_METADATA_KEY,
  draftImageWhere,
  enteredImageWhere,
  entryDraftImageWhere,
  publishedImageWhere,
} from '~/server/selectors/image.selector';
import {
  fitCrucibleScoresForPrizes,
  usesBradleyTerryRanking,
} from '~/server/services/crucible-bradley-terry';
import {
  createPairKey,
  createVoteOutcome,
  decidedPairKeys,
  MAX_CLOSURE_VOTES,
} from '~/server/services/crucible-judge-closure';
import {
  getAnchorVotesKey,
  getDismissedPairsKey,
  getJudgeEntryVotesKey,
  getJudgesKey,
  getSysVoteOutcomesKey,
  getVoteOutcomesKey,
  getVotedPairsKey,
} from '~/server/services/crucible-redis-keys';
import { resolveWatchSeconds } from '~/server/services/crucible-judging-session';
import type { RedisKeyTemplateSys, RedisKeyTemplateCache } from '~/server/redis/client';
import { delIfValue } from '~/server/redis/atomic';
import {
  redis,
  sysRedis,
  REDIS_SYS_KEYS,
  REDIS_KEYS,
  withSysReadDeadline,
} from '~/server/redis/client';
import { CacheTTL, constants } from '~/server/common/constants';
import { revokeCrucibleEntry } from '~/server/services/crucible-entry-accepted';
import { visibleEntryImageSql } from '~/server/services/crucible-entry-sql';
import { BlockedByUsers, BlockedUsers } from '~/server/services/user-preferences.service';
import {
  imageNotRestrictedSql,
  imageNotRestrictedWhere,
  noBlockMarkerWhere,
  isClearOfReviewHold,
  isImageServable,
  servableView,
  type RestrictableImage,
} from '~/server/common/image-visibility';
import { isRestrictedImage, RESTRICTED_IMAGE_REASON } from '~/shared/utils/restricted-image';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import {
  getEntryElo,
  processVote as processEloVote,
  getAllEntryElos,
} from './crucible-elo.service';
import { crucibleEloRedis } from '~/server/redis/crucible-elo.redis';
import { Tracker } from '~/server/clickhouse/client';
import { createLogger } from '~/utils/logging';
import { createNotification } from '~/server/services/notification.service';
import { isImageOwner } from '~/server/services/util.service';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import { getEngineRefusal } from '~/shared/utils/remix-tier';
import {
  getStartingImages,
  isUsableStartingImage,
  startingImageSelect,
  updateCrucibleStartingImageNsfwLevels,
  writeStartingImageConnections,
  type StartingImage,
} from '~/server/services/crucible-starting-image-rules';

import { isNonSfwForGreen } from '~/server/games/daily-challenge/challenge-currency';
import {
  getEffectiveBrowsingLevel,
  isImageHiddenFromGreenViewer,
} from '~/server/games/daily-challenge/challenge-visibility';
import { checkCrucibleSettings } from '~/server/schema/crucible.schema';
import {
  createPost,
  afterPostPublish,
  afterPostsPublish,
  afterPostsUnpublish,
} from '~/server/services/post.service';
import { syncReviewsOfMovedPosts } from '~/server/services/resourceReview.visibility';
import { NotificationCategory, NsfwLevel } from '~/server/common/enums';
import { imageResourcesCache, refreshHasReceivedReviews } from '~/server/redis/caches';
import {
  areCrucibleEntriesClosed,
  getCrucibleLiveMinVotes,
  getCrucibleMinVotes,
  getCrucibleTimeAdjustedMinVotes,
  baseModelFitsCrucible,
  crucibleModelMediaNoun,
  getAverageFinishTopPercent,
  getCreatorFinish,
  getCruciblePrizeWinners,
  isPaidPrize,
  getCrucibleTotalPrizePool,
  getCruciblePublishableName,
  type CrucibleNameScan,
  getCrucibleTransactionDescription,
  CRUCIBLE_PRIZE_BUZZ_TYPE,
  CRUCIBLE_SFW_LEVELS,
  getCrucibleEntryBuzzType,
  isCrucibleSfw,
  isFreeCrucibleEntry,
  parsePrizePositions,
  type CrucibleDisplayPrize,
  type CruciblePrizeWinner,
  type PrizePosition,
  CRUCIBLE_OWNER_REMOVAL_CAP,
  getCrucibleOwnerRemovalReasonText,
  getCrucibleOwnerRemovalsLeft,
  type CrucibleOwnerRemovalReason,
  canSeeCrucibleEntryDetails,
} from '~/utils/crucible-helpers';
import { getPrefixRefundState, refundAllLegsByPrefix } from '~/server/services/buzz-prefix-refund';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import {
  assertCanCreateCrucible,
  getCrucibleJudgeEligibility,
} from '~/server/services/crucible-eligibility.service';
import { getEligibleModels } from '~/server/services/eligible-models.service';
import {
  matureBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
  exceedsModelBrowsingLevelLimit,
} from '~/shared/constants/browsingLevel.constants';
import { submitTextModeration } from '~/server/services/text-moderation.service';
import { settleSkippedCrucibleScan } from '~/server/services/text-scan/actions/crucible';
import { submitTextModerationOrScan } from '~/server/services/text-scan/route';
import { CHALLENGE_MODERATION_LABELS } from '~/server/games/daily-challenge/challenge-text-scan';
import { logToAxiom } from '~/server/logging/client';
import { trackModActivity } from '~/server/services/moderator.service';
import { createPrizes, voidPrizes } from '~/server/services/prize.service';
import {
  assertNotParticipationBanned,
  PARTICIPATION_BANNED_MESSAGE,
  participationBannedSql,
  isParticipationBanned,
} from '~/server/services/participation-ban';
import { canAddManualResources } from '~/utils/manual-image-resources';
import { removeTags } from '~/utils/string-helpers';

const log = createLogger('crucible-service', 'cyan');

export const sendCrucibleNotification = (
  notification: Parameters<typeof createNotification>[0]
) => {
  createNotification(notification).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'crucible-notification-failed',
      message: error instanceof Error ? error.message : String(error),
      notificationType: notification.type,
      key: notification.key,
    })
  );
};

const notifyCrucibleFollowers = async ({
  type,
  crucible,
  crucibleName,
  excludeUserIds,
}: {
  type: 'crucible-results' | 'crucible-starting';
  crucible: { id: number; userId: number } & Parameters<typeof isCrucibleHiddenByScan>[0];
  crucibleName: string | null;
  excludeUserIds: Iterable<number>;
}) => {
  const crucibleId = crucible.id;
  try {
    // Only its host can open a crucible still hidden by its scan, and the host is excluded here.
    if (isCrucibleHiddenByScan(crucible, {})) return;
    const exclude = new Set(excludeUserIds);
    const followers = await dbWrite.crucibleEngagement.findMany({
      where: { crucibleId, type: CrucibleEngagementType.Notify },
      select: { userId: true },
    });
    const candidates = followers.map((f) => f.userId).filter((id) => !exclude.has(id));
    if (!candidates.length) return;
    // The same pairs notBlockedBetween drops from crucible-ending-soon.
    const blocked = await dbWrite.userEngagement.findMany({
      where: {
        OR: [
          { userId: crucible.userId, targetUserId: { in: candidates }, type: 'Block' },
          {
            userId: { in: candidates },
            targetUserId: crucible.userId,
            type: { in: ['Block', 'Hide'] },
          },
        ],
      },
      select: { userId: true, targetUserId: true },
    });
    const blockedIds = new Set(
      blocked.map((b) => (b.userId === crucible.userId ? b.targetUserId : b.userId))
    );
    const userIds = candidates.filter((id) => !blockedIds.has(id));
    if (!userIds.length) return;
    sendCrucibleNotification({
      type,
      category: NotificationCategory.Update,
      key: `${type}:${crucibleId}`,
      userIds,
      details: { crucibleId, crucibleName },
    });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'crucible-notification-failed',
      message: error instanceof Error ? error.message : String(error),
      notificationType: type,
      crucibleId,
    });
  }
};

/** The host and every placed entrant get their own ending notification; this reaches the rest. */
const notifyCrucibleFollowersOfResults = (
  args: Omit<Parameters<typeof notifyCrucibleFollowers>[0], 'type'>
) => notifyCrucibleFollowers({ type: 'crucible-results', ...args });

const crucibleStartNotificationSelect = {
  id: true,
  userId: true,
  name: true,
  textNsfw: true,
  ingestion: true,
  image: { select: crucibleCoverScanSelect },
} satisfies Prisma.CrucibleSelect;

/** Call only from the write that moved the crucible out of Pending, so it is sent once. */
const notifyCrucibleFollowersOfStart = (
  crucible: Prisma.CrucibleGetPayload<{ select: typeof crucibleStartNotificationSelect }>
) =>
  notifyCrucibleFollowers({
    type: 'crucible-starting',
    crucible,
    crucibleName: getCruciblePublishableName(crucible),
    excludeUserIds: [crucible.userId],
  });

/**
 * Generate a unique transaction prefix for crucible setup fees
 * This prefix is used to identify and refund transactions if needed
 */
export const getCrucibleSetupTransactionPrefix = (userId: number): string => {
  return `crucible-setup-${userId}-${Date.now()}`;
};

/**
 * Prefix for the creator's seeded prize pool. Kept apart from the setup-fee prefix so the seed can
 * be returned on its own: the setup fee is revenue, the seed is prize money the crucible owes.
 */
export const getCrucibleSeedTransactionPrefix = (userId: number): string => {
  return `crucible-seed-${userId}-${Date.now()}`;
};

type CrucibleBuzzType = 'green' | 'yellow';

type CreatorCharge = { setupCost: number; seedAmount: number; details: MixedObject };

const refundCrucibleCharges = async (prefixes: string[], reason: string, details: MixedObject) => {
  for (const prefix of prefixes) {
    try {
      await refundMultiAccountTransaction({
        externalTransactionIdPrefix: prefix,
        description: `Crucible refund - ${reason}`,
        details: { entityType: 'Crucible', ...details },
      });
      log(`Refunded ${prefix} (${reason})`);
    } catch (refundError) {
      logToAxiom({
        type: 'error',
        name: 'crucible-charge-refund-failed',
        message: `Failed to refund ${prefix} (${reason}): ${
          refundError instanceof Error ? refundError.message : String(refundError)
        }`,
        prefix,
        reason,
        ...details,
      });
    }
  }
};

const assertCanAfford = async (userId: number, buzzType: CrucibleBuzzType, amount: number) => {
  if (amount <= 0) return;
  const [account] = await getUserBuzzAccount({ accountId: userId, accountTypes: [buzzType] });
  const balance = account?.balance ?? 0;
  if (balance < amount) {
    throwInsufficientFundsError(
      `You need ${amount.toLocaleString()} ${buzzType} Buzz for this crucible. You currently have ${balance.toLocaleString()} (${(
        amount - balance
      ).toLocaleString()} short).`
    );
  }
};

const chargeCrucibleCreator = async (
  userId: number,
  buzzType: CrucibleBuzzType,
  { setupCost, seedAmount, details }: CreatorCharge
) => {
  const charged: string[] = [];
  const charge = async (
    prefix: string,
    amount: number,
    type: TransactionType,
    description: string
  ) => {
    await createMultiAccountBuzzTransaction({
      fromAccountId: userId,
      fromAccountTypes: [buzzType],
      toAccountId: 0,
      amount,
      type,
      externalTransactionIdPrefix: prefix,
      description,
      details: { entityType: 'Crucible', ...details },
    });
    charged.push(prefix);
    return prefix;
  };

  try {
    const buzzTransactionId =
      setupCost > 0
        ? await charge(
            getCrucibleSetupTransactionPrefix(userId),
            setupCost,
            TransactionType.Fee,
            'Crucible creation fee'
          )
        : null;
    const seedTransactionId =
      seedAmount > 0
        ? await charge(
            getCrucibleSeedTransactionPrefix(userId),
            seedAmount,
            TransactionType.Purchase,
            'Crucible seeded prize pool'
          )
        : null;
    return { buzzTransactionId, seedTransactionId };
  } catch (error) {
    await refundCrucibleCharges(charged, 'charge failed', details);
    throw error;
  }
};

/**
 * The setup fee's and the seed's prefixes for one keyed crucible creation: the creator, then the
 * client's key (a uuid, minted once per creation and resent on its retries), so each leg is the
 * same on every retry and the ledger holds one charge for it. No crucible id: a retry inserts its
 * own row before charging. `-k-` keeps them apart from the keyless forms
 * (`crucible-setup-<userId>-<time>`), which a prefix lookup or refund could otherwise match.
 */
export const getKeyedCrucibleCreatePrefixes = (userId: number, idempotencyKey: string) => ({
  setup: `crucible-setup-k-${userId}-${idempotencyKey}`,
  seed: `crucible-seed-k-${userId}-${idempotencyKey}`,
  /** The key's lock, which records both legs (or refunds them) together. */
  lock: `crucible-create-k-${userId}-${idempotencyKey}`,
});
type KeyedCrucibleCreate = ReturnType<typeof getKeyedCrucibleCreatePrefixes>;

/** The crucible a keyed creation already opened: the one holding either of its prefixes. */
const findKeyedCrucible = (
  client: Pick<Prisma.TransactionClient, 'crucible'>,
  userId: number,
  keyed: KeyedCrucibleCreate
) =>
  client.crucible.findFirst({
    where: {
      userId,
      OR: [{ buzzTransactionId: keyed.setup }, { seedTransactionId: keyed.seed }],
    },
  });

/** A refusal: the request was answered with a 4xx, so nothing was charged for THIS leg. */
const isChargeRefusal = (error: unknown) =>
  error instanceof TRPCError && getHTTPStatusCodeFromError(error) < 500;

/**
 * Waits for every one of `work` to settle, then rethrows the first failure. Under the charge-key
 * lock nothing may outlive the lock's transaction (`buzz-charge-lock.ts`): with `Promise.all`, one
 * leg's fast rejection would end the transaction while the other leg's refund is still in flight.
 */
async function settleAll<T>(work: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(work);
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
}

/** Each leg's refund state, read once under the lock (`CHARGE_LOCKED_READ`, 2 x 3s per leg). */
const readKeyedCrucibleLegs = (prefixes: string[]) =>
  settleAll(
    prefixes.map(async (prefix) => {
      const { reversed, missing } = await getPrefixRefundState(prefix, CHARGE_LOCKED_READ);
      return { prefix, refunded: reversed.length > 0, unrefunded: missing.length > 0 };
    })
  );

/**
 * Refunds every leg of `prefixes` the ledger holds unrefunded, under the charge-key lock, so a
 * creation never ends with one leg refunded and another still charged. A leg that was never charged,
 * or is already refunded, is left alone. Per leg one bounded read and one bounded refund
 * (`CHARGE_LOCKED_REFUND`, 10s), the legs in parallel and all settled before it returns. Its longest
 * path under the lock (`refundUnlessRecorded` after a failed open): lock wait 10s + record check 5s
 * + refund check 6s + this 16s = 37s, inside the 45s transaction deadline. The open's own refund
 * check, when it finds a leg refunded, runs this in place of the refund: 10s + 5s + 6s + 16s, the
 * same 37s.
 */
const refundKeyedCrucibleLegs = async (
  prefixes: string[],
  reason: string,
  details: MixedObject
) => {
  const states = await readKeyedCrucibleLegs(prefixes);
  await settleAll(
    states
      .filter((leg) => leg.unrefunded)
      .map((leg) =>
        refundMultiAccountTransaction(
          {
            externalTransactionIdPrefix: leg.prefix,
            description: `Crucible refund - ${reason}`,
            details: { entityType: 'Crucible', ...details },
          },
          CHARGE_LOCKED_REFUND
        )
      )
  );
};

/**
 * `chargeCrucibleCreator` for a keyed creation: each leg (the setup fee, then the seed) is charged
 * once across the client's retries (`chargeByPrefix` under its keyed prefix, looked up before any
 * balance check, outside any transaction). A leg's balance check, made only when that leg is not
 * held yet, covers it and every leg after it, so a fresh creation is still refused before anything
 * moves when the whole cost is not there.
 *
 * A leg that fails:
 * - refused (a 4xx: the balance, the ledger declining, the leg refunded or held at other terms):
 *   it moved nothing. When a leg before it was charged, or the refusal is a leg an earlier request
 *   refunded, every leg of the creation still held unrefunded is refunded under the key's lock,
 *   unless a concurrent request under the key recorded the creation (refundUnlessRecorded). So a
 *   retry after a refund that reached only some legs refunds the rest instead of leaving them
 *   charged. The client starts over.
 * - anything else may have charged it: nothing is refunded, so a retry under the key resumes,
 *   reusing the legs already held and charging the rest ("may have gone through").
 */
async function chargeKeyedCrucibleCreator(
  userId: number,
  buzzType: CrucibleBuzzType,
  { setupCost, seedAmount, details }: CreatorCharge,
  keyed: KeyedCrucibleCreate
) {
  const legs = [
    {
      prefix: keyed.setup,
      amount: setupCost,
      type: TransactionType.Fee,
      description: 'Crucible creation fee',
    },
    {
      prefix: keyed.seed,
      amount: seedAmount,
      type: TransactionType.Purchase,
      description: 'Crucible seeded prize pool',
    },
  ].filter((leg) => leg.amount > 0);
  const lockContext = { userId, amount: setupCost + seedAmount };

  let charged = false;
  for (const [index, leg] of legs.entries()) {
    const stillOwed = legs.slice(index).reduce((sum, l) => sum + l.amount, 0);
    try {
      await chargeByPrefix(
        leg.prefix,
        { userId, amount: leg.amount },
        {
          reusable: true,
          expected: {
            amount: leg.amount,
            fromAccountId: userId,
            fromAccountTypes: [buzzType],
            toAccountId: 0,
            type: leg.type,
          },
          beforeCharging: () => assertCanAfford(userId, buzzType, stillOwed),
          charge: () =>
            createMultiAccountBuzzTransaction({
              fromAccountId: userId,
              fromAccountTypes: [buzzType],
              toAccountId: 0,
              amount: leg.amount,
              type: leg.type,
              externalTransactionIdPrefix: leg.prefix,
              description: leg.description,
              details: { entityType: 'Crucible', ...details },
            }),
          declined: () =>
            new TRPCError({ code: 'BAD_REQUEST', message: 'Unable to charge for this crucible' }),
        }
      );
    } catch (error) {
      const refundedEarlier =
        error instanceof TRPCError && error.message === PAYMENT_REFUNDED_MESSAGE;
      if (isChargeRefusal(error) && (charged || refundedEarlier))
        await refundUnlessRecorded(keyed.lock, lockContext, {
          isRecorded: async (tx) => (await findKeyedCrucible(tx, userId, keyed)) != null,
          // Each leg's own refund state is read in `refund`.
          isRefunded: async () => false,
          refund: () =>
            refundKeyedCrucibleLegs(
              legs.map((l) => l.prefix),
              'charge failed',
              { ...details, reason: 'crucible-not-created' }
            ),
        });
      throw error;
    }
    charged = true;
  }
  return {
    buzzTransactionId: setupCost > 0 ? keyed.setup : null,
    seedTransactionId: seedAmount > 0 ? keyed.seed : null,
  };
}

/**
 * Create a new crucible
 */
export const createCrucible = async ({
  userId,
  name,
  description,
  coverImage,
  heroImage,
  bannerAbove,
  nsfwLevel,
  contentType,
  entryFee,
  entryLimit,
  freeEntriesPerUser = 0,
  maxTotalEntries,
  entryWarningPercent = CRUCIBLE_ENTRY_WARNING_PERCENT.default,
  entryCutoffPercent = CRUCIBLE_ENTRY_CUTOFF_PERCENT.default,
  prizePositions,
  allowedResources,
  allowedBaseModels = [],
  startingImages,
  startingImageMode,
  duration,
  seededPrizePool,
  minViewSeconds,
  maxClipSeconds,
  startAt: requestedStartAt,
  buzzType = 'yellow',
  isModerator = false,
  idempotencyKey,
}: CreateCrucibleInputSchema & {
  userId: number;
  buzzType?: CrucibleBuzzType;
  isModerator?: boolean;
}) => {
  // A keyed creation's retry after its crucible opened (the response was lost) answers with that
  // crucible, before any check a second creation would face (the creator's crucible limit).
  const keyed =
    idempotencyKey !== undefined ? getKeyedCrucibleCreatePrefixes(userId, idempotencyKey) : null;
  if (keyed) {
    const existing = await findKeyedCrucible(dbWrite, userId, keyed);
    if (existing) return existing;
  }

  if (!isModerator) await assertCanCreateCrucible(userId);
  else await assertNotParticipationBanned(userId);
  if (isNonSfwForGreen(buzzType, nsfwLevel))
    throw throwBadRequestError('A green Buzz crucible can only allow PG and PG-13 content.');

  await throwOnBlockedUserContent([name, description], { isModerator, surface: 'crucible' });
  await assertPublishedModelVersions(allowedResources ?? []);
  await assertRequiredModelsMakeContentType(allowedResources ?? [], contentType ?? MediaType.image);
  assertBaseModelsMakeContentType(allowedBaseModels, contentType ?? MediaType.image);
  await assertRequiredModelsAllowContentLevel(allowedResources ?? [], nsfwLevel);
  if (
    startingImages?.length &&
    !canChooseStartingImageMode(startingImageMode, { isModerator, currentMode: null })
  )
    throw throwBadRequestError(STARTING_IMAGE_ENFORCE_MOD_ONLY);

  const now = new Date();
  const isScheduled = !!requestedStartAt && requestedStartAt > now;
  const startAt = isScheduled ? requestedStartAt : now;
  const endAt = dayjs(startAt).add(duration, 'hours').toDate();
  const isVideoCrucible = crucibleSupportsVideoSettings(contentType);
  const requiresResources = (allowedResources?.length ?? 0) > 0;
  const prizeCustomized = isCustomPrizeDistribution(prizePositions);

  // The shared cover path queues the scan, so the cover gets its own rating instead of inheriting
  // the crucible's allowed levels.
  const imageId = await resolveCoverImageId({
    coverImage: { ...coverImage, type: MediaType.image },
    userId,
  });
  const heroImageId = heroImage
    ? await resolveCoverImageId({ coverImage: { ...heroImage, type: MediaType.image }, userId })
    : null;
  const startingImageIds = startingImages?.length
    ? await resolveStartingImages({
        images: startingImages,
        userId,
        isModerator,
        crucibleNsfwLevel: nsfwLevel,
        crucibleContentType: contentType ?? MediaType.image,
      })
    : [];

  const setupCost = calculateCrucibleSetupCost(duration, prizeCustomized, requiresResources);
  const seedAmount = seededPrizePool ?? 0;
  // With a key and something to charge, each leg is charged once across retries
  // (chargeKeyedCrucibleCreator), its balance checked only when it is not held yet.
  const keyedCharge = keyed && setupCost + seedAmount > 0 ? keyed : null;
  if (!keyedCharge) await assertCanAfford(userId, buzzType, setupCost + seedAmount);

  // Inserted unpaid with no start before any Buzz moves: a failed insert costs nothing, and
  // activateScheduledCrucibles only opens a crucible whose start has passed.
  const created = await dbWrite.crucible.create({
    data: {
      userId,
      name,
      description: description ?? null,
      imageId,
      heroImageId,
      bannerAbove,
      buzzType,
      nsfwLevel,
      contentType,
      entryFee,
      seededPrizePool: seedAmount,
      prizePool: seedAmount,
      entryLimit,
      freeEntriesPerUser,
      maxTotalEntries: maxTotalEntries ?? null,
      entryWarningPercent,
      entryCutoffPercent,
      minViewSeconds: isVideoCrucible ? minViewSeconds ?? null : null,
      maxClipSeconds: isVideoCrucible ? maxClipSeconds ?? null : null,
      prizePositions: prizePositions as Prisma.JsonObject,
      allowedResources: requiresResources
        ? (allowedResources as Prisma.JsonArray)
        : Prisma.JsonNull,
      allowedBaseModels,
      startingImageMode: startingImageIds.length ? startingImageMode : null,
      duration: duration * 60, // Convert hours to minutes for storage
      startAt: null,
      endAt: null,
      status: CrucibleStatus.Pending,
      ingestion: CrucibleIngestionStatus.Pending,
    },
  });

  const chargeDetails = { entityId: created.id, duration, prizeCustomized };
  const deleteUnpaid = () =>
    dbWrite
      .$transaction([
        ...writeStartingImageConnections(dbWrite, created.id, []),
        dbWrite.crucible.delete({ where: { id: created.id } }),
      ])
      .catch((deleteError) => {
        logToAxiom({
          type: 'error',
          name: 'crucible-unpaid-delete-failed',
          message: `Failed to delete unpaid crucible ${created.id}: ${String(deleteError)}`,
          crucibleId: created.id,
        });
      });
  if (startingImageIds.length) {
    try {
      await dbWrite.$transaction(
        writeStartingImageConnections(dbWrite, created.id, startingImageIds)
      );
      await updateCrucibleStartingImageNsfwLevels([created.id]);
    } catch (error) {
      await deleteUnpaid();
      throw error;
    }
  }
  const creatorCharge = { setupCost, seedAmount, details: chargeDetails };
  let charges: Awaited<ReturnType<typeof chargeCrucibleCreator>>;
  try {
    charges = keyedCharge
      ? await chargeKeyedCrucibleCreator(userId, buzzType, creatorCharge, keyedCharge)
      : await chargeCrucibleCreator(userId, buzzType, creatorCharge);
  } catch (error) {
    await deleteUnpaid();
    throw error;
  }

  let opened: Awaited<ReturnType<typeof dbWrite.crucible.update>>;
  if (keyedCharge) {
    // Opened once under the key's lock: a crucible an earlier or concurrent request under the key
    // opened answers this one (whose own row is then deleted), a refunded leg is refused after the
    // legs still charged are refunded, and a failed write refunds both legs under the lock
    // (recordKeyedCharge). Both legs are read and refunded in parallel, all settled before the
    // transaction ends, so the lock's budget holds (buzz-charge-lock.ts).
    const legs = [charges.buzzTransactionId, charges.seedTransactionId].filter(isDefined);
    const lockContext = { userId, amount: setupCost + seedAmount };
    // Set once the open's UPDATE returned: past it, a failure may still have committed it, so the
    // row is kept rather than deleted as unpaid.
    let wrote = false;
    try {
      const recorded = await recordKeyedCharge<{ crucible: typeof created; recordedHere: boolean }>(
        keyedCharge.lock,
        lockContext,
        {
          findRecorded: async (tx) => {
            const crucible = await findKeyedCrucible(tx, userId, keyedCharge);
            return crucible ? { crucible, recordedHere: false } : null;
          },
          // A leg refunded meanwhile refuses the open; the legs still charged are refunded first,
          // under this same lock, so the refusal never leaves one leg refunded and another charged.
          isRefunded: async () => {
            const states = await readKeyedCrucibleLegs(legs);
            if (!states.some((leg) => leg.refunded)) return false;
            await refundKeyedCrucibleLegs(legs, 'refunded leg', chargeDetails);
            return true;
          },
          record: async (tx) => {
            const crucible = await tx.crucible.update({
              where: { id: created.id },
              data: {
                ...charges,
                startAt,
                endAt,
                status: isScheduled ? CrucibleStatus.Pending : CrucibleStatus.Active,
              },
            });
            wrote = true;
            return { crucible, recordedHere: true };
          },
          refund: () => refundKeyedCrucibleLegs(legs, 'database write failed', chargeDetails),
        }
      );
      if (!recorded.recordedHere) {
        await deleteUnpaid();
        return recorded.crucible;
      }
      await scanCrucible(recorded.crucible.id);
      return recorded.crucible;
    } catch (error) {
      if (!wrote) await deleteUnpaid();
      throw error;
    }
  }
  try {
    opened = await dbWrite.crucible.update({
      where: { id: created.id },
      data: {
        ...charges,
        startAt,
        endAt,
        status: isScheduled ? CrucibleStatus.Pending : CrucibleStatus.Active,
      },
    });
  } catch (error) {
    await refundCrucibleCharges(
      [charges.buzzTransactionId, charges.seedTransactionId].filter(isDefined),
      'database write failed',
      chargeDetails
    );
    await deleteUnpaid();
    throw error;
  }

  await scanCrucible(opened.id);
  return opened;
};

const STARTING_IMAGES_IMAGE_ONLY = 'Starting images are for image crucibles only.';

async function assertOwnStartingImage(imageId: number, userId: number) {
  if (!(await isImageOwner({ userId, imageId, allowMods: false })))
    throw throwAuthorizationError('Starting images must be your own images.');
}

/**
 * The image ids for `images`, uploading new ones through the cover path (which queues their scan).
 * A moderator may pick anyone's image; a creator only their own. An image already rated must be
 * usable now; a fresh upload is checked when its scan lands, and is left out until then.
 */
export async function resolveStartingImages({
  images,
  userId,
  isModerator,
  crucibleNsfwLevel,
  crucibleContentType,
}: {
  images: StartingImageInput[];
  userId: number;
  isModerator: boolean;
  crucibleNsfwLevel: number;
  crucibleContentType: string;
}) {
  // The check judges image entries only: on any other crucible no entry would ever get a verdict.
  if (crucibleContentType !== MediaType.image)
    throw throwBadRequestError(STARTING_IMAGES_IMAGE_ONLY);
  const ids: number[] = [];
  for (const image of images) {
    const id = await resolveCoverImageId({
      coverImage: { ...image, type: MediaType.image },
      userId,
      assertOwnership: isModerator
        ? undefined
        : (imageId) => assertOwnStartingImage(imageId, userId),
    });
    if (!ids.includes(id)) ids.push(id);
  }
  // primary: a just-created upload, or a flag that just landed.
  const rows = await dbWrite.image.findMany({
    where: { id: { in: ids } },
    select: startingImageSelect,
  });
  if (rows.length !== ids.length) throw throwBadRequestError('A starting image no longer exists.');
  for (const row of rows) {
    if (row.type !== MediaType.image)
      throw throwBadRequestError('Starting images must be images, not videos.');
    if (row.ingestion !== ImageIngestionStatus.Scanned) continue;
    if (row.nsfwLevel !== 0 && (row.nsfwLevel & crucibleNsfwLevel) === 0)
      throw throwBadRequestError(
        "A starting image is rated outside this crucible's content levels. Pick another image or allow its level."
      );
    if (!isUsableStartingImage(row, crucibleNsfwLevel))
      throw throwBadRequestError(
        getEngineRefusal(row) ?? "One of the starting images can't be used. Pick another image."
      );
  }
  return ids;
}

export const buildCrucibleModerationText = ({
  name,
  description,
}: {
  name: string;
  description: string | null;
}) => [name, description ? removeTags(description) : null].filter(Boolean).join('\n');

/**
 * Queues the name + description for the async text scan; `crucibleModerationAdapter` applies the
 * verdict. The crucible stays hidden from everyone but its creator and moderators until Scanned.
 */
export async function scanCrucible(crucibleId: number, { forceRescan = false } = {}) {
  // The primary: called right after a write, and a lagging replica would scan the old text.
  const crucible = await dbWrite.crucible.findUnique({
    where: { id: crucibleId },
    select: { name: true, description: true },
  });
  if (!crucible) return;

  try {
    await submitTextModerationOrScan({
      entityType: 'Crucible',
      entityId: crucibleId,
      force: forceRescan,
      onActiveSkip: (reason) => settleSkippedCrucibleScan(crucibleId, reason),
      xguard: () =>
        submitTextModeration({
          entityType: 'Crucible',
          entityId: crucibleId,
          content: buildCrucibleModerationText(crucible),
          labels: [...CHALLENGE_MODERATION_LABELS],
          priority: 'low',
          forceRescan,
        }),
    });
  } catch (e) {
    // A failed submit leaves a Failed EntityModeration row that the retry cron picks up; creating
    // or editing must not fail on a moderation hiccup.
    logToAxiom({
      type: 'error',
      name: 'crucible-scan-failed',
      message: e instanceof Error ? e.message : String(e),
      crucibleId,
    });
  }
}

type CrucibleViewer = {
  viewerId?: number;
  isModerator?: boolean;
  isGreen?: boolean;
  blockedCreatorIds?: number[];
};
type CrucibleVisibilityRow = {
  userId: number;
  nsfwLevel: number;
  textNsfw: boolean;
  ingestion: CrucibleIngestionStatus;
  image: {
    ingestion: ImageIngestionStatus;
    nsfwLevel: number;
    needsReview: string | null;
    tosViolation: boolean;
  } | null;
};

/** Its text and cover passed their scans, and the cover is rated, out of review and not a ToS violation. */
const isCrucibleScanClear = (crucible: Pick<CrucibleVisibilityRow, 'ingestion' | 'image'>) =>
  crucible.ingestion === CrucibleIngestionStatus.Scanned &&
  crucible.image?.ingestion === ImageIngestionStatus.Scanned &&
  crucible.image.nsfwLevel !== 0 &&
  crucible.image.nsfwLevel !== NsfwLevel.Blocked &&
  crucible.image.needsReview == null &&
  !crucible.image.tosViolation;

/**
 * Until its text and cover pass their scans, while its cover is unrated or in review or marked a
 * ToS violation, only its creator and moderators see a crucible. List surfaces apply a stricter cover
 * rule (crucibleCoverListedWhere).
 */
export const isCrucibleHiddenByScan = (
  crucible: Omit<CrucibleVisibilityRow, 'nsfwLevel' | 'textNsfw'>,
  { viewerId, isModerator }: CrucibleViewer
) => !isModerator && crucible.userId !== viewerId && !isCrucibleScanClear(crucible);

/** A moderator's takedown hides the crucible from everyone else, its owner included. */
export const isCrucibleTakenDownForViewer = (
  crucible: { takenDownAt: Date | null },
  { isModerator }: Pick<CrucibleViewer, 'isModerator'>
) => !!crucible.takenDownAt && !isModerator;

/**
 * A block hides the crucible whichever side made it: `blockedCreatorIds` holds the creators who
 * blocked the viewer and those the viewer blocked.
 */
export const isCrucibleBlockedForViewer = (
  crucible: Pick<CrucibleVisibilityRow, 'userId'>,
  { isModerator, blockedCreatorIds = [] }: CrucibleViewer
) => !isModerator && blockedCreatorIds.includes(crucible.userId);

const isCrucibleOffSite = (
  crucible: Pick<CrucibleVisibilityRow, 'userId' | 'nsfwLevel' | 'textNsfw'>,
  { viewerId, isModerator, isGreen }: CrucibleViewer
) => !!isGreen && !isModerator && crucible.userId !== viewerId && !isCrucibleSfw(crucible);

/** Throws NotFound unless this viewer could open the crucible's own page. */
export const assertCrucibleVisible = async (crucibleId: number, viewer: CrucibleViewer) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      userId: true,
      nsfwLevel: true,
      textNsfw: true,
      ingestion: true,
      takenDownAt: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');
};

/** Creators who blocked the viewer and creators the viewer blocked; empty for moderators. */
export const getBlockLists = async (user?: { id: number; isModerator?: boolean } | null) => {
  if (!user || user.isModerator) return { blockedBy: [], blocked: [] };
  const [blockedBy, blocked] = await Promise.all([
    BlockedByUsers.getCached({ userId: user.id }),
    BlockedUsers.getCached({ userId: user.id }),
  ]);
  return { blockedBy: blockedBy.map((u) => u.id), blocked: blocked.map((u) => u.id) };
};

/** `getBlockLists` as one unbounded set, for the crucible visibility checks. */
export const getAllBlockedCreatorIds = async (
  user?: { id: number; isModerator?: boolean } | null
) => {
  const { blockedBy, blocked } = await getBlockLists(user);
  return [...new Set([...blockedBy, ...blocked])];
};

/**
 * The crucibles this viewer may judge right now in which image `imageId` is someone else's entry
 * that judging can serve, short of the viewer's browsing level: `getJudgingPair`'s rules.
 */
export async function getJudgingCrucibleIdsForImage({
  imageId,
  viewerId,
  isModerator = false,
  isGreen,
}: {
  imageId: number;
  viewerId: number;
  /** `actsAsModerator(ctx)`: judges whatever their creator score, past the visibility gates. */
  isModerator?: boolean;
  isGreen?: boolean;
}): Promise<number[]> {
  // From the active crucibles: CrucibleEntry has no imageId index.
  const entries = await dbRead.$queryRaw<{ crucibleId: number }[]>`
    SELECT DISTINCT ce."crucibleId"
    FROM "Crucible" c
    JOIN "CrucibleEntry" ce ON ce."crucibleId" = c.id
    JOIN "Image" i ON i.id = ce."imageId"
    WHERE c.status = 'Active'::"CrucibleStatus"
      AND (c."endAt" IS NULL OR c."endAt" > now())
      AND ce."imageId" = ${imageId}
      AND ce."userId" != ${viewerId}
      AND ${visibleEntryImageSql(Prisma.sql`c."nsfwLevel"`, 0)}
  `;
  if (!entries.length) return [];
  const { canJudge } = await getCrucibleJudgeEligibility({ userId: viewerId, isModerator });
  if (!canJudge) return [];
  const viewer = {
    viewerId,
    isModerator,
    isGreen,
    blockedCreatorIds: await getAllBlockedCreatorIds({ id: viewerId, isModerator }),
  };
  const visible = await Promise.all(
    entries.map(({ crucibleId }) =>
      assertCrucibleVisible(crucibleId, viewer).then(
        () => crucibleId,
        () => null
      )
    )
  );
  return visible.filter(isDefined);
}

const greenSiteSql = (isGreen: boolean) =>
  isGreen
    ? Prisma.sql`AND c."nsfwLevel" = ANY(${CRUCIBLE_SFW_LEVELS}::int[]) AND NOT c."textNsfw"`
    : Prisma.empty;

/** Crucible `c` with cover `i`, as list surfaces may show it to a viewer at `viewerLevel`. */
const crucibleListedSql = (viewerLevel: number) => Prisma.sql`
  ${crucibleScannedSql}
  AND ${crucibleCoverListedSql}
  AND ${imageNotRestrictedSql()}
  ${
    viewerLevel > 0 && !Flags.intersects(viewerLevel, nsfwBrowsingLevelsFlag)
      ? Prisma.sql`AND NOT c."textNsfw"`
      : Prisma.empty
  }
  ${
    viewerLevel > 0
      ? Prisma.sql`AND (c."startingImageNsfwLevel" = 0 OR (c."startingImageNsfwLevel" & ${viewerLevel}) <> 0)`
      : Prisma.empty
  }
`;

/** A viewer always sees their own entries, whatever the image filter hides. */
const entryVisibleToViewerSql = (viewerId: number | undefined, visibleImage: Prisma.Sql) =>
  Prisma.sql`(${
    viewerId ? Prisma.sql`ce."userId" = ${viewerId} OR` : Prisma.empty
  } (${visibleImage}))`;

async function assertPublishedModelVersions(versionIds: number[]) {
  const ids = [...new Set(versionIds)];
  if (!ids.length) return;
  const notPrivate = { not: Availability.Private };
  const published = await dbRead.modelVersion.count({
    where: {
      id: { in: ids },
      status: ModelStatus.Published,
      availability: notPrivate,
      model: { status: ModelStatus.Published, deletedAt: null, availability: notPrivate },
    },
  });
  if (published < ids.length)
    throw throwBadRequestError('Every required model must be a published, public model.');
}

async function assertRequiredModelsMakeContentType(versionIds: number[], contentType: MediaType) {
  const ids = [...new Set(versionIds)];
  if (!ids.length) return;
  const versions = await dbRead.modelVersion.findMany({
    where: { id: { in: ids } },
    select: { baseModel: true },
  });
  if (versions.some(({ baseModel }) => !baseModelFitsCrucible(baseModel, contentType)))
    throw throwBadRequestError(
      `Every required model must make ${crucibleModelMediaNoun(contentType)}.`
    );
}

function assertBaseModelsMakeContentType(baseModels: string[], contentType: MediaType) {
  if (baseModels.some((baseModel) => !baseModelFitsCrucible(baseModel, contentType)))
    throw throwBadRequestError(
      `Every allowed base model must make ${crucibleModelMediaNoun(contentType)}.`
    );
}

const hasEntryRestriction = ({
  allowedResources,
  allowedBaseModels,
}: {
  allowedResources?: number[];
  allowedBaseModels?: string[];
}) => (allowedResources?.length ?? 0) > 0 || (allowedBaseModels?.length ?? 0) > 0;
async function requiredModelRefusesLevel(versionIds: number[], nsfwLevel: number) {
  const ids = [...new Set(versionIds)];
  if (!ids.length || !Flags.intersects(nsfwLevel, matureBrowsingLevelsFlag)) return false;
  const versions = await dbRead.modelVersion.findMany({
    where: { id: { in: ids } },
    select: { model: { select: { minor: true, sfwOnly: true } } },
  });
  return versions.some(({ model }) => exceedsModelBrowsingLevelLimit(nsfwLevel, model));
}

async function assertRequiredModelsAllowContentLevel(versionIds: number[], nsfwLevel: number) {
  if (await requiredModelRefusesLevel(versionIds, nsfwLevel))
    throw throwBadRequestError(
      'A required model can only be used for PG and PG-13 content. Allow only PG and PG-13, or remove that model.'
    );
}

const PRESENTATION_FIELDS = [
  'name',
  'description',
  'coverImage',
  'heroImage',
  'bannerAbove',
] as const;
const CRUCIBLE_FIELD_LABELS: Record<string, string> = {
  nsfwLevel: 'content levels',
  contentType: 'content type',
  entryFee: 'entry fee',
  seededPrizePool: 'seeded prize pool',
  entryLimit: 'entries per user',
  freeEntriesPerUser: 'free entries',
  maxTotalEntries: 'maximum total entries',
  entryWarningPercent: 'entry warning point',
  entryCutoffPercent: 'entry cutoff point',
  prizePositions: 'prize places',
  allowedResources: 'required models',
  allowedBaseModels: 'base models',
  duration: 'duration',
  startAt: 'start time',
  minViewSeconds: 'minimum view time',
  maxClipSeconds: 'maximum clip length',
};
const describeFields = (keys: string[]) =>
  keys.map((key) => CRUCIBLE_FIELD_LABELS[key] ?? key).join(', ');

const widens = <T>(current: T[], next: T[]) =>
  current.length > 0 && current.every((value) => next.includes(value));

const entryLimitReachedMessage = (entryLimit: number) =>
  `You have reached the maximum of ${entryLimit} ${
    entryLimit === 1 ? 'entry' : 'entries'
  } for this crucible`;

/**
 * Reads the live entries under the crucible's row lock, which submitEntry's write also takes, so
 * a lowered cap can't land below an entry saved meanwhile.
 */
async function assertEntryCapsHoldLiveEntries(
  tx: Prisma.TransactionClient,
  crucibleId: number,
  { maxTotalEntries, entryLimit }: { maxTotalEntries?: number; entryLimit?: number }
) {
  await tx.$queryRaw`SELECT id FROM "Crucible" WHERE id = ${crucibleId} FOR UPDATE`;
  const [live] = await tx.$queryRaw<{ total: number; perUser: number }[]>`
    SELECT COALESCE(SUM(n), 0)::int AS total, COALESCE(MAX(n), 0)::int AS "perUser"
    FROM (
      SELECT COUNT(*) AS n FROM "CrucibleEntry"
      WHERE "crucibleId" = ${crucibleId} AND "imageId" IS NOT NULL
      GROUP BY "userId"
    ) per_user
  `;
  const total = live?.total ?? 0;
  const perUser = live?.perUser ?? 0;
  if (maxTotalEntries !== undefined && maxTotalEntries < total)
    throw throwBadRequestError(
      `While it's running, this crucible's maximum total entries can't go below the ${total} entries already in.`
    );
  if (entryLimit !== undefined && entryLimit < perUser)
    throw throwBadRequestError(
      `While it's running, this crucible's entries per user can't go below ${perUser}, the most one entrant already has.`
    );
}

/**
 * An upcoming crucible has no entries, so everything can change and any cost difference is
 * settled. Once running, the creator can change only the presentation; a moderator (their own
 * crucible included) can also fix CRUCIBLE_MODERATOR_RUNNING_FIELDS, never anything that moves Buzz.
 */
export const updateCrucible = async ({
  id,
  userId,
  isModerator = false,
  ...changes
}: UpdateCrucibleSchema & { userId: number; isModerator?: boolean }) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      status: true,
      startAt: true,
      endAt: true,
      imageId: true,
      heroImageId: true,
      buzzType: true,
      nsfwLevel: true,
      name: true,
      description: true,
      contentType: true,
      entryFee: true,
      entryLimit: true,
      freeEntriesPerUser: true,
      maxTotalEntries: true,
      entryWarningPercent: true,
      entryCutoffPercent: true,
      minViewSeconds: true,
      maxClipSeconds: true,
      prizePositions: true,
      allowedResources: true,
      allowedBaseModels: true,
      duration: true,
      seededPrizePool: true,
      buzzTransactionId: true,
      seedTransactionId: true,
      ingestion: true,
      startingImageMode: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  if (!crucible) throw throwNotFoundError('Crucible not found');

  const isOwner = crucible.userId === userId;
  if (!isOwner && !isModerator)
    throw throwAuthorizationError('You can only edit your own crucible');

  const hasEnded = crucibleHasEnded(crucible);
  if (hasEnded && !isModerator)
    throw throwBadRequestError('This crucible has ended and can no longer be edited');

  const hasStarted = hasCrucibleStarted(crucible);
  const canEditSettings = isOwner && !hasStarted;
  const isModeratorFixingRunning = isModerator && hasStarted && !hasEnded;
  const provided = (Object.keys(changes) as (keyof typeof changes)[]).filter(
    (key) => changes[key] !== undefined
  );
  if (!canEditSettings) {
    const allowed: readonly string[] = isModeratorFixingRunning
      ? [...PRESENTATION_FIELDS, ...CRUCIBLE_MODERATOR_RUNNING_FIELDS]
      : isModerator && !hasStarted
      ? [...PRESENTATION_FIELDS, 'nsfwLevel']
      : PRESENTATION_FIELDS;
    const locked = provided.filter((key) => !allowed.includes(key));
    if (locked.length)
      throw throwBadRequestError(
        isModeratorFixingRunning
          ? `While it's running, a crucible's ${describeFields(
              locked
            )} can't change: that would move Buzz or change entries already in.`
          : hasEnded
          ? `Once a crucible has ended only its name, description and images can change (not ${describeFields(
              locked
            )}).`
          : hasStarted
          ? `While it's running, only a crucible's name, description and images can change (not ${describeFields(
              locked
            )}).`
          : `Only the creator can change this crucible's ${describeFields(locked)}.`
      );
  }

  const currentPositions = crucible.prizePositions as Record<string, number>;
  const current = {
    nsfwLevel: crucible.nsfwLevel,
    contentType: crucible.contentType as CreateCrucibleInputSchema['contentType'],
    entryFee: crucible.entryFee,
    entryLimit: crucible.entryLimit,
    freeEntriesPerUser: crucible.freeEntriesPerUser,
    maxTotalEntries: crucible.maxTotalEntries ?? undefined,
    entryWarningPercent: crucible.entryWarningPercent,
    entryCutoffPercent: crucible.entryCutoffPercent,
    minViewSeconds: crucible.minViewSeconds,
    maxClipSeconds: crucible.maxClipSeconds,
    prizePositions: currentPositions,
    allowedResources: Array.isArray(crucible.allowedResources)
      ? (crucible.allowedResources as number[])
      : [],
    allowedBaseModels: crucible.allowedBaseModels,
    duration: crucible.duration / 60,
    seededPrizePool: crucible.seededPrizePool,
  };
  const next = {
    ...current,
    ...Object.fromEntries(provided.map((key) => [key, changes[key]])),
  } as typeof current & { name?: string; description?: string | null };

  const buzzType = crucible.buzzType as CrucibleBuzzType;
  // Only a requested level is checked: a text-scan escalation can put R on the stored mask, and that
  // must not lock the rest of the crucible out of edits.
  if (provided.includes('nsfwLevel') && isNonSfwForGreen(buzzType, next.nsfwLevel))
    throw throwBadRequestError('A green Buzz crucible can only allow PG and PG-13 content.');
  assertCrucibleSettings(next);
  const changedSettings = isModeratorFixingRunning
    ? CRUCIBLE_MODERATOR_RUNNING_FIELDS.filter((key) => provided.includes(key))
    : [];
  if (
    changedSettings.includes('allowedResources') &&
    !widens(current.allowedResources, next.allowedResources)
  )
    throw throwBadRequestError(
      "While it's running, required models can only be added to the list it already has, so entries already in stay valid."
    );
  if (
    changedSettings.includes('allowedBaseModels') &&
    next.allowedBaseModels.length > 0 &&
    !widens(current.allowedBaseModels, next.allowedBaseModels)
  )
    throw throwBadRequestError(
      "While it's running, base models can only be added to the list it already has, or cleared, so entries already in stay valid."
    );

  const nextName = changes.name ?? crucible.name;
  const nextDescription =
    changes.description === undefined ? crucible.description : changes.description;
  // Only a real text change resets the verdict: an unchanged resubmit dedups on its content hash,
  // so no callback would ever move it back to Scanned.
  const textChanged =
    buildCrucibleModerationText({ name: nextName, description: nextDescription }) !==
    buildCrucibleModerationText({ name: crucible.name, description: crucible.description });
  await throwOnBlockedUserContent([nextName, nextDescription], {
    isModerator,
    surface: 'crucible',
  });
  // Only newly added ones: a required model unpublished later shouldn't block editing the rest.
  const addedResources = next.allowedResources.filter(
    (versionId) => !current.allowedResources.includes(versionId)
  );
  await assertPublishedModelVersions(addedResources);
  // A content type switch re-checks every pick, since an earlier one can now make the wrong media.
  if (canEditSettings || isModeratorFixingRunning) {
    const contentTypeChanged = next.contentType !== current.contentType;
    if (contentTypeChanged && next.contentType !== MediaType.image && crucible.startingImageMode)
      throw throwBadRequestError(
        `${STARTING_IMAGES_IMAGE_ONLY} Remove its starting images before changing its content type.`
      );
    await assertRequiredModelsMakeContentType(
      contentTypeChanged ? next.allowedResources : addedResources,
      next.contentType
    );
    assertBaseModelsMakeContentType(
      contentTypeChanged
        ? next.allowedBaseModels
        : next.allowedBaseModels.filter(
            (baseModel) => !current.allowedBaseModels.includes(baseModel)
          ),
      next.contentType
    );
  }
  // A level change re-checks every pick; otherwise only new ones, as the rest passed when added.
  await assertRequiredModelsAllowContentLevel(
    next.nsfwLevel !== current.nsfwLevel ? next.allowedResources : addedResources,
    next.nsfwLevel
  );

  const imageId = changes.coverImage
    ? await resolveCoverImageId({
        coverImage: { ...changes.coverImage, type: MediaType.image },
        userId: crucible.userId,
        currentCoverId: crucible.imageId,
        uploaderId: userId,
      })
    : undefined;
  const heroImageId = changes.heroImage
    ? await resolveCoverImageId({
        coverImage: { ...changes.heroImage, type: MediaType.image },
        userId: crucible.userId,
        currentCoverId: crucible.heroImageId,
        uploaderId: userId,
      })
    : undefined;

  const data: Prisma.CrucibleUpdateInput = {
    name: changes.name,
    description: changes.description,
    image: imageId ? { connect: { id: imageId } } : undefined,
    heroImage: heroImageId
      ? { connect: { id: heroImageId } }
      : changes.heroImage === null
      ? { disconnect: true }
      : undefined,
    bannerAbove: changes.bannerAbove,
    nsfwLevel: changes.nsfwLevel,
    ...(textChanged && { ingestion: CrucibleIngestionStatus.Pending, scannedAt: null }),
  };

  if (changedSettings.length)
    Object.assign(
      data,
      Object.fromEntries(
        changedSettings.map((key) => [
          key,
          key === 'maxTotalEntries'
            ? next.maxTotalEntries ?? null
            : key === 'allowedResources'
            ? next.allowedResources.length
              ? (next.allowedResources as Prisma.JsonArray)
              : Prisma.JsonNull
            : next[key],
        ])
      )
    );
  // Every cap the moderator sets is checked under the lock, raises included: the cap read above
  // is a replica's and may predate another edit, so it can't tell a raise from a cut.
  const entryCaps = {
    maxTotalEntries: changedSettings.includes('maxTotalEntries')
      ? next.maxTotalEntries ?? undefined
      : undefined,
    entryLimit: changedSettings.includes('entryLimit') ? next.entryLimit : undefined,
  };

  let settlement: Awaited<ReturnType<typeof settleCrucibleCostChange>> = null;
  if (canEditSettings) {
    const isVideo = crucibleSupportsVideoSettings(next.contentType);
    Object.assign(data, {
      contentType: next.contentType,
      entryFee: next.entryFee,
      entryLimit: next.entryLimit,
      freeEntriesPerUser: next.freeEntriesPerUser,
      maxTotalEntries: next.maxTotalEntries ?? null,
      entryWarningPercent: next.entryWarningPercent,
      entryCutoffPercent: next.entryCutoffPercent,
      minViewSeconds: isVideo ? next.minViewSeconds ?? null : null,
      maxClipSeconds: isVideo ? next.maxClipSeconds ?? null : null,
      prizePositions: next.prizePositions as Prisma.JsonObject,
      allowedResources: next.allowedResources.length
        ? (next.allowedResources as Prisma.JsonArray)
        : Prisma.JsonNull,
      allowedBaseModels: next.allowedBaseModels,
      duration: next.duration * 60,
      seededPrizePool: next.seededPrizePool,
      // Settings change only before start, when nobody has paid in yet.
      prizePool: next.seededPrizePool,
    });

    if (changes.startAt !== undefined || changes.duration !== undefined) {
      const now = new Date();
      const startAt =
        changes.startAt === undefined ? crucible.startAt ?? now : changes.startAt ?? now;
      const startsNow = startAt <= now;
      // As activateScheduledCrucibles: it opens only once both scans pass, so one still under
      // review stays Pending with its start passed and the job opens it then.
      const coverIngestion =
        imageId && imageId !== crucible.imageId
          ? (await dbRead.image.findUnique({ where: { id: imageId }, select: { ingestion: true } }))
              ?.ingestion
          : crucible.image?.ingestion;
      const reviewed =
        !textChanged &&
        crucible.ingestion === CrucibleIngestionStatus.Scanned &&
        coverIngestion === ImageIngestionStatus.Scanned;
      Object.assign(data, {
        startAt: startsNow ? now : startAt,
        endAt: dayjs(startsNow ? now : startAt)
          .add(next.duration, 'hours')
          .toDate(),
        status: startsNow && reviewed ? CrucibleStatus.Active : CrucibleStatus.Pending,
      });
    }

    settlement = await settleCrucibleCostChange({
      userId: crucible.userId,
      crucibleId: crucible.id,
      buzzType,
      before: {
        setupCost: calculateCrucibleSetupCost(
          current.duration,
          isCustomPrizeDistribution(current.prizePositions),
          current.allowedResources.length > 0
        ),
        seedAmount: current.seededPrizePool,
        buzzTransactionId: crucible.buzzTransactionId,
        seedTransactionId: crucible.seedTransactionId,
      },
      after: {
        setupCost: calculateCrucibleSetupCost(
          next.duration,
          isCustomPrizeDistribution(next.prizePositions),
          next.allowedResources.length > 0
        ),
        seedAmount: next.seededPrizePool,
      },
    });
    if (settlement) Object.assign(data, settlement.data);
  }

  let updated: Omit<Awaited<ReturnType<typeof dbWrite.crucible.update>>, 'eventTags'>;
  // On the status read above: a cancel since then has already refunded the creator, and writing
  // the status back would revive a crucible whose seed is gone.
  // The row goes back to the creator, and event tags are moderator data.
  const write = (
    where: Pick<Prisma.CrucibleWhereInput, 'ingestion' | 'image'> = {},
    client: Prisma.TransactionClient = dbWrite
  ) =>
    client.crucible.update({
      where: { id, status: crucible.status, ...where },
      data,
      omit: { eventTags: true },
    });
  const isNotFound = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
  try {
    // The scans are re-checked in the write: an edit since the read may have reset one, and then
    // it waits for the job like any other crucible still under review.
    updated =
      data.status === CrucibleStatus.Active
        ? await write({
            ingestion: CrucibleIngestionStatus.Scanned,
            image: { ingestion: ImageIngestionStatus.Scanned },
          }).catch((error) => {
            if (!isNotFound(error)) throw error;
            data.status = CrucibleStatus.Pending;
            return write();
          })
        : entryCaps.maxTotalEntries !== undefined || entryCaps.entryLimit !== undefined
        ? await dbWrite.$transaction(async (tx) => {
            await assertEntryCapsHoldLiveEntries(tx, id, entryCaps);
            return write({}, tx);
          })
        : await write();
  } catch (error) {
    await settlement?.rollback();
    if (isNotFound(error))
      throw throwBadRequestError(
        'This crucible changed while you were editing it. Reload the page and try again.'
      );
    throw error;
  }

  if (changedSettings.length) {
    logToAxiom({
      type: 'info',
      name: 'crucible-moderator-settings-edit',
      crucibleId: id,
      moderatorId: userId,
      isOwner,
      changes: Object.fromEntries(
        changedSettings.map((key) => [key, { from: current[key], to: next[key] }])
      ),
    });
    // The edit is saved, so a failed audit row must not fail it.
    await trackModActivity(userId, {
      entityType: 'crucible',
      activity: 'updateSettings',
      entityId: id,
    }).catch((error) =>
      logToAxiom({
        type: 'error',
        name: 'crucible-moderator-settings-edit-audit-failed',
        message: error instanceof Error ? error.message : String(error),
        crucibleId: id,
      })
    );
  }

  if (textChanged) await scanCrucible(id);
  // Starting images count only inside the crucible's levels.
  if (provided.includes('nsfwLevel')) await updateCrucibleStartingImageNsfwLevels([id]);

  // The update is conditional on the status read above, so only this edit made the crossing.
  if (crucible.status === CrucibleStatus.Pending && updated.status === CrucibleStatus.Active) {
    // The edit is saved, so a failed read must not fail it.
    const started = await dbWrite.crucible
      .findUnique({ where: { id }, select: crucibleStartNotificationSelect })
      .catch((error) => {
        logToAxiom({
          type: 'error',
          name: 'crucible-notification-failed',
          message: error instanceof Error ? error.message : String(error),
          notificationType: 'crucible-starting',
          crucibleId: id,
        });
        return null;
      });
    if (started) await notifyCrucibleFollowersOfStart(started);
  }

  return updated;
};

type CostLeg = 'setup' | 'seed';

const legTransactionIds = (
  legs: CostLeg[],
  charges: { buzzTransactionId: string | null; seedTransactionId: string | null }
) => ({
  ...(legs.includes('setup') && { buzzTransactionId: charges.buzzTransactionId }),
  ...(legs.includes('seed') && { seedTransactionId: charges.seedTransactionId }),
});

/**
 * A changed leg is refunded before its replacement is charged, so the creator only needs the
 * difference. Anything that fails after a refund charges the original amount back.
 */
async function settleCrucibleCostChange({
  userId,
  crucibleId,
  buzzType,
  before,
  after,
}: {
  userId: number;
  crucibleId: number;
  buzzType: CrucibleBuzzType;
  before: {
    setupCost: number;
    seedAmount: number;
    buzzTransactionId: string | null;
    seedTransactionId: string | null;
  };
  after: { setupCost: number; seedAmount: number };
}) {
  const amountOf = (source: { setupCost: number; seedAmount: number }, leg: CostLeg) =>
    leg === 'setup' ? source.setupCost : source.seedAmount;
  const legs = (['setup', 'seed'] as const).filter(
    (leg) => amountOf(before, leg) !== amountOf(after, leg)
  );
  if (!legs.length) return null;

  const total = (source: { setupCost: number; seedAmount: number }, only: readonly CostLeg[]) =>
    only.reduce((sum, leg) => sum + amountOf(source, leg), 0);
  await assertCanAfford(userId, buzzType, total(after, legs) - total(before, legs));

  const details = { entityId: crucibleId };
  const refunded: CostLeg[] = [];
  const restore = async () => {
    if (!refunded.length) return;
    try {
      const restored = await chargeCrucibleCreator(userId, buzzType, {
        setupCost: refunded.includes('setup') ? before.setupCost : 0,
        seedAmount: refunded.includes('seed') ? before.seedAmount : 0,
        details,
      });
      // A cancel that landed mid-edit found the original charges already refunded, so charging
      // them back onto a cancelled crucible would leave the creator paying for nothing.
      const { count } = await dbWrite.crucible.updateMany({
        where: { id: crucibleId, status: { not: CrucibleStatus.Cancelled } },
        data: legTransactionIds(refunded, restored),
      });
      if (!count)
        await refundCrucibleCharges(
          [restored.buzzTransactionId, restored.seedTransactionId].filter(isDefined),
          'crucible cancelled during edit',
          details
        );
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'crucible-edit-restore-failed',
        message: `Failed to restore the original charges on crucible ${crucibleId}: ${String(
          error
        )}`,
        crucibleId,
        userId,
        refunded,
      });
    }
  };

  try {
    for (const leg of legs) {
      const prefix = leg === 'setup' ? before.buzzTransactionId : before.seedTransactionId;
      if (prefix)
        await refundMultiAccountTransaction({
          externalTransactionIdPrefix: prefix,
          description: 'Crucible refund - crucible edited',
          details: { entityType: 'Crucible', ...details },
        });
      refunded.push(leg);
    }
    const charges = await chargeCrucibleCreator(userId, buzzType, {
      setupCost: legs.includes('setup') ? after.setupCost : 0,
      seedAmount: legs.includes('seed') ? after.seedAmount : 0,
      details,
    });
    return {
      data: legTransactionIds(legs, charges),
      rollback: async () => {
        await refundCrucibleCharges(
          [charges.buzzTransactionId, charges.seedTransactionId].filter(isDefined),
          'edit failed',
          details
        );
        await restore();
      },
    };
  } catch (error) {
    await restore();
    throw error;
  }
}

function assertCrucibleSettings(settings: Parameters<typeof checkCrucibleSettings>[0]) {
  const issue = checkCrucibleSettings(settings);
  if (issue) throw throwBadRequestError(issue.message);
}

/**
 * Entries that paid the fee, by crucible: the ones holding a fee transaction. Read from the rows,
 * not from `freeEntriesPerUser`, so the pool can never count an entry the bank was not paid for.
 */
export async function getPaidEntryCounts(crucibleIds: number[], db: typeof dbRead = dbRead) {
  const counts = new Map(crucibleIds.map((id) => [id, 0]));
  if (!crucibleIds.length) return counts;

  const paid = await db.crucibleEntry.groupBy({
    by: ['crucibleId'],
    where: { crucibleId: { in: crucibleIds }, buzzTransactionId: { not: null } },
    _count: { _all: true },
  });
  for (const { crucibleId, _count } of paid) counts.set(crucibleId, _count._all);
  return counts;
}

/**
 * Distinct entrants per crucible, host excluded. The same definition as the "10+ entrants"
 * creator milestone (`competeWinsSource`): every entry row counts, whatever became of its media.
 */
export async function getEntrantCounts(crucibleIds: number[], db: typeof dbRead = dbRead) {
  const counts = new Map(crucibleIds.map((id) => [id, 0]));
  if (!crucibleIds.length) return counts;

  const rows = await db.$queryRaw<{ crucibleId: number; entrants: number }[]>`
    SELECT e."crucibleId", count(DISTINCT e."userId")::int AS entrants
    FROM "CrucibleEntry" e
    JOIN "Crucible" c ON c.id = e."crucibleId"
    WHERE e."crucibleId" = ANY(${crucibleIds}::int[])
      AND e."userId" <> c."userId"
    GROUP BY e."crucibleId"
  `;
  for (const { crucibleId, entrants } of rows) counts.set(crucibleId, entrants);
  return counts;
}

export async function withEntryCounts<T extends { id: number }>(rows: T[]) {
  const ids = rows.map(({ id }) => id);
  const [paid, entrants] = await Promise.all([getPaidEntryCounts(ids), getEntrantCounts(ids)]);
  return rows.map((row) => ({
    ...row,
    paidEntryCount: paid.get(row.id) ?? 0,
    entrantCount: entrants.get(row.id) ?? 0,
  }));
}

export type CrucibleDetailEntry = Omit<
  CrucibleEntryRow,
  'score' | 'position' | 'userId' | 'user'
> & {
  score: number | null;
  position: number | null;
  /** Null on another viewer's entry while judging is blind, unless the viewer is a moderator. */
  userId: number | null;
  user: CrucibleEntryRow['user'] | null;
};

export type CrucibleDetail = CrucibleDetailRow & {
  /** `isCrucibleHiddenByScan` for this viewer, on the stored cover rather than the one served. */
  hiddenByScan: boolean;
  /** The crucible and its cover passed their checks, but the cover is restricted by its base model. Set
   * for its owner and moderators only. */
  coverRestricted: boolean;
  /** The cover passed its checks but fails the listed-cover rule for another reason, so the crucible
   * is left out of feeds. Never set with `coverRestricted`; for its owner and moderators only. */
  coverUnlisted: boolean;
  /** A cover is stored, whether or not this viewer is sent it. */
  hasCover: boolean;
  paidEntryCount: number;
  entrantCount: number;
  /** The caller's own entries; everyone else's are paged through `getCrucibleEntries`. */
  viewerEntries: CrucibleEntryRow[];
  /** Entries whose image was deleted or withdrawn don't count, as in `submitEntry`'s limit. */
  viewerEntryCount: number;
  /** Every entry the caller ever made here, for the free-entry math: a reopened slot is paid. */
  viewerEntriesSoFar: number;
  /** Empty until completed. No user ids: a winner's entry may be hidden from this viewer. */
  prizeWinners: CrucibleDisplayPrize[];
  /** Owner removals left in this crucible; null for everyone but its owner and moderators. */
  ownerRemovalsLeft: number | null;
  /** Every starting image, usable or not, for the edit form; null for all but its owner and moderators.
   * Entrants get theirs from `getCrucibleStartingImagesForViewer`, at their browsing level. */
  managedStartingImages: CrucibleStartingImageView[] | null;
};

export type CrucibleStartingImageView = Pick<
  StartingImage,
  'id' | 'url' | 'type' | 'width' | 'height' | 'nsfwLevel'
>;
const toStartingImageView = ({
  id,
  url,
  type,
  width,
  height,
  nsfwLevel,
}: StartingImage): CrucibleStartingImageView => ({ id, url, type, width, height, nsfwLevel });

type PrizeCrucible = { id: number; prizePositions: PrizePosition[]; totalPrizePool: number };

const getPlacedEntries = (crucibleIds: number[]) =>
  dbRead.$queryRaw<{ crucibleId: number; entryId: number; userId: number; position: number }[]>`
    SELECT ce."crucibleId", ce.id AS "entryId", ce."userId", ce.position
    FROM "CrucibleEntry" ce
    WHERE ce."crucibleId" = ANY(${crucibleIds}::int[])
      AND ce.position IS NOT NULL
  `;

/** From the stored placings, so it agrees with what finalize paid. */
export const getCruciblesPrizeWinners = async (crucibles: PrizeCrucible[]) => {
  const winners = new Map<number, CruciblePrizeWinner[]>(crucibles.map(({ id }) => [id, []]));
  if (!crucibles.some(({ prizePositions }) => prizePositions.length)) return winners;

  const placed = await getPlacedEntries(crucibles.map(({ id }) => id));
  for (const { id, prizePositions, totalPrizePool } of crucibles)
    winners.set(
      id,
      getCruciblePrizeWinners({
        placed: placed.filter(({ crucibleId }) => crucibleId === id),
        prizePositions,
        totalPrizePool,
      })
    );
  return winners;
};

export const getCrucibleDetail = async ({
  id,
  userId,
  isModerator = false,
  asOwner = false,
  blockedCreatorIds,
}: GetCrucibleByIdSchema & {
  userId?: number;
  isModerator?: boolean;
  /** The viewer reads on a session or full-access key, so their own held image is served. */
  asOwner?: boolean;
  blockedCreatorIds?: number[];
}): Promise<CrucibleDetail | null> => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id },
    select: crucibleDetailSelect,
  });

  if (!crucible || isCrucibleBlockedForViewer(crucible, { isModerator, blockedCreatorIds }))
    return null;

  const [paidEntryCounts, entrantCounts, { viewerEntries, viewerEntriesSoFar }, allStartingImages] =
    await Promise.all([
      getPaidEntryCounts([id]),
      getEntrantCounts([id]),
      userId
        ? dbRead.crucibleEntry
            .findMany({
              where: { crucibleId: id, userId },
              select: crucibleEntrySelect,
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            })
            .then((entries) => ({
              viewerEntries: entries.filter(hasEntryImage),
              viewerEntriesSoFar: entries.length,
            }))
        : { viewerEntries: [], viewerEntriesSoFar: 0 },
      crucible.startingImageMode && (isModerator || (!!userId && userId === crucible.userId))
        ? getStartingImages([id]).then((byCrucible) => byCrucible.get(id) ?? [])
        : [],
    ]);
  const isManager = isModerator || (!!userId && userId === crucible.userId);
  // Judged on the stored cover: a restricted one is withheld below, but the page still shows.
  const hiddenByScan = isCrucibleHiddenByScan(crucible, { viewerId: userId, isModerator });
  // For the page's notices to its managers: the cover passed the checks crucibleScannedSql requires
  // but fails a listing rule, so the crucible is left out of feeds. Never sent to anyone else.
  const stored = crucible.image;
  const coverChecked = isManager && !!stored && isCrucibleScanClear(crucible);
  const coverRestricted = coverChecked && isRestrictedImage(stored);
  const coverUnlisted = coverChecked && !coverRestricted && !isCrucibleCoverListed(stored);
  // A moderator sees a restricted or Blocked-rated image, but a review hold as the rule has it: a
  // minor hold, never a csam one.
  const view = servableView({ asOwner, asModerator: isModerator });
  const shown = <I extends RestrictableImage>(img: I | null) =>
    img &&
    (isModerator ? isClearOfReviewHold(img, userId, view) : isImageServable(img, userId, view))
      ? img
      : null;
  const image = shown(crucible.image);
  const heroImage = shown(crucible.heroImage);

  // dbWrite: the owner refetches right after a removal, and the replica may not have it yet.
  const ownerRemovalsLeft =
    isModerator || (userId && userId === crucible.userId)
      ? getCrucibleOwnerRemovalsLeft(
          (
            await dbWrite.crucible.findUnique({
              where: { id },
              select: { ownerRemovalCount: true },
            })
          )?.ownerRemovalCount ?? 0
        )
      : null;

  const paidEntryCount = paidEntryCounts.get(id) ?? 0;
  const prizeWinners =
    crucible.status === CrucibleStatus.Completed
      ? (
          await getCruciblesPrizeWinners([
            {
              id,
              prizePositions: parsePrizePositions(crucible.prizePositions),
              totalPrizePool: getCrucibleTotalPrizePool({
                entryFee: crucible.entryFee,
                paidEntryCount,
                seededPrizePool: crucible.seededPrizePool,
              }),
            },
          ])
        )
          .get(id)
          ?.filter(isPaidPrize)
          .map(({ userId, ...prize }) => prize) ?? []
      : [];

  return {
    ...crucible,
    imageId: image?.id ?? null,
    image,
    hiddenByScan,
    coverRestricted,
    coverUnlisted,
    hasCover: !!crucible.image,
    heroImage,
    paidEntryCount,
    entrantCount: entrantCounts.get(id) ?? 0,
    viewerEntries,
    viewerEntryCount: viewerEntries.length,
    viewerEntriesSoFar,
    prizeWinners,
    ownerRemovalsLeft,
    // Past its review hold, an owner sees an image no longer usable only if it is their own upload:
    // a moderator may have picked someone else's, since blocked or flagged.
    managedStartingImages: isManager
      ? allStartingImages
          .filter(
            (image) =>
              isClearOfReviewHold(image, userId, view) &&
              (isModerator ||
                image.userId === crucible.userId ||
                isUsableStartingImage(image, crucible.nsfwLevel))
          )
          .map(toStartingImageView)
      : null,
  };
};

/**
 * The starting images an entrant may edit, inside the viewer's browsing level, and how many usable
 * ones that level hides. Gated as the crucible's own page is.
 */
export const getCrucibleStartingImagesForViewer = async ({
  crucibleId,
  browsingLevel,
  userId,
  isModerator = false,
  isGreen = false,
  blockedCreatorIds,
}: GetCrucibleStartingImagesSchema & {
  userId?: number;
  isModerator?: boolean;
  isGreen?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      userId: true,
      nsfwLevel: true,
      textNsfw: true,
      ingestion: true,
      takenDownAt: true,
      startingImageMode: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isModerator, isGreen, blockedCreatorIds };
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');
  if (!crucible.startingImageMode) return { images: [], hiddenCount: 0 };

  const usable = ((await getStartingImages([crucibleId])).get(crucibleId) ?? []).filter((image) =>
    isUsableStartingImage(image, crucible.nsfwLevel)
  );
  const viewerLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: !!userId,
    requested: browsingLevel,
  });
  const shown =
    viewerLevel > 0 ? usable.filter((image) => (image.nsfwLevel & viewerLevel) !== 0) : usable;
  return { images: shown.map(toStartingImageView), hiddenCount: usable.length - shown.length };
};

export const getCrucibleEntries = async ({
  crucibleId,
  limit,
  cursor,
  seed = 0,
  userId,
  browsingLevel,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
}: GetCrucibleEntriesSchema & {
  userId?: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      status: true,
      userId: true,
      textNsfw: true,
      nsfwLevel: true,
      ingestion: true,
      takenDownAt: true,
      prizePositions: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isModerator, isGreen, blockedCreatorIds };
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');

  const viewerLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: !!userId,
    requested: browsingLevel,
  });
  const rankingsFinal = crucibleRankingsAreFinal(crucible.status);
  const page = {
    crucibleId,
    limit: limit + 1,
    cursor,
    viewerId: userId,
    visibleImage: visibleEntryImageSql(crucible.nsfwLevel, viewerLevel),
  };
  const [rows, visibleCount] = await Promise.all([
    rankingsFinal ? getRankedEntries(page) : getShuffledEntries({ ...page, seed }),
    // Once per list: the first page carries it, a later page has no use for it.
    cursor ? undefined : countListedEntries(page),
  ]);

  // The row fetched past the page opens the next one, so both page queries compare with `>=`.
  const nextCursor = rows.length > limit ? rows.pop()?.id : undefined;
  const items: CrucibleDetailEntry[] = rows.map((entry) => {
    if (rankingsFinal || entry.userId === userId) return entry;
    const blind = { ...entry, score: null, position: null };
    const shown = canSeeCrucibleEntryDetails({
      status: crucible.status,
      isModerator,
      isOwnEntry: entry.userId === userId,
    });
    return shown ? blind : { ...blind, userId: null, user: null };
  });

  // A podium winner can place far below the first page, so it comes with that page.
  const podium =
    crucible.status === CrucibleStatus.Completed && !cursor
      ? await getPodiumEntries({
          crucibleId,
          prizePositions: parsePrizePositions(crucible.prizePositions),
          viewerId: userId,
          isGreen,
          // The viewer's own level is left to the card's blur, as challenge winners are.
          visibleImage: visibleEntryImageSql(crucible.nsfwLevel, 0),
        })
      : [];

  return { items, nextCursor, podium, visibleCount };
};

const PODIUM_PLACES = 3;

/**
 * Every podium winner, as challenge winners are shown: a paid place never drops off. A winner whose
 * image was deleted or failed moderation comes without one, and on green a mature one without its url.
 */
const getPodiumEntries = async ({
  crucibleId,
  prizePositions,
  viewerId,
  isGreen,
  visibleImage,
}: Pick<EntryPageArgs, 'crucibleId' | 'viewerId' | 'visibleImage'> & {
  prizePositions: PrizePosition[];
  isGreen: boolean;
}) => {
  const winners = (
    (await getCruciblesPrizeWinners([{ id: crucibleId, prizePositions, totalPrizePool: 0 }])).get(
      crucibleId
    ) ?? []
  ).filter(({ prizePlace }) => prizePlace <= PODIUM_PLACES);
  if (!winners.length) return [];

  const ids = winners.map(({ entryId }) => entryId);
  const [visibility, entries] = await Promise.all([
    dbRead.$queryRaw<{ id: number; imageVisible: boolean }[]>`
      SELECT ce.id, COALESCE(${entryVisibleToViewerSql(
        viewerId,
        visibleImage
      )}, false) AS "imageVisible"
      FROM "CrucibleEntry" ce
      LEFT JOIN "Image" i ON i.id = ce."imageId"
      WHERE ce.id = ANY(${ids}::int[])
    `,
    dbRead.crucibleEntry.findMany({ where: { id: { in: ids } }, select: crucibleEntrySelect }),
  ]);
  const visibleIds = new Set(visibility.filter((row) => row.imageVisible).map(({ id }) => id));
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));

  return winners.flatMap(({ entryId, prizePlace }) => {
    const entry = entryById.get(entryId);
    if (!entry) return [];
    const image =
      entry.image && visibleIds.has(entry.id)
        ? {
            ...entry.image,
            url:
              isGreen && isImageHiddenFromGreenViewer(entry.image.nsfwLevel, viewerId)
                ? null
                : entry.image.url,
          }
        : null;
    return [{ ...entry, imageId: image?.id ?? null, image, prizePlace }];
  });
};

type EntryPageArgs = {
  crucibleId: number;
  limit: number;
  cursor?: number;
  viewerId?: number;
  visibleImage: Prisma.Sql;
};

/** The entries the grid lists, as `ce`: the one place the list and its count decide what is hidden. */
const listedEntriesSql = ({
  crucibleId,
  viewerId,
  visibleImage,
}: Pick<EntryPageArgs, 'crucibleId' | 'viewerId' | 'visibleImage'>) => Prisma.sql`
  FROM "CrucibleEntry" ce
  JOIN "Image" i ON i.id = ce."imageId"
  WHERE ce."crucibleId" = ${crucibleId}
    AND ${entryVisibleToViewerSql(viewerId, visibleImage)}
`;

const countListedEntries = async (
  args: Pick<EntryPageArgs, 'crucibleId' | 'viewerId' | 'visibleImage'>
) => {
  const [{ count }] = await dbRead.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count ${listedEntriesSql(args)}
  `;
  return count;
};

const loadEntriesInOrder = async (ids: { id: number }[]) => {
  if (!ids.length) return [];
  const byId = new Map(
    (
      await dbRead.crucibleEntry.findMany({
        where: { id: { in: ids.map(({ id }) => id) } },
        select: crucibleEntrySelect,
      })
    ).map((entry) => [entry.id, entry])
  );
  return ids
    .map(({ id }) => byId.get(id))
    .filter(isDefined)
    .filter(hasEntryImage);
};

const UNPLACED_SORT_POSITION = 2147483647;
const rankKeySql = (alias: string) =>
  Prisma.sql`COALESCE(${Prisma.raw(alias)}.position, ${UNPLACED_SORT_POSITION}::int), -${Prisma.raw(
    alias
  )}.score, ${Prisma.raw(alias)}."createdAt", ${Prisma.raw(alias)}.id`;

/**
 * Placings first, then unplaced entries by score. In SQL because Prisma pages in memory, without a
 * LIMIT, once a nullable column like `position` is in a cursor query's orderBy.
 */
const getRankedEntries = async ({
  crucibleId,
  limit,
  cursor,
  viewerId,
  visibleImage,
}: EntryPageArgs) => {
  const ids = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT ce.id
    ${listedEntriesSql({ crucibleId, viewerId, visibleImage })}
      ${
        cursor
          ? Prisma.sql`AND (${rankKeySql('ce')}) >= (SELECT ${rankKeySql(
              'c'
            )} FROM "CrucibleEntry" c WHERE c.id = ${cursor})`
          : Prisma.empty
      }
    ORDER BY ${rankKeySql('ce')}
    LIMIT ${limit}
  `;
  return loadEntriesInOrder(ids);
};

/**
 * Never score order while running: a rank-ordered page leaks the live ranking even with the
 * scores redacted. The seed keeps one viewer's pages in a single order.
 */
const getShuffledEntries = async ({
  crucibleId,
  limit,
  cursor,
  seed,
  viewerId,
  visibleImage,
}: EntryPageArgs & { seed: number }) => {
  const salt = `:${seed}`;
  const ids = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT ce.id
    ${listedEntriesSql({ crucibleId, viewerId, visibleImage })}
      ${
        cursor
          ? Prisma.sql`AND (md5(ce.id::text || ${salt}), ce.id) >= (md5(${cursor}::int::text || ${salt}), ${cursor}::int)`
          : Prisma.empty
      }
    ORDER BY md5(ce.id::text || ${salt}), ce.id
    LIMIT ${limit}
  `;
  return loadEntriesInOrder(ids);
};

/**
 * Get crucibles with filters, sorting, and cursor pagination
 */
export const getCrucibles = async <TSelect extends Prisma.CrucibleSelect>({
  input: { cursor, limit: take, status, sort, contentType, browsingLevel },
  select,
  excludedUserIds = [],
  isModerator = false,
  viewerId,
  isGreen = false,
  eventTag,
  ids,
  ownRowsExempt = true,
}: {
  input: GetCruciblesInfiniteSchema;
  select: TSelect;
  excludedUserIds?: number[];
  isModerator?: boolean;
  viewerId?: number;
  isGreen?: boolean;
  /** Server-side only: event tags are moderator data, so no public input may filter on them. */
  eventTag?: string;
  /** Server-only: only these crucibles, e.g. the semantic search's candidates. */
  ids?: number[];
  /** False holds the viewer's own crucibles to the same gates, as a narrowed search must. */
  ownRowsExempt?: boolean;
}) => {
  const where: Prisma.CrucibleWhereInput = {};
  if (eventTag !== undefined) where.eventTags = { has: eventTag };
  if (ids) {
    if (!ids.length) return { items: [], nextCursor: undefined };
    where.id = { in: ids };
  }

  // As the challenges feed: the crucible's allowed levels and its cover's rating must each intersect
  // the viewer's level, so an under-declared crucible can't leak its cover. Creators always see
  // their own.
  const and: Prisma.CrucibleWhereInput[] = [];
  const effectiveLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: viewerId != null,
    requested: browsingLevel,
  });
  const visible: Prisma.CrucibleWhereInput[] = [
    {
      ingestion: CrucibleIngestionStatus.Scanned,
      image: { AND: [crucibleCoverListedWhere, imageNotRestrictedWhere()] },
    },
  ];
  if (effectiveLevel > 0) {
    const levels = levelsIntersecting(effectiveLevel);
    visible.push({
      nsfwLevel: { in: levels },
      image: { nsfwLevel: { in: levels } },
      // Rated by its starting images like a model by its showcase: one in the viewer's level is enough.
      startingImageNsfwLevel: { in: [0, ...levels] },
    });
    if (!Flags.intersects(effectiveLevel, nsfwBrowsingLevelsFlag))
      visible.push({ textNsfw: false });
  }
  const own = viewerId && ownRowsExempt ? viewerId : undefined;
  and.push(own ? { OR: [{ userId: own }, { AND: visible }] } : { AND: visible });

  if (isGreen) {
    const onSite: Prisma.CrucibleWhereInput = {
      nsfwLevel: { in: CRUCIBLE_SFW_LEVELS },
      textNsfw: false,
    };
    and.push(own ? { OR: [{ userId: own }, onSite] } : onSite);
  }
  where.AND = and;

  // "Ending soon" only means something for crucibles still running; without this, an unfiltered
  // feed would lead with the ones that ended longest ago.
  const picked = status?.length
    ? status
    : sort === CrucibleSort.EndingSoon
    ? [CrucibleStatus.Active]
    : [CrucibleStatus.Active, CrucibleStatus.Pending];
  const statuses = isModerator ? picked : picked.filter((s) => s !== CrucibleStatus.Cancelled);
  if (!statuses.length) return { items: [], nextCursor: undefined };
  // A taken-down crucible that had already completed keeps its Completed status.
  if (!isModerator) where.takenDownAt = null;
  if (contentType) where.contentType = contentType;

  if (excludedUserIds.length > 0) {
    where.userId = { notIn: excludedUserIds };
  }

  // Apply sorting
  const orderBy: Prisma.CrucibleFindManyArgs['orderBy'] = [];

  if (sort === CrucibleSort.PrizePool) {
    orderBy.push({ prizePool: 'desc' });
    orderBy.push({ createdAt: 'desc' });
  } else if (sort === CrucibleSort.EndingSoon) {
    // Sort by end date ascending (soonest first)
    orderBy.push({ endAt: 'asc' });
  } else if (sort === CrucibleSort.MostEntries) {
    // Sort by entry count descending
    orderBy.push({ entries: { _count: 'desc' } });
    orderBy.push({ createdAt: 'desc' }); // Secondary sort
  } else {
    // Default: Newest
    orderBy.push({ createdAt: 'desc' });
  }

  // Every column above is non-unique, and a cursor names one row — so without a unique
  // tiebreaker last, the rows sharing an `endAt` have no defined order between them and paging
  // across that boundary can skip or repeat them.
  orderBy.push({ id: 'desc' });

  // A running crucible leads an upcoming one whatever the sort, so a bigger upcoming prize can't
  // bury the ones open now. No single direction of the status enum orders Active ahead of both
  // Pending and Completed, so each segment is its own query under the chosen sort.
  const segments =
    statuses.includes(CrucibleStatus.Active) && statuses.includes(CrucibleStatus.Pending)
      ? [[CrucibleStatus.Active], statuses.filter((s) => s !== CrucibleStatus.Active)]
      : [statuses];
  let segmentIndex = 0;
  if (cursor && segments.length > 1) {
    const at = await dbRead.crucible.findUnique({
      where: { id: cursor },
      select: { status: true },
    });
    segmentIndex = Math.max(
      0,
      segments.findIndex((segment) => at && segment.includes(at.status))
    );
  }

  // One row beyond the page is how "is there more?" gets answered. Asking for exactly `take`
  // leaves the caller guessing, and the guess it made — a non-empty page always has more — meant
  // the feed never ended.
  const rows: Awaited<ReturnType<typeof dbRead.crucible.findMany<{ select: TSelect }>>> = [];
  for (let i = segmentIndex; i < segments.length && rows.length <= take; i++) {
    const page = await dbRead.crucible.findMany({
      take: take + 1 - rows.length,
      cursor: cursor && i === segmentIndex ? { id: cursor } : undefined,
      where: { ...where, status: { in: segments[i] } },
      orderBy,
      select,
    });
    rows.push(...page);
  }

  // Prisma's cursor is INCLUSIVE, so the extra row's id is exactly the right cursor: the next
  // page starts AT it, and it has not been served yet. Handing back the last SERVED row's id
  // instead is what re-served it.
  const nextCursor =
    rows.length > take ? (rows.pop() as { id: number } & (typeof rows)[number]).id : undefined;

  return { items: rows, nextCursor };
};

export const getCrucibleEventTags = async (id: number) => {
  const crucible = await dbRead.crucible.findUnique({ where: { id }, select: { eventTags: true } });
  if (!crucible) throw throwNotFoundError('Crucible not found');
  return crucible.eventTags;
};

export const setCrucibleEventTags = async ({ id, eventTags }: SetCrucibleEventTagsSchema) => {
  const exists = await dbWrite.crucible.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw throwNotFoundError('Crucible not found');
  const updated = await dbWrite.crucible.update({
    where: { id },
    data: { eventTags },
    select: { eventTags: true },
  });
  // The tags are saved by now, so a failed bust must not report the save as failed; the block's
  // own TTL clears it.
  try {
    await bustCrucibleFeedBlocks();
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'crucible-event-tags-bust-failed',
      message: e instanceof Error ? e.message : String(e),
      crucibleId: id,
    });
  }
  return updated.eventTags;
};

/**
 * A crucibles Feed block caches its slice for 10 minutes, empty ones included, so without this a
 * newly tagged crucible would not reach the homepage until that expired. Clones share their source's
 * entry, so the system blocks are all there is to clear.
 */
const bustCrucibleFeedBlocks = async () => {
  const blocks = await dbRead.homeBlock.findMany({
    where: { userId: -1, type: HomeBlockType.Feed },
    select: { id: true, metadata: true },
  });
  await Promise.all(
    blocks
      .filter((block) => (block.metadata as HomeBlockMetaSchema)?.feed?.entity === 'crucibles')
      .map((block) => homeBlockCacheBust(HomeBlockType.Feed, block.id))
  );
};

/**
 * Media added from inside the submit modal goes into its own unpublished post, marked so the picker
 * still lists it in a later session. Entering the image schedules the post for the crucible's end.
 */
export const createCrucibleEntryPost = async ({
  crucibleId,
  userId,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
}: CreateEntryPostSchema & {
  userId: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      name: true,
      status: true,
      startAt: true,
      endAt: true,
      entryCutoffPercent: true,
      userId: true,
      nsfwLevel: true,
      ingestion: true,
      takenDownAt: true,
      textNsfw: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isGreen, isModerator, blockedCreatorIds };
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');
  if (crucible.status !== CrucibleStatus.Active || (crucible.endAt && new Date() > crucible.endAt))
    throw throwBadRequestError('This crucible is not accepting entries');
  if (areCrucibleEntriesClosed(crucible))
    throw throwBadRequestError(CRUCIBLE_ENTRIES_CLOSED_MESSAGE);
  if (crucible.userId === userId) throw throwBadRequestError(CANNOT_ENTER_OWN_CRUCIBLE);

  const post = await createPost({
    userId,
    title: getCruciblePublishableName(crucible) ?? undefined,
    metadata: { [CRUCIBLE_ENTRY_DRAFT_METADATA_KEY]: true },
  });
  return { id: post.id };
};

const CANNOT_ENTER_OWN_CRUCIBLE = "You can't enter a crucible you created";
const UPLOAD_PROCESSING_FAILED_MESSAGE =
  'Processing this upload failed. Upload it again, or try again later.';
const CLIP_LENGTH_UNKNOWN_MESSAGE =
  "We couldn't read this video's length, so it can't be entered in a crucible with a length limit. Try again later, or enter a different video.";

export type CrucibleEntryIneligibleReason =
  | 'created-before-start'
  | 'no-resources'
  | 'missing-required-resource'
  | 'wrong-base-model'
  | 'required-model-level'
  | 'restricted-model'
  | 'contest-banned'
  | 'shares-draft-post'
  | 'not-found';

const entryIneligibleMessages: Record<CrucibleEntryIneligibleReason, string> = {
  'created-before-start': 'Only media created after this crucible started can be entered.',
  'no-resources':
    'This image has no detected resources. Images submitted to this crucible must use specific resources.',
  'missing-required-resource':
    'This image does not use any of the required resources for this crucible. Please check the crucible requirements and submit an image that uses an allowed resource.',
  'wrong-base-model':
    "This image wasn't made with a checkpoint of one of this crucible's allowed base models.",
  'required-model-level':
    'A model this crucible requires can only be used for PG and PG-13 content, so this entry can only be PG or PG-13.',
  'restricted-model': `This image can't be entered: ${RESTRICTED_IMAGE_REASON}.`,
  'contest-banned': PARTICIPATION_BANNED_MESSAGE,
  'shares-draft-post':
    "This image's draft post holds other media, and entering it would publish them too. Upload this one again on its own to enter it.",
  'not-found': 'Image not found',
};

const modelReasons = new Set<CrucibleEntryIneligibleReason>([
  'no-resources',
  'missing-required-resource',
  'wrong-base-model',
]);
const ADD_MODEL_ON_POST_HINT =
  ' If you used a required model, add it to your post with "+ Resource", then enter again.';

/** Media made off-site loses its metadata, so the entrant declares the model on their post. */
const getEntryIneligibleMessage = (
  reason: CrucibleEntryIneligibleReason,
  image: { type: MediaType; meta: unknown }
) =>
  entryIneligibleMessages[reason] +
  (modelReasons.has(reason) && canAddManualResources(image) ? ADD_MODEL_ON_POST_HINT : '');

type EntryEligibilityCrucible = {
  startAt: Date | null;
  createdAt: Date;
  allowedResources: Prisma.JsonValue;
  allowedBaseModels: string[];
};

const getAllowedResources = (crucible: EntryEligibilityCrucible) =>
  Array.isArray(crucible.allowedResources) ? (crucible.allowedResources as number[]) : [];

/** Counted from the image side: a relation `_count` over several posts aggregates the whole Image table. */
const getSharedEntryDraftImageIds = async (imageIds: number[]) => {
  if (!imageIds.length) return new Set<number>();
  const drafts = await dbRead.image.findMany({
    where: { id: { in: imageIds }, ...entryDraftImageWhere() },
    select: { id: true, postId: true },
  });
  const postIds = [...new Set(drafts.flatMap((draft) => (draft.postId ? [draft.postId] : [])))];
  if (!postIds.length) return new Set<number>();
  const counts = await dbRead.image.groupBy({
    by: ['postId'],
    where: { postId: { in: postIds } },
    _count: { _all: true },
  });
  const shared = new Set(counts.filter((c) => c._count._all > 1).map((c) => c.postId));
  return new Set(drafts.filter((draft) => shared.has(draft.postId)).map((draft) => draft.id));
};

/**
 * Shared by `submitEntry` and `checkCrucibleEntryEligibility` so the submit modal cannot disagree
 * with submission — add server-checked entry rules here, not inline.
 */
const getEntryIneligibleReasons = async (
  crucible: EntryEligibilityCrucible,
  images: Pick<Selectable<DB['Image']>, 'id' | 'createdAt' | 'nsfwLevel' | 'modelRestricted'>[],
  userId: number
) => {
  const contestBanned = images.length > 0 && (await isParticipationBanned(userId));
  const startedAt = crucible.startAt ?? crucible.createdAt;
  const allowedResources = getAllowedResources(crucible);
  const { allowedBaseModels } = crucible;
  const restricted = hasEntryRestriction({ allowedResources, allowedBaseModels });
  const resourcesByImage =
    restricted && images.length > 0
      ? await imageResourcesCache.fetch(images.map((image) => image.id))
      : {};
  // Create and edit check this too, but a required model can be flagged after the crucible opens.
  const isMature = (image: { nsfwLevel: number }) =>
    Flags.intersects(image.nsfwLevel, matureBrowsingLevelsFlag);
  const requiredModelHeldToSfw =
    images.some(isMature) &&
    (await requiredModelRefusesLevel(allowedResources, matureBrowsingLevelsFlag));
  // The picker offers every entry-draft image, but `submitEntry` schedules a whole post.
  const sharedDraftImageIds = await getSharedEntryDraftImageIds(images.map((image) => image.id));

  return new Map(
    images.map((image) => {
      const reasons: CrucibleEntryIneligibleReason[] = [];
      if (contestBanned) reasons.push('contest-banned');
      if (image.createdAt < startedAt) reasons.push('created-before-start');

      if (restricted) {
        const resources = resourcesByImage[image.id]?.resources ?? [];
        if (resources.length === 0) reasons.push('no-resources');
        else {
          if (
            allowedResources.length > 0 &&
            !resources.some(({ modelVersionId }) => allowedResources.includes(modelVersionId))
          )
            reasons.push('missing-required-resource');
          // The checkpoint is the weight class; a LoRA's base model says nothing about what ran it.
          if (
            allowedBaseModels.length > 0 &&
            !resources.some(
              ({ modelType, baseModel }) =>
                modelType === ModelType.Checkpoint && allowedBaseModels.includes(baseModel)
            )
          )
            reasons.push('wrong-base-model');
        }
      }
      if (requiredModelHeldToSfw && isMature(image)) reasons.push('required-model-level');
      if (isRestrictedImage(image)) reasons.push('restricted-model');
      if (sharedDraftImageIds.has(image.id)) reasons.push('shares-draft-post');

      return [image.id, reasons];
    })
  );
};

export const checkCrucibleEntryEligibility = async ({
  crucibleId,
  imageIds,
  userId,
  isModerator = false,
  blockedCreatorIds,
}: CheckCrucibleEntryEligibilitySchema & {
  userId: number;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      userId: true,
      startAt: true,
      createdAt: true,
      allowedResources: true,
      allowedBaseModels: true,
      takenDownAt: true,
    },
  });
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, { isModerator }) ||
    isCrucibleBlockedForViewer(crucible, { isModerator, blockedCreatorIds })
  )
    throw throwNotFoundError('Crucible not found');

  const images = await dbRead.image.findMany({
    where: { id: { in: imageIds }, userId },
    select: { id: true, createdAt: true, nsfwLevel: true, modelRestricted: true },
  });
  const reasonsByImage = await getEntryIneligibleReasons(crucible, images, userId);

  return imageIds.map((imageId) => {
    const reasons = reasonsByImage.get(imageId) ?? ['not-found' as const];
    return { imageId, eligible: reasons.length === 0, reasons };
  });
};

/**
 * Generate a unique transaction prefix for crucible entry fees
 * This prefix is used to identify and refund transactions if needed
 */
export const getCrucibleEntryTransactionPrefix = (crucibleId: number, userId: number): string => {
  return `crucible-entry-${crucibleId}-${userId}-${Date.now()}`;
};

/**
 * The entry fee's external id prefix for one keyed entry. With the client's key (a uuid, minted
 * once per entry and resent on its retries) it is the same on every retry, so the ledger holds one
 * charge for it. The user comes first, then the crucible and the image, so a key can only ever name
 * this user's fee for this image in this crucible. `crucible-entry-k-` keeps it apart from the
 * keyless form (`crucible-entry-<crucibleId>-…`), which a prefix lookup or refund could otherwise
 * match.
 */
export const getKeyedCrucibleEntryTransactionPrefix = (
  crucibleId: number,
  userId: number,
  imageId: number,
  idempotencyKey: string
): string => `crucible-entry-k-${userId}-${crucibleId}-${imageId}-${idempotencyKey}`;

/** What a submit answers with, whether it saved the entry or found it saved under its key. */
const submittedEntrySelect = {
  id: true,
  crucibleId: true,
  userId: true,
  imageId: true,
  score: true,
  position: true,
  buzzTransactionId: true,
  createdAt: true,
  user: {
    select: {
      username: true,
    },
  },
} satisfies Prisma.CrucibleEntrySelect;

/**
 * Get Redis lock key for entry submission
 * Pattern: lock:crucible-entry:{crucibleId}:{userId}
 */
function getEntryLockKey(crucibleId: number, userId: number): RedisKeyTemplateSys {
  return `lock:crucible-entry:${crucibleId}:${userId}` as RedisKeyTemplateSys;
}

// Long enough to cover a submit's charge and insert; the token stops an expired holder's release
// from deleting the lock a later submit took. A keyed submit can run its Buzz lookups, a charge and
// one resend, the record transaction (45s bound) and up to three refund attempts after a refused
// insert (each a short lock transaction), on the order of 100s at worst, so the lock lasts longer
// than that. It is released at the end of every submit; the TTL matters only for a holder that
// died, which blocks that user's next submit until it lapses.
const ENTRY_LOCK_TTL_MS = 180_000;

/**
 * One submit per user per crucible at a time, so two can't both read the same entry count. Throws
 * when Redis is unavailable rather than letting overlapping submits through.
 * @returns the lock token, or null if another submit holds it
 */
async function acquireEntryLock(crucibleId: number, userId: number): Promise<string | null> {
  const token: string = randomUUID();
  const result = await sysRedis.set(getEntryLockKey(crucibleId, userId), token, {
    PX: ENTRY_LOCK_TTL_MS,
    NX: true,
  });
  return result === 'OK' ? token : null;
}

async function releaseEntryLock(crucibleId: number, userId: number, token: string) {
  try {
    await delIfValue(sysRedis, getEntryLockKey(crucibleId, userId), token);
  } catch (error) {
    log(
      `Failed to release entry lock for crucible ${crucibleId}, user ${userId}: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`
    );
  }
}

/** Refuses an entry the entrant cannot pay for, naming how short they are. */
async function assertCanPayCrucibleEntryFee(
  userId: number,
  entryBuzzType: ReturnType<typeof getCrucibleEntryBuzzType>,
  entryFee: number
) {
  const userAccount = await getUserBuzzAccount({
    accountId: userId,
    accountTypes: [entryBuzzType],
  });
  const totalBalance = userAccount.reduce((sum, acc) => sum + acc.balance, 0);

  if (totalBalance < entryFee) {
    const shortage = entryFee - totalBalance;
    return throwInsufficientFundsError(
      `You need ${entryFee.toLocaleString()} ${entryBuzzType} Buzz to enter this crucible. You currently have ${totalBalance.toLocaleString()} (${shortage.toLocaleString()} short).`
    );
  }
}

/**
 * Submit an entry to a crucible
 */
export const submitEntry = async ({
  crucibleId,
  imageId,
  userId,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
  idempotencyKey,
}: SubmitEntrySchema & {
  userId: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const lockToken = await acquireEntryLock(crucibleId, userId);
  if (!lockToken) {
    const message = 'Entry submission in progress. Please wait a moment and try again.';
    // With a key, a 429: the submit holding the lock may be this same entry with its outcome still
    // unknown, so the client must keep its key (a 400 tells it nothing was charged).
    if (idempotencyKey !== undefined) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message });
    return throwBadRequestError(message);
  }

  try {
    // Fetch the crucible with required validation data
    const crucible = await dbRead.crucible.findUnique({
      where: { id: crucibleId },
      select: {
        id: true,
        name: true,
        userId: true, // Crucible creator for notification
        status: true,
        nsfwLevel: true,
        contentType: true,
        entryFee: true,
        entryLimit: true,
        freeEntriesPerUser: true,
        maxTotalEntries: true,
        entryCutoffPercent: true,
        maxClipSeconds: true,
        allowedResources: true,
        allowedBaseModels: true,
        startAt: true,
        createdAt: true,
        endAt: true,
        ingestion: true,
        takenDownAt: true,
        textNsfw: true,
        image: { select: crucibleCoverScanSelect },
        _count: {
          select: { entries: true },
        },
      },
    });

    const viewer = { viewerId: userId, isGreen, isModerator, blockedCreatorIds };
    if (
      !crucible ||
      isCrucibleTakenDownForViewer(crucible, viewer) ||
      isCrucibleHiddenByScan(crucible, viewer) ||
      isCrucibleOffSite(crucible, viewer) ||
      isCrucibleBlockedForViewer(crucible, viewer)
    ) {
      return throwNotFoundError('Crucible not found');
    }

    if (crucible.userId === userId) {
      return throwBadRequestError(CANNOT_ENTER_OWN_CRUCIBLE);
    }

    // Green Buzz never pays into a crucible the green site doesn't list, moderator or not.
    if (isGreen && !isCrucibleSfw(crucible)) {
      return throwBadRequestError('Enter this crucible on civitai.red.');
    }

    // Validate crucible is active
    if (crucible.status !== CrucibleStatus.Active) {
      return throwBadRequestError('This crucible is not accepting entries');
    }

    // Validate crucible hasn't ended
    if (crucible.endAt && new Date() > crucible.endAt) {
      return throwBadRequestError('This crucible has ended');
    }

    if (areCrucibleEntriesClosed(crucible)) {
      return throwBadRequestError(CRUCIBLE_ENTRIES_CLOSED_MESSAGE);
    }

    // An entry whose image was deleted or withdrawn keeps its fee in the pool but frees its slot.
    if (
      crucible.maxTotalEntries &&
      crucible._count.entries >= crucible.maxTotalEntries &&
      (await dbWrite.crucibleEntry.count({ where: { crucibleId, imageId: { not: null } } })) >=
        crucible.maxTotalEntries
    ) {
      return throwBadRequestError('This crucible has reached its maximum number of entries');
    }

    // The primary, under the lock: a replica that has not seen this user's last entry would
    // hand out a free slot they already used.
    // A freed slot is paid again: the free-entry math counts every entry ever made.
    const [userEntryCount, liveUserEntryCount] = await Promise.all([
      dbWrite.crucibleEntry.count({ where: { crucibleId, userId } }),
      dbWrite.crucibleEntry.count({ where: { crucibleId, userId, imageId: { not: null } } }),
    ]);

    if (liveUserEntryCount >= crucible.entryLimit) {
      return throwBadRequestError(entryLimitReachedMessage(crucible.entryLimit));
    }

    // Fetch the image to validate requirements
    const image = await dbRead.image.findUnique({
      where: { id: imageId },
      select: {
        id: true,
        userId: true,
        type: true,
        nsfwLevel: true,
        modelRestricted: true,
        meta: true,
        url: true,
        metadata: true,
        createdAt: true,
        ingestion: true,
      },
    });

    if (!image) {
      return throwNotFoundError('Image not found');
    }

    // Validate user owns the image
    if (image.userId !== userId) {
      return throwBadRequestError('You can only submit your own images');
    }

    const isPublished = await dbRead.image.count({
      where: { id: imageId, ...publishedImageWhere() },
    });
    const draft = isPublished
      ? null
      : await dbRead.image.findFirst({
          where: { id: imageId, ...draftImageWhere({ userId }) },
          select: {
            postId: true,
            post: { select: { metadata: true, _count: { select: { images: true } } } },
          },
        });
    // Only the modal's own drafts: entering schedules the post without the checks a post,
    // collection or model-showcase publish goes through. Entering must schedule nothing else, and a
    // post its model unpublished keeps its original date.
    const draftMetadata = draft?.post?.metadata as Record<string, unknown> | null | undefined;
    const draftPostId =
      draft?.post?._count.images === 1 &&
      draftMetadata?.[CRUCIBLE_ENTRY_DRAFT_METADATA_KEY] === true &&
      !draftMetadata.prevPublishedAt &&
      !draftMetadata.takedown
        ? draft.postId
        : null;
    if (!isPublished && !draftPostId) {
      return throwBadRequestError(
        draftMetadata?.[CRUCIBLE_ENTRY_DRAFT_METADATA_KEY] === true &&
          (draft?.post?._count.images ?? 0) > 1
          ? entryIneligibleMessages['shares-draft-post']
          : 'Only published images can be entered'
      );
    }

    if (image.ingestion === ImageIngestionStatus.Error) {
      return throwBadRequestError(UPLOAD_PROCESSING_FAILED_MESSAGE);
    }
    // Judging and the grid only show scanned entries, so an unscanned one would be paid for unseen.
    if (image.ingestion !== ImageIngestionStatus.Scanned) {
      return throwBadRequestError('This image is still being checked. Try again once it finishes.');
    }

    if (image.type !== crucible.contentType) {
      return throwBadRequestError(
        `This crucible only accepts ${crucible.contentType} entries; this one is ${image.type}.`
      );
    }

    let clipSeconds = (image.metadata as VideoMetadata | null)?.duration ?? null;
    // Some files (fragmented MP4s among them) scan without a duration.
    if (clipSeconds == null && crucible.maxClipSeconds != null && image.type === MediaType.video) {
      clipSeconds = (await probeVideoDimensions(image.url))?.duration ?? null;
      if (clipSeconds == null) return throwBadRequestError(CLIP_LENGTH_UNKNOWN_MESSAGE);
    }
    if (!clipLengthAllowed(clipSeconds, crucible.maxClipSeconds)) {
      return throwBadRequestError(
        `Entries in this crucible can be at most ${formatDuration(
          crucible.maxClipSeconds as number
        )}; this one is ${formatDuration(
          clipDisplaySeconds(clipSeconds as number, crucible.maxClipSeconds)
        )}.`
      );
    }

    // Validate image NSFW level is compatible with crucible
    // The image's NSFW level must intersect with the crucible's allowed NSFW levels
    if (!Flags.intersects(image.nsfwLevel, crucible.nsfwLevel)) {
      return throwBadRequestError(
        'This image does not meet the content level requirements for this crucible'
      );
    }

    // Check if image is already submitted to this crucible
    const existingEntry = await dbRead.crucibleEntry.findFirst({
      where: {
        crucibleId,
        imageId,
      },
    });

    if (existingEntry) {
      return throwBadRequestError('This image has already been submitted to this crucible');
    }

    const [ineligibleReason] =
      (await getEntryIneligibleReasons(crucible, [image], userId)).get(image.id) ?? [];
    if (ineligibleReason) {
      return throwBadRequestError(getEntryIneligibleMessage(ineligibleReason, image));
    }

    let buzzTransactionId: string | null = null;
    // With a client key: the keyed fee's prefix, recorded under the key's lock below.
    let keyedFee: { prefix: string; context: { userId: number; amount: number } } | null = null;
    const isFreeEntry = isFreeCrucibleEntry({
      entriesSoFar: userEntryCount,
      freeEntriesPerUser: crucible.freeEntriesPerUser,
    });

    if (crucible.entryFee > 0 && !isFreeEntry) {
      // Refunds reverse this transaction, so an entry is always returned in the currency it paid.
      const entryBuzzType = getCrucibleEntryBuzzType(isGreen);
      const assertCanPayFee = () =>
        assertCanPayCrucibleEntryFee(userId, entryBuzzType, crucible.entryFee);
      const chargeFee = (prefix: string) =>
        createMultiAccountBuzzTransaction({
          fromAccountId: userId,
          fromAccountTypes: [entryBuzzType],
          toAccountId: 0, // Central bank
          amount: crucible.entryFee,
          type: TransactionType.Fee,
          externalTransactionIdPrefix: prefix,
          description: getCrucibleTransactionDescription('Crucible entry fee', crucible),
          details: {
            entityId: crucibleId,
            entityType: 'Crucible',
          },
        });

      if (idempotencyKey !== undefined) {
        // Charged once per entry across the user's retries (the balance is checked only when
        // nothing is held yet), outside any transaction; see chargeByPrefix. Recorded once under
        // the key's lock below (recordKeyedCharge).
        const prefix = getKeyedCrucibleEntryTransactionPrefix(
          crucibleId,
          userId,
          imageId,
          idempotencyKey
        );
        const context = { userId, amount: crucible.entryFee };
        await chargeByPrefix(prefix, context, {
          reusable: true,
          expected: {
            amount: crucible.entryFee,
            fromAccountId: userId,
            fromAccountTypes: [entryBuzzType],
            toAccountId: 0,
            type: TransactionType.Fee,
          },
          beforeCharging: assertCanPayFee,
          charge: () => chargeFee(prefix),
          declined: () =>
            new TRPCError({ code: 'BAD_REQUEST', message: 'Unable to charge the entry fee' }),
        });
        keyedFee = { prefix, context };
      } else {
        await assertCanPayFee();

        const transactionPrefix = getCrucibleEntryTransactionPrefix(crucibleId, userId);

        await chargeFee(transactionPrefix);

        buzzTransactionId = transactionPrefix;
      }
    }

    const fee = keyedFee;
    const feeTransactionId = fee?.prefix ?? buzzTransactionId;
    type SavedEntry = Prisma.CrucibleEntryGetPayload<{ select: typeof submittedEntrySelect }>;
    // Runs `write` in a transaction: with a keyed fee, under the key's lock, where an entry an
    // earlier request saved on this fee answers instead (`recordedHere: false`), a refunded fee is
    // refused, and a failed write refunds the fee once (recordKeyedCharge).
    const save = (
      write: (tx: Prisma.TransactionClient) => Promise<SavedEntry>
    ): Promise<{ entry: SavedEntry; recordedHere: boolean }> => {
      if (!fee)
        return dbWrite.$transaction(async (tx) => ({ entry: await write(tx), recordedHere: true }));
      return recordKeyedCharge<{ entry: SavedEntry; recordedHere: boolean }>(
        fee.prefix,
        fee.context,
        {
          findRecorded: async (tx) => {
            const recorded = await tx.crucibleEntry.findFirst({
              where: { crucibleId, userId, buzzTransactionId: fee.prefix },
              select: submittedEntrySelect,
            });
            return recorded ? { entry: recorded, recordedHere: false } : null;
          },
          isRefunded: () => prefixWasRefunded(fee.prefix, fee.context, CHARGE_LOCKED_READ),
          record: async (tx) => ({ entry: await write(tx), recordedHere: true }),
          refund: () =>
            refundMultiAccountTransaction(
              {
                externalTransactionIdPrefix: fee.prefix,
                description: getCrucibleTransactionDescription(
                  'Crucible entry fee refund - entry not saved',
                  crucible
                ),
                details: {
                  entityId: crucibleId,
                  entityType: 'Crucible',
                  reason: 'entry-not-saved',
                },
              },
              CHARGE_LOCKED_REFUND
            ),
          // A refusal at the entry cutoff is routine, and a retry is then refused before it reaches
          // the charge, so the refund is retried here (each attempt its own short transaction).
          refundAttempts: ROUTINE_REFUSAL_REFUND_ATTEMPTS,
        }
      );
    };

    // Create the entry with default ELO score (1500)
    // Wrap in try/catch to refund entry fee if database write fails (a keyed fee is refunded by
    // `save` itself, so `buzzTransactionId` stays null for it)
    try {
      const { entry, recordedHere } = await save(async (tx) => {
        // Holding the crucible row makes a cancel's or finalize's claim wait for this insert, so
        // they read the entry; once they've claimed, the status check here refuses it instead.
        // The last clause is the SQL twin of getCrucibleEntriesCloseAt: change one, change both.
        const open = await tx.$executeRaw`
          UPDATE "Crucible"
          SET "prizePool" = "prizePool" + ${feeTransactionId ? crucible.entryFee : 0}
          WHERE id = ${crucibleId}
            AND status = ${CrucibleStatus.Active}::"CrucibleStatus"
            AND ("endAt" IS NULL OR "endAt" > statement_timestamp())
            AND (
              "startAt" IS NULL OR "endAt" IS NULL
              OR statement_timestamp() < "endAt" - ("endAt" - "startAt") * ("entryCutoffPercent" / 100.0)
            )
        `;
        if (!open)
          throw throwBadRequestError(
            areCrucibleEntriesClosed(crucible)
              ? CRUCIBLE_ENTRIES_CLOSED_MESSAGE
              : 'This crucible is not accepting entries'
          );
        // Under the row lock the UPDATE took, so this reads the caps a moderator may have lowered
        // since the checks above, and every entry saved before this one.
        const [full] = await tx.$queryRaw<{ total: boolean; user: boolean; entryLimit: number }[]>`
          SELECT
            CASE WHEN c."maxTotalEntries" IS NULL THEN false ELSE (
              SELECT COUNT(*) FROM "CrucibleEntry" e
              WHERE e."crucibleId" = c.id AND e."imageId" IS NOT NULL
            ) >= c."maxTotalEntries" END AS total,
            (
              SELECT COUNT(*) FROM "CrucibleEntry" e
              WHERE e."crucibleId" = c.id AND e."userId" = ${userId} AND e."imageId" IS NOT NULL
            ) >= c."entryLimit" AS "user",
            c."entryLimit" AS "entryLimit"
          FROM "Crucible" c
          WHERE c.id = ${crucibleId}
        `;
        if (full?.total)
          throw throwBadRequestError('This crucible has reached its maximum number of entries');
        if (full?.user) throw throwBadRequestError(entryLimitReachedMessage(full.entryLimit));
        if (draftPostId) {
          // Scheduled for the end so the entry stays off the entrant's profile, feeds and search while
          // judging is blind. The UPDATE above refused an ended crucible, so endAt is still ahead.
          const published = await tx.post.updateMany({
            where: { id: draftPostId, userId, publishedAt: null },
            data: { publishedAt: crucible.endAt ?? new Date() },
          });
          if (!published.count)
            throw throwBadRequestError('This image changed while it was being entered. Try again.');
        }
        return tx.crucibleEntry.create({
          data: {
            crucibleId,
            userId,
            imageId,
            score: 1500, // Default ELO score
            buzzTransactionId: feeTransactionId,
          },
          select: submittedEntrySelect,
        });
      });

      // An earlier request under this entry's key saved it and already did what follows.
      if (!recordedHere) return entry;

      if (draftPostId)
        await afterPostPublish({ postId: draftPostId, userId }).catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'crucible-entry-post-refresh-failed',
            message: error instanceof Error ? error.message : String(error),
            crucibleId,
            postId: draftPostId,
          })
        );

      if (crucible.userId !== userId) {
        sendCrucibleNotification({
          userId: crucible.userId,
          type: 'crucible-entry-submitted',
          category: NotificationCategory.Update,
          key: `crucible-entry-submitted:${crucibleId}:${entry.id}`,
          details: {
            crucibleId,
            crucibleName: getCruciblePublishableName(crucible),
          },
        });
      }

      return entry;
    } catch (error) {
      // The entry wasn't saved — refused at the deadline or a failed write — so return its fee.
      // Retried, since a refusal near the end is routine rather than a rare failure.
      if (buzzTransactionId) {
        let lastError: unknown;
        for (let attempt = 1; attempt <= ROUTINE_REFUSAL_REFUND_ATTEMPTS; attempt++) {
          try {
            await refundCrucibleTransactionOnce({
              externalTransactionIdPrefix: buzzTransactionId,
              description: getCrucibleTransactionDescription(
                'Crucible entry fee refund - entry not saved',
                crucible
              ),
              crucibleId,
              label: `entry fee ${buzzTransactionId}`,
              reason: 'entry-not-saved',
            });
            lastError = undefined;
            break;
          } catch (refundError) {
            lastError = refundError;
            if (attempt < ROUTINE_REFUSAL_REFUND_ATTEMPTS)
              await sleep(CHARGE_REFUND_RETRY_PAUSE_MS * attempt);
          }
        }
        if (lastError)
          logToAxiom({
            type: 'error',
            name: 'crucible-entry-fee-refund-failed',
            message: `Failed to refund entry fee ${buzzTransactionId} for an entry that wasn't saved: ${
              lastError instanceof Error ? lastError.message : String(lastError)
            }`,
            crucibleId,
            userId,
            buzzTransactionId,
          });
      }
      // Re-throw the original error
      throw error;
    }
  } finally {
    await releaseEntryLock(crucibleId, userId, lockToken);
  }
};

/**
 * `voted`: pairs this judge voted on. `decided`: voted, pairs their votes settle and pairs they
 * dismissed, none of which is served again. Progress counts `voted` as judged; only serving and
 * "pairs left" use `decided`.
 */
async function getJudgePairKeys(crucibleId: number, userId: number) {
  const outcomesKey = getVoteOutcomesKey(crucibleId, userId);
  const [voted = [], clusterOutcomes, dismissed = []] = await Promise.all([
    sysRedis.sMembers(getVotedPairsKey(crucibleId, userId)),
    loadVoteOutcomes(
      () => redis.sCard(outcomesKey),
      () => redis.sMembers(outcomesKey)
    ).catch((error: unknown) => {
      warnVoteOutcomes('Failed to read vote outcomes', error, crucibleId, userId);
      return undefined;
    }),
    sysRedis.sMembers(getDismissedPairsKey(crucibleId, userId)),
  ]);
  const outcomes =
    clusterOutcomes && clusterOutcomes.length < voted.length
      ? await withSysVoteOutcomes(clusterOutcomes, crucibleId, userId)
      : clusterOutcomes;
  const withDismissed = (decided: string[]) =>
    dismissed.length ? [...new Set([...decided, ...dismissed])] : decided;
  if (!outcomes) return { voted, decided: withDismissed(voted) };
  // Outcomes can be lost (best-effort write, eviction). A partial set can turn a cycle into a chain
  // and skip pairs the full set leaves open. Accepted: ranking reads every vote, not this set.
  return { voted, decided: withDismissed(decidedPairKeys(voted, outcomes)) };
}

/**
 * A judge's outcomes: `[]` when there are none, undefined when there are more than the closure
 * handles, which skips it anyway, so they are not loaded.
 */
async function loadVoteOutcomes(count: () => Promise<number>, members: () => Promise<string[]>) {
  const outcomeCount = await count();
  if (outcomeCount > MAX_CLOSURE_VOTES) return undefined;
  return outcomeCount ? (await members()) ?? [] : [];
}

/**
 * Outcomes on sysRedis expire 30 days after a judge's last vote there, which was before the set
 * moved to the cache cluster, so the fallback finds nothing once the move is 30 days deployed.
 * This date must stay at least that far past the deploy.
 * 🔴 Delete after this date: this constant, `withSysVoteOutcomes` and its call in
 * `getJudgePairKeys`, `getSysVoteOutcomesKey`, and `REDIS_SYS_KEYS.CRUCIBLE.VOTE_OUTCOMES`.
 */
export const VOTE_OUTCOMES_SYS_FALLBACK_UNTIL = new Date('2027-01-01T00:00:00Z');

/**
 * `outcomes` plus the judge's outcomes still on sysRedis from before the move, deduplicated (an
 * outcome is its `winner>loser` string, the same on both). Read only before
 * `VOTE_OUTCOMES_SYS_FALLBACK_UNTIL`, and bounded by the sys read deadline; a read that fails or
 * times out is logged and adds nothing. Undefined when sysRedis holds more than the closure cap.
 */
async function withSysVoteOutcomes(outcomes: string[], crucibleId: number, userId: number) {
  if (Date.now() >= VOTE_OUTCOMES_SYS_FALLBACK_UNTIL.getTime()) return outcomes;
  const sysKey = getSysVoteOutcomesKey(crucibleId, userId);
  const sysOutcomes = await withSysReadDeadline(
    loadVoteOutcomes(
      () => sysRedis.sCard(sysKey),
      () => sysRedis.sMembers(sysKey)
    )
  ).catch((error: unknown) => {
    warnVoteOutcomes('Failed to read vote outcomes from sysRedis', error, crucibleId, userId);
    return [];
  });
  if (!sysOutcomes) return undefined;
  return sysOutcomes.length ? [...new Set([...outcomes, ...sysOutcomes])] : outcomes;
}

function warnVoteOutcomes(message: string, error: unknown, crucibleId: number, userId: number) {
  logToAxiom({
    type: 'warning',
    name: 'crucible-vote-outcomes',
    message: `${message} for crucible ${crucibleId}, user ${userId}`,
    error: error instanceof Error ? error.message : String(error),
    crucibleId,
    userId,
  });
}

function getServedPairKey(crucibleId: number, userId: number): RedisKeyTemplateSys {
  return `${REDIS_SYS_KEYS.CRUCIBLE.SERVED_PAIR}:${crucibleId}:${userId}` as RedisKeyTemplateSys;
}

const JUDGE_KEY_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Adds the pair to the judge's voted set and, for a vote against an anchor, records the anchor in
 * the same script. The Bradley-Terry fit reads the anchor to freeze that side as Elo does, and the
 * prize guard's count of voted pairs then also accounts for every anchor. Returns 1 when added.
 */
export const RECORD_VOTED_PAIR_SCRIPT = `
local added = redis.call('SADD', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
if added == 1 and ARGV[2] ~= '' then
  redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
end
-- Every vote, so the anchors expire with the voted set; a no-op while no anchor exists.
redis.call('EXPIRE', KEYS[2], ARGV[3])
return added`;

/**
 * Counts the vote against both entries before it is processed, so concurrent votes cannot each
 * pass a read of the same count. An entry already at the cap takes no count and becomes the
 * vote's anchor, which the rating update leaves as it is.
 * @returns a release that takes the counts back and the anchor, or null when both entries are at
 * the cap
 */
async function reserveJudgeEntryVotes(
  crucibleId: number,
  userId: number,
  entryIds: [number, number]
): Promise<{ release: () => Promise<void>; anchorEntryId: number | null } | null> {
  const key = getJudgeEntryVotesKey(crucibleId, userId);
  const takeBack = (ids: number[]) =>
    Promise.all(ids.map((id) => sysRedis.hIncrBy(key, String(id), -1)));
  const [counts] = await Promise.all([
    Promise.all(entryIds.map((id) => sysRedis.hIncrBy(key, String(id), 1))),
    sysRedis.expire(key, JUDGE_KEY_TTL_SECONDS),
  ]);
  const capped = entryIds.filter((_, i) => counts[i] > CRUCIBLE_MAX_VOTES_PER_JUDGE_PER_ENTRY);
  if (capped.length) await takeBack(capped);
  if (capped.length === entryIds.length) return null;
  const counted = entryIds.filter((id) => !capped.includes(id));
  return {
    release: async () => {
      await takeBack(counted);
    },
    anchorEntryId: capped[0] ?? null,
  };
}

/**
 * The served pair, plus its anchor when it has one. A vote must name the same anchor: deciding it
 * from the counts at vote time alone would let a concurrent submit push an entry over the cap for a
 * moment and turn a normal vote into one that moves only one side.
 */
function createServedPairValue(pairKey: string, anchorEntryId: number | null): string {
  return anchorEntryId === null ? pairKey : `${pairKey}|anchor:${anchorEntryId}`;
}

/**
 * Claims the served pair (KEYS[1]) and adds it to the dismissed set (KEYS[2]), only while the judge
 * is still being served that pair (ARGV[1], with or without its anchor suffix). Returns 1 when
 * dismissed. Claiming it means the dismissed pair can no longer be voted on.
 */
export const DISMISS_SERVED_PAIR_SCRIPT = `
local served = redis.call('GET', KEYS[1])
if not served then return 0 end
if served ~= ARGV[1] and string.sub(served, 1, #ARGV[1] + 1) ~= ARGV[1] .. '|' then return 0 end
redis.call('DEL', KEYS[1])
if ARGV[3] ~= 'hide' then
  redis.call('SADD', KEYS[2], ARGV[1])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
end
return 1`;

/**
 * "Don't show again": the judge never gets this pair served again in this crucible. Only the pair
 * on their screen can be dismissed. It is not a vote, so ratings, vote counts and progress's
 * judged count are untouched. A personal hide claims the same pair and saves only the chosen entry.
 */
export async function dismissJudgingPair({
  crucibleId,
  entryIds: [entryA, entryB],
  hiddenEntryId,
  userId,
}: {
  crucibleId: number;
  entryIds: [number, number];
  hiddenEntryId?: number;
  userId: number;
}) {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: { status: true, endAt: true },
  });
  if (!crucible) throw throwNotFoundError('Crucible not found');
  const now = Date.now();
  if (
    crucible.status !== CrucibleStatus.Active ||
    (crucible.endAt && now > crucible.endAt.getTime())
  )
    throw throwBadRequestError('This crucible is not currently active for judging');

  // TTL to endAt: dismissals only matter while judging is open.
  const ttlSeconds = crucible.endAt
    ? Math.max(1, Math.ceil((crucible.endAt.getTime() - now) / 1000))
    : JUDGE_KEY_TTL_SECONDS;
  const dismissed = Number(
    await sysRedis.eval(DISMISS_SERVED_PAIR_SCRIPT, {
      keys: [getServedPairKey(crucibleId, userId), getDismissedPairsKey(crucibleId, userId)],
      arguments: [
        createPairKey(entryA, entryB),
        String(ttlSeconds),
        hiddenEntryId === undefined ? '' : 'hide',
      ],
    })
  );
  if (!dismissed)
    throw throwBadRequestError(
      'This pair is no longer available. Please wait for the next pair to load.'
    );
  if (hiddenEntryId !== undefined) {
    await dbWrite.crucibleEntryHide.createMany({
      data: [{ judgeId: userId, entryId: hiddenEntryId }],
      skipDuplicates: true,
    });
  }
  return { dismissed: true };
}

export async function restoreJudgingEntry({
  crucibleId,
  entryId,
  userId,
}: {
  crucibleId: number;
  entryId: number;
  userId: number;
}) {
  const { count } = await dbWrite.crucibleEntryHide.deleteMany({
    where: { judgeId: userId, entryId, entry: { crucibleId } },
  });
  return { restored: count > 0 };
}

/**
 * Mark pair as voted by user
 */
export async function markPairVoted(
  crucibleId: number,
  userId: number,
  entryId1: number,
  entryId2: number
): Promise<void> {
  const key = getVotedPairsKey(crucibleId, userId);
  const pairKey = createPairKey(entryId1, entryId2);
  // sysRedis.sAdd accepts either a single value or array (see CustomRedisClient interface)
  await sysRedis.sAdd(key, pairKey);
  // Set TTL to 30 days (for crucible cleanup)
  await sysRedis.expire(key, 30 * 24 * 60 * 60);
}

/**
 * Add a user to the judges set for a crucible (called when user first votes)
 */
export async function addJudge(crucibleId: number, userId: number): Promise<void> {
  const key = getJudgesKey(crucibleId);
  await sysRedis.sAdd(key, userId.toString());
  // Set TTL to 30 days (for crucible cleanup)
  await sysRedis.expire(key, 30 * 24 * 60 * 60);
}

/**
 * Get the count of unique judges for a crucible
 */
export async function getJudgesCount(crucibleId: number): Promise<number> {
  const key = getJudgesKey(crucibleId);
  return await sysRedis.sCard(key);
}

/**
 * Redis key for tracking user vote counts
 */
function getUserVotesKey(): RedisKeyTemplateSys {
  return REDIS_SYS_KEYS.CRUCIBLE.USER_VOTES as RedisKeyTemplateSys;
}

/**
 * Increment a user's total vote count across all crucibles
 */
export async function incrementUserVoteCount(userId: number): Promise<number> {
  const key = getUserVotesKey();
  return await sysRedis.hIncrBy(key, userId.toString(), 1);
}

/**
 * Get a user's total vote count across all crucibles
 */
export async function getUserVoteCount(userId: number): Promise<number> {
  const key = getUserVotesKey();
  const count = await sysRedis.hGet<string>(key, userId.toString());
  return count ? parseInt(count, 10) : 0;
}

/**
 * Get all user vote counts (for calculating rankings)
 * Returns array of [userId, voteCount] pairs sorted by vote count descending
 */
export async function getAllUserVoteCounts(): Promise<Array<[number, number]>> {
  const key = getUserVotesKey();
  const counts = await sysRedis.hGetAll<string>(key);

  const entries: Array<[number, number]> = [];
  for (const [userIdStr, countStr] of Object.entries(counts)) {
    const userId = parseInt(userIdStr, 10);
    const count = parseInt(countStr as string, 10);
    if (!isNaN(userId) && !isNaN(count)) {
      entries.push([userId, count]);
    }
  }

  // Sort by count descending
  entries.sort((a, b) => b[1] - a[1]);
  return entries;
}

/**
 * Get user judge stats for the rating page
 * Returns: total pairs rated, judge ranking percentile, influence score
 */
export async function getUserJudgeStats(userId: number): Promise<{
  totalPairsRated: number;
  judgeRankingPercentile: number;
  influenceScore: number;
}> {
  const [userVoteCount, allCounts] = await Promise.all([
    getUserVoteCount(userId),
    getAllUserVoteCounts(),
  ]);

  // Calculate ranking percentile
  let judgeRankingPercentile = 0;
  if (allCounts.length > 0 && userVoteCount > 0) {
    // Find user's rank
    const userRank = allCounts.findIndex(([id]) => id === userId);
    if (userRank !== -1) {
      // Percentile = ((total - rank) / total) * 100
      // E.g., if rank 10 out of 100, percentile = 90 (top 10%)
      judgeRankingPercentile = Math.round(((allCounts.length - userRank) / allCounts.length) * 100);
    }
  }

  // Calculate influence score
  // Base formula: Each 10 votes = 1 influence point, with diminishing returns
  // sqrt(votes) * 10 gives nice scaling: 100 votes = 100 influence, 400 votes = 200 influence
  const influenceScore = Math.round(Math.sqrt(userVoteCount) * 10);

  return {
    totalPairsRated: userVoteCount,
    judgeRankingPercentile,
    influenceScore,
  };
}

type EntryForJudging = {
  id: number;
  imageId: number;
  userId: number;
  score: number;
  image: {
    id: number;
    url: string;
    type: MediaType;
    width: number | null;
    height: number | null;
    nsfwLevel: number;
  };
  user: {
    id: number;
    username: string | null;
    deletedAt: Date | null;
    image: string | null;
  };
};

/** Seconds of playback each side needs before a vote is accepted; null when there is no rule. */
export type JudgingWatchSeconds = { left: number | null; right: number | null };

export type JudgingPair = {
  left: EntryForJudging;
  right: EntryForJudging;
  watchSeconds: JudgingWatchSeconds;
} | null;

type EntryForJudge = Omit<EntryForJudging, 'score' | 'userId' | 'user'>;

export type JudgingPairForClient = {
  left: EntryForJudge;
  right: EntryForJudge;
  watchSeconds: JudgingWatchSeconds;
} | null;

/**
 * Judging is blind: a judge sees neither an entry's live ELO (the matchmaking input) nor its creator.
 */
export const blindJudgingPair = (pair: JudgingPair): JudgingPairForClient => {
  if (!pair) return null;

  const project = ({ id, imageId, image }: EntryForJudging): EntryForJudge => ({
    id,
    imageId,
    image,
  });

  return { left: project(pair.left), right: project(pair.right), watchSeconds: pair.watchSeconds };
};

const SAMPLE_SIZE = 100;
const MAX_SAMPLE_ATTEMPTS = 3;
const OPPONENT_POOL_SIZE = 10;

/**
 * Raw SQL query result for entry sampling
 */
type RawEntrySample = {
  id: number;
  imageId: number;
  userId: number;
  score: number;
  image_id: number;
  image_url: string;
  image_type: MediaType;
  image_width: number | null;
  image_height: number | null;
  image_nsfwLevel: number;
  user_id: number;
  user_username: string | null;
  user_deletedAt: Date | null;
  user_image: string | null;
};

/**
 * Fetch a random sample of entries for judging from the database
 * Uses ORDER BY RANDOM() LIMIT for efficient sampling
 * Excludes the current user's entries and optionally specified entry IDs in the SQL query
 */
async function fetchEntrySample(
  crucibleId: number,
  userId: number,
  sampleSize: number,
  visibleImage: Prisma.Sql,
  excludeEntryIds?: number[]
): Promise<EntryForJudging[]> {
  // Use raw SQL for efficient random sampling
  // This avoids loading all entries into memory
  // If excludeEntryIds is provided and non-empty, exclude those entries
  const hasExclusions = excludeEntryIds && excludeEntryIds.length > 0;

  const rawEntries = hasExclusions
    ? await dbRead.$queryRaw<RawEntrySample[]>`
        SELECT
          ce.id,
          ce."imageId",
          ce."userId",
          ce.score,
          i.id as image_id,
          i.url as image_url,
          i.type as image_type,
          i.width as image_width,
          i.height as image_height,
          i."nsfwLevel" as "image_nsfwLevel",
          u.id as user_id,
          u.username as user_username,
          u."deletedAt" as "user_deletedAt",
          ${Prisma.raw(fallbackUserImageColumn)} as user_image
        FROM "CrucibleEntry" ce
        JOIN "Image" i ON i.id = ce."imageId"
        JOIN "User" u ON u.id = ce."userId"
        WHERE ce."crucibleId" = ${crucibleId}
          AND ce."userId" != ${userId}
          AND ${visibleImage}
          AND ce.id NOT IN (${Prisma.join(excludeEntryIds!)})
        ORDER BY RANDOM()
        LIMIT ${sampleSize}
      `
    : await dbRead.$queryRaw<RawEntrySample[]>`
        SELECT
          ce.id,
          ce."imageId",
          ce."userId",
          ce.score,
          i.id as image_id,
          i.url as image_url,
          i.type as image_type,
          i.width as image_width,
          i.height as image_height,
          i."nsfwLevel" as "image_nsfwLevel",
          u.id as user_id,
          u.username as user_username,
          u."deletedAt" as "user_deletedAt",
          ${Prisma.raw(fallbackUserImageColumn)} as user_image
        FROM "CrucibleEntry" ce
        JOIN "Image" i ON i.id = ce."imageId"
        JOIN "User" u ON u.id = ce."userId"
        WHERE ce."crucibleId" = ${crucibleId}
          AND ce."userId" != ${userId}
          AND ${visibleImage}
        ORDER BY RANDOM()
        LIMIT ${sampleSize}
      `;

  // Transform raw SQL results to EntryForJudging type
  return rawEntries.map((raw) => ({
    id: raw.id,
    imageId: raw.imageId,
    userId: raw.userId,
    score: raw.score,
    image: {
      id: raw.image_id,
      url: raw.image_url,
      type: raw.image_type,
      width: raw.image_width,
      height: raw.image_height,
      nsfwLevel: raw.image_nsfwLevel,
    },
    user: {
      id: raw.user_id,
      username: raw.user_username,
      deletedAt: raw.user_deletedAt,
      image: raw.user_image,
    },
  }));
}

/**
 * How many more pairs this judge can vote on: the least of three bounds, each of which holds.
 * - Unjudged pairs with at least one entry the judge can still vote on (two anchors never pair).
 * - Each such entry's votes left, up to its unjudged opponents: every vote spends at least one.
 * - All the votes left. A vote against an anchor spends one, but with no anchor yet the first vote
 *   spends two; after it the entries it used up become anchors, so the count can't just halve.
 */
export function countRemainingPairs({
  entryIds,
  judgeEntryVotes,
  votedPairKeys,
  maxVotesPerEntry,
}: {
  entryIds: number[];
  judgeEntryVotes: Record<string, string>;
  votedPairKeys: string[];
  maxVotesPerEntry: number;
}) {
  const votesLeft = new Map<number, number>();
  const anchors = new Set<number>();
  for (const id of entryIds) {
    const left = maxVotesPerEntry - Number(judgeEntryVotes[id] ?? 0);
    if (left > 0) votesLeft.set(id, left);
    else anchors.add(id);
  }
  const n = votesLeft.size;
  const m = anchors.size;

  let votedPairs = 0;
  const votedOf = new Map<number, number>();
  const countFor = (id: number) => votedOf.set(id, (votedOf.get(id) ?? 0) + 1);
  for (const key of votedPairKeys) {
    const [a, b] = key.split(':').map(Number);
    const aOpen = votesLeft.has(a);
    const bOpen = votesLeft.has(b);
    if (!(aOpen || bOpen) || !(aOpen || anchors.has(a)) || !(bOpen || anchors.has(b))) continue;
    votedPairs++;
    if (aOpen) countFor(a);
    if (bOpen) countFor(b);
  }

  const unjudgedPairs = (n * (n - 1)) / 2 + n * m - votedPairs;
  let byEntry = 0;
  let totalVotesLeft = 0;
  for (const [id, left] of votesLeft) {
    byEntry += Math.min(left, n - 1 + m - (votedOf.get(id) ?? 0));
    totalVotesLeft += left;
  }
  const byVotes = m === 0 ? totalVotesLeft - 1 : totalVotesLeft;
  return Math.max(0, Math.min(unjudgedPairs, byEntry, byVotes));
}

/** `countRemainingPairs` for a judge with no votes yet, in O(1). */
export function countUnjudgedRemainingPairs(entryCount: number, maxVotesPerEntry: number) {
  const n = entryCount;
  return Math.max(
    0,
    Math.min((n * (n - 1)) / 2, n * Math.min(maxVotesPerEntry, n - 1), n * maxVotesPerEntry - 1)
  );
}

/**
 * A judge's progress in one crucible. Judged is the pairs they voted on, one per vote: pairs their
 * votes settle by transitivity are never served, so they are not judged and come off the total.
 *
 * The total is the most pairs they can reach by voting (fixed by the entries they see, so a vote
 * that caps an entry doesn't move it), less the pairs their votes settled, and never less than
 * judged plus `remainingPairs`: settled pairs ignore the per-entry vote cap, so judged plus settled
 * can pass the reachable count while pairs are still served.
 */
export function countJudgingProgress({
  entryIds,
  hiddenEntryIds,
  judgeEntryVotes,
  votedPairKeys,
  decidedPairKeys,
  maxVotesPerEntry,
}: {
  entryIds: number[];
  hiddenEntryIds?: Set<number>;
  judgeEntryVotes: Record<string, string>;
  votedPairKeys: string[];
  decidedPairKeys: string[];
  maxVotesPerEntry: number;
}) {
  const judgedPairs = countJudgedPairs({ entryIds, votedPairKeys });
  const eligibleEntries = hiddenEntryIds
    ? entryIds.filter((id) => !hiddenEntryIds.has(id))
    : entryIds;
  const remainingPairs = countRemainingPairs({
    entryIds: eligibleEntries,
    judgeEntryVotes,
    votedPairKeys: decidedPairKeys,
    maxVotesPerEntry,
  });
  if (eligibleEntries.length !== entryIds.length)
    return { judgedPairs, remainingPairs, totalPairs: judgedPairs + remainingPairs };

  const settledPairs = countJudgedPairs({ entryIds, votedPairKeys: decidedPairKeys }) - judgedPairs;
  const reachable = countUnjudgedRemainingPairs(entryIds.length, maxVotesPerEntry);
  const toGo = Math.max(remainingPairs, reachable - settledPairs - judgedPairs);
  return { judgedPairs, remainingPairs, totalPairs: judgedPairs + toGo };
}

/** Pairs this judge voted on where both entries are still visible to them. */
export function countJudgedPairs({
  entryIds,
  votedPairKeys,
}: {
  entryIds: number[];
  votedPairKeys: string[];
}) {
  const visible = new Set(entryIds);
  let judged = 0;
  for (const key of votedPairKeys) {
    const [a, b] = key.split(':').map(Number);
    if (visible.has(a) && visible.has(b)) judged++;
  }
  return judged;
}

export type JudgingPairCount = {
  remainingPairs: number;
  judgedPairs: number;
  totalPairs: number;
  visibleEntries: number;
  judged: boolean;
  lastHiddenEntryId?: number;
};

async function getHiddenJudgingEntries(userId: number, crucibleIds: number[]) {
  // primary: the next pair and progress must both see a hide immediately after it is saved.
  const rows = await dbWrite.crucibleEntryHide.findMany({
    where: { judgeId: userId, entry: { crucibleId: { in: crucibleIds } } },
    orderBy: [{ createdAt: 'desc' }, { entryId: 'desc' }],
    select: { entryId: true, entry: { select: { crucibleId: true } } },
  });
  const byCrucible = new Map<number, Set<number>>();
  for (const {
    entryId,
    entry: { crucibleId },
  } of rows) {
    const ids = byCrucible.get(crucibleId) ?? new Set<number>();
    ids.add(entryId);
    byCrucible.set(crucibleId, ids);
  }
  return byCrucible;
}

/**
 * Pairs left for one judge across several crucibles: the judge's Redis pair state for each, then one
 * entries query.
 * Recomputed on every call rather than kept in sync on vote, because a new entry, a re-scan or the
 * viewer's browsing level all change the count without a vote. `judgedOnly` keeps the entries
 * query off crucibles where the judge has not yet voted on or dismissed a pair, which the feed asks
 * about most.
 */
export async function countJudgingPairs({
  crucibleIds,
  userId,
  viewerLevel,
  judgedOnly = false,
}: {
  crucibleIds: number[];
  userId: number;
  viewerLevel: number;
  judgedOnly?: boolean;
}) {
  const counts = new Map<number, JudgingPairCount>();
  const uniqueIds = [...new Set(crucibleIds)];
  if (!uniqueIds.length) return counts;

  const [hiddenByCrucible, judgeState] = await Promise.all([
    getHiddenJudgingEntries(userId, uniqueIds),
    Promise.all(
      uniqueIds.map(async (id) => {
        const [judgeEntryVotes, { voted, decided }] = await Promise.all([
          sysRedis.hGetAll(getJudgeEntryVotesKey(id, userId)),
          getJudgePairKeys(id, userId),
        ]);
        return { id, judgeEntryVotes, voted, decided };
      })
    ),
  ]);
  const counted = judgedOnly
    ? judgeState.filter(({ id, decided }) => decided.length > 0 || hiddenByCrucible.has(id))
    : judgeState;
  if (!counted.length) return counts;

  const entries = await dbRead.$queryRaw<{ crucibleId: number; id: number }[]>`
    SELECT ce."crucibleId", ce.id
    FROM "CrucibleEntry" ce
    JOIN "Crucible" c ON c.id = ce."crucibleId"
    JOIN "Image" i ON i.id = ce."imageId"
    WHERE ce."crucibleId" IN (${Prisma.join(counted.map(({ id }) => id))})
      AND ce."userId" != ${userId}
      AND ${visibleEntryImageSql(Prisma.sql`c."nsfwLevel"`, viewerLevel)}
  `;

  const entryIds = new Map<number, number[]>(counted.map(({ id }) => [id, []]));
  for (const { crucibleId, id } of entries) entryIds.get(crucibleId)?.push(id);

  for (const { id: crucibleId, judgeEntryVotes, voted, decided } of counted) {
    const visible = entryIds.get(crucibleId) ?? [];
    const hiddenEntryIds = hiddenByCrucible.get(crucibleId);
    const lastHiddenEntryId = hiddenEntryIds?.values().next().value;
    counts.set(crucibleId, {
      ...countJudgingProgress({
        entryIds: visible,
        hiddenEntryIds,
        judgeEntryVotes: (judgeEntryVotes ?? {}) as Record<string, string>,
        votedPairKeys: voted,
        decidedPairKeys: decided,
        maxVotesPerEntry: CRUCIBLE_MAX_VOTES_PER_JUDGE_PER_ENTRY,
      }),
      visibleEntries: visible.length,
      judged: voted.length > 0,
      ...(lastHiddenEntryId === undefined ? {} : { lastHiddenEntryId }),
    });
  }
  return counts;
}

export const getJudgingProgress = async ({
  crucibleId,
  userId,
  browsingLevel,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
}: GetJudgingProgressSchema & {
  userId: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      status: true,
      endAt: true,
      userId: true,
      textNsfw: true,
      nsfwLevel: true,
      ingestion: true,
      takenDownAt: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isModerator, isGreen, blockedCreatorIds };
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');
  if (crucible.status !== CrucibleStatus.Active || (crucible.endAt && crucible.endAt <= new Date()))
    return {
      remainingPairs: 0,
      judgedPairs: 0,
      totalPairs: 0,
      votesUsedUp: false,
      lastHiddenEntryId: undefined,
    };

  const viewerLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: true,
    requested: browsingLevel,
  });
  const counted = (await countJudgingPairs({ crucibleIds: [crucibleId], userId, viewerLevel })).get(
    crucibleId
  );
  const remainingPairs = counted?.remainingPairs ?? 0;
  // Fewer than two visible entries also counts zero pairs, but that is the browsing level
  // hiding entries, not this judge's votes running out.
  return {
    remainingPairs,
    judgedPairs: counted?.judgedPairs ?? 0,
    totalPairs: counted?.totalPairs ?? 0,
    votesUsedUp: remainingPairs === 0 && (counted?.visibleEntries ?? 0) >= 2,
    lastHiddenEntryId: counted?.lastHiddenEntryId,
  };
};

/** What the crucible cards show a judge: whether each open crucible still has pairs for them. */
export const getJudgingStatuses = async ({
  crucibleIds,
  browsingLevel,
  userId,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
}: GetJudgingStatusesSchema & {
  userId: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}): Promise<CrucibleJudgingStatus[]> => {
  const crucibles = await dbRead.crucible.findMany({
    where: {
      id: { in: crucibleIds },
      status: CrucibleStatus.Active,
      // Status lags the clock until finalize-crucibles runs.
      OR: [{ endAt: null }, { endAt: { gt: new Date() } }],
    },
    select: {
      id: true,
      userId: true,
      textNsfw: true,
      nsfwLevel: true,
      ingestion: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isModerator, isGreen, blockedCreatorIds };
  const open = crucibles.filter(
    (crucible) =>
      !isCrucibleHiddenByScan(crucible, viewer) &&
      !isCrucibleOffSite(crucible, viewer) &&
      !isCrucibleBlockedForViewer(crucible, viewer)
  );

  const counts = await countJudgingPairs({
    crucibleIds: open.map(({ id }) => id),
    userId,
    viewerLevel: getEffectiveBrowsingLevel({ isGreen, isLoggedIn: true, requested: browsingLevel }),
    judgedOnly: true,
  });
  return open.flatMap(({ id }) => {
    const counted = counts.get(id);
    if (!counted) return [];
    const { remainingPairs, visibleEntries, judged } = counted;
    return {
      crucibleId: id,
      judged,
      available: remainingPairs > 0,
      votesUsedUp: remainingPairs === 0 && visibleEntries >= 2,
    };
  });
};

type RatedEntry = EntryForJudging & { votes: number; judgeVotes: number };

/**
 * The least-voted entry, against the nearest-rated of the least-voted opponents this judge hasn't
 * already paired it with. "Least-voted" ranks this judge's own votes on the entry before everyone's:
 * a late entry stays least-voted overall for a long time, and ranked on that alone it anchors every
 * pair the judge sees until it reaches their per-judge cap.
 *
 * `anchors` are entries this judge has voted on as often as allowed. They are never the least-voted
 * side, but stay opponents, chosen in proportion to how many of them are left: without them, a judge
 * who capped every early entry is only ever shown later entries against each other, and those never
 * get rated against the field.
 */
function pickUnjudgedPair(
  entries: RatedEntry[],
  anchors: RatedEntry[],
  votedPairs: Set<string>,
  { allowSameAuthor }: { allowSameAuthor: boolean }
) {
  const byVotes = entries
    .map((entry) => ({ entry, tieBreak: Math.random() }))
    .sort(
      (x, y) =>
        x.entry.judgeVotes - y.entry.judgeVotes ||
        x.entry.votes - y.entry.votes ||
        x.tieBreak - y.tieBreak
    )
    .map(({ entry }) => entry);

  for (const a of byVotes) {
    const canFace = (b: RatedEntry) =>
      b.id !== a.id &&
      (allowSameAuthor || b.userId !== a.userId) &&
      !votedPairs.has(createPairKey(a.id, b.id));
    const opponents = byVotes.filter(canFace);
    const anchorOpponents = anchors.filter(canFace);
    if (!opponents.length && !anchorOpponents.length) continue;

    const facesAnchor =
      Math.random() * (opponents.length + anchorOpponents.length) < anchorOpponents.length;
    const pool = facesAnchor ? anchorOpponents : opponents.slice(0, OPPONENT_POOL_SIZE);
    const distance = (entry: RatedEntry) => Math.abs(entry.score - a.score);
    const b = pool.reduce((nearest, candidate) =>
      distance(candidate) < distance(nearest) ? candidate : nearest
    );
    return { a, b, anchorEntryId: facesAnchor ? b.id : null };
  }

  return null;
}

export const getJudgingPair = async ({
  crucibleId,
  userId,
  excludeEntryIds,
  skippedPairs = [],
  browsingLevel,
  isGreen = false,
  isModerator = false,
  blockedCreatorIds,
}: GetJudgingPairSchema & {
  userId: number;
  isGreen?: boolean;
  isModerator?: boolean;
  blockedCreatorIds?: number[];
}): Promise<JudgingPair> => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      id: true,
      status: true,
      endAt: true,
      userId: true,
      textNsfw: true,
      nsfwLevel: true,
      ingestion: true,
      takenDownAt: true,
      minViewSeconds: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  const viewer = { viewerId: userId, isModerator, isGreen, blockedCreatorIds };

  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  ) {
    throwNotFoundError('Crucible not found');
    return null; // TypeScript flow - never reached
  }

  if (crucible.status !== CrucibleStatus.Active) {
    throwBadRequestError('This crucible is not currently active for judging');
    return null;
  }

  if (crucible.endAt && new Date() > crucible.endAt) {
    throwBadRequestError('This crucible has ended');
    return null;
  }

  const [redisElos, voteCounts, judgeEntryVotes, { decided }, hiddenByCrucible] = await Promise.all(
    [
      getAllEntryElos(crucibleId),
      crucibleEloRedis.getAllVoteCounts(crucibleId),
      sysRedis.hGetAll(getJudgeEntryVotesKey(crucibleId, userId)),
      getJudgePairKeys(crucibleId, userId),
      getHiddenJudgingEntries(userId, [crucibleId]),
    ]
  );
  const hiddenEntryIds = hiddenByCrucible.get(crucibleId);
  const votedPairs = new Set(decided);
  const judgeVotesOn = (entry: EntryForJudging) => Number(judgeEntryVotes?.[entry.id] ?? 0);
  const underJudgeCap = (entry: EntryForJudging) =>
    judgeVotesOn(entry) < CRUCIBLE_MAX_VOTES_PER_JUDGE_PER_ENTRY;
  const rate = (entry: EntryForJudging): RatedEntry => ({
    ...entry,
    score: redisElos[entry.id] ?? entry.score,
    votes: voteCounts[entry.id] ?? 0,
    judgeVotes: judgeVotesOn(entry),
  });

  const visibleImage = visibleEntryImageSql(
    crucible.nsfwLevel,
    getEffectiveBrowsingLevel({ isGreen, isLoggedIn: true, requested: browsingLevel })
  );
  // Authors enter near-identical variants, so two entries by one author read to a judge as the
  // same clip twice. Such a pair is served only once no cross-author pair is left.
  const search = async (exclusions?: number[], avoidPairKeys: string[] = []) => {
    const excluded = hiddenEntryIds
      ? [...new Set([...hiddenEntryIds, ...(exclusions ?? [])])]
      : exclusions;
    const unservable = avoidPairKeys.length
      ? new Set([...votedPairs, ...avoidPairKeys])
      : votedPairs;
    let sameAuthor: ReturnType<typeof pickUnjudgedPair> = null;
    for (let attempt = 0; attempt < MAX_SAMPLE_ATTEMPTS; attempt++) {
      const sample = await fetchEntrySample(
        crucibleId,
        userId,
        SAMPLE_SIZE,
        visibleImage,
        excluded
      );
      const candidates = sample.filter(underJudgeCap).map(rate);
      const anchors = sample.filter((entry) => !underJudgeCap(entry)).map(rate);
      const crossAuthor = pickUnjudgedPair(candidates, anchors, unservable, {
        allowSameAuthor: false,
      });
      if (crossAuthor) return crossAuthor;
      sameAuthor ??= pickUnjudgedPair(candidates, anchors, unservable, { allowSameAuthor: true });
      // A short sample already held every entry, so another draw returns the same set.
      if (sample.length < SAMPLE_SIZE) break;
    }
    return sameAuthor;
  };

  // A skip means "not now": once only skipped entries are left, they come back instead of the
  // judge being told there is nothing left to judge. It outranks the author rule, so a same-author
  // pair is served before a skipped entry returns.
  // In a small crucible the skip list soon covers every entry. The skipped pairs themselves stay
  // out for as long as another pair is left, the oldest returning first: dropping every skip at
  // once re-served the pair just skipped, and pairing is near-deterministic, so Skip stuck on it.
  const exclusions = excludeEntryIds ?? [...new Set(skippedPairs.flat())];
  const searchSkippedEntries = async () => {
    let avoid = skippedPairs.map(([a, b]) => createPairKey(a, b));
    for (; avoid.length; avoid = avoid.slice(Math.ceil(avoid.length / 2))) {
      const found = await search(undefined, avoid);
      if (found) return found;
    }
    return search();
  };
  const pair =
    (await search(exclusions)) ?? (exclusions.length ? await searchSkippedEntries() : null);
  if (!pair) return null;
  const { a: imageA, b: imageB, anchorEntryId } = pair;

  // Replaces the judge's previous pair, so only the pair on screen can be voted.
  const servedValue = createServedPairValue(createPairKey(imageA.id, imageB.id), anchorEntryId);
  await sysRedis.set(getServedPairKey(crucibleId, userId), servedValue, {
    EX: JUDGE_KEY_TTL_SECONDS,
  });

  const swapPositions = Math.random() < 0.5;
  const left = swapPositions ? imageB : imageA;
  const right = swapPositions ? imageA : imageB;

  const [leftSeconds, rightSeconds] = await resolveWatchSeconds({
    crucibleId,
    userId,
    minViewSeconds: crucible.minViewSeconds,
    entryIds: [left.id, right.id],
  });

  return { left, right, watchSeconds: { left: leftSeconds, right: rightSeconds } };
};

/**
 * Submit a vote result type
 */
export type SubmitVoteResult = {
  winnerElo: number;
  loserElo: number;
  winnerEntryId: number;
  loserEntryId: number;
};

/**
 * Submit a vote on a pair of crucible entries
 *
 * @param crucibleId - The crucible ID
 * @param winnerEntryId - The entry ID that the user selected as the winner
 * @param loserEntryId - The entry ID that lost the vote
 * @param userId - The user submitting the vote
 * @returns Updated ELO scores for both entries
 */
export const submitVote = async ({
  crucibleId,
  winnerEntryId,
  loserEntryId,
  winnerWatchedMs,
  loserWatchedMs,
  userId,
  blockedCreatorIds,
}: SubmitVoteSchema & {
  userId: number;
  blockedCreatorIds?: number[];
}): Promise<SubmitVoteResult> => {
  log(
    `Vote submission started: user ${userId}, crucible ${crucibleId}, winner ${winnerEntryId}, loser ${loserEntryId}`
  );

  if (winnerEntryId === loserEntryId) {
    throw throwBadRequestError('A vote needs two different entries');
  }

  // Fetch the crucible to validate it's active
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      id: true,
      userId: true,
      status: true,
      endAt: true,
      minViewSeconds: true,
    },
  });

  if (!crucible || isCrucibleBlockedForViewer(crucible, { blockedCreatorIds })) {
    throw throwNotFoundError('Crucible not found');
  }

  if (crucible.status !== CrucibleStatus.Active) {
    throw throwBadRequestError('This crucible is not currently active for judging');
  }

  if (crucible.endAt && new Date() > crucible.endAt) {
    throw throwBadRequestError('This crucible has ended');
  }

  // Runs before the pair is marked voted below: rejecting afterwards would spend the judge's one
  // shot at this pair and leave them unable to vote on it once they had watched properly.
  //
  // The browser reports these, so a determined caller can lie. What it buys is the accidental and
  // the casual case — and failing closed on an absent field, rather than treating it as zero
  // watched or as consent, is what stops "omit the field" being the bypass.
  const [winnerSeconds, loserSeconds] = await resolveWatchSeconds({
    crucibleId,
    userId,
    minViewSeconds: crucible.minViewSeconds,
    entryIds: [winnerEntryId, loserEntryId],
  });
  if (
    (winnerWatchedMs ?? 0) < (winnerSeconds ?? 0) * 1000 ||
    (loserWatchedMs ?? 0) < (loserSeconds ?? 0) * 1000
  ) {
    throw throwBadRequestError(
      `Watch at least ${Math.max(
        winnerSeconds ?? 0,
        loserSeconds ?? 0
      )}s of both clips before voting.`
    );
  }

  const entrySelect = { id: true, crucibleId: true, userId: true, score: true, voteCount: true };
  const [winnerEntry, loserEntry] = await Promise.all([
    dbRead.crucibleEntry.findUnique({ where: { id: winnerEntryId }, select: entrySelect }),
    dbRead.crucibleEntry.findUnique({ where: { id: loserEntryId }, select: entrySelect }),
  ]);

  if (!winnerEntry) {
    throw throwNotFoundError('Winner entry not found');
  }

  if (!loserEntry) {
    throw throwNotFoundError('Loser entry not found');
  }

  if (winnerEntry.crucibleId !== crucibleId) {
    throw throwBadRequestError('Winner entry does not belong to this crucible');
  }

  if (loserEntry.crucibleId !== crucibleId) {
    throw throwBadRequestError('Loser entry does not belong to this crucible');
  }

  // User cannot vote on their own entries
  if (winnerEntry.userId === userId || loserEntry.userId === userId) {
    throw throwBadRequestError('You cannot vote on your own entries');
  }

  // Reserved before the served pair is claimed, so a refusal here does not burn the pair.
  const reservation = await reserveJudgeEntryVotes(crucibleId, userId, [
    winnerEntryId,
    loserEntryId,
  ]);
  if (!reservation) {
    throw throwBadRequestError(
      "You've judged both of these entries as many times as allowed. Please wait for the next pair to load."
    );
  }
  const { release: releaseJudgeEntryVotes, anchorEntryId } = reservation;

  let winnerElo: number;
  let loserElo: number;
  try {
    const pairKey = createPairKey(winnerEntryId, loserEntryId);
    const served = await delIfValue(
      sysRedis,
      getServedPairKey(crucibleId, userId),
      createServedPairValue(pairKey, anchorEntryId)
    );
    if (!served) {
      throw throwBadRequestError(
        'This pair is no longer available. Please wait for the next pair to load.'
      );
    }

    // Marks the pair voted before the rating update; 0 means it already was (a duplicate vote).
    const addResult = Number(
      await sysRedis.eval(RECORD_VOTED_PAIR_SCRIPT, {
        keys: [getVotedPairsKey(crucibleId, userId), getAnchorVotesKey(crucibleId, userId)],
        arguments: [
          pairKey,
          anchorEntryId === null ? '' : String(anchorEntryId),
          String(JUDGE_KEY_TTL_SECONDS),
        ],
      })
    );

    if (addResult === 0) {
      // User has already voted on this pair
      throw throwBadRequestError(
        'You have already voted on this pair. Please wait for the next pair to load.'
      );
    }
    ({ winnerElo, loserElo } = await processEloVote(
      crucibleId,
      winnerEntryId,
      loserEntryId,
      { winner: winnerEntry, loser: loserEntry },
      anchorEntryId === winnerEntryId
        ? 'winner'
        : anchorEntryId === loserEntryId
        ? 'loser'
        : undefined
    ));
  } catch (error) {
    await releaseJudgeEntryVotes().catch((releaseError: unknown) =>
      log(
        `Failed to release judge entry votes for crucible ${crucibleId}, user ${userId}: ${
          releaseError instanceof Error ? releaseError.message : 'Unknown error'
        }`
      )
    );
    throw error;
  }

  // Only once the vote has counted: a refused or failed vote must not decide pairs for this judge.
  const outcomesKey = getVoteOutcomesKey(crucibleId, userId);
  await Promise.all([
    // Best effort: a lost outcome only changes which pairs this judge is served.
    (async () => {
      await redis.sAdd(outcomesKey, createVoteOutcome(winnerEntryId, loserEntryId));
      await redis.expire(outcomesKey, JUDGE_KEY_TTL_SECONDS);
      // At most once per judge and crucible: concurrent votes can both read past 201 and skip it.
      if ((await redis.sCard(outcomesKey)) === MAX_CLOSURE_VOTES + 1)
        logToAxiom({
          type: 'info',
          name: 'crucible-closure-cap',
          message: `Judge ${userId} passed ${MAX_CLOSURE_VOTES} votes in crucible ${crucibleId}; the judge-side skip is off for them`,
          crucibleId,
          userId,
        });
    })().catch((error: unknown) =>
      warnVoteOutcomes('Failed to record vote outcome', error, crucibleId, userId)
    ),
    addJudge(crucibleId, userId),
    incrementUserVoteCount(userId),
  ]);

  // Note: Pair was already marked as voted atomically at the start of this function
  // for race condition protection - no need to call markPairVoted again

  // Track vote in ClickHouse (fire-and-forget)
  const tracker = new Tracker();
  tracker.crucibleVote({
    userId,
    crucibleId,
    winnerEntryId,
    loserEntryId,
  });

  log(
    `Vote submitted successfully: user ${userId}, crucible ${crucibleId}, winner ${winnerEntryId} (ELO: ${winnerElo}), loser ${loserEntryId} (ELO: ${loserElo})`
  );

  return {
    winnerElo,
    loserElo,
    winnerEntryId,
    loserEntryId,
  };
};

// ============================================================================
// Crucible Finalization
// ============================================================================

/**
 * Entry with final score and position after finalization
 */
export type FinalizedEntry = {
  entryId: number;
  userId: number;
  finalScore: number;
  voteCount: number;
  /** Null when the entry didn't get enough votes to place. */
  position: number | null;
  /** Null unless this entry won a prize; can differ from `position` (one prize per creator). */
  prizePlace: number | null;
  prizeAmount: number;
};

/**
 * Result of crucible finalization
 */
export type FinalizeCrucibleResult = {
  crucibleId: number;
  totalPrizePool: number;
  finalEntries: FinalizedEntry[];
  totalPrizesDistributed: number;
};

// Scoped to the crucible's entrants: a scan of all users is seconds on production, and this runs
// on a request path.
const getContestBannedEntrantIds = async (
  db: Pick<typeof dbRead, '$queryRaw'>,
  crucibleId: number
) =>
  (
    await db.$queryRaw<{ userId: number }[]>`
      SELECT DISTINCT ce."userId"
      FROM "CrucibleEntry" ce
      JOIN "User" u ON u.id = ce."userId"
      WHERE ce."crucibleId" = ${crucibleId}
        AND ${participationBannedSql()}
    `
  ).map((u) => u.userId);

/**
 * An entry by a site-banned or contest-banned entrant, or whose image was blocked, held for review, flagged, unpublished,
 * re-rated outside the crucible's levels or restricted by its base model, can't place; its fee stays in the pool and the next
 * entrant moves up. A scan still in progress doesn't disqualify. A ban that lands after the crucible
 * is finalized holds the prize instead (see `prize.service`).
 */
const rankableEntryWhere = (
  crucibleId: number,
  nsfwLevel: number,
  contestBannedIds: number[]
): Prisma.CrucibleEntryWhereInput => ({
  crucibleId,
  user: { bannedAt: null },
  // Ids rather than a Prisma JSON filter: `meta` can be NULL or lack the key, and a negated JSON
  // path filter drops those rows.
  userId: { notIn: contestBannedIds },
  image: {
    AND: [
      {
        ...enteredImageWhere(),
        ingestion: { not: ImageIngestionStatus.Blocked },
        nsfwLevel: { in: levelsIntersecting(nsfwLevel) },
      },
      imageNotRestrictedWhere(),
      noBlockMarkerWhere(),
    ],
  },
});

export const getCrucibleRequiredModels = async ({
  crucibleId,
  browsingLevel,
  viewer,
}: {
  crucibleId: number;
  browsingLevel?: number;
  viewer: CrucibleViewer;
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      userId: true,
      nsfwLevel: true,
      textNsfw: true,
      ingestion: true,
      takenDownAt: true,
      allowedResources: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');

  const versionIds = Array.isArray(crucible.allowedResources)
    ? (crucible.allowedResources as number[])
    : [];
  const viewerLevel = getEffectiveBrowsingLevel({
    isGreen: !!viewer.isGreen,
    isLoggedIn: !!viewer.viewerId,
    requested: browsingLevel,
  });
  // 0 means "no filter" to entry queries; a cover nobody asked a level for stays PG.
  return getEligibleModels(versionIds, { viewerLevel: viewerLevel || publicBrowsingLevelsFlag });
};

/** From the counts the sync job last wrote, so it trails live voting by up to one sync. */
export const getCrucibleMinVotesToPlace = async ({
  crucibleId,
  viewer,
}: {
  crucibleId: number;
  viewer: CrucibleViewer;
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      userId: true,
      textNsfw: true,
      nsfwLevel: true,
      ingestion: true,
      takenDownAt: true,
      startAt: true,
      endAt: true,
      timeAdjustedPlacement: true,
      image: { select: crucibleCoverScanSelect },
    },
  });
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleHiddenByScan(crucible, viewer) ||
    isCrucibleOffSite(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');

  const contestBannedIds = await getContestBannedEntrantIds(dbRead, crucibleId);
  if (crucible.timeAdjustedPlacement && crucible.endAt) {
    const entries = await dbRead.crucibleEntry.findMany({
      where: rankableEntryWhere(crucibleId, crucible.nsfwLevel, contestBannedIds),
      select: { voteCount: true, createdAt: true },
    });
    return {
      minVotes: getCrucibleLiveMinVotes({
        entries,
        startAt: crucible.startAt,
        endAt: crucible.endAt,
        now: new Date(),
      }),
    };
  }

  const { _sum, _count } = await dbRead.crucibleEntry.aggregate({
    where: rankableEntryWhere(crucibleId, crucible.nsfwLevel, contestBannedIds),
    _sum: { voteCount: true },
    _count: { _all: true },
  });
  return {
    minVotes: getCrucibleMinVotes({ totalVotes: _sum.voteCount ?? 0, entryCount: _count._all }),
  };
};

export const getCrucibleJudgesCount = async ({
  crucibleId,
  viewer,
}: {
  crucibleId: number;
  viewer: CrucibleViewer;
}) => {
  const crucible = await dbRead.crucible.findUnique({
    where: { id: crucibleId },
    select: { userId: true, takenDownAt: true },
  });
  if (
    !crucible ||
    isCrucibleTakenDownForViewer(crucible, viewer) ||
    isCrucibleBlockedForViewer(crucible, viewer)
  )
    throw throwNotFoundError('Crucible not found');

  return getJudgesCount(crucibleId);
};

/**
 * Finalize a crucible after it has ended
 *
 * This function:
 * 1. Copies ELO scores from Redis to PostgreSQL CrucibleEntry.score
 * 2. Places entries with enough votes by ELO, or by the Bradley-Terry fit where
 *    `usesBradleyTerryRanking` (entry time breaks ties); the rest stay unplaced
 * 3. Updates CrucibleEntry records with final positions
 * 4. Calculates prize amounts based on configured percentages
 * 5. Updates crucible status to 'completed'
 * 6. Cleans up Redis ELO data (sets TTL for eventual cleanup)
 *
 * @param crucibleId - The crucible ID to finalize
 * @returns Finalization results including final standings and prize amounts
 */
export const finalizeCrucible = async (crucibleId: number): Promise<FinalizeCrucibleResult> => {
  // A row lock granted only once it has ended by the database's clock: it waits for an entry insert
  // or cancel still holding the row, and neither can start after it. Everything below reads the
  // primary, so it sees what they wrote.
  const ended = await dbWrite.$executeRaw`
    UPDATE "Crucible" SET status = status
    WHERE id = ${crucibleId}
      AND status = ${CrucibleStatus.Active}::"CrucibleStatus"
      AND "endAt" <= now()
  `;
  const crucible = await dbWrite.crucible.findUnique({
    where: { id: crucibleId },
    select: {
      id: true,
      name: true,
      ingestion: true,
      textNsfw: true,
      userId: true, // Crucible creator for notification
      image: { select: crucibleCoverScanSelect },
      status: true,
      entryFee: true,
      seededPrizePool: true,
      seedTransactionId: true,
      prizePositions: true,
      startAt: true,
      endAt: true,
      createdAt: true,
      timeAdjustedPlacement: true,
      nsfwLevel: true,
      _count: {
        select: { entries: true },
      },
    },
  });

  if (!crucible) {
    throw throwNotFoundError('Crucible not found');
  }

  // Validate crucible can be finalized
  if (crucible.status === CrucibleStatus.Completed) {
    throw throwBadRequestError('This crucible has already been finalized');
  }

  if (crucible.status === CrucibleStatus.Cancelled) {
    throw throwBadRequestError('Cannot finalize a cancelled crucible');
  }

  if (!ended) throw throwBadRequestError('This crucible has not ended yet');

  // Get entry count from aggregation (no memory impact)
  const entryCount = crucible._count.entries;

  const paidEntryCounts = await getPaidEntryCounts([crucibleId], dbWrite);
  const totalPrizePool = getCrucibleTotalPrizePool({
    entryFee: crucible.entryFee,
    paidEntryCount: paidEntryCounts.get(crucibleId) ?? 0,
    seededPrizePool: crucible.seededPrizePool,
  });

  // Parse prize positions from JSON
  const prizePositions = parsePrizePositions(crucible.prizePositions);

  // ============================================================================
  // Edge Case: 0 entries
  // ============================================================================
  if (entryCount === 0) {
    // Nobody entered, so the seed has no winner to go to. Hand it back rather than stranding it in
    // the bank; fail-soft, because a stuck refund must not block the crucible from completing.
    const seedRefunded =
      !!crucible.seedTransactionId &&
      (await refundUnawardedSeed(crucibleId, crucible.seedTransactionId, 'no-entries'));

    if (await claimCrucibleCompletion(crucibleId, { prizesAwarded: false })) {
      await crucibleEloRedis.setTTL(crucibleId, 7 * 24 * 60 * 60);
      sendCrucibleNotification({
        userId: crucible.userId,
        type: 'crucible-ended',
        category: NotificationCategory.Update,
        key: `crucible-ended:${crucibleId}`,
        details: {
          crucibleId,
          crucibleName: getCruciblePublishableName(crucible),
          totalEntries: 0,
          prizePool: totalPrizePool,
          seedRefunded: seedRefunded ? crucible.seededPrizePool : 0,
        },
      });
      await notifyCrucibleFollowersOfResults({
        crucible,
        crucibleName: getCruciblePublishableName(crucible),
        excludeUserIds: [crucible.userId],
      });
    }

    return {
      crucibleId,
      totalPrizePool,
      finalEntries: [],
      totalPrizesDistributed: 0,
    };
  }

  // Get all ELO scores and vote counts from Redis
  const [redisElos, redisVoteCounts] = await Promise.all([
    getAllEntryElos(crucibleId),
    crucibleEloRedis.getAllVoteCounts(crucibleId),
  ]);

  // Load entries using cursor-based pagination to avoid loading all entries into memory
  // Batch size of 500 entries per query for efficient memory usage
  const FETCH_BATCH_SIZE = 500;
  const allEntries: Array<{
    id: number;
    userId: number;
    score: number;
    voteCount: number;
    position: number | null;
    createdAt: Date;
  }> = [];

  // Once, on the primary: a ban landing mid-loop must not change who is ranked.
  const contestBannedIds = await getContestBannedEntrantIds(dbWrite, crucibleId);
  let cursor: number | undefined;
  while (true) {
    const batch = await dbWrite.crucibleEntry.findMany({
      where: rankableEntryWhere(crucibleId, crucible.nsfwLevel, contestBannedIds),
      select: {
        id: true,
        userId: true,
        score: true,
        voteCount: true,
        position: true,
        createdAt: true,
      },
      take: FETCH_BATCH_SIZE,
      cursor: cursor ? { id: cursor } : undefined,
      skip: cursor ? 1 : 0, // Skip the cursor entry itself
      orderBy: { id: 'asc' }, // Order by ID for cursor consistency
    });

    if (batch.length === 0) break;

    allEntries.push(...batch);
    cursor = batch[batch.length - 1].id;

    log(
      `Loaded batch of ${batch.length} entries (total so far: ${allEntries.length}/${entryCount})`
    );
  }

  if (allEntries.length === 0) {
    logToAxiom({
      type: 'error',
      name: 'crucible-finalize-all-disqualified',
      message: `Crucible ${crucibleId} has ${entryCount} entries but none can place; no prizes are paid, the seed is refunded and the entry fees are kept.`,
      crucibleId,
    });
  }

  // ============================================================================
  // Edge Case: 1 entry (auto-win)
  // ============================================================================
  if (allEntries.length === 1) {
    log(`Edge case: Crucible ${crucibleId} has 1 entry - auto-win for entry ${allEntries[0].id}`);
  }

  const fittedScores = usesBradleyTerryRanking(crucible)
    ? await fitCrucibleScoresForPrizes(crucibleId, { endedAt: crucible.endAt })
    : null;
  const ranking = rankEntries(allEntries, {
    redisElos: fittedScores ? Object.fromEntries(fittedScores) : redisElos,
    redisVoteCounts,
    prizePositions,
    totalPrizePool,
    timeWindow:
      crucible.timeAdjustedPlacement && crucible.endAt
        ? { startAt: crucible.startAt, endAt: crucible.endAt }
        : null,
  });
  // Written only if no run has written one, under the crucible's row lock: an earlier attempt may
  // have paid part of its ranking before failing, and an overlapping run would pay a second one.
  await dbWrite.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Crucible" WHERE id = ${crucibleId} FOR UPDATE`;
    const written = await tx.crucibleEntry.count({
      where: { crucibleId, position: { not: null } },
    });
    if (written) return;
    for (const batch of chunk(ranking, 500))
      await tx.$executeRaw`
        UPDATE "CrucibleEntry" AS ce
        SET
          score = v.score,
          position = v.position,
          "voteCount" = v."voteCount"
        FROM (VALUES ${Prisma.join(
          batch.map(
            (entry) =>
              Prisma.sql`(${entry.entryId}::int, ${entry.finalScore}::int, ${entry.position}::int, ${entry.voteCount}::int)`
          )
        )}) AS v(id, score, position, "voteCount")
        WHERE ce.id = v.id
      `;
  });

  // Paid from the stored places, whichever run wrote them and whether or not they still rank.
  const places = await dbWrite.crucibleEntry.findMany({
    where: { crucibleId, position: { not: null } },
    select: { id: true, userId: true, score: true, voteCount: true, position: true },
    orderBy: { position: 'asc' },
  });
  const finalizedEntries = withStoredPlaces(ranking, places, { prizePositions, totalPrizePool });

  // Calculate total prizes distributed (for verification)
  const totalPrizesDistributed = finalizedEntries.reduce(
    (sum, entry) => sum + entry.prizeAmount,
    0
  );

  // Distribute prizes to winners
  // Filter entries that have a prize amount > 0
  const prizeWinners = finalizedEntries.filter(
    (entry): entry is FinalizedEntry & { position: number; prizePlace: number } =>
      entry.position !== null && entry.prizePlace !== null && isPaidPrize(entry)
  );

  // Awarded, not paid: each winner claims theirs and picks the currency. The key is the one this
  // payout has always used, so a prize an earlier build already paid conflicts instead of paying.
  let prizes: Awaited<ReturnType<typeof createPrizes>> = [];
  if (prizeWinners.length > 0) {
    try {
      prizes = await createPrizes(
        prizeWinners.map((winner) => ({
          userId: winner.userId,
          sourceType: PrizeSourceType.Crucible,
          sourceId: crucibleId,
          subjectId: winner.entryId,
          position: winner.prizePlace,
          amount: winner.prizeAmount,
          title: getCrucibleTransactionDescription(
            `Crucible ${asOrdinal(winner.prizePlace)} prize`,
            crucible
          ),
          externalTransactionId: `crucible-prize-${crucibleId}-${winner.entryId}-${winner.position}`,
        }))
      );
      log(`Awarded ${prizes.length} prizes for crucible ${crucibleId}`);
      await bustUserBuzzWon(prizeWinners.map((winner) => winner.userId));
    } catch (error) {
      // Still Active, so the next run retries; the insert is keyed per entry and place.
      logToAxiom({
        type: 'error',
        name: 'crucible-prize-award-failed',
        message: `Failed to award prizes for crucible ${crucibleId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        crucibleId,
        winners: prizeWinners.length,
      });
      throw error;
    }
  }

  // Entries exist but nothing was paid out — none could place, an empty prizePositions map, or a
  // seed small enough that every floored share is 0. Same stranding as the 0-entry case above.
  const seedRefunded =
    !prizeWinners.length &&
    !!crucible.seedTransactionId &&
    (await refundUnawardedSeed(crucibleId, crucible.seedTransactionId, 'no-prizes-awarded'));

  const result = {
    crucibleId,
    totalPrizePool,
    finalEntries: finalizedEntries,
    totalPrizesDistributed,
  };
  if (!(await claimCrucibleCompletion(crucibleId, { prizesAwarded: prizeWinners.length > 0 }))) {
    await voidPrizes(PrizeSourceType.Crucible, crucibleId);
    return result;
  }

  // Kept a week in case the results need checking against the votes.
  await crucibleEloRedis.setTTL(crucibleId, 7 * 24 * 60 * 60);
  await revealCrucibleEntryPosts({ crucibleId });

  log(
    `Finalized crucible ${crucibleId}: ${finalizedEntries.length} entries, ${totalPrizesDistributed} Buzz in prizes`
  );

  const crucibleName = getCruciblePublishableName(crucible);
  sendCrucibleNotification({
    userId: crucible.userId,
    type: 'crucible-ended',
    category: NotificationCategory.Update,
    key: `crucible-ended:${crucibleId}`,
    details: {
      crucibleId,
      crucibleName,
      totalEntries: finalizedEntries.length,
      disqualifiedEntries: entryCount - finalizedEntries.length,
      prizePool: totalPrizePool,
      seedRefunded: seedRefunded ? crucible.seededPrizePool : 0,
    },
  });

  // 2. Send 'crucible-won' notifications to all participants with their final position
  // Group entries by userId to avoid duplicate notifications (one per user, not per entry)
  const userResults = new Map<number, FinalizedEntry>();
  for (const entry of finalizedEntries) {
    const existing = userResults.get(entry.userId);
    // Keep the best entry (lowest position = better rank)
    if (
      !existing ||
      (entry.position !== null &&
        (existing.position === null || entry.position < existing.position))
    ) {
      userResults.set(entry.userId, entry);
    }
  }

  // Send notifications for each unique participant
  for (const [participantUserId, bestEntry] of userResults) {
    // Skip notifying the crucible creator about their own entries (they already got crucible-ended)
    if (participantUserId === crucible.userId) continue;

    const userPrizes = prizes.filter((prize) => prize.userId === participantUserId);
    sendCrucibleNotification({
      userId: participantUserId,
      type: 'crucible-won',
      category: NotificationCategory.System,
      key: `crucible-won:${crucibleId}:${participantUserId}`,
      details: {
        crucibleId,
        crucibleName,
        position: bestEntry.position,
        prizePlace: bestEntry.prizePlace,
        prizeAmount: bestEntry.prizeAmount,
        prizeId: userPrizes.length === 1 ? userPrizes[0].id : undefined,
        prizeCount: userPrizes.length,
      },
    });
  }

  await notifyCrucibleFollowersOfResults({
    crucible,
    crucibleName,
    excludeUserIds: [crucible.userId, ...userResults.keys()],
  });

  return result;
};

type RankableEntry = {
  id: number;
  userId: number;
  score: number;
  voteCount: number;
  position: number | null;
  createdAt: Date;
};
type PrizeContext = { prizePositions: PrizePosition[]; totalPrizePool: number };

/** Places entries with enough votes by ELO (entry time breaks ties); the rest stay unplaced. */
function rankEntries(
  entries: RankableEntry[],
  {
    redisElos,
    redisVoteCounts,
    prizePositions,
    totalPrizePool,
    timeWindow,
  }: PrizeContext & {
    redisElos: Record<number, number>;
    redisVoteCounts: Record<number, number>;
    /** Set for crucibles whose placement bar follows the time each entry was live. */
    timeWindow: { startAt: Date | null; endAt: Date } | null;
  }
): FinalizedEntry[] {
  // Redis can lose a crucible's hashes (a reset or redeploy); the last sync is the fallback.
  const entriesWithElo = entries.map((entry) => ({
    entryId: entry.id,
    userId: entry.userId,
    finalScore: redisElos[entry.id] ?? entry.score,
    voteCount: redisVoteCounts[entry.id] ?? entry.voteCount,
    createdAt: entry.createdAt,
  }));

  const minVotesByEntry = timeWindow
    ? getCrucibleTimeAdjustedMinVotes(entriesWithElo, timeWindow)
    : null;
  const minVotes = getCrucibleMinVotes({
    totalVotes: entriesWithElo.reduce((sum, entry) => sum + entry.voteCount, 0),
    entryCount: entriesWithElo.length,
  });
  const isPlaced = (entry: (typeof entriesWithElo)[number], index: number) =>
    entry.voteCount >= (minVotesByEntry?.[index] ?? minVotes);
  const byScoreThenEntryTime = (a: (typeof entriesWithElo)[number], b: typeof a) =>
    b.finalScore - a.finalScore || a.createdAt.getTime() - b.createdAt.getTime();
  const placedEntries = entriesWithElo.filter(isPlaced).sort(byScoreThenEntryTime);
  const unplacedEntries = entriesWithElo
    .filter((entry, index) => !isPlaced(entry, index))
    .sort(byScoreThenEntryTime);

  return withPrizes(
    [
      ...placedEntries.map(({ createdAt, ...entry }, index) => ({ ...entry, position: index + 1 })),
      ...unplacedEntries.map(({ createdAt, ...entry }) => ({ ...entry, position: null })),
    ],
    { prizePositions, totalPrizePool }
  );
}

function withPrizes(
  entries: Omit<FinalizedEntry, 'prizePlace' | 'prizeAmount'>[],
  { prizePositions, totalPrizePool }: PrizeContext
): FinalizedEntry[] {
  const placed = entries.flatMap(({ entryId, userId, position }) =>
    position === null ? [] : [{ entryId, userId, position }]
  );
  const winners = new Map(
    getCruciblePrizeWinners({ placed, prizePositions, totalPrizePool }).map((winner) => [
      winner.entryId,
      winner,
    ])
  );
  return entries.map((entry) => {
    const winner = winners.get(entry.entryId);
    return {
      ...entry,
      prizePlace: winner?.prizePlace ?? null,
      prizeAmount: winner?.prizeAmount ?? 0,
    };
  });
}

/** The stored places, paid as stored; this run's ranking supplies only the unplaced rest. */
function withStoredPlaces(
  ranking: FinalizedEntry[],
  places: {
    id: number;
    userId: number;
    score: number;
    voteCount: number;
    position: number | null;
  }[],
  { prizePositions, totalPrizePool }: PrizeContext
): FinalizedEntry[] {
  const placed = new Set(places.map((place) => place.id));
  return withPrizes(
    [
      ...places.map((place) => ({
        entryId: place.id,
        userId: place.userId,
        finalScore: place.score,
        voteCount: place.voteCount,
        position: place.position,
      })),
      ...ranking
        .filter((entry) => !placed.has(entry.entryId))
        .map(({ prizePlace, prizeAmount, ...entry }) => ({ ...entry, position: null })),
    ],
    { prizePositions, totalPrizePool }
  );
}

/**
 * Completed only from Active: past its end nothing else may move it, so a lost claim means a
 * cancel got there first, so the prizes this run awarded are voided.
 */
const claimCrucibleCompletion = async (
  crucibleId: number,
  { prizesAwarded }: { prizesAwarded: boolean }
) => {
  const { count } = await dbWrite.crucible.updateMany({
    where: { id: crucibleId, status: CrucibleStatus.Active },
    data: { status: CrucibleStatus.Completed },
  });
  if (!count)
    logToAxiom({
      type: 'error',
      name: 'crucible-finalize-claim-lost',
      message: `Crucible ${crucibleId} left Active while it was being finalized${
        prizesAwarded ? ' after its prizes were awarded; they have been voided' : ''
      }.`,
      crucibleId,
      prizesAwarded,
    });
  return count > 0;
};

const refundUnawardedSeed = async (
  crucibleId: number,
  seedTransactionId: string,
  reason: 'no-entries' | 'no-prizes-awarded'
) => {
  try {
    await refundCrucibleTransactionOnce({
      externalTransactionIdPrefix: seedTransactionId,
      description:
        reason === 'no-entries'
          ? 'Crucible seeded prize pool refund - no entries'
          : 'Crucible seeded prize pool refund - no prizes awarded',
      crucibleId,
      label: `seeded prize pool for crucible ${crucibleId}`,
      reason,
    });
    return true;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'crucible-seed-refund-failed',
      message: `Failed to refund the seeded prize pool of crucible ${crucibleId} (${reason}): ${
        error instanceof Error ? error.message : String(error)
      }`,
      crucibleId,
      seedTransactionId,
      reason,
    });
    return false;
  }
};

/**
 * Get crucibles that are ready for finalization
 * (Active status with endAt in the past)
 */
/**
 * Opens every scheduled crucible whose start time has passed.
 */
export const activateScheduledCrucibles = async (): Promise<number> => {
  const ready = {
    status: CrucibleStatus.Pending,
    startAt: { lte: new Date() },
    ingestion: CrucibleIngestionStatus.Scanned,
    image: { ingestion: ImageIngestionStatus.Scanned },
  } satisfies Prisma.CrucibleWhereInput;
  const due = await dbWrite.crucible.findMany({
    where: ready,
    select: crucibleStartNotificationSelect,
    // The job runs every minute, so any past this open on the next run.
    take: 100,
  });
  let activated = 0;
  for (const crucible of due) {
    // Re-checked per row: an edit since the read may have moved the start or reset a scan, and a
    // retry or an overlapping run finds it no longer Pending, so it can't notify twice.
    const { count } = await dbWrite.crucible.updateMany({
      where: { id: crucible.id, ...ready },
      data: { status: CrucibleStatus.Active },
    });
    if (count !== 1) continue;
    activated++;
    await notifyCrucibleFollowersOfStart(crucible);
  }
  return activated;
};

const UNSCANNED_VOID_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * A crucible past its start that hasn't passed review can't be seen or entered. A blocked text or
 * cover → cancelled and refunded now; a review still unfinished a day after the last change (its
 * start, or the edit that reset it) → the same, so the creator's Buzz isn't held forever. One with
 * entries passed review before an edit and runs to the end hidden, as user challenges do.
 */
export const voidUnscannedCrucibles = async (now = new Date()): Promise<number[]> => {
  const graceEnded = new Date(now.getTime() - UNSCANNED_VOID_GRACE_MS);
  // The grace is in the query, not only the loop: otherwise a page of crucibles still in their
  // grace would fill the `take` every run and starve the ones past it.
  const unscanned = await dbRead.crucible.findMany({
    where: {
      status: { in: [CrucibleStatus.Pending, CrucibleStatus.Active] },
      startAt: { lte: now },
      entries: { none: {} },
      OR: [
        { ingestion: CrucibleIngestionStatus.Blocked },
        { image: { ingestion: ImageIngestionStatus.Blocked } },
        {
          startAt: { lt: graceEnded },
          updatedAt: { lt: graceEnded },
          OR: [
            { ingestion: { not: CrucibleIngestionStatus.Scanned } },
            { image: { is: null } },
            { image: { ingestion: { not: ImageIngestionStatus.Scanned } } },
          ],
        },
      ],
    },
    select: {
      id: true,
      userId: true,
      ingestion: true,
      startAt: true,
      updatedAt: true,
      image: { select: crucibleCoverScanSelect },
    },
    orderBy: { startAt: 'asc' },
    take: 100,
  });

  const voided: number[] = [];
  for (const { id, userId, ingestion, startAt, updatedAt, image } of unscanned) {
    const blocked =
      ingestion === CrucibleIngestionStatus.Blocked ||
      image?.ingestion === ImageIngestionStatus.Blocked;
    const lastChange = Math.max(startAt?.getTime() ?? 0, updatedAt.getTime());
    if (!blocked && now.getTime() - lastChange <= UNSCANNED_VOID_GRACE_MS) continue;
    try {
      const { failedRefunds, takenDown } = await cancelCrucible({
        id,
        userId: constants.system.user.id,
        isModerator: true,
      });
      voided.push(id);
      if (failedRefunds.length) {
        logToAxiom({
          type: 'error',
          name: 'crucible-unscanned-void-refund-failed',
          message: `Crucible ${id} was cancelled unreviewed but ${failedRefunds.length} refund(s) failed; re-run cancelCrucible to finish.`,
          crucibleId: id,
          failedRefunds,
        });
      }
      if (takenDown) continue; // the takedown told the creator
      const refundNote = failedRefunds.length
        ? 'Your refund is being processed.'
        : 'Your Buzz has been refunded.';
      await createNotification({
        userId,
        category: NotificationCategory.System,
        type: 'system-message',
        key: `crucible-unscanned-cancelled-${id}`,
        details: {
          message: blocked
            ? `Your crucible was cancelled because it violates our Terms of Service. ${refundNote}`
            : `Your crucible was cancelled because we couldn't finish reviewing it. ${refundNote} You can create it again.`,
          url: `/crucibles/${id}`,
        },
      }).catch(() => undefined);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'crucible-unscanned-void',
        message: error instanceof Error ? error.message : String(error),
        crucibleId: id,
      });
    }
  }
  return voided;
};

export const getCruciblesForFinalization = async (): Promise<number[]> => {
  const now = new Date();

  const crucibles = await dbRead.crucible.findMany({
    where: {
      status: CrucibleStatus.Active,
      endAt: {
        lt: now,
      },
    },
    select: {
      id: true,
    },
  });

  return crucibles.map((c) => c.id);
};

// ============================================================================
// Crucible Cancellation
// ============================================================================

/**
 * Result of crucible cancellation
 */
export type CancelCrucibleResult = {
  crucibleId: number;
  refundedEntries: number;
  /** Entrants' money only — the creator's seed is reported separately as `refundedSeed`. */
  totalRefunded: number;
  refundedSeed: number;
  /**
   * How many of the refunds above were already settled before this call, so no money moved for
   * them now. Non-zero on a re-run; without it a second cancel reports the same totals as the
   * first and reads as a second payment.
   */
  alreadySettled: number;
  /**
   * Money still owed. `entryId: null` is a crucible-level refund (the creator's setup fee or
   * seed). A duplicate the ledger rejected is NOT a failure — that money is already back.
   */
  failedRefunds: Array<{ entryId: number | null; userId: number; error: string }>;
  /** A moderator took it down, before or during this cancel: its notices are the takedown's. */
  takenDown?: boolean;
};

/** Safe to re-run: legs an earlier attempt reversed are reported as already settled. */
async function refundCrucibleTransactionOnce({
  externalTransactionIdPrefix,
  description,
  crucibleId,
  label,
  reason = 'cancellation',
}: {
  externalTransactionIdPrefix: string;
  description: string;
  crucibleId: number;
  label: string;
  reason?: string;
}): Promise<'refunded' | 'already-settled'> {
  const { refundedLegs } = await refundAllLegsByPrefix({
    externalTransactionIdPrefix,
    description,
    details: {
      entityId: crucibleId,
      entityType: 'Crucible',
      reason,
    },
  });
  if (refundedLegs > 0) return 'refunded';
  log(`Refund for ${label} already settled; nothing moved`);
  return 'already-settled';
}

const NOT_RUNNING = 'Entries can only be removed while the crucible is running';

/**
 * A moderator takes an entry out of a running crucible and returns its fee. Only while it runs:
 * from its end, finalize owns the pool. The fee goes back before the entry is deleted, so a
 * refund that fails leaves the entry, and its record of what was paid, in place to try again.
 */
/**
 * Publishes the entry-modal posts `submitEntry` scheduled for the crucible's end, and reindexes all of
 * them: images_v6 refused them while future-dated, and the scheduled-publishing sweep neither picks up
 * a post created within its schedule minimum of the end nor refreshes post counts. Fail-soft: the
 * clock still reveals them at the original end.
 */
async function revealCrucibleEntryPosts(entries: { crucibleId: number } | { imageId: number }) {
  const imageFilter =
    'crucibleId' in entries
      ? Prisma.sql`i.id IN (
          SELECT ce."imageId" FROM "CrucibleEntry" ce
          JOIN "Crucible" c ON c.id = ce."crucibleId"
          WHERE ce."crucibleId" = ${entries.crucibleId} AND c."takenDownAt" IS NULL
        )`
      : Prisma.sql`i.id = ${entries.imageId}`;
  try {
    const posts = await dbWrite.$queryRaw<{ id: number; userId: number; hidden: boolean }[]>`
      WITH entry_posts AS (
        SELECT DISTINCT p.id, p."userId", p."publishedAt" > now() AS hidden
        FROM "Image" i
        JOIN "Post" p ON p.id = i."postId"
        WHERE ${imageFilter}
          AND p."publishedAt" IS NOT NULL
          AND (p.metadata->>${CRUCIBLE_ENTRY_DRAFT_METADATA_KEY})::boolean IS TRUE
      ), revealed AS (
        UPDATE "Post" p SET "publishedAt" = now()
        FROM entry_posts e
        WHERE p.id = e.id AND e.hidden
      )
      SELECT id, "userId", hidden FROM entry_posts
    `;
    await afterPostsPublish(posts.map((post) => ({ postId: post.id, userId: post.userId })));
    syncReviewsOfMovedPosts({
      change: 'publish',
      postIds: posts.filter((post) => post.hidden).map((post) => post.id),
      onReviews: (reviews) => refreshHasReceivedReviews(reviews),
    });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'crucible-entry-posts-reveal-failed',
      message: error instanceof Error ? error.message : String(error),
      ...entries,
    });
  }
}

/**
 * A removal from the check review queue, recorded in `CrucibleEntryRemoval`. `onRefund` runs just
 * before the fee refund is attempted: from then on the fee may have been paid back. `resuming` finishes
 * a Remove whose claim is still 'removing', so its refund may already have been paid.
 */
type QueueRemoval = {
  check: CrucibleReviewCheck;
  reasonText?: string;
  onRefund?: () => void;
  resuming?: boolean;
};

type EntryRemover =
  | { role: 'moderator'; userId: number; fromQueue?: QueueRemoval }
  | {
      role: 'owner';
      userId: number;
      reasonText: string;
      // A check flagged the entry: it doesn't use one of the owner's capped removals.
      fromQueue?: QueueRemoval;
    }
  | { role: 'review'; userId: number; reasonText: string };

const OWNER_CAP_REACHED = `You've already removed ${CRUCIBLE_OWNER_REMOVAL_CAP} entries from this crucible, the most an owner can. Ask a moderator to remove any others.`;

export const removeCrucibleEntry = ({
  entryId,
  moderatorId,
}: RemoveCrucibleEntrySchema & { moderatorId: number }) =>
  removeEntry(entryId, { role: 'moderator', userId: moderatorId });

/** The entrant-facing text of an owner's removal reason; 'other' requires a note. */
export function ownerRemovalReasonText(reason: CrucibleOwnerRemovalReason, note?: string) {
  const cleanNote = note ? removeTags(note).trim() : '';
  if (reason === 'other' && !cleanNote)
    throw throwBadRequestError('A reason is required to remove an entry');
  return getCrucibleOwnerRemovalReasonText({ reason, note: cleanNote });
}

/**
 * The crucible's owner removes an entry, at most CRUCIBLE_OWNER_REMOVAL_CAP times per crucible.
 * Everything else, the refund included, is a moderator's removal.
 */
export const removeCrucibleEntryAsOwner = async ({
  entryId,
  ownerId,
  reason,
  note,
}: OwnerRemoveCrucibleEntrySchema & { ownerId: number }) => {
  return removeEntry(entryId, {
    role: 'owner',
    userId: ownerId,
    reasonText: ownerRemovalReasonText(reason, note),
  });
};

/** The AI theme review removes an off-theme entry: a moderator's removal, with its reason shown. */
export const removeCrucibleEntryForThemeReview = ({
  entryId,
  reasonText,
}: {
  entryId: number;
  reasonText: string;
}) => removeEntry(entryId, { role: 'review', userId: constants.system.user.id, reasonText });

/**
 * Removes an entry a check flagged, from the crucible's review queue: the owner's removal (with no
 * cap) when `isOwner`, otherwise a moderator's. Either is recorded in `CrucibleEntryRemoval`.
 */
export const removeCrucibleEntryFromReviewQueue = ({
  entryId,
  userId,
  isOwner,
  check,
  reasonText,
  onRefund,
  resuming,
}: {
  entryId: number;
  userId: number;
  isOwner: boolean;
  check: CrucibleReviewCheck;
  reasonText: string;
  onRefund?: () => void;
  resuming?: boolean;
}) =>
  removeEntry(
    entryId,
    isOwner
      ? { role: 'owner', userId, reasonText, fromQueue: { check, onRefund, resuming } }
      : { role: 'moderator', userId, fromQueue: { check, reasonText, onRefund, resuming } }
  );

async function removeEntry(entryId: number, remover: EntryRemover) {
  const fromQueue = remover.role === 'review' ? undefined : remover.fromQueue;
  const isOwnerRemoval = remover.role === 'owner' && !fromQueue;
  const actor =
    remover.role === 'owner'
      ? { ownerId: remover.userId }
      : remover.role === 'review'
      ? { reviewerId: remover.userId }
      : { moderatorId: remover.userId };
  const moderatorId = remover.userId;
  const entry = await dbWrite.crucibleEntry.findUnique({
    where: { id: entryId },
    select: {
      crucibleId: true,
      userId: true,
      imageId: true,
      buzzTransactionId: true,
      crucible: {
        select: {
          status: true,
          endAt: true,
          entryFee: true,
          name: true,
          ingestion: true,
          textNsfw: true,
          userId: true,
          ownerRemovalCount: true,
        },
      },
    },
  });
  if (!entry) throw throwNotFoundError('Entry not found');
  const { crucible, crucibleId } = entry;
  if (remover.role === 'owner' && crucible.userId !== remover.userId)
    throw throwAuthorizationError('You can only remove entries from your own crucible');
  if (entry.userId === moderatorId) throw throwBadRequestError("You can't remove your own entry");
  // Withdrawing (or deleting the image) forfeits the fee to the pool, so a removal must not refund it.
  // A resumed Remove may already have refunded it, so it must finish and take the fee out of the pool.
  if (entry.imageId === null && !fromQueue?.resuming)
    throw throwBadRequestError('This entry has been withdrawn, so its fee stays in the pool');
  if (crucible.status !== CrucibleStatus.Active || (crucible.endAt && crucible.endAt <= new Date()))
    throw throwBadRequestError(NOT_RUNNING);
  const fee = entry.buzzTransactionId ? crucible.entryFee : 0;

  // An owner's slot is taken before any money moves: a refund can't be taken back, so concurrent
  // removals past the cap must be turned away here, not after they have paid out.
  if (isOwnerRemoval) {
    const reserved = await dbWrite.$executeRaw`
      UPDATE "Crucible"
      SET "ownerRemovalCount" = "ownerRemovalCount" + 1
      WHERE id = ${crucibleId}
        AND status = ${CrucibleStatus.Active}::"CrucibleStatus"
        AND ("endAt" IS NULL OR "endAt" > statement_timestamp())
        AND "ownerRemovalCount" < ${CRUCIBLE_OWNER_REMOVAL_CAP}
    `;
    if (!reserved) {
      const [row] = await dbWrite.$queryRaw<{ capped: boolean }[]>`
        SELECT "ownerRemovalCount" >= ${CRUCIBLE_OWNER_REMOVAL_CAP} AS capped
        FROM "Crucible" WHERE id = ${crucibleId}
      `;
      throw throwBadRequestError(row?.capped ? OWNER_CAP_REACHED : NOT_RUNNING);
    }
  }
  const releaseSlot = async () => {
    if (!isOwnerRemoval) return;
    try {
      await dbWrite.$executeRaw`
        UPDATE "Crucible"
        SET "ownerRemovalCount" = GREATEST("ownerRemovalCount" - 1, 0)
        WHERE id = ${crucibleId}
      `;
    } catch (releaseError) {
      logToAxiom({
        type: 'error',
        name: 'crucible-entry-removal-slot-release-failed',
        message: `Entry ${entryId} was kept but the owner removal it reserved on crucible ${crucibleId} wasn't given back: ${
          releaseError instanceof Error ? releaseError.message : String(releaseError)
        }`,
        crucibleId,
        entryId,
        ...actor,
      });
    }
  };

  if (entry.buzzTransactionId) {
    fromQueue?.onRefund?.();
    try {
      await refundCrucibleTransactionOnce({
        externalTransactionIdPrefix: entry.buzzTransactionId,
        description: getCrucibleTransactionDescription(
          'Crucible entry fee refund - entry removed',
          crucible
        ),
        crucibleId,
        label: `removed entry ${entryId}`,
        reason: 'entry-removed',
      });
    } catch (error) {
      await releaseSlot();
      logToAxiom({
        type: 'error',
        name: 'crucible-entry-removal-refund-failed',
        message: `Entry ${entryId} was kept because its fee ${
          entry.buzzTransactionId
        } could not be refunded: ${error instanceof Error ? error.message : String(error)}`,
        crucibleId,
        entryId,
        ...actor,
        buzzTransactionId: entry.buzzTransactionId,
      });
      throw throwBadRequestError(
        fromQueue
          ? "The entry fee couldn't be refunded yet. The removal will finish shortly."
          : "The entry fee couldn't be refunded, so the entry was kept. Try again in a moment."
      );
    }
  }

  let ended = false;
  try {
    await dbWrite.$transaction(async (tx) => {
      // Holds the crucible row, so finalize can't rank the entry while it's being removed.
      const running = await tx.$executeRaw`
        UPDATE "Crucible"
        SET "prizePool" = "prizePool" - ${fee}
        WHERE id = ${crucibleId}
          AND status = ${CrucibleStatus.Active}::"CrucibleStatus"
          AND ("endAt" IS NULL OR "endAt" > statement_timestamp())
      `;
      if (!running) {
        ended = true;
        throw throwBadRequestError(NOT_RUNNING);
      }
      await tx.crucibleEntry.delete({ where: { id: entryId } });
      if (fromQueue)
        await tx.crucibleEntryRemoval.create({
          data: {
            crucibleId,
            entryId,
            entrantId: entry.userId,
            removerId: remover.userId,
            role: remover.role,
            checkFlagged: true,
            check: fromQueue.check,
            reason: remover.role === 'owner' ? remover.reasonText : fromQueue.reasonText,
            refundedAmount: fee,
          },
          select: { id: true },
        });
    });
  } catch (error) {
    await releaseSlot();
    // Ended between the check above and here: the fee is back with the entrant, but the entry
    // still counts toward the pool finalize pays out.
    if (ended && fee)
      logToAxiom({
        type: 'error',
        name: 'crucible-entry-removal-raced-end',
        message: `Entry ${entryId}'s fee was refunded but the crucible ended before it was removed, so the pool still counts it.`,
        crucibleId,
        entryId,
        ...actor,
        buzzTransactionId: entry.buzzTransactionId,
      });
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
      throw throwNotFoundError('Entry not found');
    throw error;
  }

  if (entry.imageId) await revealCrucibleEntryPosts({ imageId: entry.imageId });
  await revokeCrucibleEntry({ entryId, crucibleId, userId: entry.userId });

  logToAxiom({
    type: 'info',
    name: 'crucible-entry-removed',
    crucibleId,
    entryId,
    entrantId: entry.userId,
    ...actor,
    refundedAmount: fee,
    payload: fromQueue ? { checkFlagged: true, check: fromQueue.check } : undefined,
  });
  sendCrucibleNotification({
    userId: entry.userId,
    type: 'crucible-entry-removed',
    category: NotificationCategory.System,
    key: `crucible-entry-removed:${entryId}`,
    details: {
      crucibleId,
      crucibleName: getCruciblePublishableName(crucible),
      refundedAmount: fee,
      ...(remover.role !== 'moderator' && { removedBy: remover.role, reason: remover.reasonText }),
    },
  });

  return { entryId, crucibleId, refundedAmount: fee };
}

/**
 * The entrant takes back their own entry. Unlike a moderator's removal there is no refund: the row
 * stays with its fee, so the pool keeps it and a later entry in the freed slot is paid again.
 */
export const withdrawCrucibleEntry = async ({
  entryId,
  userId,
}: WithdrawCrucibleEntrySchema & { userId: number }) => {
  const entry = await dbWrite.crucibleEntry.findUnique({
    where: { id: entryId },
    select: { crucibleId: true, userId: true, imageId: true },
  });
  if (!entry || entry.userId !== userId || entry.imageId === null)
    throw throwNotFoundError('Entry not found');
  const { crucibleId, imageId } = entry;

  const withdrawn = await dbWrite.$transaction(async (tx) => {
    // Holds the crucible row, so finalize can't rank the entry while it's being withdrawn.
    const running = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM "Crucible"
      WHERE id = ${crucibleId}
        AND status = ${CrucibleStatus.Active}::"CrucibleStatus"
        AND ("endAt" IS NULL OR "endAt" > statement_timestamp())
      FOR UPDATE
    `;
    if (!running.length) throw throwBadRequestError(NOT_RUNNING);
    // Not while the review queue is removing it: that Remove refunds the fee a withdrawal forfeits.
    const count = await tx.$executeRaw`
      UPDATE "CrucibleEntry" SET "imageId" = NULL
      WHERE id = ${entryId} AND "userId" = ${userId} AND "imageId" IS NOT NULL
        AND "referenceDetail" -> 'flag' -> 'review' ->> 'state' IS DISTINCT FROM 'removing'
        AND "referenceDetail" -> 'themeFlag' -> 'review' ->> 'state' IS DISTINCT FROM 'removing'
    `;
    return count > 0;
  });
  if (!withdrawn) throw throwNotFoundError('Entry not found');

  // Back to the entrant's drafts rather than public at the end: they took the entry back, and the
  // image can be entered again at once.
  await hideCrucibleEntryPosts({ imageId });
  await revokeCrucibleEntry({ entryId, crucibleId, userId });

  logToAxiom({
    type: 'info',
    name: 'crucible-entry-withdrawn',
    crucibleId,
    entryId,
    userId,
    imageId,
  });

  return { entryId, crucibleId };
};

/** Keyed per crucible, so a re-run reaches only entrants whose refund was still pending. */
const notifyEntrantsOfCancellation = (
  crucible: CrucibleNameScan & { id: number; userId: number; entries: { userId: number }[] },
  failedRefunds: CancelCrucibleResult['failedRefunds']
) => {
  const pending = new Set(failedRefunds.filter((f) => f.entryId !== null).map((f) => f.userId));
  const entrants = [...new Set(crucible.entries.map((e) => e.userId))].filter(
    (userId) => userId !== crucible.userId
  );
  const details = { crucibleId: crucible.id, crucibleName: getCruciblePublishableName(crucible) };
  const settled = entrants.filter((userId) => !pending.has(userId));
  const owed = entrants.filter((userId) => pending.has(userId));
  if (settled.length)
    sendCrucibleNotification({
      userIds: settled,
      type: 'crucible-cancelled',
      category: NotificationCategory.System,
      key: `crucible-cancelled:${crucible.id}`,
      details: { ...details, refundPending: false },
    });
  if (owed.length)
    sendCrucibleNotification({
      userIds: owed,
      type: 'crucible-cancelled',
      category: NotificationCategory.System,
      key: `crucible-cancelled-pending:${crucible.id}`,
      details: { ...details, refundPending: true },
    });
};

/**
 * Pending, or Active while it can't be paying out: before its end, or with nobody entered. Past its
 * end an Active crucible belongs to finalize, and cancelling it then would refund the pool it pays
 * prizes from. `ownerId` limits the claim to that owner's crucible before it starts.
 */
export const claimCrucibleCancellation = async (
  id: number,
  { ownerId }: { ownerId?: number } = {}
) => {
  const { count } = await dbWrite.crucible.updateMany({
    where: {
      id,
      ...(ownerId !== undefined
        ? { userId: ownerId, status: CrucibleStatus.Pending }
        : {
            OR: [
              { status: CrucibleStatus.Pending },
              {
                status: CrucibleStatus.Active,
                OR: [{ endAt: null }, { endAt: { gt: new Date() } }, { entries: { none: {} } }],
              },
            ],
          }),
    },
    data: { status: CrucibleStatus.Cancelled },
  });
  return count > 0;
};

const cancelledCrucibleSelect = {
  id: true,
  name: true,
  ingestion: true,
  textNsfw: true,
  userId: true, // Creator: receives the setup-fee and seed refunds
  status: true,
  entryFee: true,
  buzzTransactionId: true, // Creator setup fee transaction
  seededPrizePool: true,
  seedTransactionId: true,
  takenDownAt: true,
  takedownReason: true,
  takedownRefundsCreator: true,
  entries: {
    select: {
      id: true,
      userId: true,
      buzzTransactionId: true,
    },
  },
} satisfies Prisma.CrucibleSelect;
type CancelledCrucible = Prisma.CrucibleGetPayload<{ select: typeof cancelledCrucibleSelect }>;

/**
 * Returns the payments a cancelled crucible took. Each refund is keyed, so the ledger rejects a
 * duplicate rather than paying twice, and a re-run finishes only what failed.
 */
async function refundCancelledCrucible(
  crucible: CancelledCrucible,
  { refundCreator, cause }: { refundCreator: boolean; cause: 'cancelled' | 'removed' }
) {
  const { id } = crucible;
  let refundedEntries = 0;
  let totalRefunded = 0;
  let alreadySettled = 0;
  const failedRefunds: CancelCrucibleResult['failedRefunds'] = [];

  // Refund entry fees in parallel with concurrency limit of 10
  // This prevents timeout issues with large crucibles while avoiding overwhelming the system
  const limit = plimit(10);
  const refundResults = await Promise.allSettled(
    crucible.entries
      .filter((entry) => entry.buzzTransactionId !== null) // Only process entries with transaction IDs
      .map((entry) =>
        limit(async () => {
          try {
            const settled = await refundCrucibleTransactionOnce({
              externalTransactionIdPrefix: entry.buzzTransactionId!,
              description: getCrucibleTransactionDescription(
                `Crucible entry fee refund - crucible ${cause}`,
                crucible
              ),
              crucibleId: crucible.id,
              label: `entry ${entry.id} for user ${entry.userId}`,
            });

            if (settled === 'refunded') {
              log(`Refunded entry ${entry.id} for user ${entry.userId}: ${crucible.entryFee} Buzz`);
            }

            return { success: true, entry, settled };
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            log(`Failed to refund entry ${entry.id} for user ${entry.userId}: ${errorMessage}`);

            return {
              success: false,
              entry,
              error: errorMessage,
            };
          }
        })
      )
  );

  for (const result of refundResults) {
    if (result.status === 'fulfilled') {
      const refundResult = result.value;
      if (refundResult.success) {
        refundedEntries++;
        totalRefunded += crucible.entryFee;
        if (refundResult.settled === 'already-settled') alreadySettled++;
      } else {
        failedRefunds.push({
          entryId: refundResult.entry.id,
          userId: refundResult.entry.userId,
          error: refundResult.error!,
        });
      }
    }
  }

  let creatorSetupFeeRefunded = false;
  let refundedSeed = 0;
  if (refundCreator) {
    if (crucible.buzzTransactionId) {
      try {
        const settled = await refundCrucibleTransactionOnce({
          externalTransactionIdPrefix: crucible.buzzTransactionId,
          description: `Crucible creator setup fee refund - crucible ${cause}`,
          crucibleId: crucible.id,
          label: `creator setup fee for crucible ${id}`,
        });
        creatorSetupFeeRefunded = true;
        if (settled === 'already-settled') alreadySettled++;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log(`Failed to refund creator setup fee for crucible ${id}: ${errorMessage}`);
        failedRefunds.push({ entryId: null, userId: crucible.userId, error: errorMessage });
      }
    } else {
      log(`No creator setup fee to refund for crucible ${id} (free crucible or legacy)`);
    }

    // Return the creator's seeded prize pool. Guarded on the stored prefix rather than the amount:
    // a prefix matching no transaction makes the refund 404, and an unseeded crucible has no prefix.
    if (crucible.seedTransactionId) {
      try {
        const settled = await refundCrucibleTransactionOnce({
          externalTransactionIdPrefix: crucible.seedTransactionId,
          description: `Crucible seeded prize pool refund - crucible ${cause}`,
          crucibleId: crucible.id,
          label: `seeded prize pool for crucible ${id}`,
        });
        refundedSeed = crucible.seededPrizePool;
        if (settled === 'already-settled') alreadySettled++;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log(`Failed to refund seeded prize pool for crucible ${id}: ${errorMessage}`);
        failedRefunds.push({ entryId: null, userId: crucible.userId, error: errorMessage });
      }
    }
  }

  // Clean up Redis ELO data (set short TTL for eventual cleanup)
  await crucibleEloRedis.setTTL(id, 24 * 60 * 60); // 24 hours

  return {
    crucibleId: id,
    refundedEntries,
    totalRefunded,
    refundedSeed,
    alreadySettled,
    failedRefunds,
    creatorSetupFeeRefunded,
  };
}

/**
 * Cancel a crucible and return every payment it took. Safe to re-run, and re-running is the
 * supported way to finish a cancel whose refunds did not all land: the status claim happens first,
 * and each refund is keyed so the ledger rejects a duplicate rather than paying twice.
 */
export const cancelCrucible = async ({
  id,
  userId,
  isModerator,
}: CancelCrucibleSchema & {
  userId: number;
  isModerator: boolean;
}): Promise<CancelCrucibleResult> => {
  // Claimed before any money moves. An interrupted cancel then leaves a stopped crucible with
  // refunds owed (listed in `failedRefunds`, fixed by calling again) rather than an Active one still
  // taking entries from people who were just refunded.
  const claimed = await claimCrucibleCancellation(id, isModerator ? {} : { ownerId: userId });

  // The primary, after the claim: the entries to refund include any that landed just before it.
  const crucible = await dbWrite.crucible.findUnique({
    where: { id },
    select: cancelledCrucibleSelect,
  });

  if (!crucible) {
    throw throwNotFoundError('Crucible not found');
  }

  // A moderator may re-run an already Cancelled one: the refunds below are idempotent, and that
  // is how a partly refunded cancel gets finished.
  if (!claimed) {
    // Before start nobody can have entered, so an owner's cancel only returns their own Buzz.
    if (!isModerator)
      throw throwAuthorizationError('Only moderators can cancel a crucible once it has started');
    if (crucible.status === CrucibleStatus.Completed)
      throw throwBadRequestError('Cannot cancel a completed crucible');
    if (crucible.status !== CrucibleStatus.Cancelled)
      throw throwBadRequestError(
        'This crucible has ended and its results are being finalized, so it can no longer be cancelled'
      );
  }

  // Taken down: finish its refunds on the takedown's terms, and leave its posts and notices to it.
  const takenDownFirst = !!crucible.takenDownAt;
  const { creatorSetupFeeRefunded, ...refunds } = await refundCancelledCrucible(crucible, {
    refundCreator: takenDownFirst ? crucible.takedownRefundsCreator : true,
    cause: takenDownFirst ? 'removed' : 'cancelled',
  });

  // Read again: a takedown can land while the refunds run. The reveal checks it in its own SQL.
  const takenDown =
    takenDownFirst ||
    !!(await dbWrite.crucible.findUnique({ where: { id }, select: { takenDownAt: true } }))
      ?.takenDownAt;
  if (!takenDown) notifyEntrantsOfCancellation(crucible, refunds.failedRefunds);
  if (!takenDownFirst) await revealCrucibleEntryPosts({ crucibleId: id });
  const result = { ...refunds, takenDown };

  log(
    `Cancelled crucible ${id}: ${result.refundedEntries} entries refunded, ${result.totalRefunded} Buzz total, ${result.failedRefunds.length} failed, setup fee refunded: ${creatorSetupFeeRefunded}`
  );

  return result;
};

export type TakeDownCrucibleResult = CancelCrucibleResult & {
  creatorFunds: 'refunded' | 'pending' | 'forfeited' | 'held' | 'none';
};

const TAKE_DOWN_FINALIZING =
  'This crucible has ended and its results are being finalized; take it down once they are';

/**
 * A moderator removes a crucible: it stops like a cancel, its page is gone for everyone but
 * moderators, and the owner is told the reason. Nothing is deleted. Safe to re-run to finish
 * refunds; a re-run keeps the first reason. A Completed crucible is hidden only: its prizes are
 * paid and nothing is clawed back.
 */
export const takeDownCrucible = async ({
  id,
  reason,
  releaseCreatorFunds = false,
  moderatorId,
}: TakeDownCrucibleSchema & { moderatorId: number }): Promise<TakeDownCrucibleResult> => {
  if (releaseCreatorFunds && CRUCIBLE_TAKEDOWN_CREATOR_FUNDS !== 'hold')
    throw throwBadRequestError('There are no held creator funds to release');

  // Claimed before any money moves, as in cancel. An Active crucible past its end belongs to
  // finalize even with no entries: finalize returns an unawarded seed whatever the policy says.
  const [claim] = await dbWrite.$queryRaw<{ previousStatus: CrucibleStatus }[]>`
    WITH previous AS (
      SELECT id, status FROM "Crucible" WHERE id = ${id} FOR UPDATE
    )
    UPDATE "Crucible" c
    SET "takenDownAt" = now(),
        "takenDownById" = ${moderatorId},
        "takedownReason" = ${reason},
        -- A cancel before the takedown already committed to refunding the creator.
        "takedownRefundsCreator" = previous.status = ${CrucibleStatus.Cancelled}::"CrucibleStatus"
          OR ${CRUCIBLE_TAKEDOWN_CREATOR_FUNDS === 'refund'},
        status = CASE WHEN c.status = ${CrucibleStatus.Completed}::"CrucibleStatus" THEN c.status
                      ELSE ${CrucibleStatus.Cancelled}::"CrucibleStatus" END
    FROM previous
    WHERE c.id = previous.id
      AND c."takenDownAt" IS NULL
      AND (
        c.status <> ${CrucibleStatus.Active}::"CrucibleStatus"
        OR c."endAt" IS NULL
        OR c."endAt" > statement_timestamp()
      )
    RETURNING previous.status AS "previousStatus"
  `;
  const claimed = !!claim;
  if (releaseCreatorFunds)
    await dbWrite.$executeRaw`
      UPDATE "Crucible" SET "takedownRefundsCreator" = true
      WHERE id = ${id} AND "takenDownAt" IS NOT NULL
    `;

  const crucible = await dbWrite.crucible.findUnique({
    where: { id },
    select: cancelledCrucibleSelect,
  });
  if (!crucible) throw throwNotFoundError('Crucible not found');
  if (!crucible.takenDownAt) throw throwBadRequestError(TAKE_DOWN_FINALIZING);

  const completed = crucible.status === CrucibleStatus.Completed;
  const refundCreator = !completed && crucible.takedownRefundsCreator;
  const hasCreatorFunds = !!(crucible.buzzTransactionId || crucible.seedTransactionId);

  const { creatorSetupFeeRefunded, ...result } = completed
    ? {
        crucibleId: id,
        refundedEntries: 0,
        totalRefunded: 0,
        refundedSeed: 0,
        alreadySettled: 0,
        failedRefunds: [],
        creatorSetupFeeRefunded: false,
      }
    : await refundCancelledCrucible(crucible, { refundCreator, cause: 'removed' });

  const creatorFunds: TakeDownCrucibleResult['creatorFunds'] =
    completed || !hasCreatorFunds
      ? 'none'
      : refundCreator
      ? result.failedRefunds.some((f) => f.entryId === null)
        ? 'pending'
        : 'refunded'
      : CRUCIBLE_TAKEDOWN_CREATOR_FUNDS === 'hold'
      ? 'held'
      : 'forfeited';

  await trackModActivity(moderatorId, {
    entityType: 'crucible',
    activity: 'takeDown',
    entityId: id,
  });

  if (!completed) await hideCrucibleEntryPosts({ crucibleId: id });
  // A release whose refund failed sends nothing, so the retry that lands can still say so.
  if (!releaseCreatorFunds || creatorFunds === 'refunded')
    notifyOfTakedown(crucible, {
      creatorFunds,
      released: releaseCreatorFunds,
      entrantRefunds: completed ? 'none' : 'refunded',
      failedRefunds: result.failedRefunds,
    });

  logToAxiom({
    type: 'info',
    name: 'crucible-taken-down',
    crucibleId: id,
    moderatorId,
    rerun: !claimed,
    creatorFunds,
    refundedEntries: result.refundedEntries,
    totalRefunded: result.totalRefunded,
    refundedSeed: result.refundedSeed,
    creatorSetupFeeRefunded,
    failedRefunds: result.failedRefunds.length,
  });

  return { ...result, creatorFunds };
};

/**
 * Entry-modal posts `submitEntry` scheduled for the crucible's end go back to drafts instead of
 * publishing on their own when that end comes. Posts already public are left alone.
 */
async function hideCrucibleEntryPosts(entries: { crucibleId: number } | { imageId: number }) {
  const imageFilter =
    'crucibleId' in entries
      ? Prisma.sql`i.id IN (
          SELECT ce."imageId" FROM "CrucibleEntry" ce WHERE ce."crucibleId" = ${entries.crucibleId}
        )`
      : Prisma.sql`i.id = ${entries.imageId}`;
  const source =
    'crucibleId' in entries
      ? `taken-down crucible ${entries.crucibleId}`
      : `the entry withdrawn with image ${entries.imageId}`;
  let posts: { id: number; userId: number }[];
  try {
    posts = await dbWrite.$queryRaw<{ id: number; userId: number }[]>`
      UPDATE "Post" p SET "publishedAt" = NULL
      FROM "Image" i
      WHERE p.id = i."postId"
        AND ${imageFilter}
        AND p."publishedAt" > now()
        AND (p.metadata->>${CRUCIBLE_ENTRY_DRAFT_METADATA_KEY})::boolean IS TRUE
      RETURNING p.id, p."userId"
    `;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'crucible-entry-posts-hide-failed',
      message: `Entry posts of ${source} will publish at the crucible's end: ${
        error instanceof Error ? error.message : String(error)
      }`,
      ...entries,
    });
    return;
  }
  if (!posts.length) return;

  // Indexed at submit as published from the old end, so the feeds would show them from then on. A
  // re-run finds these posts already drafted, so a failure here is only fixed by a reindex.
  const postIds = posts.map((post) => post.id);
  try {
    await afterPostsUnpublish(posts.map((post) => ({ postId: post.id, userId: post.userId })));
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'crucible-entry-posts-unindex-failed',
      message: `Entry posts of ${source} are drafts but their images may still be in search; reindex them: ${
        error instanceof Error ? error.message : String(error)
      }`,
      ...entries,
      postIds,
    });
  }
}

/** Keyed per crucible, so a re-run reaches only those not yet told. Entrants never get the reason. */
const notifyOfTakedown = (
  crucible: CancelledCrucible,
  {
    creatorFunds,
    released,
    entrantRefunds,
    failedRefunds,
  }: {
    creatorFunds: TakeDownCrucibleResult['creatorFunds'];
    released: boolean;
    entrantRefunds: 'refunded' | 'none';
    failedRefunds: CancelCrucibleResult['failedRefunds'];
  }
) => {
  const crucibleName = getCruciblePublishableName(crucible);
  sendCrucibleNotification({
    userId: crucible.userId,
    type: 'crucible-taken-down',
    category: NotificationCategory.System,
    key: `crucible-taken-down${released ? '-released' : ''}:${crucible.id}`,
    details: {
      crucibleId: crucible.id,
      crucibleName,
      reason: crucible.takedownReason,
      creatorFunds,
    },
  });

  const pending = new Set(failedRefunds.filter((f) => f.entryId !== null).map((f) => f.userId));
  const entrants = [...new Set(crucible.entries.map((e) => e.userId))].filter(
    (userId) => userId !== crucible.userId
  );
  const details = { crucibleId: crucible.id, crucibleName };
  const settled = entrants.filter((userId) => !pending.has(userId));
  const owed = entrants.filter((userId) => pending.has(userId));
  if (settled.length)
    sendCrucibleNotification({
      userIds: settled,
      type: 'crucible-removed',
      category: NotificationCategory.System,
      key: `crucible-removed:${crucible.id}`,
      details: { ...details, refundPending: false, refunded: entrantRefunds === 'refunded' },
    });
  if (owed.length)
    sendCrucibleNotification({
      userIds: owed,
      type: 'crucible-removed',
      category: NotificationCategory.System,
      key: `crucible-removed-pending:${crucible.id}`,
      details: { ...details, refundPending: true, refunded: true },
    });
};

// ============================================================================
// User Crucible Stats
// ============================================================================

const userBuzzWonKey = (userId: number) =>
  `${REDIS_KEYS.CRUCIBLE.USER_BUZZ_WON}:${userId}` as RedisKeyTemplateCache;

/**
 * Awarded prizes count toward Buzz Won before they are claimed, so finalize drops the cache.
 * `redis.del` (forced refetch) is deliberate, not `bustFetchThroughCache` (stale-while-revalidate).
 */
const bustUserBuzzWon = (userIds: number[]) =>
  Promise.all([...new Set(userIds)].map((id) => redis.del(userBuzzWonKey(id)))).catch((error) =>
    log(`Failed to bust Buzz Won cache: ${error instanceof Error ? error.message : String(error)}`)
  );

/**
 * Get user's crucible stats for the discovery page welcome section.
 *
 * Participation counts every crucible the user entered while it was running or has ended;
 * results (Buzz won, win rate, finishes) come from ended crucibles only. Cancelled crucibles are
 * refunded and pending ones are not open for entries, so neither counts.
 */
export const getUserCrucibleStats = async ({
  userId,
}: {
  userId: number;
}): Promise<{
  cruciblesEntered: number;
  /** Ended crucibles entered: the denominator of the win rate. */
  cruciblesEnded: number;
  /** Ended crucibles in which the user took a prize of more than 0 Buzz. */
  cruciblesWon: number;
  buzzWon: number;
  bestFinish: { position: number; fieldSize: number } | null;
  avgFinishTopPercent: number | null;
  votesCast: number;
}> => {
  const [entries, votesCast, buzzWon] = await Promise.all([
    dbRead.crucibleEntry.findMany({
      where: {
        userId,
        crucible: { status: { in: [CrucibleStatus.Active, CrucibleStatus.Completed] } },
      },
      select: {
        id: true,
        position: true,
        crucibleId: true,
        crucible: {
          select: {
            status: true,
            prizePositions: true,
            entryFee: true,
            seededPrizePool: true,
          },
        },
      },
    }),
    getUserVoteCount(userId),
    getUserBuzzWon(userId),
  ]);

  const cruciblesEntered = new Set(entries.map((e) => e.crucibleId)).size;
  const ended = entries.filter((e) => e.crucible.status === CrucibleStatus.Completed);
  const cruciblesById = new Map(ended.map((e) => [e.crucibleId, e.crucible]));
  const cruciblesEnded = cruciblesById.size;
  const placedCrucibleIds = [
    ...new Set(ended.filter((e) => e.position !== null).map((e) => e.crucibleId)),
  ];
  const [placed, paidEntryCounts] = placedCrucibleIds.length
    ? await Promise.all([
        getPlacedEntries(placedCrucibleIds),
        getPaidEntryCounts(placedCrucibleIds),
      ])
    : [[], new Map<number, number>()];
  const placedByCrucible = new Map<number, typeof placed>();
  for (const row of placed) {
    const rows = placedByCrucible.get(row.crucibleId);
    if (rows) rows.push(row);
    else placedByCrucible.set(row.crucibleId, [row]);
  }

  let cruciblesWon = 0;
  const finishes: { rank: number; field: number }[] = [];
  for (const crucibleId of placedCrucibleIds) {
    const crucible = cruciblesById.get(crucibleId);
    const crucibleRows = placedByCrucible.get(crucibleId) ?? [];
    // Counted as finalize pays: a place whose share of the pool comes to 0 Buzz is not a prize.
    const winners = getCruciblePrizeWinners({
      placed: crucibleRows,
      prizePositions: parsePrizePositions(crucible?.prizePositions),
      totalPrizePool: getCrucibleTotalPrizePool({
        entryFee: crucible?.entryFee ?? 0,
        paidEntryCount: paidEntryCounts.get(crucibleId) ?? 0,
        seededPrizePool: crucible?.seededPrizePool ?? 0,
      }),
    });
    if (winners.some((winner) => winner.userId === userId && isPaidPrize(winner))) cruciblesWon++;
    const finish = getCreatorFinish({ placed: crucibleRows, userId });
    if (finish) finishes.push(finish);
  }

  // Best rank wins; between equal ranks the bigger field is the better result.
  const best = finishes.reduce<{ rank: number; field: number } | null>(
    (top, finish) =>
      !top || finish.rank < top.rank || (finish.rank === top.rank && finish.field > top.field)
        ? finish
        : top,
    null
  );

  return {
    cruciblesEntered,
    cruciblesEnded,
    cruciblesWon,
    buzzWon,
    bestFinish: best ? { position: best.rank, fieldSize: best.field } : null,
    avgFinishTopPercent: getAverageFinishTopPercent(finishes),
    votesCast,
  };
};

/**
 * Gross prize Buzz from the Prize table, claimed or not. Buzz transactions live in an external
 * service, so there is no ledger table to sum. Cached; finalize busts it.
 */
const getUserBuzzWon = (userId: number) =>
  fetchThroughCache(
    userBuzzWonKey(userId),
    async () => {
      const { _sum } = await dbRead.prize.aggregate({
        where: { userId, sourceType: PrizeSourceType.Crucible, voidedAt: null },
        _sum: { amount: true },
      });
      return _sum.amount ?? 0;
    },
    { ttl: CacheTTL.hour }
  );

// ============================================================================
// User Active Crucibles
// ============================================================================

/**
 * Format time remaining until end date
 */
function formatTimeRemaining(endAt: Date): string {
  const now = new Date();
  const diffMs = endAt.getTime() - now.getTime();

  if (diffMs <= 0) return 'Ended';

  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) {
    return `${diffDays} day${diffDays === 1 ? '' : 's'}`;
  }

  if (diffHours > 0) {
    return `${diffHours} hour${diffHours === 1 ? '' : 's'}`;
  }

  const diffMinutes = Math.floor(diffMs / (1000 * 60));
  return `${diffMinutes} min${diffMinutes === 1 ? '' : 's'}`;
}

/**
 * Get user's active crucibles they have entries in
 *
 * Returns crucibles with:
 * - Basic crucible info (id, name, cover image)
 * - User's current position (best position among their entries)
 * - Prize pool (total entry fees)
 * - Time remaining
 */
export const getUserActiveCrucibles = async ({
  userId,
  blockedCreatorIds,
  site,
  asOwner = false,
  asModerator = false,
}: {
  userId: number;
  blockedCreatorIds?: number[];
  /** The viewer reads on a session or full-access key, so their own held cover is served. */
  asOwner?: boolean;
  /** `actsAsModerator(ctx)`: a cover whose only hold is a 'minor' review is served. */
  asModerator?: boolean;
  /** Required so no caller can serve green without its ceiling. */
  site: { isGreen: boolean; isModerator: boolean };
}): Promise<
  Array<{
    id: number;
    name: string;
    prizePool: number;
    timeRemaining: string;
    endAt: Date | null;
    position: number | null;
    imageUrl: string | null;
  }>
> => {
  // Get all entries for this user in active crucibles
  const entries = await dbRead.crucibleEntry.findMany({
    where: {
      userId,
      crucible: {
        status: CrucibleStatus.Active,
      },
    },
    select: {
      id: true,
      position: true,
      crucibleId: true,
      crucible: {
        select: {
          id: true,
          userId: true,
          name: true,
          entryFee: true,
          seededPrizePool: true,
          endAt: true,
          nsfwLevel: true,
          textNsfw: true,
          ingestion: true,
          image: {
            select: {
              url: true,
              modelRestricted: true,
              userId: true,
              blockedFor: true,
              minor: true,
              acceptableMinor: true,
              poi: true,
              ...crucibleCoverScanSelect,
            },
          },
          _count: {
            select: {
              entries: true,
            },
          },
        },
      },
    },
    orderBy: {
      crucible: {
        endAt: 'asc', // Closest to ending first
      },
    },
  });

  if (entries.length === 0) {
    return [];
  }

  const paidEntryCounts = await getPaidEntryCounts([
    ...new Set(entries.map(({ crucibleId }) => crucibleId)),
  ]);

  // Group entries by crucible and find best position
  const crucibleMap = new Map<
    number,
    {
      id: number;
      name: string;
      prizePool: number;
      timeRemaining: string;
      endAt: Date | null;
      position: number | null;
      imageUrl: string | null;
    }
  >();

  for (const entry of entries) {
    if (
      isCrucibleBlockedForViewer(entry.crucible, { blockedCreatorIds }) ||
      isCrucibleHiddenByScan(entry.crucible, { viewerId: userId }) ||
      isCrucibleOffSite(entry.crucible, { viewerId: userId, ...site })
    )
      continue;
    const crucibleId = entry.crucibleId;
    const existing = crucibleMap.get(crucibleId);

    // Calculate best position for this crucible
    const currentBestPosition = existing?.position ?? null;
    let newBestPosition = currentBestPosition;

    if (entry.position !== null) {
      if (currentBestPosition === null || entry.position < currentBestPosition) {
        newBestPosition = entry.position;
      }
    }

    // Only add/update if not already in map or we have a better position
    if (!existing || newBestPosition !== currentBestPosition) {
      const prizePool = getCrucibleTotalPrizePool({
        entryFee: entry.crucible.entryFee,
        paidEntryCount: paidEntryCounts.get(crucibleId) ?? 0,
        seededPrizePool: entry.crucible.seededPrizePool,
      });
      const timeRemaining = entry.crucible.endAt
        ? formatTimeRemaining(entry.crucible.endAt)
        : 'No end date';

      crucibleMap.set(crucibleId, {
        id: entry.crucible.id,
        name: entry.crucible.name,
        prizePool,
        timeRemaining,
        endAt: entry.crucible.endAt,
        position: newBestPosition,
        // On green the ceiling holds for the host too, as on the crucible's own cards.
        imageUrl:
          !entry.crucible.image ||
          !isImageServable(entry.crucible.image, userId, servableView({ asOwner, asModerator })) ||
          isCrucibleImageWithheld(entry.crucible.image, {
            ownerId: entry.crucible.userId,
            viewerId: userId,
            isModerator: asModerator,
          }) ||
          (site.isGreen && isImageHiddenFromGreenViewer(entry.crucible.image.nsfwLevel, userId))
            ? null
            : entry.crucible.image.url,
      });
    }
  }

  // Convert to array and sort by endAt (closest first)
  return Array.from(crucibleMap.values()).sort((a, b) => {
    if (!a.endAt) return 1;
    if (!b.endAt) return -1;
    return a.endAt.getTime() - b.endAt.getTime();
  });
};

// ============================================================================
// Featured Crucible
// ============================================================================

/**
 * Get the featured crucible for the discovery page
 *
 * Returns the active crucible with the highest prize pool (entry fee * entries count).
 * This will be displayed as a prominent hero card on the discovery page.
 *
 * Returns null if no active crucibles exist.
 */
export const getFeaturedCrucible = async ({
  excludedUserIds = [],
  browsingLevel,
  isGreen = false,
  isLoggedIn = false,
}: {
  excludedUserIds?: number[];
  browsingLevel?: number;
  isGreen?: boolean;
  isLoggedIn?: boolean;
} = {}): Promise<{
  id: number;
  name: string;
  description: string;
  prizePool: number;
  timeRemaining: string;
  entriesCount: number;
  imageUrl: string | null;
  buzzType: 'green' | 'yellow';
} | null> => {
  const effectiveLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn,
    requested: browsingLevel,
  });
  // Use raw SQL to calculate prize pool and sort at database level for scalability
  const result = await dbRead.$queryRaw<
    {
      id: number;
      name: string;
      description: string | null;
      entryFee: number;
      seededPrizePool: number;
      endAt: Date | null;
      imageUrl: string | null;
      entriesCount: bigint;
      prizePool: bigint;
    }[]
  >`
    SELECT
      c.id,
      c.name,
      c.description,
      c."entryFee",
      c."seededPrizePool",
      c."endAt",
      i.url as "imageUrl",
      COUNT(ce.id) as "entriesCount",
      c."seededPrizePool" + c."entryFee" * COUNT(ce.id) FILTER (WHERE ce."buzzTransactionId" IS NOT NULL) as "prizePool"
    FROM "Crucible" c
    LEFT JOIN "Image" i ON c."imageId" = i.id
    LEFT JOIN "CrucibleEntry" ce ON c.id = ce."crucibleId"
    WHERE c.status = ${CrucibleStatus.Active}::"CrucibleStatus"
      -- Status lags the clock until finalize-crucibles runs; don't feature one that already ended.
      AND (c."endAt" IS NULL OR c."endAt" > now())
      ${greenSiteSql(isGreen)}
      AND ${crucibleListedSql(effectiveLevel)}
      ${
        effectiveLevel > 0
          ? Prisma.sql`AND (c."nsfwLevel" & ${effectiveLevel}) <> 0 AND (i."nsfwLevel" & ${effectiveLevel}) <> 0`
          : Prisma.empty
      }
      ${
        excludedUserIds.length > 0
          ? Prisma.sql`AND c."userId" NOT IN (${Prisma.join(excludedUserIds)})`
          : Prisma.empty
      }
    GROUP BY c.id, c.name, c.description, c."entryFee", c."seededPrizePool", c."endAt", i.url
    ORDER BY "prizePool" DESC, "entriesCount" DESC
    LIMIT 1
  `;

  if (result.length === 0) {
    return null;
  }

  const featured = result[0];

  return {
    id: featured.id,
    name: featured.name,
    description: featured.description ?? '',
    prizePool: Number(featured.prizePool),
    timeRemaining: featured.endAt ? formatTimeRemaining(featured.endAt) : 'No end date',
    entriesCount: Number(featured.entriesCount),
    imageUrl: featured.imageUrl,
    buzzType: CRUCIBLE_PRIZE_BUZZ_TYPE,
  };
};

// ============================================================================
// Judge Stats
// ============================================================================

/**
 * Get judge stats for the rating page
 * Tracks global stats across all crucibles for the user
 */
export const getJudgeStats = async ({
  userId,
  crucibleId,
}: {
  userId: number;
  crucibleId: number;
}): Promise<{
  totalPairsRated: number;
  percentileRank: number | null;
  influenceScore: number;
}> => {
  // Get GLOBAL vote count for this user (across all crucibles)
  const [globalVoteCount, allUserCounts] = await Promise.all([
    getUserVoteCount(userId),
    getAllUserVoteCounts(),
  ]);

  // Calculate percentile rank among ALL judges globally
  let percentileRank: number | null = null;

  if (allUserCounts.length > 1 && globalVoteCount > 0) {
    // Find user's position in the sorted list
    const userRankIndex = allUserCounts.findIndex(([id]) => id === userId);

    if (userRankIndex !== -1) {
      // Calculate what percentile this user is in
      // e.g., if rank 10 out of 100, they're in top 10%
      const percentile = ((userRankIndex + 1) / allUserCounts.length) * 100;
      percentileRank = Math.ceil(percentile);
    }
  }

  // Influence score using sqrt scaling for diminishing returns
  // sqrt(votes) * 10 gives nice scaling: 100 votes = 100 influence, 400 votes = 200 influence
  const influenceScore = Math.round(Math.sqrt(globalVoteCount) * 10);

  return {
    totalPairsRated: globalVoteCount,
    percentileRank,
    influenceScore,
  };
};

/**
 * Still judgeable by this viewer, and inside their browsing level on both the crucible's rating and
 * its cover — the rule the landing feed applies client-side in useApplyHiddenPreferences.
 */
export const getJudgingSuggestions = async ({
  userId,
  browsingLevel: requestedLevel,
  excludeCrucibleId,
  limit,
  excludedUserIds = [],
  isGreen = false,
}: GetJudgingSuggestionsSchema & {
  userId: number;
  excludedUserIds?: number[];
  isGreen?: boolean;
}) => {
  const browsingLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: true,
    requested: requestedLevel,
  });
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT c.id
    FROM "Crucible" c
    LEFT JOIN "Image" i ON i.id = c."imageId"
    WHERE c.status = ${CrucibleStatus.Active}::"CrucibleStatus"
      -- Status lags the clock until finalize-crucibles runs.
      AND (c."endAt" IS NULL OR c."endAt" > now())
      ${greenSiteSql(isGreen)}
      AND (c."nsfwLevel" & ${browsingLevel}) <> 0
      AND (i."nsfwLevel" & ${browsingLevel}) <> 0
      AND ${crucibleListedSql(browsingLevel)}
      ${excludeCrucibleId ? Prisma.sql`AND c.id <> ${excludeCrucibleId}` : Prisma.empty}
      ${
        excludedUserIds.length > 0
          ? Prisma.sql`AND c."userId" NOT IN (${Prisma.join(excludedUserIds)})`
          : Prisma.empty
      }
      -- A judge is never shown their own entries, so a pair needs two of someone else's.
      AND (
        SELECT count(*) FROM (
          SELECT 1 FROM "CrucibleEntry" ce
          JOIN "Image" i ON i.id = ce."imageId"
          WHERE ce."crucibleId" = c.id AND ce."userId" <> ${userId}
            AND ${visibleEntryImageSql(Prisma.sql`c."nsfwLevel"`, browsingLevel)}
          LIMIT 2
        ) judgeable
      ) = 2
    ORDER BY c."createdAt" DESC, c.id DESC
    LIMIT ${CRUCIBLE_JUDGING_SUGGESTION_CANDIDATES}
  `;
  if (!rows.length) return [];

  const counts = await countJudgingPairs({
    crucibleIds: rows.map(({ id }) => id),
    userId,
    viewerLevel: browsingLevel,
    judgedOnly: true,
  });
  // An uncounted candidate was never judged, and the SQL above guarantees it two judgeable entries.
  const ids = rows
    .map(({ id }) => id)
    .filter((id) => (counts.get(id)?.remainingPairs ?? 1) > 0)
    .slice(0, limit);
  if (!ids.length) return [];

  const suggestions = await withEntryCounts(
    await dbRead.crucible.findMany({
      where: { id: { in: ids } },
      select: crucibleListSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
  );
  // countJudgingPairs skips crucibles where the judge has neither voted nor dismissed (judgedOnly),
  // so estimate those from the raw entry count: an overestimate, fine for weighting.
  return suggestions.map((crucible) => ({
    ...crucible,
    remainingPairs:
      counts.get(crucible.id)?.remainingPairs ??
      countUnjudgedRemainingPairs(crucible._count.entries, CRUCIBLE_MAX_VOTES_PER_JUDGE_PER_ENTRY),
  }));
};
