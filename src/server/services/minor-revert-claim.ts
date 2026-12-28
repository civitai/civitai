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

/** This revert's own claim, still live. */
export const revertClaimHeldPredicate = (token: string) => Prisma.sql`
  m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->${REVERT_CLAIM_KEY}->>'token' = ${token}::text
  AND ${liveRevertClaimPredicate}
`;

/**
 * Renews this revert's claim for another expiry window, or false once it has lapsed or been replaced,
 * when a confirm may already have landed and the revert must not write.
 */
export async function holdMinorRevertClaim(
  client: Pick<typeof dbWrite, '$executeRaw'>,
  modelId: number,
  token: string
) {
  const held = await client.$executeRaw`
    UPDATE "Model" m
    SET meta = jsonb_set(m.meta, ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}, ${REVERT_CLAIM_KEY}, 'at'], to_jsonb(now()))
    WHERE m.id = ${modelId}
      AND ${revertClaimHeldPredicate(token)}
  `;
  return held > 0;
}

export const REVERT_CLAIM_HEARTBEAT_MS = 60_000;

/**
 * Renews the claim every minute until stopped. A renewal that finds the claim gone stops: the claim
 * cannot come back, so the revert's own checks before each write refuse from then on.
 */
export function heartbeatMinorRevertClaim(
  client: Pick<typeof dbWrite, '$executeRaw'>,
  modelId: number,
  token: string
) {
  const timer = setInterval(() => {
    holdMinorRevertClaim(client, modelId, token).then(
      (held) => {
        if (!held) clearInterval(timer);
      },
      // A failed renewal is retried on the next beat; the claim still has its expiry window.
      () => undefined
    );
  }, REVERT_CLAIM_HEARTBEAT_MS);
  return () => clearInterval(timer);
}
