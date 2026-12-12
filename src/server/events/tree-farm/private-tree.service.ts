import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import {
  CHARGE_LOCKED_READ,
  CHARGE_LOCKED_REFUND,
  ROUTINE_REFUSAL_REFUND_ATTEMPTS,
  recordKeyedCharge,
  refundUnlessRecorded,
} from '~/server/services/buzz-charge-lock';
import {
  chargeByPrefix,
  PAYMENT_OUTCOME_UNKNOWN_MESSAGE,
  readPrefixRefundState,
} from '~/server/services/buzz-keyed-charge';
import { refundAllLegsByPrefix } from '~/server/services/buzz-prefix-refund';
import {
  createMultiAccountBuzzTransaction,
  getMultiAccountTransactionsByPrefix,
} from '~/server/services/buzz.service';
import {
  isPlacementBlocked,
  isPlacementSuspended,
} from '~/server/services/placement-moderation.service';
import { generateCleanCode } from '~/server/utils/clean-code';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  BUFFER_LOW_AT,
  PRIVATE_TREE_ACCOUNT_TYPES,
  PRIVATE_TREE_PRICE,
  TREE_CAPACITY,
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
} from '~/shared/constants/treefarm2026.constants';
import { skyBandAt } from '~/shared/utils/north-pole-time';
import { utcDayStartSql } from './ornament-row';
import { assertCanPlayTreeFarm } from './tree-farm.service';
import { getPrivatePlantsPerDay } from './tuning';

const EVENT = TREE_FARM_2026_EVENT;

/** The sponsor plus 19 invited, one ornament each fills the tree. */
export const PRIVATE_TREE_MEMBER_CAP = TREE_CAPACITY;
/** Ready trees of the current band kept for the line: a plant is refused at or under this. */
export const PRIVATE_PLANT_RESERVE = BUFFER_LOW_AT + 3;
/** 16 characters of a 32-character alphabet: 80 bits, so a link can't be guessed. */
const INVITE_CODE_LENGTH = 16;
/** Serialises one player's plants, so two at once can't both take the free first tree. */
const PRIVATE_PLANT_LOCK = 0x74ee0012;

export const PRIVATE_STATUSES = ['private_open', 'private_full'] as const;

export const plantChargePrefix = (userId: number, attemptId: string) =>
  `treeFarmPlant:${userId}:${attemptId}`;
/** The plant key of a free tree: nothing is charged under it, so the refund job moves no Buzz for it. */
export const freePlantKey = (userId: number, attemptId: string) =>
  `treeFarmPlantFree:${userId}:${attemptId}`;
const isFreePlantKey = (key: string) => key.startsWith('treeFarmPlantFree:');

