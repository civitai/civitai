/**
 * The review vector set's embed drain: takes open rows with no vector, re-checks each against the
 * rule in the same query, embeds them, and stores each vector only if the row still qualifies.
 */
import { logger } from '@/utils/logger';
import { IMAGE_ROW_COLUMNS, type ImageRow } from '../eligibility';
import { buildEmbedInput, type EmbedInput, type Embedder } from '../embedder';
import type { ModelStamp } from '../qdrant';
import { RETENTION_DAYS, blockedLaneSql, inSetSql } from './predicate';
import { TABLE, bumpDay, queueBlobDeletes, type Counts, type TxDb } from './set';

/** Where the orchestrator keeps its copy of one input's vector; null when it cannot be named. */
export type BlobKeyFor = (input: EmbedInput, stamp: ModelStamp) => string | null;

export type DrainDeps = {
  db: TxDb;
  embedder: Pick<Embedder, 'embed'>;
  blobKeyFor: BlobKeyFor;
  /** Checks the media URL answers before it is sent; false skips the row. */
  reachable: (url: string) => Promise<boolean>;
  /** Rows taken per pass. */
  cap: number;
};

/** Open rows with no vector whose image still qualifies, oldest first. */
export async function claimRows(db: TxDb, cap: number): Promise<ImageRow[]> {
  const { rows } = await db.query<ImageRow>(
    `SELECT ${IMAGE_ROW_COLUMNS}
     FROM ${TABLE} r JOIN "Image" i ON i.id = r."imageId"
     WHERE r.lane = 'open' AND r.vector IS NULL AND r."skipReason" IS NULL
       AND i.ingestion::text = 'Scanned'
       AND ${inSetSql('i')} AND NOT ${blockedLaneSql('i')}
     ORDER BY r."enqueuedAt", r."imageId"
     LIMIT $1`,
    [cap]
  );
  return rows;
}

/** A HEAD that follows redirects: a 404 or 410 at the end is unreachable, anything else may pass later. */
export function headReachable(fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = 10_000) {
  return async (url: string) => {
    const res = await fetchImpl(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404 || res.status === 410) return false;
    if (!res.ok) throw new Error(`HEAD ${res.status}`);
    return true;
  };
}

async function skip(db: TxDb, id: number, reason: string) {
  await db.query(
    `UPDATE ${TABLE} SET "skipReason" = $2, "skippedAt" = now() WHERE "imageId" = $1 AND vector IS NULL`,
    [id, reason]
  );
}

/** Stores a vector if the row is still open, unembedded and in the set; otherwise queues its blob key. */
async function store(db: TxDb, id: number, vector: number[], key: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const { rows } = await tx.query(
      `UPDATE ${TABLE} r SET vector = $2::real[], "embeddedAt" = now(),
         "expiresAt" = now() + interval '${RETENTION_DAYS} days', "orchBlobKey" = $3
       FROM "Image" i
       WHERE r."imageId" = $1 AND i.id = r."imageId" AND r.lane = 'open' AND r.vector IS NULL
         AND ${inSetSql('i')} AND NOT ${blockedLaneSql('i')}
       RETURNING r."imageId"`,
      [id, vector, key]
    );
    if (!rows.length) await queueBlobDeletes(tx, [key]);
    return rows.length > 0;
  });
}

/** One drain pass. */
export async function drain({
  db,
  embedder,
  blobKeyFor,
  reachable,
  cap,
}: DrainDeps): Promise<Counts> {
  const counts: Counts = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const inputs: EmbedInput[] = [];
  const claimed = await claimRows(db, cap);
  // Rows past the cap wait for the next pass; none is dropped.
  if (claimed.length === cap) bump('cap-reached');
  for (const row of claimed) {
    const built = buildEmbedInput(row);
    if ('skip' in built) {
      await skip(db, row.id, built.skip);
      bump(`skipped:${built.skip}`);
      continue;
    }
    const url = built.input.imageUrl ?? built.input.videoUrl;
    let ok: boolean;
    try {
      ok = !!url && (await reachable(url));
    } catch (err) {
      // Left for the next pass.
      logger.warn(
        { imageId: row.id, err: (err as Error).message },
        'review-set: media check failed'
      );
      continue;
    }
    if (!ok) {
      await skip(db, row.id, 'unreachable');
      bump('skipped:unreachable');
      continue;
    }
    inputs.push(built.input);
  }
  if (!inputs.length) return counts;

  const byId = new Map(inputs.map((input) => [Number(input.id), input]));
  const result = await embedder.embed(inputs);
  for (const [id, vector] of result.vectors) {
    const input = byId.get(id);
    const key = input && result.stamp ? blobKeyFor(input, result.stamp) : null;
    if (!key) {
      // Without a key its orchestrator copy could never be deleted, so the vector is not kept, and the
      // row is skipped so it is not sent again.
      logger.error({ imageId: id }, 'review-set: no blob key for an embedded input');
      await skip(db, id, 'unkeyed');
      bump('unkeyed');
      continue;
    }
    bump((await store(db, id, vector, key)) ? 'embedded' : 'left-before-store');
  }
  for (const id of result.rejected ?? []) {
    await skip(db, id, 'rejected');
    bump('skipped:rejected');
  }
  await bumpDay(db, counts);
  if (result.error) throw result.error;
  return counts;
}
