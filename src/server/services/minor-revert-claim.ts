import { Prisma } from '@prisma/client';
import type { dbWrite } from '~/server/db/client';
import { throwBadRequestError } from '~/server/utils/errorHandling';

// A leaf so model.service can refuse on a live claim without joining minor-hash.service's imports.
export const MINOR_FLAG_SNAPSHOT_KEY = 'minorFlagSnapshot';
export const REVERT_CLAIM_KEY = 'revertClaim';

// Expires so a revert that died mid-write cannot block confirms on the model for good.
export const liveRevertClaimPredicate = Prisma.sql`
  COALESCE(
    (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->${REVERT_CLAIM_KEY}->>'at')::timestamptz
      > now() - interval '5 minutes',
    false
  )
`;

/** A moderator's minor set or confirm refuses while a revert claim is live, rather than being undone by it. */
export async function refuseWhileMinorRevertLive(
  client: Pick<typeof dbWrite, '$queryRaw'>,
  modelId: number
) {
  const [row] = await client.$queryRaw<{ reverting: boolean }[]>`
    SELECT ${liveRevertClaimPredicate} AS reverting FROM "Model" m WHERE m.id = ${modelId}
  `;
  if (row?.reverting)
    throw throwBadRequestError('This minor flag is being reverted. Reload and try again.');
}
