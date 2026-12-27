import { chunk } from 'lodash-es';
import { dbKV, templateHandler } from '~/server/db/db-helpers';
import type { MetricProcessorRunContext } from '~/server/metrics/base.metrics';
import { createMetricProcessor } from '~/server/metrics/base.metrics';
import type { MergeLineage } from '~/server/metrics/metric-helpers';
import {
  executeRefresh,
  getMergeLineage,
  withMergedSources,
} from '~/server/metrics/metric-helpers';
import { visibleReviewSql } from '~/server/services/resourceReview.visibility';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { createLogger } from '~/utils/logging';

const log = createLogger('metrics:basemodel');
const BATCH_SIZE = 500;
const AGGREGATION_CONCURRENCY = 5;

const baseModelMetricKeys = [
  'thumbsUpCount',
  'downloadCount',
  'imageCount',
  'generationCount',
  'uniqueGeneratorCount',
] as const;
type BaseModelMetricKey = (typeof baseModelMetricKeys)[number];

type BaseModelMetricUpdate = {
  modelId: number;
  baseModel: string;
  publishedAt?: Date | null;
} & Partial<Record<BaseModelMetricKey, number>>;

type BaseModelMetricContext = MetricProcessorRunContext & {
  queuedModelVersions: number[];
  mergeLineage: MergeLineage;
  baseModelUpdates: Record<string, BaseModelMetricUpdate>; // key is `${modelId}:${baseModel}`
};

export const baseModelMetrics = createMetricProcessor({
  name: 'BaseModel',
  async update(ctxRaw) {
    const ctx = ctxRaw as BaseModelMetricContext;
    ctx.queuedModelVersions = [];
    ctx.baseModelUpdates = {};

    const jobStart = Date.now();
    log('========== STARTING baseModelMetrics update ==========');
    log('lastUpdate:', ctx.lastUpdate.toISOString());
    log('queue size:', ctx.queue.length);

    // Get queued model versions for the queued models
    if (ctx.queue.length > 0) {
      const queueStart = Date.now();
      const queuedModelVersions = await ctx.db.$queryRaw<{ id: number }[]>`
        SELECT id
        FROM "ModelVersion"
        WHERE "modelId" = ANY(${ctx.queue}::int[])
      `;
      ctx.queuedModelVersions = queuedModelVersions.map((x) => x.id);
      log(
        `queued model versions: ${ctx.queuedModelVersions.length} (${Date.now() - queueStart}ms)`
      );
    }

    // Get base model aggregation tasks
    const aggStart = Date.now();
    const baseModelTasks = await getBaseModelAggregationTasks(ctx);
    log(
      `baseModelMetrics aggregation tasks: ${baseModelTasks.length} (task creation: ${
        Date.now() - aggStart
      }ms)`
    );

    const aggExecStart = Date.now();
    await limitConcurrency(baseModelTasks, AGGREGATION_CONCURRENCY);
    ctx.mergeLineage = await getMergeLineage(ctx);
    await addUniqueGeneratorCounts(ctx);
    const aggDuration = Date.now() - aggExecStart;
    log(
      `aggregation phase complete: ${
        Object.keys(ctx.baseModelUpdates).length
      } updates (${aggDuration}ms)`
    );

    // Bulk insert base model metrics
    const insertStart = Date.now();
    await bulkInsertBaseModelMetrics(ctx);
    const insertDuration = Date.now() - insertStart;
    log(`insert phase complete (${insertDuration}ms)`);

    await sweepStaleBaseModelRows(ctx);

    const totalDuration = Date.now() - jobStart;
    log('========== baseModelMetrics update COMPLETE ==========');
    log(`TOTAL TIME: ${totalDuration}ms (${(totalDuration / 1000).toFixed(1)}s)`);
    log(`  - Aggregation: ${aggDuration}ms (${((aggDuration / totalDuration) * 100).toFixed(1)}%)`);
    log(
      `  - Insert: ${insertDuration}ms (${((insertDuration / totalDuration) * 100).toFixed(1)}%)`
    );
  },
  rank: {
    async refresh() {
      // No rank refresh needed for base model metrics
    },
    refreshInterval: 60 * 1000,
  },
});

