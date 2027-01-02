import dayjs from '~/shared/utils/dayjs';
import { env } from '~/env/server';
import { clickhouse } from '~/server/clickhouse/client';
import { dbWrite } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { createBuzzTransactionMany, getAccountsBalances } from '~/server/services/buzz.service';
import {
  bustCompensationPoolCache,
  flushBankedCache,
  getCompensationPool,
  getPoolParticipantsV2,
  getUserCapCache,
  userCashCache,
} from '~/server/services/creator-program.service';
import {
  getSettlementHolds,
  splitHeldBalances,
} from '~/server/services/creator-program-prepayout-review/hold';
import { createTipaltiPayee } from '~/server/services/user-payment-configuration.service';
import { KEY_VALUE_KEYS } from '~/server/common/constants';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { withRetries } from '~/server/utils/errorHandling';
import { PROTECTED_USER_IDS } from '~/server/utils/protected-user-ids';
import {
  CAPPED_BUZZ_VALUE,
  FIRST_CREATOR_PROGRAM_MONTH,
  MIN_WITHDRAWAL_AMOUNT,
} from '~/shared/constants/creator-program.constants';
import { createJob } from './job';
import {
  NotificationCategory,
  OnboardingSteps,
  SignalMessages,
  SignalTopic,
} from '~/server/common/enums';
import { signalClient } from '~/utils/signal-client';
import type { CreatorProgramStageNotification } from '~/server/utils/creator-program.utils';
import {
  getCreatorProgramAvailability,
  isStageNotificationDay,
} from '~/server/utils/creator-program.utils';
import { createNotification } from '~/server/services/notification.service';
import { logToAxiom } from '~/server/logging/client';
import { Prisma } from '@prisma/client';
import * as z from 'zod';

export const creatorsProgramDistribute = createJob(
  'creators-program-distribute',
  '2 23 L * *',
  async () => {
    if (!clickhouse) return;

    const availability = getCreatorProgramAvailability();
    if (!availability.isAvailable) return;

    // Determine `month` we're settling
    let month = await dbKV.get('compensation-pool-month', FIRST_CREATOR_PROGRAM_MONTH);
    month = dayjs(month).startOf('month').toDate();

    // Get unified pool data
    const pool = await getCompensationPool({ month });
    // Get all participants from unified bank
    const participants = await getPoolParticipantsV2(month, false);

    // Allocate pool value based on participant portion
    const allAllocations: [number, number][] = [];
    const allAffectedUsers = new Set<number>();
    let availablePoolValue = Math.floor(pool.value * 100);

    if (pool.size.current <= 0 || availablePoolValue <= 0) {
      // Nothing to distribute
      month = dayjs(month).add(1, 'month').toDate();
      await dbKV.set('compensation-pool-month', month);
      return;
    }

    for (const participant of participants) {
      // If we're out of pool value, we're done... (sorry folks)
      if (availablePoolValue <= 0) break;

      // Determine participant share
      const participantPortion = participant.amount / pool.size.current;
      let participantShare = Math.floor(pool.value * participantPortion * 100);
      const perBuzzValue = participantShare / participant.amount;
      // Cap Buzz value
      if (perBuzzValue > CAPPED_BUZZ_VALUE)
        participantShare = participant.amount * CAPPED_BUZZ_VALUE;

      // Set allocation
      allAllocations.push([participant.userId, participantShare]);
      allAffectedUsers.add(participant.userId);
      availablePoolValue -= participantShare;
    }

    // Send pending cash transactions from bank with retry
    const monthStr = dayjs(month).format('YYYY-MM');
    await withRetries(async () => {
      await createBuzzTransactionMany(
        allAllocations.map(([userId, amount]) => ({
          type: TransactionType.Compensation,
          toAccountType: 'cashPending',
          toAccountId: userId,
          fromAccountId: 0, // central bank
          amount,
          description: `Compensation Pool for ${monthStr}`,
          details: { month },
          externalTransactionId: `comp-pool-unified-${monthStr}-${userId}`,
        }))
      );
    });

    // Bust user caches
    const affectedUsers = Array.from(allAffectedUsers);
    userCashCache.bust(affectedUsers);

    signalClient.topicSend({
      topic: SignalTopic.CreatorProgram,
      target: SignalMessages.CashInvalidator,
      data: {},
    });

    // Update month
    month = dayjs(month).add(1, 'month').toDate();
    await dbKV.set('compensation-pool-month', month);
  }
);

