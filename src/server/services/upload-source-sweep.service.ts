import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import client, { type Counter } from 'prom-client';
import { isProd } from '~/env/other';
import { env } from '~/env/server';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, getFliptVariant } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { uploadSourceKeyHolders, type UploadKeyStore } from '~/server/services/image-url-ownership';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import {
  headWithin,
  uploadCopyDeadlineMs,
  withDeadline,
  type UploadCopyDeps,
} from '~/server/services/upload-copy.service';
import { copyObject } from '~/utils/s3-copy';
import { getImageUploadBackend, getImageUploadProbeBackend } from '~/utils/s3-utils';

/** A key is swept this long after the row that copied it was written. */
export const UPLOAD_SOURCE_DELETE_AFTER_HOURS = 24;
/** Changed-source ingests one uploader may cause in 24 h; past this a changed key is held and denied. */
export const UPLOAD_SOURCE_CHANGED_CAP_PER_DAY = 3;
/** After this many failed deletes an entry is left for the overdue alert. */
export const UPLOAD_SOURCE_MAX_ATTEMPTS = 5;
const BATCH_SIZE = 1000;
const CONCURRENCY = 16;
/** No page of entries starts past this; the job's lock outlives it. */
export const UPLOAD_SOURCE_RUN_BUDGET_MS = 40 * 60 * 1000;

export type UploadSourceSweepMode = 'off' | 'dry-run' | 'on';

/**
 * Set to true, in its own PR, only once every reader that lists an owner's images by id (including the
 * feed-go mirrors of `image-visibility.service`) hides changed-source rows (`metadata.rewrittenFrom`). Until
 * then `on` runs as `dry-run`, since `on` is what writes changed-source rows.
 */
export const CHANGED_SOURCE_ROWS_HIDDEN_IN_ALL_READERS = false;

type ChangedSourceState = { signalId?: number; changedRowId?: number; held?: boolean };

export type UploadSourceEntry = {
  entityId: number;
  createdAt: Date;
  data: {
    key: string;
    orphan?: boolean;
    slice?: string;
    uploaderId?: number;
    sourceEtag?: string | null;
    attempts?: number;
    dryRunAt?: string;
    changed?: ChangedSourceState;
  };
};

type Store = Awaited<ReturnType<UploadCopyDeps['getStore']>>;

export type UploadSourceSweepDeps = {
  db: Prisma.TransactionClient & Pick<typeof dbWrite, '$transaction'>;
  getStore: () => Promise<Store>;
  readMode: () => Promise<UploadSourceSweepMode>;
  /** Writes the changed-source row through the normal create path, so it is scanned like any upload. */
  createChangedSourceImage: (input: {
    userId: number;
    url: string;
    type: 'image' | 'video' | 'audio';
    sourceKey: string;
  }) => Promise<{ id: number }>;
  /** Deletes may only run against production data. */
  mayDelete: () => boolean;
  /** Whether `on` may write changed-source rows: `CHANGED_SOURCE_ROWS_HIDDEN_IN_ALL_READERS`. */
  onAllowed: () => boolean;
  now: () => number;
};

const defaultDeps: UploadSourceSweepDeps = {
  get db() {
    return dbWrite as unknown as UploadSourceSweepDeps['db'];
  },
  getStore: async () => {
    const [{ s3, bucket, backend }, { s3: probe }] = await Promise.all([
      getImageUploadBackend(),
      getImageUploadProbeBackend(),
    ]);
    return { s3, probe, bucket, backend };
  },
  readMode: async () => {
    const variant = await getFliptVariant(FLIPT_FEATURE_FLAGS.UPLOAD_SOURCE_DELETE);
    return variant === 'dry-run' || variant === 'on' ? variant : 'off';
  },
  createChangedSourceImage: async ({ userId, url, type, sourceKey }) => {
    // Imported here: image.service imports the copy helper this module builds on.
    const { createImage } = await import('~/server/services/image.service');
    return createImage({
      userId,
      url,
      type,
      changedSourceKey: sourceKey,
      allowAudio: type === 'audio',
    });
  },
  mayDelete: () => isProd && !!env.DATABASE_IS_PROD,
  onAllowed: () => CHANGED_SOURCE_ROWS_HIDDEN_IN_ALL_READERS,
  now: () => Date.now(),
};

function metrics() {
  const reg = client.register;
  const counter = (name: string, help: string, labelNames: string[]) =>
    (reg.getSingleMetric(name) as Counter<string> | undefined) ??
    new client.Counter({ name, help, labelNames, registers: [reg] });
  return {
    swept: counter('upload_source_sweep_total', 'Upload source sweep outcomes, by mode', [
      'mode',
      'result',
    ]),
    changed: counter('upload_source_changed_total', 'Upload sources changed after their copy', [
      'slice',
    ]),
  };
}