function getAffected(ctx: BaseModelMetricContext) {
  return templateHandler(async (sql) => {
    const affectedQuery = await ctx.pg.cancellableQuery<{ id: number }>(sql);
    ctx.jobContext.on('cancel', affectedQuery.cancel);
    const affected = await affectedQuery.result();
    const idsSet = new Set(ctx.queue);
    affected.forEach((x) => idsSet.add(x.id));
    const ids = [...idsSet].sort((a, b) => a - b);
    ctx.addAffected(ids);

    return ids;
  });
}

async function getBaseModelAggregationTasks(ctx: BaseModelMetricContext) {
  // Find all model IDs that had version metrics updated or reviews updated
  const affectedStart = Date.now();
  const affected = await getAffected(ctx)`
    SELECT DISTINCT mv."modelId" as id
    FROM "ModelVersionMetric" mvm
    JOIN "ModelVersion" mv ON mv.id = mvm."modelVersionId"
    WHERE mvm."updatedAt" > '${ctx.lastUpdate}'
  `;

  log(`affected models found: ${affected.length} (query: ${Date.now() - affectedStart}ms)`);
  if (affected.length > 0) {
    log(`model ID range: ${affected[0]} - ${affected[affected.length - 1]}`);
  }

  const tasks = chunk(affected, BATCH_SIZE).map((ids, i) => async () => {
    ctx.jobContext.checkIfCanceled();
    const batchStart = Date.now();
    log(
      `[batch ${i + 1}/${tasks.length}] starting | models: ${ids.length} | range: ${ids[0]}-${
        ids[ids.length - 1]
      }`
    );

    // Run version stats and review stats queries in parallel for better performance
    const queryStart = Date.now();
    const [versionStats, reviewStats] = await Promise.all([
      getVersionStatsForBatch(ctx, ids),
      getReviewStatsForBatch(ctx, ids),
    ]);
    const queryDuration = Date.now() - queryStart;

    await deleteStaleBaseModelRows(ctx, ids);

    // Merge results - version stats are the primary source (defines which baseModels exist)
    for (const vs of versionStats) {
      const key = `${vs.modelId}:${vs.baseModel}`;
      ctx.baseModelUpdates[key] = {
        modelId: vs.modelId,
        baseModel: vs.baseModel,
        downloadCount: parseInt(vs.downloadCount) || 0,
        imageCount: parseInt(vs.imageCount) || 0,
        generationCount: parseInt(vs.generationCount) || 0,
        publishedAt: vs.publishedAt,
        thumbsUpCount: 0, // Will be filled by review stats
      };
    }

    // Apply review stats
    for (const rs of reviewStats) {
      const key = `${rs.modelId}:${rs.baseModel}`;
      if (ctx.baseModelUpdates[key]) {
        ctx.baseModelUpdates[key].thumbsUpCount = parseInt(rs.thumbsUpCount) || 0;
      }
    }

    const batchDuration = Date.now() - batchStart;
    log(
      `[batch ${i + 1}/${tasks.length}] done | versionStats: ${
        versionStats.length
      } | reviewStats: ${
        reviewStats.length
      } | queries: ${queryDuration}ms | total: ${batchDuration}ms`
    );
  });

  return tasks;
}

