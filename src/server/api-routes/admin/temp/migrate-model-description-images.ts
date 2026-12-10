import { ModelStatus, Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import * as z from 'zod';
import {
  ImageConnectionType,
  MODEL_DESCRIPTION_CONNECTION_TYPES,
  NsfwLevel,
} from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { dataProcessor } from '~/server/db/db-helpers';
import { pgDbRead } from '~/server/db/pgDb';
import { getContentMedia } from '~/server/services/article-content-cleanup.service';
import { recordedKeyOwners, serverCopySql } from '~/server/services/image-url-ownership';
import {
  linkModelDescriptionInTx,
  MODEL_DESCRIPTION_CONNECTION,
  type ModelDescriptionField,
} from '~/server/services/model-description-images.service';
import { updateModelNsfwLevels } from '~/server/services/nsfwLevels.service';
import { offSiteImageSources } from '~/server/utils/article-body-media';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { handleLogError } from '~/server/utils/errorHandling';
import { createLogger } from '~/utils/logging';
import { nsfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { EntityType, ImageIngestionStatus, JobQueueType } from '~/shared/utils/prisma/enums';
import { booleanString } from '~/utils/zod-helpers';

/*
 * Links the images in model descriptions (`description` as `Model`, `sfwDescription` as
 * `ModelSfw`) to their models, as a save does, over an id range. A uuid with no row gets one only
 * when its issue record or upload request log names the model's owner or, failing any issuer, when
 * the snapshot map sent in the body gives it to the owner. Rows are created Pending and left to the
 * ingest cron (no direct ingest); a linked row already Pending is queued for it if no job holds it.
 * `dryRun` (default) counts and writes nothing; `rollback` removes the
 * range's connections and restores the levels the backfill raised.
 */

const log = createLogger('migrate-model-description-images', 'blue');

const FIELDS = Object.keys(MODEL_DESCRIPTION_CONNECTION) as ModelDescriptionField[];

const querySchema = z.object({
  dryRun: booleanString().default(true),
  rollback: booleanString().default(false),
  status: z.enum(ModelStatus).optional(),
  batchSize: z.coerce.number().min(1).max(1000).default(250),
  concurrency: z.coerce.number().min(1).max(10).default(2),
  start: z.coerce.number().optional().default(0),
  end: z.coerce.number().optional(),
});

/** The slice's snapshot-map entries: the owner of each legacy uuid, and whether several owners use it. */
const bodySchema = z.object({
  map: z
    .array(
      z.object({
        uuid: z.string(),
        ownerId: z.number().int(),
        multiOwner: z.boolean().default(false),
      })
    )
    .default([]),
});

type Params = z.infer<typeof querySchema>;
type SnapshotMap = Map<string, { ownerId: number; multiOwner: boolean }>;

type Model = {
  id: number;
  userId: number;
  description: string | null;
  sfwDescription: string | null;
};

export type BackfillStats = {
  models: number;
  /** Description image references (a uuid per model field). */
  uuids: number;
  rowsCreated: number;
  /** New connections; a dry run counts every reference that would be connected, existing ones too. */
  connectionsCreated: number;
  /** Rows created for a uuid issued to the model's owner. */
  issuerRows: number;
  /** Rows created from the snapshot map. */
  mapRows: number;
  /** References to a uuid issued to another user: no row, not linked. */
  refusedIssuedToOthers: number;
  /** References to a uuid whose only rows are another user's: not linked. */
  refusedOtherOwner: number;
  /** References to a map entry several owners use: no row, not linked. */
  sharedMapEntries: number;
  /** References to a map entry of another owner: no row, not linked. */
  mapOtherOwner: number;
  /** References to a uuid with no row, no issuer and no map entry: not linked. */
  unmapped: number;
  offSiteImages: number;
  /**
   * Linked rows still Pending that no ImageScan job holds; the apply queues them (the ingest cron
   * reads only the JobQueue, so they would stay Pending).
   */
  pendingQueued: number;
  /** Batches skipped because the issue records could not be read or the batch threw; re-run them. */
  failedRanges: string[];
  errors: number;
};

const newStats = (): BackfillStats => ({
  models: 0,
  uuids: 0,
  rowsCreated: 0,
  connectionsCreated: 0,
  issuerRows: 0,
  mapRows: 0,
  refusedIssuedToOthers: 0,
  refusedOtherOwner: 0,
  sharedMapEntries: 0,
  mapOtherOwner: 0,
  unmapped: 0,
  offSiteImages: 0,
  pendingQueued: 0,
  failedRanges: [],
  errors: 0,
});

const statusSql = (status?: ModelStatus) =>
  status
    ? Prisma.sql`m.status = ${status}::"ModelStatus"`
    : Prisma.sql`m.status != ${ModelStatus.Deleted}::"ModelStatus"`;

const hasMediaSql = Prisma.sql`(
  m.description ILIKE '%<img%' OR m.description ILIKE '%<edge-media%'
  OR m."sfwDescription" ILIKE '%<img%' OR m."sfwDescription" ILIKE '%<edge-media%'
)`;

/** Links one batch of models. Exported for the tests. */
export async function backfillModels(
  models: Model[],
  { dryRun, map, stats }: { dryRun: boolean; map: SnapshotMap; stats: BackfillStats }
) {
  const refs = models.flatMap((model) =>
    FIELDS.flatMap((field) => {
      const text = model[field];
      if (!text) return [];
      stats.offSiteImages += offSiteImageSources(text).length;
      const urls = [...new Set(getContentMedia(text).map((medium) => medium.url))];
      return urls.map((url) => ({ model, field, url }));
    })
  );
  stats.uuids += refs.length;
  const urls = [...new Set(refs.map((ref) => ref.url))];
  // primary: the rows this run's earlier batches created decide which urls still need one.
  const rows = await dbWrite.image.findMany({
    where: { url: { in: urls } },
    select: { id: true, url: true, userId: true, ingestion: true },
  });
  const rowOwners = new Map<string, Set<number>>();
  for (const row of rows) {
    if (!rowOwners.has(row.url)) rowOwners.set(row.url, new Set());
    rowOwners.get(row.url)!.add(row.userId);
  }
  // Every uuid with no row, not only the ones a save would add: the issue record decides first.
  const { owners: issuers, readFailed } = await recordedKeyOwners(
    urls.filter((url) => !rowOwners.has(url))
  );
  if (readFailed) return false;

  const creatable = (url: string, ownerId: number) => {
    const issuer = issuers.get(url);
    if (issuer !== undefined) return issuer === ownerId;
    const entry = map.get(url.toLowerCase());
    return !!entry && !entry.multiOwner && entry.ownerId === ownerId;
  };
  const toCreate = new Map<string, 'issuer' | 'map'>();
  for (const { model, url } of refs) {
    const owners = rowOwners.get(url);
    if (owners) {
      if (!owners.has(model.userId)) stats.refusedOtherOwner++;
      continue;
    }
    const issuer = issuers.get(url);
    const entry = map.get(url.toLowerCase());
    if (issuer !== undefined) {
      if (issuer === model.userId) toCreate.set(`${model.userId}:${url}`, 'issuer');
      else stats.refusedIssuedToOthers++;
    } else if (!entry) stats.unmapped++;
    else if (entry.multiOwner) stats.sharedMapEntries++;
    else if (entry.ownerId === model.userId) toCreate.set(`${model.userId}:${url}`, 'map');
    else stats.mapOtherOwner++;
  }
  stats.models += models.length;

  if (dryRun) {
    // A url two owners may each create stays one row: the first creator wins, the second is refused.
    const created = new Set<string>();
    for (const [key, source] of toCreate) {
      const url = key.slice(key.indexOf(':') + 1);
      if (created.has(url)) continue;
      created.add(url);
      stats.rowsCreated++;
      stats[source === 'issuer' ? 'issuerRows' : 'mapRows']++;
    }
    stats.connectionsCreated += refs.filter(
      ({ model, url }) =>
        rowOwners.get(url)?.has(model.userId) || toCreate.has(`${model.userId}:${url}`)
    ).length;
    const linkedKeys = new Set(refs.map(({ model, url }) => `${model.userId}:${url}`));
    const pendingIds = rows
      .filter(
        (row) =>
          row.ingestion === ImageIngestionStatus.Pending &&
          linkedKeys.has(`${row.userId}:${row.url}`)
      )
      .map((row) => row.id);
    if (pendingIds.length) {
      const [{ count }] = await dbWrite.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM "Image" i
        WHERE i.id IN (${Prisma.join(pendingIds)})
          AND NOT ${serverCopySql('i')}
          AND NOT EXISTS (
            SELECT 1 FROM "JobQueue" q
            WHERE q.type = ${JobQueueType.ImageScan}::"JobQueueType"
              AND q."entityType" = ${EntityType.Image}::"EntityType" AND q."entityId" = i.id
          )
      `;
      stats.pendingQueued += count;
    }
    return true;
  }

  const modelIds = models.map((model) => model.id);
  await dbWrite.$transaction(
    async (tx) => {
      // The prior level, once: a re-run keeps the first run's.
      await tx.$executeRaw`
        UPDATE "Model"
        SET meta = ${asJsonbObjectSql('meta')} || jsonb_build_object(
          'descriptionImagesBackfill',
          jsonb_build_object('at', now(), 'priorNsfwLevel', "nsfwLevel")
        )
        WHERE id IN (${Prisma.join(modelIds)})
          AND NOT (${asJsonbObjectSql('meta')} ? 'descriptionImagesBackfill')
      `;
      const connected = async () =>
        new Set(
          (
            await tx.imageConnection.findMany({
              where: {
                entityId: { in: modelIds },
                entityType: { in: [...MODEL_DESCRIPTION_CONNECTION_TYPES] },
              },
              select: { imageId: true, entityType: true, entityId: true },
            })
          ).map((c) => `${c.entityId}:${c.entityType}:${c.imageId}`)
        );
      const before = await connected();
      const pendingIds = new Set<number>();
      for (const model of models) {
        for (const field of FIELDS) {
          const text = model[field];
          if (!text) continue;
          const linked = await linkModelDescriptionInTx(tx, {
            modelId: model.id,
            ownerId: model.userId,
            field,
            text,
            creatable: (url) => creatable(url, model.userId),
          });
          stats.rowsCreated += linked.created.length;
          for (const row of linked.created)
            stats[issuers.has(row.url) ? 'issuerRows' : 'mapRows']++;
          for (const row of linked.pendingExisting) pendingIds.add(row.id);
        }
      }
      // A created row is queued by the Image insert trigger; a linked one that was already Pending
      // may be in no queue. One already queued, or queued by an earlier run, conflicts.
      if (pendingIds.size)
        stats.pendingQueued += (
          await tx.$queryRaw<{ entityId: number }[]>`
            INSERT INTO "JobQueue" (type, "entityType", "entityId")
            SELECT ${JobQueueType.ImageScan}::"JobQueueType", ${EntityType.Image}::"EntityType", id
            FROM unnest(${[...pendingIds]}::int[]) AS id
            ON CONFLICT DO NOTHING
            RETURNING "entityId"
          `
        ).length;
      // Each connection this run made is recorded on its model, so a rollback removes only those.
      const made = new Map<number, [number, string][]>();
      for (const key of await connected()) {
        if (before.has(key)) continue;
        const [entityId, entityType, imageId] = key.split(':');
        const list = made.get(Number(entityId)) ?? [];
        list.push([Number(imageId), entityType]);
        made.set(Number(entityId), list);
        stats.connectionsCreated++;
      }
      for (const [modelId, connections] of made)
        await tx.$executeRaw`
          UPDATE "Model"
          SET meta = jsonb_set(
            meta,
            '{descriptionImagesBackfill,connections}',
            COALESCE(meta->'descriptionImagesBackfill'->'connections', '[]'::jsonb)
              || ${JSON.stringify(connections)}::jsonb
          )
          WHERE id = ${modelId}
        `;
    },
    { timeout: 60_000, maxWait: 10_000 }
  );
  // Rows already Scanned count now; the new Pending rows count when their scans land.
  await updateModelNsfwLevels(modelIds);
  return true;
}

async function fetchModels(
  start: number,
  end: number,
  status: ModelStatus | undefined,
  cancelFns: (() => Promise<void>)[]
) {
  const query = await pgDbRead.cancellableQuery<Model>(Prisma.sql`
    SELECT m.id, m."userId", m.description, m."sfwDescription"
    FROM "Model" m
    WHERE m.id >= ${start} AND m.id <= ${end}
      AND ${statusSql(status)}
      AND ${hasMediaSql}
    ORDER BY m.id
  `);
  cancelFns.push(query.cancel);
  return query.result();
}

export async function runBackfill(
  params: Params,
  map: SnapshotMap,
  runContext: { on: (event: 'close', listener: () => void) => void }
) {
  const stats = newStats();
  let lastProcessedEnd = params.start;
  await dataProcessor({
    params,
    runContext,
    rangeFetcher: async ({ cancelFns }) => {
      const query = await pgDbRead.cancellableQuery<{ max: number | null }>(Prisma.sql`
        SELECT MAX(m.id) "max" FROM "Model" m WHERE ${statusSql(params.status)} AND ${hasMediaSql}
      `);
      cancelFns.push(query.cancel);
      const [{ max }] = await query.result();
      return { start: params.start, end: params.end ?? max ?? 0 };
    },
    processor: async ({ start, end, cancelFns }) => {
      const models = await fetchModels(start, end, params.status, cancelFns);
      if (models.length) {
        try {
          const done = await backfillModels(models, { dryRun: params.dryRun, map, stats });
          if (!done) {
            stats.failedRanges.push(`${start}-${end}`);
            log(`  ⚠️  ${start}-${end}: issue records unreadable, skipped; re-run this range`);
          }
        } catch (error) {
          stats.errors++;
          stats.failedRanges.push(`${start}-${end}`);
          log(`  ⚠️  ${start}-${end}: ${(error as Error).message}`);
        }
      }
      if (end > lastProcessedEnd) lastProcessedEnd = end;
      log(
        `[batch ${start}-${end}] ${models.length} models | totals: ${stats.models} models, ` +
          `${stats.rowsCreated} rows, ${stats.connectionsCreated} connections, ${stats.errors} errors`
      );
    },
  });
  return { ...stats, lastProcessedEnd };
}

/**
 * Undoes the backfill for the range's backfilled models, `batchSize` models at a time: removes the
 * connections the backfill recorded making (never one a save made) and its meta. A model with a
 * Published version is recomputed; one without gets its prior level back when its level is still
 * what the backfill made it (the prior level with the mature levels of its scanned description
 * images, as `updateModelNsfwLevels` adds them), so a later rise is kept.
 */
export async function rollbackModels({
  start,
  end,
  dryRun,
  batchSize = 1000,
}: {
  start: number;
  end: number;
  dryRun: boolean;
  batchSize?: number;
}) {
  const result = { models: 0, levelsRestored: 0, connections: 0, connectionsDeleted: 0 };
  for (let after = start - 1; ; ) {
    const models = await rollbackBatch(after, end, batchSize);
    if (!models.length) return result;
    after = models[models.length - 1].id;
    const restore = models.filter(
      (m) =>
        !m.published &&
        m.priorNsfwLevel !== null &&
        m.nsfwLevel !== m.priorNsfwLevel &&
        m.nsfwLevel === (m.priorNsfwLevel | m.descriptionLevel)
    );
    const connections = models.flatMap((m) =>
      (m.connections ?? []).map(([imageId, entityType]) => ({
        imageId,
        entityType,
        entityId: m.id,
      }))
    );
    result.models += models.length;
    result.levelsRestored += restore.length;
    result.connections += connections.length;
    if (dryRun) continue;

    for (const part of chunk(connections, batchSize))
      result.connectionsDeleted += await dbWrite.$executeRaw`
        DELETE FROM "ImageConnection"
        WHERE ("imageId", "entityType", "entityId") IN (${Prisma.join(
          part.map((c) => Prisma.sql`(${c.imageId}, ${c.entityType}, ${c.entityId})`)
        )})
      `;
    for (const m of restore)
      await dbWrite.$executeRaw`
        UPDATE "Model" SET "nsfwLevel" = ${m.priorNsfwLevel}
        WHERE id = ${m.id} AND "nsfwLevel" = ${m.nsfwLevel}
      `;
    await updateModelNsfwLevels(models.filter((m) => m.published).map((m) => m.id));
    // Last, so a batch that fails before here is found and finished by a re-run.
    await dbWrite.$executeRaw`
      UPDATE "Model" SET meta = meta - 'descriptionImagesBackfill'
      WHERE id IN (${Prisma.join(models.map((m) => m.id))})
    `;
  }
}

/** The next `batchSize` backfilled models after `after`, up to `end`, with what a rollback reads. */
function rollbackBatch(after: number, end: number, batchSize: number) {
  // primary: the levels and connections it restores and removes are written on the primary.
  return dbWrite.$queryRaw<
    {
      id: number;
      published: boolean;
      nsfwLevel: number;
      priorNsfwLevel: number | null;
      descriptionLevel: number;
      connections: [number, string][] | null;
    }[]
  >`
    SELECT m.id, m."nsfwLevel",
      m.meta->'descriptionImagesBackfill'->'connections' AS connections,
      (m.meta->'descriptionImagesBackfill'->>'priorNsfwLevel')::int AS "priorNsfwLevel",
      EXISTS (
        SELECT 1 FROM "ModelVersion" mv WHERE mv."modelId" = m.id AND mv.status = 'Published'
      ) AS published,
      COALESCE((
        SELECT bit_or(i."nsfwLevel")
        FROM "ImageConnection" ic
        JOIN "Image" i ON i.id = ic."imageId"
        WHERE ic."entityType" = ${ImageConnectionType.Model}
          AND ic."entityId" = m.id
          AND i.ingestion = 'Scanned'
          AND i."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked})
      ), 0) & ${nsfwBrowsingLevelsFlag} AS "descriptionLevel"
    FROM "Model" m
    WHERE m.id > ${after} AND m.id <= ${end}
      AND m.meta ? 'descriptionImagesBackfill'
    ORDER BY m.id
    LIMIT ${batchSize}
  `;
}

export default WebhookEndpoint(async (req, res) => {
  const parsed = querySchema.safeParse(req.query);
  const body = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success)
    return res.status(400).json({ ok: false, error: z.treeifyError(parsed.error) });
  if (!body.success) return res.status(400).json({ ok: false, error: z.treeifyError(body.error) });
  const params = parsed.data;
  const startTime = Date.now();
  try {
    if (params.rollback) {
      if (params.end === undefined)
        return res.status(400).json({ ok: false, error: 'rollback needs start and end' });
      const result = await rollbackModels({
        start: params.start,
        end: params.end,
        dryRun: params.dryRun,
        batchSize: params.batchSize,
      });
      return res.status(200).json({ ok: true, mode: 'rollback', dryRun: params.dryRun, result });
    }
    const map: SnapshotMap = new Map(
      body.data.map.map(({ uuid, ownerId, multiOwner }) => [
        uuid.toLowerCase(),
        { ownerId, multiOwner },
      ])
    );
    log(
      `Starting${params.dryRun ? ' (DRY RUN)' : ''}: start=${params.start} end=${params.end} ` +
        `status=${params.status ?? 'all'} map=${map.size}`
    );
    const { lastProcessedEnd, ...result } = await runBackfill(params, map, res);
    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    res.status(200).json({
      ok: true,
      dryRun: params.dryRun,
      duration: `${duration}s`,
      lastProcessedEnd,
      result,
    });
  } catch (error) {
    log('Backfill failed:', error);
    handleLogError(error as Error, 'migrate-model-description-images');
    res.status(500).json({ ok: false, error: 'Backfill failed; the reason is in the server log.' });
  }
});