const inviteExclusionsSchema = z.array(z.number().int().positive()).min(1);

/** Accounts staff invite by hand. Edited in SQL; throws when unreadable so that nobody is invited. */
async function getInviteExclusions() {
  const stored = inviteExclusionsSchema.safeParse(
    await dbKV.get(KEY_VALUE_KEYS.PAYOUT_INVITE_EXCLUSIONS)
  );
  if (!stored.success)
    throw new Error(
      `KeyValue ${KEY_VALUE_KEYS.PAYOUT_INVITE_EXCLUSIONS} is missing, empty or malformed: nobody was invited`
    );
  return new Set([...PROTECTED_USER_IDS, ...stored.data]);
}

/**
 * The month before the one being closed. Counted from 12 hours ago so that a rerun after midnight
 * UTC gets the same month as the scheduled run; a rerun after noon on the 1st gets the next one.
 */
export const getInviteMonth = (now = new Date()) =>
  dayjs.utc(now).subtract(12, 'hours').subtract(1, 'months').toDate();

type TipaltiInviteDeps = {
  getParticipants: () => Promise<{ userId: number }[]>;
  getBalances: (userIds: number[]) => Promise<{ accountId: number; balance: number }[]>;
  createPayee: typeof createTipaltiPayee;
  refreshCash: (userIds: number[]) => void;
};

export async function inviteCreatorsToTipalti({
  getParticipants,
  getBalances,
  createPayee,
  refreshCash,
}: TipaltiInviteDeps) {
  const exclusions = await getInviteExclusions();
  const participants = await getParticipants();
  if (participants.length === 0) return;
  const balances = await getBalances(participants.map((p) => p.userId));

  const overThreshold = balances
    .filter((b) => b.balance > MIN_WITHDRAWAL_AMOUNT)
    .map((u) => u.accountId);
  const userIdsOverThreshold = overThreshold.filter((userId) => !exclusions.has(userId));
  if (userIdsOverThreshold.length === 0) return;

  const usersWithTipalti = await dbWrite.$queryRaw<{ userId: number }[]>`
    SELECT
      "userId"
    FROM "UserPaymentConfiguration" uc
    WHERE "tipaltiAccountId" IS NOT NULL
    AND "userId" IN (${Prisma.join(userIdsOverThreshold)});
  `;
  const usersWithoutTipalti = userIdsOverThreshold.filter(
    (userId) => !usersWithTipalti.some((u) => u.userId === userId)
  );
  const withPayee: number[] = [];
  const failures: { userId: number; reason: string }[] = [];
  const tasks = usersWithoutTipalti.map((userId) => async () => {
    try {
      const { invitationFailed } = await createPayee({ userId });
      withPayee.push(userId);
      if (invitationFailed) failures.push({ userId, reason: 'invitation email not sent' });
    } catch (error) {
      failures.push({ userId, reason: (error as Error).message });
    }
  });
  await limitConcurrency(tasks, 5);

  refreshCash(withPayee);

  logToAxiom({
    name: 'creator-program-invite-tipalti',
    type: 'creator-program-invite-tipalti',
    invited: withPayee.filter((userId) => !failures.some((f) => f.userId === userId)),
    status: failures.length > 0 ? 'partial' : 'success',
    message: 'Tipalti invitation run finished',
    payload: { excluded: overThreshold.length - userIdsOverThreshold.length },
  });

  if (failures.length > 0) {
    logToAxiom({
      name: 'creator-program-invite-tipalti',
      type: 'error',
      message: 'Tipalti invitations failed',
      payload: { failures },
    });
    throw new Error(`${failures.length} Tipalti invitation(s) failed`);
  }
}