const QUEUE = Prisma.sql`type = 'UploadSourceDelete'::"JobQueueType" AND "entityType" = 'Image'::"EntityType"`;

type Cursor = { createdAt: Date; entityId: number } | null;

async function dueEntries(deps: UploadSourceSweepDeps, mode: UploadSourceSweepMode, after: Cursor) {
  const cutoff = new Date(deps.now() - UPLOAD_SOURCE_DELETE_AFTER_HOURS * 3600 * 1000);
  // Primary, oldest first, the cutoff in the query so rows inside their window never fill a batch.
  // A dry run skips the rows it has already counted, so successive runs cover the whole queue.
  return deps.db.$queryRaw<UploadSourceEntry[]>`
    SELECT "entityId", "createdAt", data FROM "JobQueue"
    WHERE ${QUEUE}
      AND "createdAt" < ${cutoff}
      ${
        after
          ? Prisma.sql`AND ("createdAt", "entityId") > (${after.createdAt}, ${after.entityId})`
          : Prisma.empty
      }
      AND COALESCE((data->>'attempts')::int, 0) < ${UPLOAD_SOURCE_MAX_ATTEMPTS}
      ${mode === 'dry-run' ? Prisma.sql`AND NOT (data ? 'dryRunAt')` : Prisma.empty}
    ORDER BY "createdAt", "entityId"
    LIMIT ${BATCH_SIZE}
  `;
}

async function mergeData(db: Prisma.TransactionClient, entityId: number, patch: object) {
  await db.$executeRaw`
    UPDATE "JobQueue" SET data = data || ${JSON.stringify(patch)}::jsonb
    WHERE ${QUEUE} AND "entityId" = ${entityId}
  `;
}

async function dropEntries(db: Prisma.TransactionClient, entityIds: number[]) {
  if (!entityIds.length) return;
  await db.$executeRaw`
    DELETE FROM "JobQueue" WHERE ${QUEUE} AND "entityId" = ANY(${entityIds}::integer[])
  `;
}

/** Batches, not `limitConcurrency`: that helper keeps starting the rest after one rejects, and
 *  nothing here may delete after the run has failed. */
async function inBatches<T>(items: T[], run: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += CONCURRENCY)
    await Promise.all(items.slice(i, i + CONCURRENCY).map(run));
}

function mediaType(contentType: string | null): 'image' | 'video' | 'audio' {
  if (contentType?.startsWith('video/')) return 'video';
  if (contentType?.startsWith('audio/')) return 'audio';
  return 'image';
}

type EntryOutcome =
  | 'deleted'
  | 'would_delete'
  | 'held'
  | 'content_held'
  | 'block_held'
  | 'gone'
  | 'source_changed'
  | 'source_ingested'
  | 'capped'
  | 'unknown'
  | 'failed';

/**
 * Sweeps the client upload keys that rows were copied away from (`UploadSourceDelete` entries) once
 * they are a day old: a key that changed after its copy is signalled to moderators and ingested once
 * as a normal upload before it goes; a key another store still reads is left alone; the rest are
 * deleted. Entries for copies no row took (`data.orphan`) delete the copy unless a row's url holds it.
 *
 * `off` (or an unreadable flag) returns before any query. `dry-run` counts, writes the change signal
 * and stamps the entries it counted. Only `on` deletes, ingests or drops entries.
 */
