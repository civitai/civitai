import { Prisma } from '@prisma/client';
import { imageMayLeaveSiteSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import type { RankableEntry } from '~/server/games/daily-challenge/challenge-judging-engine';
import type { ComparisonImage } from '~/server/games/daily-challenge/challenge-pairwise';
import { logToAxiom } from '~/server/logging/client';

/**
 * Refuses a close where withheld entries take out other entrants and leave fewer than two that may
 * be sent: the remainder would otherwise win by default. The challenge stays for a later close.
 */
export function refuseIfWithheldDecides(
  engine: string,
  challengeId: number,
  field: RankableEntry[],
  sendable: RankableEntry[]
) {
  const sendableEntrants = new Set(sendable.map((entry) => entry.userId)).size;
  if (sendableEntrants >= 2) return;
  if (new Set(field.map((entry) => entry.userId)).size === sendableEntrants) return;
  refuseClose(
    engine,
    challengeId,
    field.length,
    sendable.length,
    'fewer than two entrants may be sent'
  );
}

/** Logs a refused close, one line each so a challenge that keeps refusing can be found, and throws. */
export function refuseClose(
  engine: string,
  challengeId: number,
  field: number,
  sendable: number,
  why: string
): never {
  logToAxiom({
    type: 'warning',
    name: 'challenge-close-refused',
    challengeId,
    engine,
    message: why,
    payload: { fieldSize: field, sendable },
  });
  throw new Error(
    `${engine} close refused: ${why}, field unmeasured (withheld ${field - sendable} of ${field})`
  );
}

/** The images that may be sent to the comparison model now, read on the primary. */
export async function loadComparisonImages(
  imageIds: number[]
): Promise<Map<number, ComparisonImage>> {
  const unique = [...new Set(imageIds)];
  if (!unique.length) return new Map();
  const rows = await dbWrite.$queryRaw<ComparisonImage[]>`
    SELECT i.id AS "imageId", i.url, i."nsfwLevel"
    FROM "Image" i
    WHERE i.id IN (${Prisma.join(unique)}) AND ${imageMayLeaveSiteSql()}
  `;
  return new Map(rows.map((row) => [row.imageId, row]));
}