// Distinct generators per (model, base model). The only column here ClickHouse has to
// supply, and the one the hot-score trigger gates on: while it is NULL the trigger mirrors
// the whole-model score instead of ranking a slice on a partial formula (20261012120000).
//
// uniqMerge has to group by the (modelId, baseModel) pair, and transform() maps one integer
// to one integer, so each pair gets an index and the versions map to that.
export async function addUniqueGeneratorCounts(ctx: BaseModelMetricContext) {
  const keys = Object.keys(ctx.baseModelUpdates);
  if (!keys.length) return;

  const modelIds = [...new Set(keys.map((k) => Number(k.split(':')[0])))];
  for (const ids of chunk(modelIds, BATCH_SIZE)) {
    ctx.jobContext.checkIfCanceled();
    const versions = await ctx.db.$queryRaw<{ id: number; modelId: number; baseModel: string }[]>`
      SELECT id, "modelId", "baseModel"
      FROM "ModelVersion"
      WHERE "modelId" = ANY(${ids}::int[]) AND status = 'Published'
    `;
    if (!versions.length) continue;

    const pairs: string[] = [];
    const versionIds: number[] = [];
    const pairIndexes: number[] = [];
    for (const v of versions) {
      const pair = `${v.modelId}:${v.baseModel}`;
      let idx = pairs.indexOf(pair);
      if (idx < 0) idx = pairs.push(pair) - 1;
      versionIds.push(v.id);
      pairIndexes.push(idx);
    }
    // A merged-away version's row is deleted, so it counts toward its target's base-model slice.
    const pairOf = new Map(versionIds.map((id, i) => [id, pairIndexes[i]]));
    const { from, to } = withMergedSources([...versionIds], ctx.mergeLineage);
    from.forEach((source, i) => {
      versionIds.push(source);
      pairIndexes.push(pairOf.get(to[i]) ?? -1);
    });

    const rows = await ctx.ch.$query<{ grp: number; uniqueGenerators: number }>`
      SELECT
        transform(modelVersionId, [${versionIds}], [${pairIndexes}], -1) AS grp,
        uniqMerge(users_state) AS uniqueGenerators
      FROM daily_resource_generation_user_counts
      WHERE modelVersionId IN (${versionIds})
      GROUP BY grp
    `;

    // 0 first, for every slice this query COVERED. ClickHouse returns no row for a slice
    // nobody has generated with, and that is a known zero, not an unknown — leaving it NULL
    // pins the slice on the mirrored whole-model score for good. Most slices have no
    // generations at all, so NULL-by-default left the majority of a filtered feed's top
    // ranking on engagement earned in other ecosystems, which is the bug this was meant to
    // fix. Only a slice we never asked about stays NULL.
    for (const pair of pairs) {
      const update = ctx.baseModelUpdates[pair];
      if (update && update.uniqueGeneratorCount === undefined) update.uniqueGeneratorCount = 0;
    }

    for (const row of rows) {
      const pair = pairs[row.grp];
      // Only slices this run already aggregated: the ClickHouse rows cover every published
      // version of these models, including base models not in this batch's updates.
      if (pair === undefined || !ctx.baseModelUpdates[pair]) continue;
      ctx.baseModelUpdates[pair].uniqueGeneratorCount = Number(row.uniqueGenerators);
    }
  }
}

/**
 * Drops the rows of these models for a base model they no longer have a Published version of.
 * The upsert only writes bases that still have one, so a relabel or unpublish would otherwise
 * leave a frozen row that keeps the model listed, and ranked, under that base. Keyed on the
 * versions themselves rather than this run's stats, which skip a version with no metric row yet.
 */
export async function deleteStaleBaseModelRows(
  ctx: Pick<BaseModelMetricContext, 'pg' | 'jobContext'>,
  ids: number[]
) {
  if (!ids.length) return;
  await executeRefresh(ctx)`
    -- delete base model metrics for bases a model no longer has
    DELETE FROM "ModelBaseModelMetric" mbm
    WHERE mbm."modelId" = ANY(${ids}::int[])
      AND NOT EXISTS (
        SELECT 1 FROM "ModelVersion" mv
        WHERE mv."modelId" = mbm."modelId"
          AND mv."baseModel" = mbm."baseModel"
          AND mv."status" = 'Published'
      )
  `;
}

const STALE_SWEEP_SLICE = 10_000;
const STALE_SWEEP_CURSOR_KEY = 'basemodel-metrics:stale-sweep-cursor';

/**
 * Runs `deleteStaleBaseModelRows` over the next slice of models, and queues the ones that lack a row
 * for a base they do have, so a model is corrected even when nothing moves its metrics: versions are
 * relabelled and unpublished on many write paths, raw SQL among them, and none of them queue this
 * job. The slice comes from "Model", as a model whose only base was relabelled has no row left to be
 * found by. The cursor wraps to the start after the last slice; a missing cursor starts the pass over.
 */