export async function sweepUploadSources(
  deps: UploadSourceSweepDeps = defaultDeps,
  checkIfCanceled: () => void = () => undefined
) {
  const totals: Partial<Record<EntryOutcome, number>> = {};
  const heldBy: Partial<Record<UploadKeyStore, number>> = {};
  const started = deps.now();
  const { swept, changed } = metrics();
  let mode: UploadSourceSweepMode = 'off';
  // Each entry is read once a run: one that stays (capped, unknown, failed) waits for the next run.
  let after: Cursor = null;

  while (deps.now() - started < UPLOAD_SOURCE_RUN_BUDGET_MS) {
    checkIfCanceled();
    // Per batch, so a brake takes effect within one batch.
    mode = await deps.readMode();
    if (mode === 'off') break;
    if (mode === 'on' && !deps.onAllowed()) {
      logToAxiom({
        type: 'error',
        name: 'remove-upload-sources',
        message:
          "flag reads 'on' before changed-source rows are hidden everywhere; running as dry-run",
      });
      mode = 'dry-run';
    }

    const entries = await dueEntries(deps, mode, after);
    if (!entries.length) break;
    const last = entries[entries.length - 1];
    after = { createdAt: last.createdAt, entityId: last.entityId };
    const store = await deps.getStore();
    const outcomes = new Map<number, EntryOutcome>();
    const deletable: UploadSourceEntry[] = [];

    // Change detection first: nothing a changed key holds is deleted before it is scanned.
    await inBatches(entries, async (entry) => {
      if (entry.data.orphan) return void deletable.push(entry);
      const outcome = await checkSource(deps, store, mode, entry, changed);
      if (outcome) outcomes.set(entry.entityId, outcome);
      else deletable.push(entry);
    });

    const holders = await uploadSourceKeyHolders(
      deletable.map((e) => e.data.key),
      deps.db
    );
    // A hold keeps its key as evidence. While its row exists an unblock can lift it, so the entry
    // stays to delete the key then; a hold whose row is gone (a takedown) is never lifted, so the
    // entry ends as held.
    const blockHolds = new Map(
      deletable.length
        ? (
            await deps.db.$queryRaw<{ key: string; liftable: boolean }[]>`
              SELECT key, bool_and(liftable) AS liftable FROM (
                SELECT h.key, i.id IS NOT NULL AS liftable
                FROM "UploadSourceBlockHold" h
                LEFT JOIN "Image" i ON i.id = h."imageId"
                WHERE h.key = ANY(${deletable.map((e) => e.data.key)}::text[])
                UNION ALL
                -- A takedown the CDN sync has not run yet.
                SELECT data->>'sourceKey', false FROM "JobQueue"
                WHERE type = 'CdnAccessSync' AND "entityType" = 'Image'
                  AND (data->>'moderatorDelete')::boolean
                  AND data->>'sourceKey' = ANY(${deletable.map((e) => e.data.key)}::text[])
              ) holds
              GROUP BY key
            `
          ).map((row) => [row.key, row.liftable])
        : []
    );
    const toDelete: UploadSourceEntry[] = [];
    for (const entry of deletable) {
      const stores = holders.get(entry.data.key);
      const liftable = blockHolds.get(entry.data.key);
      if (liftable !== undefined) outcomes.set(entry.entityId, liftable ? 'block_held' : 'held');
      else if (stores?.length) {
        // Content has no delete of its own to take the key over: the entry stays until it stops naming it.
        outcomes.set(entry.entityId, stores.includes('content') ? 'content_held' : 'held');
        for (const s of stores) heldBy[s] = (heldBy[s] ?? 0) + 1;
      } else toDelete.push(entry);
    }

    if (mode === 'dry-run' || !deps.mayDelete()) {
      for (const entry of toDelete) outcomes.set(entry.entityId, 'would_delete');
      await deps.db.$executeRaw`
        UPDATE "JobQueue"
        SET data = data || jsonb_build_object('dryRunAt', ${new Date(deps.now()).toISOString()})
        WHERE ${QUEUE} AND "entityId" = ANY(${entries.map((e) => e.entityId)}::integer[])
      `;
    } else {
      await inBatches(toDelete, async (entry) => {
        try {
          await store.s3.send(
            new DeleteObjectCommand({ Bucket: store.bucket, Key: entry.data.key })
          );
          outcomes.set(entry.entityId, 'deleted');
        } catch (error) {
          outcomes.set(entry.entityId, 'failed');
          const attempts = (entry.data.attempts ?? 0) + 1;
          await mergeData(deps.db, entry.entityId, { attempts });
          if (attempts >= UPLOAD_SOURCE_MAX_ATTEMPTS)
            logToAxiom({
              type: 'error',
              name: 'remove-upload-sources',
              message: 'delete failed; left for the overdue alert',
              error: (error as Error)?.message,
              payload: { entityId: entry.entityId, attempts },
            });
        }
      });
      // Done: deleted, gone, read by another store whose own delete owns it now, or held by a
      // takedown that nothing lifts.
      const done: EntryOutcome[] = ['deleted', 'gone', 'held'];
      await dropEntries(
        deps.db,
        entries.filter((e) => done.includes(outcomes.get(e.entityId)!)).map((e) => e.entityId)
      );
    }

    for (const outcome of outcomes.values()) {
      totals[outcome] = (totals[outcome] ?? 0) + 1;
      swept.inc({ mode, result: outcome });
    }
    if (entries.length < BATCH_SIZE) break;
  }

  logToAxiom({
    name: 'remove-upload-sources',
    type: 'info',
    message: 'finished',
    payload: { mode, ...totals, heldBy },
  });
  return { mode, ...totals, heldBy };
}

/**
 * The change check for one entry's source key. Returns the entry's outcome when it must not go to
 * the delete step this run, or `null` when it may.
 */
