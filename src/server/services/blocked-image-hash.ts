import { NEWEST_BLOCKLIST_ROW_SQL } from '@civitai/shared/held-media';
import { env } from '~/env/server';
import { clickhouse } from '~/server/clickhouse/client';
import { BlockImageReason } from '~/shared/utils/prisma/enums';
import { withRetries } from '~/utils/errorHandling';

/**
 * A blocklist store call failed. Only the driver error's class and code are kept: its message can
 * quote the statement, hashes included (`$query` appends the whole query), and callers log it.
 */
export class BlocklistStoreError extends Error {
  readonly code: unknown;
  constructor(failure: unknown) {
    const code = (failure as { code?: unknown })?.code;
    super('blocked_images: the blocklist call failed', {
      cause: { name: (failure as Error)?.name, code },
    });
    this.name = 'BlocklistStoreError';
    this.code = code;
  }
}

/** Runs one blocklist store call, rethrowing its failure as a BlocklistStoreError. */
export async function blocklistCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new BlocklistStoreError(error);
  }
}

/** Whether the live blocklist can be read here; without it every hash reads as not blocked. */
export function canCheckBlockedImageHash() {
  return !!env.BLOCKED_IMAGE_HASH_CHECK && !!clickhouse;
}

const NEAR_MATCH_BITS = 5;
/**
 * The one match distance, for both lookups. They differ in which rows count: getIsImageBlocked reads
 * every enabled row, findBlockedImageMatch each hash's newest. $query writes it into the SQL as it is.
 */
const isNearMatch = (hash: bigint) => `bitCount(bitXor(hash, ${hash})) < ${NEAR_MATCH_BITS}`;

/** Whether a perceptual hash is on the live blocklist, near matches included. */
export async function getIsImageBlocked(hash: bigint) {
  if (!env.BLOCKED_IMAGE_HASH_CHECK || !clickhouse) return false;

  const client = clickhouse;
  // $query has no retry of its own, and the observed failure is a dropped socket.
  const rows = await blocklistCall(() =>
    withRetries(
      () => client.$query<{ count: number }>`
        SELECT cast(count() as int) as count
        FROM blocked_images
        WHERE ${isNearMatch(hash)} AND disabled = false
      `,
      2,
      250
    )
  );

  return (rows?.[0]?.count ?? 0) > 0;
}

export type BlockedImageMatch = { hash: string; reason: string };

/**
 * The live blocklist entry a hash matches, or null. A CSAM entry comes first, then the nearest.
 * Unlike {@link getIsImageBlocked}, it throws when the blocklist cannot be read here.
 */
export async function findBlockedImageMatch(hash: bigint): Promise<BlockedImageMatch | null> {
  const client = clickhouse;
  if (!canCheckBlockedImageHash() || !client)
    throw new BlocklistStoreError(new Error('blocklist not configured'));

  const rows = await blocklistCall(() =>
    withRetries(
      () => client.$query<{ entryHash: string; reason: string }>`
        SELECT toString(hash) AS entryHash, tupleElement(newest, 1) AS reason
        FROM (
          SELECT hash, ${NEWEST_BLOCKLIST_ROW_SQL} AS newest, max(created_at) AS newestAt
          FROM blocked_images
          WHERE ${isNearMatch(hash)}
          GROUP BY hash
        )
        WHERE tupleElement(newest, 2) = false
        ORDER BY
          tupleElement(newest, 1) = '${BlockImageReason.CSAM}' DESC,
          bitCount(bitXor(hash, ${hash})),
          newestAt DESC
        LIMIT 1
      `,
      2,
      250
    )
  );
  const row = rows[0];
  return row ? { hash: row.entryHash, reason: row.reason || 'unknown' } : null;
}