export async function sweepStaleBaseModelRows(
  ctx: Pick<BaseModelMetricContext, 'pg' | 'jobContext'>,
  sliceSize = STALE_SWEEP_SLICE
): Promise<void> {
  const after = Number(await dbKV.get<number>(STALE_SWEEP_CURSOR_KEY, 0)) || 0;
  const query = await ctx.pg.cancellableQuery<{ id: number }>(
    `-- next slice of models for the stale base model sweep
    SELECT id FROM "Model"
    WHERE id > $1
    ORDER BY id
    LIMIT $2`,
    [after, sliceSize]
  );
  ctx.jobContext.on('cancel', query.cancel);
  const ids = (await query.result()).map((r) => r.id);

  await deleteStaleBaseModelRows(ctx, ids);
  const missing = await getModelsMissingBaseModelRows(ctx, ids);
  if (missing.length) await baseModelMetrics.queueUpdate(missing);
  await dbKV.set(STALE_SWEEP_CURSOR_KEY, ids.length < sliceSize ? 0 : ids[ids.length - 1]);
  log(
    `stale sweep: ${ids.length} models after ${after}, ${missing.length} queued for a missing row`
  );
}

/**
 * The models among these with a Published version whose base has no row. Only versions that have
 * stats count: the aggregation writes no row without them, so the model would be queued every pass.
 */
async function getModelsMissingBaseModelRows(
  ctx: Pick<BaseModelMetricContext, 'pg' | 'jobContext'>,
  ids: number[]
) {
  if (!ids.length) return [];
  const query = await ctx.pg.cancellableQuery<{ modelId: number }>(
    `-- models missing a base model metrics row
    SELECT DISTINCT mv."modelId"
    FROM "ModelVersion" mv
    WHERE mv."modelId" = ANY($1::int[])
      AND mv."status" = 'Published'
      AND EXISTS (SELECT 1 FROM "ModelVersionMetric" mvm WHERE mvm."modelVersionId" = mv.id)
      AND NOT EXISTS (
        SELECT 1 FROM "ModelBaseModelMetric" mbm
        WHERE mbm."modelId" = mv."modelId" AND mbm."baseModel" = mv."baseModel"
      )`,
    [ids]
  );
  ctx.jobContext.on('cancel', query.cancel);
  return (await query.result()).map((r) => r.modelId);
}

async function getVersionStatsForBatch(
  ctx: BaseModelMetricContext,
  ids: number[]
): Promise<
  {
    modelId: number;
    baseModel: string;
    downloadCount: string;
    imageCount: string;
    generationCount: string;
    publishedAt: Date | null;
  }[]
> {
  const query = await ctx.pg.cancellableQuery<{
    modelId: number;
    baseModel: string;
    downloadCount: string;
    imageCount: string;
    generationCount: string;
    publishedAt: Date | null;
  }>(
    // MIN(publishedAt), not the model's own publish date and not the newest version: a
    // model's first version in a new ecosystem should read as new in that ecosystem's feed,
    // and a later version in the same one must not refresh it (it earns its own capped credit
    // in the trigger instead). Migrations 20261012120000 and 20271117190000.
    `-- aggregate version metrics by base model
    SELECT
      mv."modelId",
      mv."baseModel",
      SUM(mvm."downloadCount") as "downloadCount",
      SUM(mvm."imageCount") as "imageCount",
      SUM(mvm."generationCount") as "generationCount",
      MIN(mv."publishedAt") as "publishedAt"
    FROM "ModelVersionMetric" mvm
    JOIN "ModelVersion" mv ON mv.id = mvm."modelVersionId"
    WHERE mv."modelId" = ANY($1::int[])
      AND mv."modelId" BETWEEN $2 AND $3
      AND mv."status" = 'Published'
    GROUP BY mv."modelId", mv."baseModel"`,
    [ids, ids[0], ids[ids.length - 1]]
  );
  ctx.jobContext.on('cancel', query.cancel);
  return query.result();
}

