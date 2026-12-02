import { CacheUpdate } from '@/types/events';
import { createManualHandler } from '@/handlers/base';
import { logger } from '@/utils/logger';
import { config } from '@/config';
import type { MetricEventRow } from '@/services/secondary-metric-tee';

// Type definition for compensation fetch data
interface FetchCompensationData {
  date: string;
}

/** One row of the compensation SELECT below, as ClickHouse returns it. */
interface CompensationRow {
  entity: string;
  entityId: number | string;
  userId: number | string;
  metricType: string;
  metricValue: number | string;
  createdAt: string;
}

/**
 * The SELECT's `toDate(...)` as an absolute instant (midnight UTC), so the primary and the
 * secondary store parse the same value regardless of either server's timezone.
 */
function utcMidnight(day: string): Date {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`update-compensation: unparseable date ${day}`);
  return d;
}

/** Explicit column mapping for the positional INSERT ... SELECT (`entity` is `entityType`). */
export function toMetricEventRow(row: CompensationRow): MetricEventRow {
  return {
    entityType: row.entity,
    entityId: Number(row.entityId),
    userId: Number(row.userId),
    metricType: row.metricType,
    metricValue: Number(row.metricValue),
    createdAt: utcMidnight(row.createdAt),
  };
}

/** Never throws: the rows are already in the primary, and a failed event is redelivered. */
function teeQuietly(tee: (rows: MetricEventRow[]) => void, rows: MetricEventRow[]) {
  try {
    tee(rows);
  } catch (err) {
    logger.error({ err }, 'update-compensation: secondary tee failed; primary insert stands');
  }
}

/**
## Fetch Compensation Handler
Demo handler for processing compensation fetch events from ClickHouse manual events
*/
export const updateCompensation = createManualHandler<FetchCompensationData>({
  events: ['update-compensation'],
  processor: async ({ data, actions, ch, pg, teeMetricRows }) => {
    const metricEventQuery = `
      SELECT
        'ModelVersion' as entity,
        modelVersionId as entityId,
        0 as userId,
        'earnedAmount' as metricType,
        floor(SUM(amount)) as metricValue,
        toDate('${data.date}') as createdAt
      FROM orchestration.resourceCompensations
      WHERE date = '${data.date}'
        -- Platform revenue, never the creator's: PLATFORM_REVENUE_SOURCES in @civitai/buzz (licensing-fee.ts).
        AND source != 'licenseFeeMarkup'
      GROUP BY modelVersionId;
    `;

    let compensation: CacheUpdate[];
    if (!teeMetricRows) {
      // Insert the metrics into Clickhouse
      logger.info(`Inserting compensation metrics for date ${data.date}`);
      await ch.query(`
      INSERT INTO ${config.clickhouse.metricEventsTable}
      (
        entityType,
        entityId,
        userId,
        metricType,
        metricValue,
        createdAt
      )
      ${metricEventQuery}
    `);

      // Now fetch to update cache
      logger.info(`Fetching compensation data for cache update`);
      compensation = await ch.query<CacheUpdate>(metricEventQuery);
    } else {
      // Teeing: SELECT once, then write the SAME row objects to the primary and the secondary.
      logger.info(`Fetching compensation metrics for date ${data.date}`);
      const selected = await ch.query<CompensationRow>(metricEventQuery);
      const rows = selected.map(toMetricEventRow);
      logger.info(`Inserting compensation metrics for date ${data.date}`);
      await ch.insert(config.clickhouse.metricEventsTable, rows);
      teeQuietly(teeMetricRows, rows);
      // The cache gets the SELECT's rows, exactly as on the non-teeing path.
      compensation = selected as unknown as CacheUpdate[];
    }
    logger.info(`Compensation data fetched: ${compensation.length} records`);

    // Calling with bulk will pipeline and skip signals for performance
    actions.incMetricCache(compensation);
    logger.info(`Compensation cache updated: ${compensation.length} records`);

    // Get Models and earnings
    const modelVersionIds = [...new Set(compensation.map((c) => c.entityId))].filter(Boolean);
    const models = await pg.query<{ modelVersionId: number; modelId: number }>(
      `
      SELECT "modelId", "id" as "modelVersionId" FROM "ModelVersion" WHERE id = ANY($1)
    `,
      [modelVersionIds]
    );
    const modelsMap = new Map(models.map((m) => [m.modelVersionId, m.modelId]));
    const modelEarnings: Record<number, number> = {};
    for (const comp of compensation) {
      const modelId = modelsMap.get(comp.entityId);
      if (!modelId) continue;
      if (!modelEarnings[modelId]) modelEarnings[modelId] = 0;
      modelEarnings[modelId] += comp.metricValue;
    }

    // Insert Model earnings. When teeing, one timestamp is taken once and shared by every row,
    // and the secondary gets these exact objects, so both sides carry the same createdAt.
    const teeCreatedAt = teeMetricRows ? new Date() : undefined;
    const modelEarningsEntries = Object.entries(modelEarnings).map(([modelId, metricValue]) => ({
      entityType: 'Model',
      entityId: Number(modelId),
      userId: 0,
      metricType: 'earnedAmount',
      metricValue,
      createdAt: teeCreatedAt ?? new Date(),
    }));
    await ch.insert(config.clickhouse.metricEventsTable, modelEarningsEntries);
    if (teeMetricRows) teeQuietly(teeMetricRows, modelEarningsEntries);
    actions.incMetricCache(modelEarningsEntries);
  },
  debug: (faker) => ({
    sample: () => ({
      date: faker.date.recent(),
      event: 'update-compensation',
      data: JSON.stringify({
        date: faker.date.recent().toISOString().split('T')[0],
      }),
    }),
  }),
  metrics: {
    Model: ['earnedAmount'],
    ModelVersion: ['earnedAmount'],
  },
});