/** A player's first private tree of the event is free; every one after costs PRIVATE_TREE_PRICE. */
export async function getPrivateTreePrice(
  userId: number,
  db: Pick<typeof dbWrite, '$queryRaw'> = dbWrite
): Promise<number> {
  const [row] = await db.$queryRaw<{ planted: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "EventTree"
                   WHERE event = ${EVENT} AND kind = 'private' AND "sponsorId" = ${userId}) AS planted
  `;
  return row?.planted ? PRIVATE_TREE_PRICE : 0;
}

type PlantedTree = { id: number; inviteCode: string };

const readyInBandSql = (band: string) => Prisma.sql`
  SELECT COUNT(*)::int AS n FROM "EventTree"
  WHERE event = ${EVENT} AND status = 'ready' AND band = ${band}
`;

const privatePlantedTodaySql = Prisma.sql`
  SELECT COUNT(*)::int FROM "EventTree"
  WHERE event = ${EVENT} AND kind = 'private' AND "plantedAt" >= ${utcDayStartSql}
`;

/** Whether today's private plants have reached the cap. Display only: assertCanPlant is the gate. */
export async function isPrivateFarmFullToday(
  db: Pick<typeof dbWrite, '$queryRaw'> = dbWrite
): Promise<boolean> {
  const [row] = await db.$queryRaw<
    { today: number }[]
  >`SELECT (${privatePlantedTodaySql}) AS today`;
  return (row?.today ?? 0) >= (await getPrivatePlantsPerDay());
}

// The same answer for every viewer, so one replica count per pod per 30 s.
const farmFullMemo = createTtlMemo(() => isPrivateFarmFullToday(dbRead), 30_000);
/** The plant dialog's read. A failed count shows the farm open; the plant is still checked. */
export const getPrivateFarmFull = () => farmFullMemo().catch(() => false);

/**
 * Every refusal a plant can meet, checked before the charge and again inside the claim. Two claims
 * in flight at once can both pass the daily count (a tuning cap, so that overshoot is accepted);
 * the one-tree rule is also held by the unique index `EventTree_sponsor_active_key`.
 */
async function assertCanPlant(
  db: Pick<typeof dbWrite, '$queryRaw'>,
  userId: number,
  band = skyBandAt()
) {
  const [state] = await db.$queryRaw<{ active: boolean; today: number; ready: number }[]>`
    SELECT
      EXISTS (SELECT 1 FROM "EventTree" WHERE "sponsorId" = ${userId}
              AND status IN ('private_open', 'private_full')) AS active,
      (${privatePlantedTodaySql}) AS today,
      (${readyInBandSql(band)}) AS ready
  `;
  if (state?.active) throw throwBadRequestError('You already have a tree growing');
  if ((state?.today ?? 0) >= (await getPrivatePlantsPerDay()))
    throw throwBadRequestError('The farm has planted all it can today. Try again tomorrow');
  if ((state?.ready ?? 0) <= PRIVATE_PLANT_RESERVE)
    throw throwBadRequestError('No saplings are ready right now. Try again in a few minutes');
}

/**
 * Plants a private tree: charges PRIVATE_TREE_PRICE under the client's attempt key, then claims a
 * ready tree of the current band for the player. A retry with the same key charges nothing and
 * answers with the tree the first request planted; a claim that fails refunds the charge.
 *
 * Every BAD_REQUEST it answers leaves nothing charged under the key (`settleRefusal`): the client
 * drops its key on one, so a charge still held then would be paid again by the next plant.
 */
export async function plantPrivateTree({
  userId,
  isModerator,
  attemptId,
  accountType,
  expectedPrice,
}: {
  userId: number;
  isModerator?: boolean;
  attemptId: string;
  /** The price the player was shown; a plant at another price is refused before anything moves. */
  expectedPrice?: number;
  /** The one colour the player chose to pay with; unset spends PRIVATE_TREE_ACCOUNT_TYPES in order. */
  accountType?: BuzzSpendType;
}): Promise<PlantedTree> {
  const prefix = plantChargePrefix(userId, attemptId);
  const freeKey = freePlantKey(userId, attemptId);
  const context = { userId, amount: PRIVATE_TREE_PRICE };

  const findPlanted = async (db: Pick<typeof dbWrite, '$queryRaw'>) => {
    const [tree] = await db.$queryRaw<PlantedTree[]>`
      SELECT id, "inviteCode" FROM "EventTree" WHERE "plantKey" IN (${prefix}, ${freeKey})
    `;
    return tree ?? null;
  };
  // Every leg, not any: a plant split across colours can be part refunded.
  const isRefunded = async () =>
    (await readPrefixRefundState(prefix, context, CHARGE_LOCKED_READ)).missing.length === 0;
  const refund = () =>
    refundAllLegsByPrefix(
      { externalTransactionIdPrefix: prefix, description: 'Tree Farm: no sapling to plant' },
      { refund: CHARGE_LOCKED_REFUND, read: CHARGE_LOCKED_READ }
    );
  // Refusals made where nothing can be held under the key: before charging (`chargeByPrefix` runs
  // it only after finding nothing held, and looks again before throwing), a declined charge, or a
  // claim `recordKeyedCharge` already refunded. They skip the settle, so a ledger outage does not
  // turn an ordinary refusal into "may have gone through".
  const nothingHeld = new WeakSet<object>();
  const markNothingHeld = <E extends object>(error: E) => (nothingHeld.add(error), error);
  // Any other refusal (event closed, not eligible, the charge refunded or part refunded meanwhile)
  // can meet a charge an earlier request left under the key, and is permanent for that key: refunds
  // what is left, or answers the tree a concurrent request planted on it. A refund that fails is
  // "may have gone through", so the client keeps the key.
  const settleRefusal = async (refusal: unknown): Promise<PlantedTree> => {
    const isRefusal = refusal instanceof TRPCError && getHTTPStatusCodeFromError(refusal) < 500;
    if (!isRefusal) throw refusal;
    if (nothingHeld.has(refusal)) {
      // A claim refused while a concurrent same-key request recorded the tree: answer that tree.
      const planted = await findPlanted(dbWrite);
      if (planted) return planted;
      throw refusal;
    }
    const outcome = await refundUnlessRecorded(prefix, context, {
      isRecorded: async (tx) => (await findPlanted(tx)) != null,
      isRefunded,
      refund,
    });
    const planted = outcome === 'recorded-elsewhere' ? await findPlanted(dbWrite) : null;
    if (planted) return planted;
    throw refusal;
  };

  const earlier = await findPlanted(dbWrite);
  if (earlier) return earlier;
  const inviteCode = await generateCleanCode(INVITE_CODE_LENGTH);
  // A charge already held under this key (one made at an older price) takes the paid path, which
  // refunds a charge that doesn't match the price now. A failed lookup throws: a 500 keeps the key.
  const price = await getPrivateTreePrice(userId);
  const held = (await getMultiAccountTransactionsByPrefix(prefix)).length > 0;
  // Another tab may still say Free after the free tree was planted. Nothing is held, so a 400 is safe.
  if (!held && expectedPrice !== undefined && expectedPrice !== price)
    throw throwBadRequestError('The price of a tree has changed. Check it and try again');
  if (!held && price === 0) {
    await assertCanPlayTreeFarm(userId, isModerator);
    await assertCanPlant(dbWrite, userId);
    try {
      const planted = await dbWrite.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`);
        return claimTree(tx, { userId, prefix: freeKey, inviteCode, free: true });
      });
      // The held-legs read can lag a charge an older request made under this key: once the free
      // tree answers the key, nothing else would refund it. No legs is a no-op.
      await refund().catch((error) =>
        logToAxiom({
          name: 'tree-farm-plant-charge-with-no-tree',
          type: 'warning',
          message: 'free plant could not clear its key',
          userId,
          payload: { externalTransactionIdPrefix: prefix, error: (error as Error).message },
        })
      );
      return planted;
    } catch (error) {
      // A unique index refused it: a concurrent request on this key planted it, or one on another
      // key took the sponsor's one active tree. Answer that as the refusal it is, not a 500.
      const planted = await findPlanted(dbWrite);
      if (planted) return planted;
      if (!(error instanceof TRPCError)) await assertCanPlant(dbWrite, userId);
      throw error;
    }
  }
  try {
    await assertCanPlayTreeFarm(userId, isModerator);
    await chargeByPrefix(prefix, context, {
      reusable: true,
      expected: {
        amount: PRIVATE_TREE_PRICE,
        fromAccountId: userId,
        fromAccountTypes: PRIVATE_TREE_ACCOUNT_TYPES,
        toAccountId: 0,
        type: TransactionType.Purchase,
      },
      beforeCharging: () =>
        assertCanPlant(dbWrite, userId).catch((error) => {
          throw markNothingHeld(error);
        }),
      // Only the new charge narrows to the chosen colour. `expected` keeps every allowed colour, so
      // a retry that picked another colour still finds the charge its key already holds.
      charge: () =>
        createMultiAccountBuzzTransaction({
          amount: PRIVATE_TREE_PRICE,
          fromAccountId: userId,
          fromAccountTypes: accountType ? [accountType] : PRIVATE_TREE_ACCOUNT_TYPES,
          toAccountId: 0,
          externalTransactionIdPrefix: prefix,
          description: 'Tree Farm: planted a private tree',
          type: TransactionType.Purchase,
        }),
      declined: () =>
        markNothingHeld(
          new TRPCError({ code: 'BAD_REQUEST', message: 'Unable to charge for the tree' })
        ),
    });

    return await recordKeyedCharge(prefix, context, {
      findRecorded: findPlanted,
      isRefunded,
      record: (tx) => claimTree(tx, { userId, prefix, inviteCode }),
      refund,
      recordFailed: (error) => (error instanceof Object ? markNothingHeld(error) : error),
      // A retry is refused before it reaches the charge, so the refund gets its retries here.
      refundAttempts: ROUTINE_REFUSAL_REFUND_ATTEMPTS,
    });
  } catch (error) {
    try {
      return await settleRefusal(error);
    } catch (answer) {
      // The charge may stand with no tree, and there is no reconciler: this line is how one is
      // found. Also fires for a same-key request still in progress, which usually plants.
      if (answer instanceof TRPCError && answer.message === PAYMENT_OUTCOME_UNKNOWN_MESSAGE)
        logToAxiom({
          name: 'tree-farm-plant-charge-with-no-tree',
          type: 'warning',
          message: 'charge with no tree',
          userId,
          payload: { externalTransactionIdPrefix: prefix },
        });
      throw answer;
    }
  }
}