async function getReviewStatsForBatch(
  ctx: BaseModelMetricContext,
  ids: number[]
): Promise<{ modelId: number; baseModel: string; thumbsUpCount: string }[]> {
  const query = await ctx.pg.cancellableQuery<{
    modelId: number;
    baseModel: string;
    thumbsUpCount: string;
  }>(
    `-- aggregate review stats by base model (thumbsUpCount)
    SELECT
      mv."modelId",
      mv."baseModel",
      COUNT(DISTINCT r."userId") FILTER (WHERE r.recommended = true) as "thumbsUpCount"
    FROM "ResourceReview" r
    JOIN "ModelVersion" mv ON mv.id = r."modelVersionId"
    WHERE mv."modelId" = ANY($1::int[])
      AND mv."modelId" BETWEEN $2 AND $3
      AND mv."status" = 'Published'
      AND r.exclude = false
      AND r."tosViolation" = false
      AND ${visibleReviewSql('r')}
    GROUP BY mv."modelId", mv."baseModel"`,
    [ids, ids[0], ids[ids.length - 1]]
  );
  ctx.jobContext.on('cancel', query.cancel);
  return query.result();
}

async function bulkInsertBaseModelMetrics(ctx: BaseModelMetricContext) {
  const updates = Object.values(ctx.baseModelUpdates);
  if (!updates.length) {
    log('no base model metrics to insert');
    return;
  }

  log(
    `inserting base model metrics | total records: ${updates.length} | batches: ${Math.ceil(
      updates.length / 250
    )}`
  );

  const tasks = chunk(updates, 250).map((batch, i) => async () => {
    ctx.jobContext.checkIfCanceled();
    const insertStart = Date.now();

    // Use raw SQL for upsert with composite key
    await executeRefresh(ctx)`
      -- insert base model metrics
      WITH data AS (
        SELECT * FROM jsonb_to_recordset(${batch}::jsonb) AS x(
          "modelId" INT,
          "baseModel" TEXT,
          "thumbsUpCount" INT,
          "downloadCount" INT,
          "imageCount" INT,
          "generationCount" INT,
          "uniqueGeneratorCount" INT,
          "publishedAt" TIMESTAMP(3)
        )
      )
      INSERT INTO "ModelBaseModelMetric" (
        "modelId", "baseModel", "thumbsUpCount", "downloadCount", "imageCount",
        "generationCount", "uniqueGeneratorCount", "publishedAt", "updatedAt",
        "status", "availability", "mode", "nsfwLevel", "minor", "poi"
      )
      SELECT
        d."modelId",
        d."baseModel",
        COALESCE(d."thumbsUpCount", 0),
        COALESCE(d."downloadCount", 0),
        COALESCE(d."imageCount", 0),
        COALESCE(d."generationCount", 0),
        d."uniqueGeneratorCount",
        d."publishedAt",
        NOW(),
        m."status",
        m."availability",
        m."mode",
        m."nsfwLevel",
        m."minor",
        m."poi"
      FROM data d
      JOIN "Model" m ON m.id = d."modelId"
      ON CONFLICT ("modelId", "baseModel") DO UPDATE
        SET
          "thumbsUpCount" = EXCLUDED."thumbsUpCount",
          "downloadCount" = EXCLUDED."downloadCount",
          "imageCount" = EXCLUDED."imageCount",
          "generationCount" = EXCLUDED."generationCount",
          -- COALESCE, not a plain assignment: a run where ClickHouse returned nothing for a
          -- slice must not blank a count it already has, which would drop the row back onto
          -- the mirrored fallback and undo the per-base-model score.
          "uniqueGeneratorCount" = COALESCE(
            EXCLUDED."uniqueGeneratorCount", "ModelBaseModelMetric"."uniqueGeneratorCount"
          ),
          "publishedAt" = EXCLUDED."publishedAt",
          "updatedAt" = NOW()
    `;

    log(
      `[insert ${i + 1}/${tasks.length}] ${batch.length} records (${Date.now() - insertStart}ms)`
    );
  });

  await limitConcurrency(tasks, 10);
  log('all base model metrics inserted');
}
