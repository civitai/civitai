import { Prisma } from '@prisma/client';
import {
  getImageIdsThatMayLeaveSite,
  imageMayLeaveSiteSql,
} from '~/server/common/image-visibility';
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
  throw new CloseRefusedError(
    `${engine} close refused: ${why}, field unmeasured (withheld ${field - sendable} of ${field})`,
    field - sendable
  );
}

/** A close refused because withheld entries would decide it; a later run may close it. */
export class CloseRefusedError extends Error {
  constructor(message: string, readonly withheld: number) {
    super(message);
    this.name = 'CloseRefusedError';
  }
}

/** Refused closes after which the challenge completes with no winners instead. */
export const CLOSE_REFUSAL_CAP = 24;
const CLOSE_REFUSAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Counts one refused close and says whether the challenge should stop refusing: at the cap, or a
 * day past its end, whichever comes first. Either pins the count at the cap, so every later run
 * sees `closeRefusalCapped` and never ranks the field again.
 */
// Swap the counter for metadata.completion.attempts once civitai/civitai#10849 lands.
export async function countCloseRefusal(challengeId: number, now = new Date()) {
  const [row] = await dbWrite.$queryRaw<{ refusals: number }[]>`
    UPDATE "Challenge"
    SET metadata = jsonb_set(
      COALESCE(metadata, '{}'::jsonb),
      '{closeRefusals}',
      to_jsonb(
        CASE WHEN "endsAt" <= ${new Date(now.getTime() - CLOSE_REFUSAL_MAX_AGE_MS)}
          THEN GREATEST(COALESCE((metadata->>'closeRefusals')::int, 0) + 1, ${CLOSE_REFUSAL_CAP})
          ELSE COALESCE((metadata->>'closeRefusals')::int, 0) + 1
        END
      )
    )
    WHERE id = ${challengeId}
    RETURNING (metadata->>'closeRefusals')::int AS refusals
  `;
  const refusals = row?.refusals ?? 0;
  return { refusals, capped: refusals >= CLOSE_REFUSAL_CAP };
}

/**
 * Whether a refused close already reached the cap, from the challenge's metadata. The cap was
 * written by an earlier run, at least a completion retry ago, so a replica read sees it.
 */
export function closeRefusalCapped(metadata: unknown) {
  const refusals = (metadata as { closeRefusals?: unknown } | null)?.closeRefusals;
  return typeof refusals === 'number' && refusals >= CLOSE_REFUSAL_CAP;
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

const BACKFILL_PAGE = 50;

type Placement = {
  userId: number;
  imageId: number | null;
  position: number;
  reason: string | null;
};

/**
 * The final placements whose images may leave the site, read fresh on the primary.
 *
 * A placement is dropped when its image is withheld or missing, or its entrant already placed.
 * Once any is dropped the kept ones are renumbered 1..n; otherwise their places, gaps included, are
 * left as they were. Dropped places are then refilled, one for one, by the next sendable entrants
 * in `ranked` order who have not placed. A refill has a null reason, so the recent-winner ideas
 * skip it. When `placements` is empty, for any cause, `fillWhenEmpty` places are filled the same
 * way.
 *
 * A failed read throws, so nothing is paid. When places were wanted and none may be sent, the
 * close is refused (CloseRefusedError).
 */
export async function keepSendablePlacements({
  engine,
  challengeId,
  placements,
  ranked,
  fillWhenEmpty = 0,
}: {
  engine: string;
  challengeId: number;
  placements: Placement[];
  ranked: { userId: number; imageId: number }[];
  fillWhenEmpty?: number;
}): Promise<(Placement & { imageId: number })[]> {
  const sendable = await getImageIdsThatMayLeaveSite(
    dbWrite,
    placements.flatMap((entry) => (entry.imageId == null ? [] : [entry.imageId]))
  );
  const kept: (Placement & { imageId: number })[] = [];
  const placed = new Set<number>();
  let dropped = 0;
  for (const entry of placements) {
    if (entry.imageId == null || !sendable.has(entry.imageId) || placed.has(entry.userId)) {
      dropped++;
      continue;
    }
    kept.push({ ...entry, imageId: entry.imageId });
    placed.add(entry.userId);
  }
  // Only once something is dropped: an earlier gap (a duplicate pick dropped) is left as it was.
  if (dropped) kept.forEach((entry, i) => (entry.position = i + 1));
  let next = (kept.at(-1)?.position ?? 0) + 1;
  const wanted = placements.length || fillWhenEmpty;
  for (let start = 0; kept.length < wanted && start < ranked.length; start += BACKFILL_PAGE) {
    const page = ranked
      .slice(start, start + BACKFILL_PAGE)
      .filter((entry) => !placed.has(entry.userId));
    const pageSendable = await getImageIdsThatMayLeaveSite(
      dbWrite,
      page.map((entry) => entry.imageId)
    );
    for (const entry of page) {
      if (kept.length >= wanted) break;
      if (placed.has(entry.userId) || !pageSendable.has(entry.imageId)) continue;
      kept.push({ userId: entry.userId, imageId: entry.imageId, position: next++, reason: null });
      placed.add(entry.userId);
    }
  }
  if (!kept.length && wanted) {
    refuseClose(engine, challengeId, placements.length, 0, 'no placement may be sent');
  }
  return kept;
}
