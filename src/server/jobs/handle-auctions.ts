import type { Dayjs } from 'dayjs';
import dayjs from '~/shared/utils/dayjs';
import * as z from 'zod';
import { NotificationCategory, SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import { createJob, getJobDate } from '~/server/jobs/job';
import { logToAxiom } from '~/server/logging/client';
import type {
  DetailsFailedRecurringBid,
  DetailsWonAuction,
} from '~/server/notifications/auction.notifications';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { modelsSearchIndex } from '~/server/search-index';
import {
  auctionBaseSelect,
  auctionSelect,
  getAuctionTransactionPrefix,
  isAuctionTransactionPrefix,
  prepareBids,
  type PrepareBidsReturn,
} from '~/server/services/auction.service';
import {
  createBuzzTransaction,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import { refundTransactionOnce } from '~/server/services/buzz-prefix-refund';
import { bustFeaturedModelsHomeBlockCache } from '~/server/services/home-block-cache.service';
import { resourceDataCache } from '~/server/redis/resource-data.redis';
import { bustFeaturedModelsCache, getTopWeeklyEarners } from '~/server/services/model.service';
import { createNotification } from '~/server/services/notification.service';
import { bustOrchestratorModelCache } from '~/server/services/orchestrator/models';
import { withRetries } from '~/server/utils/errorHandling';
import {
  AuctionBaseKind,
  AuctionType,
  BuzzAccountType,
  ModelStatus,
  ModelType,
} from '~/shared/utils/prisma/enums';
import { stopsCreatorEarnings } from '~/server/common/constants';
import { createLogger } from '~/utils/logging';
import { isDefined } from '~/utils/type-guards';
import { commaDelimitedStringArray } from '~/utils/zod-helpers';
import { canAuction } from '@civitai/shared/basemodel';
import { auctionTakesBaseModel, type AuctionScope } from '~/components/Auction/auction.utils';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

const jobName = 'handle-auctions';
const kvKey = `${jobName}-step`;

const log = createLogger(jobName, 'magenta');

type WinnerType = PrepareBidsReturn[number] & {
  userIds: number[];
  auctionId: number;
};

const schema = z.object({
  steps: commaDelimitedStringArray().optional().default([]),
  now: z.coerce.date().optional(),
});

export const handleAuctions = createJob(jobName, '1 0 * * *', async ({ req }) => {
  const { steps, now: n } = schema.parse(req?.query ?? {});
  const now = !!n ? dayjs.utc(n) : dayjs.utc();

  log('query now:', n?.toISOString());
  log('now:', now.format());
  log('start', dayjs().format());

  // steps implies a manual run
  if (steps.length > 0) {
    log('steps:', steps.join(', '));

    if (steps.includes('1')) {
      log('Running step 1');
      await cleanOldCollectionItems(now);
      log('-----------');
    }
    if (steps.includes('2') || steps.includes('2a') || steps.includes('2b')) {
      // pass 2 to run fully. pass 2a or 2b to run winners/losers respectively
      log('Running step 2');
      const runWinners = steps.includes('2a') || (!steps.includes('2a') && !steps.includes('2b'));
      const runLosers = steps.includes('2b') || (!steps.includes('2a') && !steps.includes('2b'));
      log('Running winners:', runWinners, ', losers:', runLosers);
      await handlePreviousAuctions(now, runWinners, runLosers);
      log('-----------');
    }
    if (steps.includes('3')) {
      log('Running step 3');
      await _createRecurringBids(now);
      log('-----------');
    }
    if (steps.includes('4')) {
      log('Running step 4');
      await createNewAuctions(now);
      log('-----------');
    }
  } else {
    const [, setLastRun] = await getJobDate(jobName);

    const currentStep = (await dbKV.get(kvKey, 0)) ?? 0;
    log('currentStep', currentStep);

    try {
      if (currentStep <= 0) {
        await cleanOldCollectionItems(now);
        await dbKV.set(kvKey, 1);
        log('-----------');
      }

      if (currentStep <= 1) {
        await handlePreviousAuctions(now);
        await dbKV.set(kvKey, 2);
        log('-----------');
      }

      if (currentStep <= 2) {
        await _createRecurringBids(now);
        await dbKV.set(kvKey, 3);
        log('-----------');
      }

      if (currentStep <= 3) {
        await createNewAuctions(now);
        await dbKV.set(kvKey, 4);
        log('-----------');
      }

      // TODO possibly send signals

      await dbKV.set(kvKey, 0);
      await setLastRun();
    } catch (e) {
      const error = e as Error;
      logToAxiom({
        name: 'handle-auctions',
        type: 'error',
        message: error.message,
        stack: error.stack,
        cause: error.cause,
      });
      throw error;
    }
  }

  log('end', dayjs().format());
});

const cleanOldCollectionItems = async (now: Dayjs) => {
  const nowDate = now.subtract(1, 'day').toDate();
  const oldFeatured = await dbWrite.featuredModelVersion.findMany({
    where: {
      validFrom: { lte: nowDate },
      validTo: { gt: nowDate },
    },
    select: {
      modelVersionId: true,
    },
  });
  const oldIds = oldFeatured.map((f) => f.modelVersionId);

  await bustOrchestratorModelCache(oldIds);
  log(oldIds.length, 'busted old cache');
};

// A version can't win once it's unpublished, or once it's on a base model that can't be promoted for
// Buzz or that the auction no longer takes; each can change after the bid was placed.
export const _ineligibleModelVersionIds = async (entityIds: number[], auction: AuctionScope) => {
  const ineligible = new Set<number>();
  if (!entityIds.length) return ineligible;
  const versions = await dbWrite.modelVersion.findMany({
    where: { id: { in: entityIds } },
    select: { id: true, status: true, baseModel: true, model: { select: { type: true } } },
  });
  for (const mv of versions) {
    if (
      mv.status !== ModelStatus.Published ||
      stopsCreatorEarnings(mv.baseModel) ||
      !auctionTakesBaseModel(auction, { modelType: mv.model.type, baseModel: mv.baseModel })
    )
      ineligible.add(mv.id);
  }
  return ineligible;
};

const handlePreviousAuctions = async (now: Dayjs, runWinners = true, runLosers = true) => {
  // Get the bids from previous auctions
  const allAuctionsWithBids = await _fetchAuctionsWithBids(now);

  // Insert the winners into the featured table
  // Refund people who didn't make the cutoff
  // Mark auctions as finalized

  for (const auctionRow of allAuctionsWithBids) {
    log('====== processing auction', auctionRow.id);

    let winnerSuccess = true;
    if (auctionRow.bids.length > 0) {
      const sortedBids = prepareBids(auctionRow, true);

      // Disqualified bids are refunded as losers.
      const ineligibleEntityIds =
        auctionRow.auctionBase.type === AuctionType.Model
          ? await _ineligibleModelVersionIds(
              [...new Set(sortedBids.map((b) => b.entityId))],
              auctionRow.auctionBase
            )
          : new Set<number>();
      if (ineligibleEntityIds.size) {
        log('disqualified entity ids', [...ineligibleEntityIds].join(','));
      }

      const { winners, losers } = sortedBids.reduce(
        (result, r) => {
          const matchUserIds = auctionRow.bids
            .filter((b) => b.entityId === r.entityId)
            .map((b) => b.userId);
          const bidDetails = { ...r, userIds: matchUserIds, auctionId: auctionRow.id };

          if (
            r.totalAmount >= auctionRow.minPrice &&
            r.position <= auctionRow.quantity &&
            !ineligibleEntityIds.has(r.entityId)
          ) {
            result.winners.push(bidDetails);
          } else {
            result.losers.push(bidDetails);
          }
          return result;
        },
        { winners: [] as WinnerType[], losers: [] as WinnerType[] }
      );

      log('winners', winners.length, 'losers', losers.length);
      log('winnerIds', winners.map((x) => `id:${x.entityId}|uids:${x.userIds.length}`).join(','));
      log('loserIds', losers.map((x) => `id:${x.entityId}|uids:${x.userIds.length}`).join(','));

      // Feature the winners
      if (winners.length > 0) {
        if (runWinners) {
          log('Running winners');
          winnerSuccess = await _handleWinnersForAuction(auctionRow, winners);
        }
      } else {
        log('No winners.');
      }

      // Refund the losers
      if (losers.length > 0) {
        if (runLosers) {
          log('Running losers');
          await _refundLosersForAuction(auctionRow, losers);
        }
      } else {
        log('No losers.');
      }
    } else {
      log('No bids, skipping.');
    }

    if (winnerSuccess) {
      // Mark the auction as finalized
      await dbWrite.auction.update({
        where: { id: auctionRow.id },
        data: { finalized: true },
      });
      log('finalized auction', auctionRow.id);
    } else {
      logToAxiom({
        name: 'handle-auctions',
        type: 'error',
        message: `Error running winners`,
        payload: { auctionId: auctionRow.id },
      });
    }
  }
};

type AuctionRow = Awaited<ReturnType<typeof _fetchAuctionsWithBids>>[number];
const _fetchAuctionsWithBids = async (now: Dayjs) => {
  const canFetchFinalizedAuctions = now.isBefore(dayjs.utc().startOf('day'));

  const auctions = await dbWrite.auction.findMany({
    where: canFetchFinalizedAuctions
      ? {
          finalized: true,
          // Only fetch auctions that ended on this specific day
          endAt: {
            gte: now.startOf('day').toDate(),
            lt: now.add(1, 'day').startOf('day').toDate(),
          },
        }
      : { finalized: false, endAt: { lte: now.toDate() } },
    select: {
      ...auctionSelect,
      validFrom: true,
      validTo: true,
      bids: {
        select: {
          ...auctionSelect.bids.select,
          id: true,
          userId: true,
          transactionIds: true,
          isRefunded: true,
        },
      },
      auctionBase: {
        select: {
          ...auctionSelect.auctionBase.select,
          runForDays: true,
          validForDays: true,
        },
      },
    },
  });

  return auctions;
};

const TOP_EARNER_LIMIT = 20;
export const _handleWinnersForAuction = async (auctionRow: AuctionRow, winners: WinnerType[]) => {
  const winnerIds = winners.map((w) => w.entityId);
  const entityNames = Object.fromEntries(winnerIds.map((w) => [w, null as string | null]));

  if (auctionRow.auctionBase.type === AuctionType.Model) {
    try {
      const createdFeatured = await dbWrite.featuredModelVersion.createMany({
        data: winners.map((w) => ({
          modelVersionId: w.entityId,
          position: w.position,
          validFrom: auctionRow.validFrom,
          validTo: auctionRow.validTo,
        })),
        skipDuplicates: true,
      });

      log(createdFeatured.count, 'featured models');
    } catch (e) {
      const err = e as Error;
      logToAxiom({
        name: 'handle-auctions',
        type: 'error',
        message: `Failed to create featured models`,
        error: err.message,
        cause: err.cause,
        stack: err.stack,
      });
      return false;
    }

    // TODO - exclude Qwen, ZImageTurbo, ZImageBase baseModels from being inserted as coveredCheckpoints
    const modelVersionData = await dbWrite.modelVersion
      .findMany({
        where: { id: { in: winnerIds } },
        select: {
          id: true,
          nsfwLevel: true,
          modelId: true,
          baseModel: true,
          model: {
            select: {
              name: true,
              poi: true,
              nsfw: true,
              userId: true,
              type: true,
            },
          },
        },
      })
      .then((data) => data.filter((x) => canAuction(x.baseModel)));

    // update entity names for notifications later
    modelVersionData.forEach((md) => {
      entityNames[md.id] = md.model.name;
    });

    // Busted below, outside the try: a Redis fault must not report the coverage write as failed.
    let coverageDropouts: { model_id: number; version_id: number }[] = [];

    if (auctionRow.auctionBase.kind === AuctionBaseKind.checkpoints) {
      // update checkpoint coverage
      const checkpoints = winners
        .map((w) => {
          const mv = modelVersionData.find((m) => m.id === w.entityId);
          return {
            model_id: mv?.modelId,
            version_id: mv?.id,
            type: mv?.model.type,
          };
        })
        .filter(
          (
            c
          ): c is {
            model_id: number;
            version_id: number;
            type: 'Checkpoint';
          } => !!c.model_id && !!c.version_id && c.type === ModelType.Checkpoint
        );

      try {
        // Add top earning checkpoints
        const topEarners = await getTopWeeklyEarners(true);
        checkpoints.push(
          ...topEarners.slice(0, TOP_EARNER_LIMIT).map((e) => ({
            model_id: e.modelId,
            version_id: e.modelVersionId,
            type: 'Checkpoint' as const,
          }))
        );

        if (checkpoints.length) {
          const modelIds = checkpoints.map((c) => c.model_id);
          const versionIds = checkpoints.map((c) => c.version_id);

          // Delta sync instead of TRUNCATE + INSERT: TRUNCATE isn't propagated
          // by every replication setup, which left stale "covered" rows on the
          // DataPacket replica.
          const [, removed] = await dbWrite.$transaction([
            dbWrite.$executeRaw`
              INSERT INTO "CoveredCheckpoint" ("model_id", "version_id")
              SELECT * FROM UNNEST(${modelIds}::int[], ${versionIds}::int[]) AS t(model_id, version_id)
              ON CONFLICT DO NOTHING
            `,
            dbWrite.$queryRaw<{ model_id: number; version_id: number }[]>`
              DELETE FROM "CoveredCheckpoint" cc
              WHERE NOT EXISTS (
                SELECT 1 FROM UNNEST(${modelIds}::int[], ${versionIds}::int[]) AS t(model_id, version_id)
                WHERE t.model_id = cc.model_id AND t.version_id = cc.version_id
              )
              RETURNING cc.model_id, cc.version_id
            `,
          ]);

          coverageDropouts = removed;
        }
      } catch (error) {
        const err = error as Error;
        logToAxiom({
          name: 'handle-auctions',
          type: 'error',
          message: `Failed to update checkpoint coverage`,
          data: { checkpoints },
          error: err.message,
          cause: err.cause,
          stack: err.stack,
        });

        return false;
      }
    }

    // Clear related caches
    // Dropouts as well as winners: a version that left the set keeps a stale `canGenerate` in the
    // index, which renders a generate button the submit then refuses.
    const coverageModelIds = [
      ...new Set([
        ...winners
          .map((w) => modelVersionData.find((mv) => mv.id === w.entityId)?.modelId)
          .filter(isDefined),
        ...coverageDropouts.map((d) => d.model_id),
      ]),
    ];
    await modelsSearchIndex.updateSync(
      coverageModelIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
    );
    await bustFeaturedModelsCache();
    await bustFeaturedModelsHomeBlockCache();
    // Dropouts need the winners' invalidation: the set also takes top weekly earners, so a version
    // leaves with no auction event of its own, and unbusted the orchestrator keeps serving it as
    // covered until its entry expires.
    const coverageChanged = [...winnerIds, ...coverageDropouts.map((d) => d.version_id)];
    await resourceDataCache.bust(coverageChanged);
    await bustOrchestratorModelCache(coverageChanged);

    log('busted cache', coverageChanged.length);
  }

  // Send notifications to each auction's contributing winners
  for (const winner of winners) {
    const details: DetailsWonAuction = {
      name: entityNames[winner.entityId],
      position: winner.position,
      until: dayjs(auctionRow.validTo).format('MMM D YYYY'),
    };
    await createNotification({
      userIds: winner.userIds,
      category: NotificationCategory.System,
      type: 'won-auction',
      key: `won-auction:${winner.auctionId}:${winner.entityId}`,
      details,
    });
  }
  log('Sent notifications to', winners.length, 'winners');

  return true;
};

export const _refundLosersForAuction = async (auctionRow: AuctionRow, losers: WinnerType[]) => {
  const loserEntities = losers.map((l) => l.entityId);

  // Log diagnostic information for manual reruns
  log('Processing refunds for auction:', auctionRow.id);
  log('Total loser entities:', loserEntities.length);

  const allBidsForLosers = auctionRow.bids.filter((b) => loserEntities.includes(b.entityId));
  log('Total bids for losers:', allBidsForLosers.length);
  log('  - Deleted bids:', allBidsForLosers.filter((b) => b.deleted).length);
  log('  - Already refunded:', allBidsForLosers.filter((b) => b.isRefunded).length);

  // Filter out deleted and already refunded bids
  const lostBids = allBidsForLosers.filter((b) => !b.deleted && !b.isRefunded);
  log('  - Bids to refund:', lostBids.length);

  if (lostBids.length === 0) {
    log('No bids need refunding (all already refunded or deleted)');
    return;
  }

  const refundedBidIds: number[] = [];
  // TODO limit concurrency
  for (const lostBid of lostBids) {
    const refundResps = await Promise.all(
      lostBid.transactionIds.map((tid) => {
        try {
          return withRetries(async () => {
            try {
              let transactionId: string | null = null;
              if (isAuctionTransactionPrefix(tid)) {
                const res = await refundMultiAccountTransaction({
                  externalTransactionIdPrefix: tid,
                  description: 'Refund for lost bid',
                  details: {
                    bidId: lostBid.id,
                    auctionId: lostBid.auctionId,
                  },
                });

                transactionId = res.refundedTransactions[0]?.originalTransactionId ?? null;
              } else {
                const res = await refundTransactionOnce(tid, 'Lost bid.', {
                  bidId: lostBid.id,
                  auctionId: lostBid.auctionId,
                });
                transactionId = res.transactionId;
              }

              return { transactionId };
            } catch (e) {
              const err = e as Error;
              logToAxiom({
                name: 'handle-auctions',
                type: 'error',
                message: `Failed to refund bid`,
                payload: { tid },
                error: err.message,
                cause: err.cause,
                stack: err.stack,
              });
              return { transactionId: null };
            }
          });
        } catch (e) {
          const err = e as Error;
          logToAxiom({
            name: 'handle-auctions',
            type: 'error',
            message: `Failed to run refund`,
            payload: { tid },
            error: err.message,
            cause: err.cause,
            stack: err.stack,
          });

          return { transactionId: null };
        }
      })
    );
    if (refundResps.some((t) => !t.transactionId)) {
      logToAxiom({
        name: 'handle-auctions',
        type: 'warning',
        message: `Failed to refund user for lost bid`,
        payload: { lostBid },
      });
    } else {
      // Mark refunded
      refundedBidIds.push(lostBid.id);
    }
  }

  log(refundedBidIds.length, 'refunded bids');
  await dbWrite.bid.updateMany({
    where: { id: { in: refundedBidIds } },
    data: { isRefunded: true },
  });
};

export const _createRecurringBids = async (now: Dayjs) => {
  // Insert recurring bids today's auction
  const recurringBids = await dbWrite.bidRecurring.findMany({
    where: {
      isPaused: false,
      startAt: { lte: now.toDate() },
      OR: [{ endAt: { gt: now.toDate() } }, { endAt: null }],
    },
    select: {
      id: true,
      userId: true,
      entityId: true,
      amount: true,
      accountType: true,
      auctionBase: {
        select: {
          id: true,
          type: true,
          kind: true,
          addonKey: true,
        },
      },
    },
  });

  log(recurringBids.length, 'recurring bids');

  if (recurringBids.length) {
    const todaysAuctions = await dbWrite.auction.findMany({
      where: {
        startAt: { lte: now.toDate() },
        endAt: { gt: now.toDate() },
      },
      select: {
        id: true,
        auctionBase: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    for (const recurringBid of recurringBids) {
      try {
        const auctionMatch = todaysAuctions.find(
          (auction) => auction.auctionBase.id === recurringBid.auctionBase.id
        );
        if (!auctionMatch) {
          logToAxiom({
            name: 'handle-auctions',
            type: 'warning',
            message: `Failed to find auction for recurring bid`,
            data: { recurringBid },
          });
          continue;
        }

        // Check if a bid already exists for this auction, user, and entity
        const existingBid = await dbWrite.bid.findFirst({
          where: {
            auctionId: auctionMatch.id,
            userId: recurringBid.userId,
            entityId: recurringBid.entityId,
            accountType: recurringBid.accountType,
          },
          select: { id: true },
        });

        // If a bid already exists, skip this recurring bid
        if (existingBid) {
          log(`Skipping recurring bid, as it already exists:`, existingBid.id);
          continue;
        }

        if (recurringBid.auctionBase.type === AuctionType.Model) {
          const mv = await dbWrite.modelVersion.findFirst({
            where: { id: recurringBid.entityId },
            select: {
              baseModel: true,
              model: { select: { type: true, nsfw: true, poi: true, minor: true } },
            },
          });
          if (mv && stopsCreatorEarnings(mv.baseModel)) {
            log(`Skipping recurring bid ${recurringBid.id}: not commercially available`);
            continue;
          }
          if (
            mv &&
            !auctionTakesBaseModel(recurringBid.auctionBase, {
              modelType: mv.model.type,
              baseModel: mv.baseModel,
            })
          ) {
            log(
              `Skipping recurring bid ${recurringBid.id}: the auction does not take its base model`
            );
            continue;
          }
          // If green accountType, re-validate safety before charging
          if (
            recurringBid.accountType === 'green' &&
            (!mv || mv.model.nsfw || mv.model.poi || mv.model.minor)
          ) {
            log(`Skipping recurring bid ${recurringBid.id}: model not allowed on green`);
            continue;
          }
        }

        // Charge the user the relevant bid amount
        const validAccountTypes: BuzzSpendType[] = ['yellow', 'green', 'blue', 'red'];
        const bidAccountType = validAccountTypes.includes(recurringBid.accountType as BuzzSpendType)
          ? (recurringBid.accountType as BuzzSpendType)
          : 'yellow';
        const prefix = getAuctionTransactionPrefix(recurringBid.id, recurringBid.userId);
        const data = await withRetries(() =>
          createMultiAccountBuzzTransaction({
            type: TransactionType.Bid,
            fromAccountTypes: [bidAccountType],
            fromAccountId: recurringBid.userId,
            toAccountId: 0,
            amount: recurringBid.amount,
            description: 'Recurring bid',
            details: {
              auctionId: auctionMatch.id,
              entityId: recurringBid.entityId,
              entityType: recurringBid.auctionBase.type,
            },
            externalTransactionIdPrefix: prefix,
          })
        );
        if ((data.transactionIds?.length ?? 0) === 0) {
          logToAxiom({
            name: 'handle-auctions',
            type: 'warning',
            message: `Failed to charge user for recurring bid`,
            data: { recurringBid },
          });

          await createNotification({
            userId: recurringBid.userId,
            category: NotificationCategory.System,
            type: 'failed-recurring-bid-auction',
            key: `failed-recurring-bid-auction:${recurringBid.id}:${now.format('YYYY-MM-DD')}`,
            details: {
              auctionName: auctionMatch.auctionBase.name,
            } as DetailsFailedRecurringBid,
          });

          continue;
        }

        // Insert a new bid row that matches the new auctions
        await dbWrite.bid.create({
          data: {
            auctionId: auctionMatch.id,
            userId: recurringBid.userId,
            entityId: recurringBid.entityId,
            amount: recurringBid.amount,
            transactionIds: [prefix],
            fromRecurring: true,
            accountType: recurringBid.accountType,
          },
        });
      } catch (error) {
        const err = error as Error;
        logToAxiom({
          name: 'handle-auctions',
          type: 'error',
          message: `Failed to handle recurring bid`,
          data: { recurringBid },
          error: err.message,
          cause: err.cause,
          stack: err.stack,
        });
      }
    }
  }
};

const createNewAuctions = async (now: Dayjs) => {
  const tomorrow = now.add(1, 'day');

  // Create new auctions for tomorrow
  const auctionBases = await dbWrite.auctionBase.findMany({
    where: {
      active: true,
      auctions: { none: { startAt: { lte: tomorrow.toDate() }, endAt: { gt: tomorrow.toDate() } } },
    },
    select: {
      ...auctionBaseSelect,
      quantity: true,
      minPrice: true,
      runForDays: true,
      validForDays: true,
    },
  });
  const newAuctions = await dbWrite.auction.createManyAndReturn({
    data: auctionBases.map((ab) => {
      const endAt = tomorrow.add(ab.runForDays, 'd');
      return {
        startAt: tomorrow.startOf('day').toDate(),
        endAt: endAt.startOf('day').toDate(),
        quantity: ab.quantity,
        minPrice: ab.minPrice,
        auctionBaseId: ab.id,
        validFrom: endAt.startOf('day').toDate(),
        validTo: endAt.add(ab.validForDays, 'd').startOf('day').toDate(),
      };
    }),
    select: { id: true, auctionBaseId: true },
    skipDuplicates: true,
  });
  log(newAuctions.length, 'new auctions');
};