/**
 * On the charge key's transaction (or its own, for a free tree): takes a current-band ready tree
 * for the sponsor. `free` is re-checked under the player's lock: a free plant that finds a tree
 * the player planted since is refused, so only one plant can ever be free.
 */
async function claimTree(
  tx: Prisma.TransactionClient,
  {
    userId,
    prefix,
    inviteCode,
    free = false,
  }: { userId: number; prefix: string; inviteCode: string; free?: boolean }
): Promise<PlantedTree> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PRIVATE_PLANT_LOCK}::int, ${userId}::int)`;
  if (free && (await getPrivateTreePrice(userId, tx)) !== 0)
    throw throwBadRequestError('Your free tree is already planted. Try again to plant another');
  const band = skyBandAt();
  // A plant on another attempt key may have claimed or used up the day since the pre-charge check.
  await assertCanPlant(tx, userId, band);

  const [tree] = await tx.$queryRaw<PlantedTree[]>`
    UPDATE "EventTree" SET kind = 'private', status = 'private_open', "sponsorId" = ${userId},
      "inviteCode" = ${inviteCode}, "plantKey" = ${prefix}, "plantedAt" = now()
    WHERE id = (
      SELECT id FROM "EventTree"
      WHERE event = ${EVENT} AND status = 'ready' AND band = ${band}
      ORDER BY "readyAt", id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, "inviteCode"
  `;
  if (!tree)
    throw throwBadRequestError('No saplings are ready right now. Try again in a few minutes');
  await tx.$executeRaw`
    INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${tree.id}, ${userId})
  `;
  return tree;
}

const CANT_JOIN = "You can't join this tree";

/**
 * Joins a private tree by its invite code. Counted under the tree's row lock, so the cap holds
 * against concurrent joins. Joining again is a no-op (unless the player has since been
 * suspended from placing); a removed member can't come back.
 */
export async function joinPrivateTree({
  userId,
  isModerator,
  code,
}: {
  userId: number;
  isModerator?: boolean;
  code: string;
}) {
  await assertCanPlayTreeFarm(userId, isModerator);
  // A seat can't be freed once taken, so refuse a player who could never hang here.
  if (await isPlacementSuspended(userId)) throw throwBadRequestError(CANT_JOIN);
  return dbWrite.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`);
    const [tree] = await tx.$queryRaw<{ id: number; status: string; sponsorId: number }[]>`
      SELECT id, status, "sponsorId" FROM "EventTree"
      WHERE "inviteCode" = ${code} AND event = ${EVENT}
      FOR UPDATE
    `;
    if (!tree) throw throwNotFoundError('That invite link is not valid');
    if (!(PRIVATE_STATUSES as readonly string[]).includes(tree.status))
      throw throwBadRequestError('This tree is no longer taking friends');

    const [member] = await tx.$queryRaw<{ removedAt: Date | null }[]>`
      SELECT "removedAt" FROM "EventTreeMember" WHERE "treeId" = ${tree.id} AND "userId" = ${userId}
    `;
    if (member?.removedAt) throw throwBadRequestError("You can't rejoin this tree");
    if (member) return { treeId: tree.id };
    if (await isPlacementBlocked({ ownerId: tree.sponsorId, placerId: userId }, tx))
      throw throwBadRequestError(CANT_JOIN);

    const [count] = await tx.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM "EventTreeMember"
      WHERE "treeId" = ${tree.id} AND "removedAt" IS NULL
    `;
    if ((count?.n ?? 0) >= PRIVATE_TREE_MEMBER_CAP)
      throw throwBadRequestError('This tree has all the friends it can take');
    await tx.$executeRaw`
      INSERT INTO "EventTreeMember" ("treeId", "userId") VALUES (${tree.id}, ${userId})
    `;
    return { treeId: tree.id };
  });
}

/**
 * Refunds every plant whose tree failed, or that never filled by the end of the event. A full tree
 * still in load-in at the end ships with the line instead, unless the line is switched off then:
 * nothing ships with it off, so a full tree is refunded too. Once each:
 * the tree is stamped `refundedAt`, and a leg the ledger already shows refunded is not refunded
 * again. One failure is logged and left for the next run, never thrown: the line job runs this
 * first and must not stall on a down ledger.
 */
export async function refundPrivatePlants(now = new Date(), { lineOn = true } = {}) {
  const ended = now >= TREE_FARM_2026_ENDS_AT;
  const unshipped = ended ? (lineOn ? ['private_open'] : ['private_open', 'private_full']) : [];
  const due = await dbWrite.$queryRaw<{ id: number; sponsorId: number; plantKey: string }[]>`
    SELECT id, "sponsorId", "plantKey" FROM "EventTree"
    WHERE event = ${EVENT} AND kind = 'private' AND "plantKey" IS NOT NULL
      AND "refundedAt" IS NULL
      AND (status = 'failed' OR status = ANY(${unshipped}::text[]))
    ORDER BY id LIMIT 50
  `;
  let refunded = 0;
  for (const tree of due) {
    try {
      // Failed first, under the row lock a ship holds: a tree that shipped meanwhile is skipped, and
      // one failed here can no longer ship.
      const taken = await dbWrite.$executeRaw`
        UPDATE "EventTree" SET status = 'failed',
          "failReason" = COALESCE("failReason", 'event ended')
        WHERE id = ${tree.id} AND "refundedAt" IS NULL
          AND (status = 'failed' OR status = ANY(${unshipped}::text[]))
      `;
      if (!taken) continue;
      // Reverses each leg still unrefunded, so a part-refunded plant is finished, never skipped.
      // A free tree charged nothing and gives nothing back.
      const free = isFreePlantKey(tree.plantKey);
      if (!free)
        await refundAllLegsByPrefix({
          externalTransactionIdPrefix: tree.plantKey,
          description: ended
            ? 'Tree Farm: your tree did not ship'
            : 'Tree Farm: your tree was pulled',
        });
      await dbWrite.$executeRaw`UPDATE "EventTree" SET "refundedAt" = now() WHERE id = ${tree.id}`;
      if (!free) refunded++;
    } catch (error) {
      logToAxiom({
        name: 'treefarm.private-refund',
        type: 'error',
        message: (error as Error).message,
        payload: { treeId: tree.id },
      });
    }
  }
  return { refunded };
}