export const creatorsProgramInviteTipalti = createJob(
  'creators-program-invite-tipalti',
  '50 23 L * *',
  async () => {
    const availability = getCreatorProgramAvailability();
    if (!availability.isAvailable) return;

    await inviteCreatorsToTipalti({
      getParticipants: () => getPoolParticipantsV2(getInviteMonth(), true),
      getBalances: (accountIds) =>
        getAccountsBalances({ accountIds, accountTypes: ['cashSettled'] }),
      createPayee: createTipaltiPayee,
      refreshCash: (userIds) => {
        userCashCache.bust(userIds);
        signalClient.topicSend({
          topic: SignalTopic.CreatorProgram,
          target: SignalMessages.CashInvalidator,
          data: {},
        });
      },
    });
  }
);

export const creatorsProgramRollover = createJob(
  'creators-program-rollover',
  '0 0 1 * *',
  async () => {
    await getUserCapCache().flush();
    await flushBankedCache();
    await bustCompensationPoolCache();
  }
);

export const creatorsProgramSettleCash = createJob(
  'creators-program-settlement',
  '0 0 15 * *',
  async () => {
    if (!clickhouse) return;

    const availability = getCreatorProgramAvailability();
    if (!availability.isAvailable) return;

    const month = dayjs().subtract(1, 'months').toDate();
    const participants = await getPoolParticipantsV2(month, true);
    const period = dayjs(month).format('YYYY-MM');
    const { heldUserIds, clearedUserIds, reviewed, tablesExist } = await getSettlementHolds(period);
    const balances = await getAccountsBalances({
      accountIds: [...new Set([...participants.map((p) => p.userId), ...clearedUserIds])],
      accountTypes: ['cashPending'],
    });

    // Fail open: an unreviewed batch alerts but still pays.
    if (!reviewed)
      logToAxiom({
        name: 'creator-program-prepayout-review-missing',
        type: 'error',
        period,
        tablesExist,
        message: 'Settling a batch the pre-payout review did not finish',
      });

    const { settle: positiveBalances, held } = splitHeldBalances(balances, heldUserIds);
    if (held.length)
      logToAxiom({ name: 'creator-program-settle-held', type: 'info', period, held });
    const participantIds = new Set(participants.map((p) => p.userId));
    const lateCleared = positiveBalances.filter((b) => !participantIds.has(b.accountId));
    if (lateCleared.length)
      logToAxiom({
        name: 'creator-program-settle-cleared',
        type: 'info',
        period,
        lateCleared,
      });
    if (positiveBalances.length === 0) return;

    // Settle pending cash transactions from bank with retry
    const monthStr = dayjs().format('YYYY-MM');
    await withRetries(async () => {
      try {
        await createBuzzTransactionMany(
          positiveBalances.flatMap(({ accountId: userId, balance: amount }) => [
            {
              type: TransactionType.Compensation,
              fromAccountType: 'cashPending',
              fromAccountId: userId,
              toAccountType: 'cashSettled',
              toAccountId: 0,
              amount,
              description: `Move from pending ${monthStr}`,
              externalTransactionId: `settlement-bank-v2-${monthStr}-${userId}`,
            },
            {
              type: TransactionType.Compensation,
              fromAccountType: 'cashSettled',
              fromAccountId: 0,
              toAccountType: 'cashSettled',
              toAccountId: userId,
              amount,
              description: `Cash settlement for ${monthStr}`,
              externalTransactionId: `settlement-v2-${monthStr}-${userId}`,
            },
          ])
        );

        logToAxiom({
          name: 'creator-program-settle-cash',
          type: 'creator-program-settle-cash',
          positiveBalances,
          status: 'success',
          message: 'Settled cash transactions successfully',
        });
      } catch (e) {
        logToAxiom({
          name: 'creator-program-settle-cash',
          type: 'creator-program-settle-cash',
          error: e,
          positiveBalances,
        });

        throw e;
      }
    });

    const affectedUsers = positiveBalances.map((p) => p.accountId);

    // Notify users of cash settlement
    await createNotification({
      type: 'creator-program-funds-settled',
      category: NotificationCategory.Creator,
      key: `creator-program-funds-settled:${monthStr}`,
      userIds: affectedUsers,
      details: {},
    });

    // Bust user caches
    await userCashCache.bust(affectedUsers);
    await signalClient.topicSend({
      topic: SignalTopic.CreatorProgram,
      target: SignalMessages.CashInvalidator,
      data: {},
    });

    return positiveBalances;
  }
);