async function checkSource(
  deps: UploadSourceSweepDeps,
  store: Store,
  mode: UploadSourceSweepMode,
  entry: UploadSourceEntry,
  changed: Counter<string>
): Promise<EntryOutcome | null> {
  const { key, uploaderId, sourceEtag, slice = '?' } = entry.data;
  const head = await headWithin(store.probe, store.bucket, key);
  if (head.status === 'absent') return 'gone';
  if (head.status === 'unknown') return 'unknown';
  if (head.etag === sourceEtag || uploaderId === undefined) return null;

  const state: ChangedSourceState = { ...entry.data.changed };
  if (state.signalId === undefined) {
    changed.inc({ slice });
    // The signal and its marker commit together, so a later run (dry-run or on) never signals twice.
    state.signalId = await deps.db.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: number }[]>`
        INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details)
        VALUES (NULL, 'upload-source-changed', 'user', ${uploaderId}, ${JSON.stringify({
        imageId: entry.entityId,
        slice,
        sourceEtag,
        currentEtag: head.etag,
        size: head.size,
      })}::jsonb)
        RETURNING id
      `;
      await mergeData(tx, entry.entityId, { changed: { ...state, signalId: row.id } });
      return row.id;
    });
  }
  if (mode !== 'on') return 'source_changed';

  if (state.changedRowId !== undefined) return null;
  const changedRowId = await ingestChangedSource(deps, store, entry, uploaderId, head);
  if (changedRowId === undefined) {
    // Held: listed in UploadSourceHeld, which the CDN sync denies, until a later run ingests it.
    if (!state.held)
      await deps.db.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO "UploadSourceHeld" (key, "uploaderId") VALUES (${entry.data.key}, ${uploaderId})
          ON CONFLICT (key) DO NOTHING
        `;
        await tx.$executeRaw`
          SELECT queue_cdn_access_sync(${entry.entityId}::int, 'Image',
            ${JSON.stringify({ sourceKey: entry.data.key })}::jsonb)
        `;
        await mergeData(tx, entry.entityId, { changed: { ...state, held: true } });
      });
    return 'capped';
  }
  if (changedRowId === null) return 'unknown';
  // Recorded before the delete step, so a run that stops after it never ingests the key twice. A
  // block hold on the key (UploadSourceBlockHold) is not the sweep's and stays.
  await deps.db.$transaction(async (tx) => {
    await tx.$executeRaw`DELETE FROM "UploadSourceHeld" WHERE key = ${entry.data.key}`;
    await mergeData(tx, entry.entityId, { changed: { ...state, changedRowId, held: false } });
  });
  return null;
}

/**
 * Copies the changed key to a new key and writes it as a normal, unattached upload of the uploader, so
 * it is scanned and routed like any other. Returns the row id, `undefined` past the uploader's daily
 * cap, or `null` when the copy failed (tried again next run).
 */
async function ingestChangedSource(
  deps: UploadSourceSweepDeps,
  store: Store,
  entry: UploadSourceEntry,
  uploaderId: number,
  head: { size: number | null; etag: string | null; contentType: string | null }
): Promise<number | null | undefined> {
  const { key } = entry.data;
  // A changed-source row this key already produced (a run that stopped before recording it) is reused.
  const [existing] = await deps.db.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Image"
    WHERE "userId" = ${uploaderId} AND "sourceKey" = ${key} AND metadata ? 'rewrittenFrom'
    LIMIT 1
  `;
  if (existing) return existing.id;

  const since = new Date(deps.now() - 24 * 3600 * 1000);
  const [{ count }] = await deps.db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM "Image"
    WHERE "userId" = ${uploaderId} AND metadata ? 'rewrittenFrom' AND "createdAt" > ${since}
  `;
  if (count >= UPLOAD_SOURCE_CHANGED_CAP_PER_DAY) return undefined;
  if (!head.size) return null;

  const destKey = randomUUID();
  try {
    await withDeadline(uploadCopyDeadlineMs(head.size), (abortSignal) =>
      copyObject({
        client: store.s3,
        bucket: store.bucket,
        sourceKey: key,
        destKey,
        size: head.size!,
        abortSignal,
        ifMatch: head.etag ?? undefined,
      })
    );
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'remove-upload-sources',
      message: 'changed-source copy failed',
      error: (error as Error)?.message,
      payload: { entityId: entry.entityId },
    });
    await store.s3
      .send(new DeleteObjectCommand({ Bucket: store.bucket, Key: destKey }))
      .catch(() => null);
    return null;
  }
  void registerMediaLocation(destKey, store.backend, head.size);
  const row = await deps.createChangedSourceImage({
    userId: uploaderId,
    url: destKey,
    type: mediaType(head.contentType),
    sourceKey: key,
  });
  return row.id;
}
