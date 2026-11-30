import type { Prisma } from '@prisma/client';
import { refreshSession } from '~/server/auth/session-invalidation';
import { dbWrite } from '~/server/db/client';
import { syncEventRosterMember } from '~/server/events/points/roster-sync';
import { syncOwnerEventHats } from '~/server/events/points/sync';
import { trackModActivity } from '~/server/services/moderator.service';
import { isParticipationBannedMeta } from '~/server/services/participation-ban';
import { lockUserRow } from '~/server/services/user-row-lock';
import {
  handleLogError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';

export const PARTICIPATION_BAN_REASON_MAX = 1000;
export const PARTICIPATION_BAN_GATE_REF_MAX = 200;
const PARTICIPATION_BAN_ACTIVITY = 'participationBan';

export type ParticipationBanAction = 'set' | 'clear';

type BanClient = Pick<Prisma.TransactionClient, '$queryRawUnsafe' | '$executeRaw'>;

/** What a change reaches outside the database: the session's meta, live event hats and rosters. */
export type ParticipationBanEffects = {
  refreshSession: (userId: number) => Promise<unknown>;
  syncEventStanding: (userId: number) => Promise<unknown>;
};

const defaultEffects: ParticipationBanEffects = {
  refreshSession: (userId) => refreshSession(userId, { caller: 'moderation' }),
  syncEventStanding: (userId) =>
    Promise.all([syncOwnerEventHats(userId), syncEventRosterMember(userId)]),
};

/**
 * Sets or lifts the participation ban on one account. The ModActivity row carries the reason and is
 * written in the same transaction as the change, so a ban that cannot be audited is not written;
 * a repeat changes nothing and is still audited. Only `contestBanDetails` is written, in place, so a
 * concurrent write to another `meta` key is never lost.
 */
export async function setParticipationBan(
  {
    userId,
    action,
    reason,
    gateRef,
    moderatorId,
  }: {
    userId: number;
    action: ParticipationBanAction;
    reason: string;
    gateRef?: string;
    moderatorId: number;
  },
  client: { $transaction: <T>(fn: (tx: BanClient) => Promise<T>) => Promise<T> } = dbWrite,
  effects: ParticipationBanEffects = defaultEffects
) {
  const trimmedReason = reason.trim();
  if (!trimmedReason) throw throwBadRequestError('A reason is required.');
  if (trimmedReason.length > PARTICIPATION_BAN_REASON_MAX)
    throw throwBadRequestError(
      `The reason is longer than ${PARTICIPATION_BAN_REASON_MAX} characters.`
    );
  if (userId === moderatorId)
    throw throwBadRequestError('You cannot change the participation ban on your own account.');

  const result = await client.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    const [row] = await tx.$queryRawUnsafe<{ meta: unknown }[]>(
      `SELECT meta FROM "User" WHERE id = $1`,
      userId
    );
    if (!row) throw throwNotFoundError(`No user with id ${userId}.`);
    const before = isParticipationBannedMeta(row.meta);
    const after = action === 'set';

    if (before !== after) {
      if (after)
        await tx.$queryRawUnsafe(
          `UPDATE "User" SET meta = jsonb_set(
             CASE WHEN jsonb_typeof(meta) = 'object' THEN meta ELSE '{}'::jsonb END,
             '{contestBanDetails}',
             jsonb_build_object('bannedAt', $2::text, 'detailsInternal', $3::text)
           ) WHERE id = $1`,
          userId,
          new Date().toISOString(),
          trimmedReason
        );
      else
        await tx.$queryRawUnsafe(
          `UPDATE "User" SET meta = meta - 'contestBanDetails' WHERE id = $1`,
          userId
        );
    }

    // Reason and gateRef go last, as JSON, so a `:` in either cannot shift the fields before them.
    await trackModActivity(
      moderatorId,
      {
        entityType: 'user',
        entityId: userId,
        activity: `${PARTICIPATION_BAN_ACTIVITY}:${action}:${before}:${after}:${JSON.stringify({
          reason: trimmedReason,
          gateRef: gateRef ?? null,
        })}`,
      },
      tx
    );
    return { userId, action, before, after, changed: before !== after };
  });

  if (result.changed)
    await Promise.all([
      effects.refreshSession(userId).catch(handleLogError),
      effects.syncEventStanding(userId).catch(handleLogError),
    ]);
  return result;
}