// activeMembershipOnly mirrors hasValidCreatorMembership set-wise (any buzzType,
// non-terminal status, not renewal-lapsed, tier above founder) so lapsed members
// — who keep the onboarding flag — can be excluded from nudges they can't act on.
const getCreatorProgramUsers = async ({
  activeMembershipOnly = false,
}: { activeMembershipOnly?: boolean } = {}) => {
  const users = await dbWrite.$queryRaw<{ userId: number }[]>`
      SELECT "id" as "userId"
      FROM "User" u
      WHERE "onboarding" & ${OnboardingSteps.CreatorProgram} != 0
      ${
        activeMembershipOnly
          ? Prisma.sql`AND EXISTS (
              SELECT 1
              FROM "CustomerSubscription" cs
              JOIN "Product" p ON p.id = cs."productId"
              WHERE cs."userId" = u.id
                AND cs.status NOT IN ('canceled', 'incomplete_expired', 'past_due', 'unpaid')
                AND COALESCE(cs.metadata->>'renewalEmailSent', '') <> 'true'
                AND p.metadata->>${env.TIER_METADATA_KEY} NOT IN ('free', 'founder')
            )`
          : Prisma.empty
      }
    `;

  return users.map((u) => u.userId);
};

function createStageNotificationJob(
  stage: CreatorProgramStageNotification,
  getUserIds: () => Promise<number[]>
) {
  // Runs daily and gates on getPhases rather than encoding the day in an `L-n` cron: after
  // these jobs' `L-n` crons changed, the scheduler still fired them on the old days. New names
  // make the scheduler register new triggers. 00:05, not 00:00, so a pod clock a little behind
  // the scheduler's cannot read yesterday's date and skip the month's only send.
  return createJob(`creator-program-notify-${stage}`, '5 0 * * *', async () => {
    const now = new Date();
    if (!isStageNotificationDay(stage, now)) return;

    const month = dayjs.utc(now).format('YYYY-MM');
    const userIds = await getUserIds();

    await createNotification({
      type: `creator-program-${stage}`,
      category: NotificationCategory.Creator,
      key: `creator-program-${stage}:${month}`,
      userIds,
      details: {},
    });
  });
}

// Banking nudge: only people who can actually still bank.
export const bankingPhaseEndingNotification = createStageNotificationJob(
  'banking-phase-ending',
  () => getCreatorProgramUsers({ activeMembershipOnly: true })
);

export const extractionPhaseStartedNotification = createStageNotificationJob(
  'extraction-phase-started',
  () => getCreatorProgramUsers()
);

export const extractionPhaseEndingNotification = createStageNotificationJob(
  'extraction-phase-ending',
  () => getCreatorProgramUsers()
);

export const creatorProgramJobs = [
  creatorsProgramDistribute,
  creatorsProgramInviteTipalti,
  creatorsProgramRollover,
  creatorsProgramSettleCash,
  bankingPhaseEndingNotification,
  extractionPhaseStartedNotification,
  extractionPhaseEndingNotification,
];
