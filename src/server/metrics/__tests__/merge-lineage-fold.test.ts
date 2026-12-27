import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addUniqueGeneratorCounts } from '~/server/metrics/basemodel.metrics';
import { getMergeLineage } from '~/server/metrics/metric-helpers';
import {
  getDownloadTasks,
  getGenerationTasks,
  getUniqueGeneratorTasks,
  getVersionBuzzEarnedTasks,
} from '~/server/metrics/model.metrics';

/**
 * After Merge Versions, a merged-away version's ClickHouse history stays under its deleted id. The
 * metrics jobs fold it into the version it was merged into (ModelVersionMerge).
 *
 * The ClickHouse fake runs the query it is sent over in-memory rows: it reads the version ids from
 * `WHERE modelVersionId IN (...)` and the grouping from `transform(modelVersionId, [...], [...], d)`,
 * so a query that leaves out the merged-away ids or their mapping gets the wrong answer.
 */

const TARGET = 1;
const SOURCE = 2; // merged into TARGET
const OTHER = 3; // unrelated version

let pg: PGlite;
const pgPool = {
  cancellableQuery: async (sql: string, params?: unknown[]) => ({
    cancel: () => undefined,
    result: async () => (await pg.query(sql, params)).rows,
  }),
};
const jobContext = { checkIfCanceled: () => undefined, on: () => undefined };

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "ModelVersionMerge" ("sourceVersionId" int PRIMARY KEY, "targetVersionId" int NOT NULL);
    CREATE TABLE "ModelVersionMetric" ("modelVersionId" int PRIMARY KEY, "updatedAt" timestamp);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
  `);
});
afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await pg.exec(`
    DELETE FROM "ModelVersionMerge"; DELETE FROM "ModelVersionMetric"; DELETE FROM "ModelVersion";
    INSERT INTO "ModelVersionMerge" VALUES (${SOURCE}, ${TARGET});
  `);
});

const sqlOf = (strings: TemplateStringsArray | string, values: unknown[]) =>
  typeof strings === 'string'
    ? strings
    : strings.reduce(
        (acc, part, i) =>
          acc +
          part +
          (Array.isArray(values[i])
            ? (values[i] as unknown[]).join(',')
            : values[i] instanceof Date
            ? `'${(values[i] as Date).toISOString()}'`
            : values[i] ?? ''),
        ''
      );

const ints = (list: string) =>
  list
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(Number);

const AFFECTED_SUBQUERY = 'IN (SELECT modelVersionId FROM affected)';

/**
 * Runs a fold query over `rows`: filter by the IN lists, group by transform(), aggregate, then
 * apply HAVING. `daily` stands in for the earned query's `affected` CTE.
 */
function runFold<R extends { modelVersionId: number }>(
  sql: string,
  rows: R[],
  aggregate: (group: R[]) => number,
  daily: number[] = []
) {
  const t = /transform\(modelVersionId, \[([^\]]*)\], \[([^\]]*)\], (-?\w+)\)/.exec(sql);
  if (!t) throw new Error(`no transform() in query:\n${sql}`);
  const from = ints(t[1]);
  const to = ints(t[2]);
  const fallback = (id: number) => (t[3] === 'modelVersionId' ? id : Number(t[3]));
  const [where, having] = sql.split('HAVING');
  const listed = (clause: string, column: string) => {
    const ids = [...clause.matchAll(new RegExp(`${column} IN \\(([\\d,\\s]+)\\)`, 'g'))].flatMap(
      (m) => ints(m[1])
    );
    if (clause.includes(`${column} ${AFFECTED_SUBQUERY}`)) ids.push(...daily);
    return new Set(ids);
  };
  const ids = listed(where, 'modelVersionId');
  const groups = new Map<number, R[]>();
  for (const row of rows) {
    if (!ids.has(row.modelVersionId)) continue;
    const i = from.indexOf(row.modelVersionId);
    const key = i >= 0 ? to[i] : fallback(row.modelVersionId);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const keep = having === undefined ? null : listed(having, 'targetVersionId');
  return [...groups]
    .filter(([key]) => !keep || keep.has(key))
    .map(([key, group]) => ({ key, value: aggregate(group) }));
}

type UserRow = { modelVersionId: number; users: number[] };
const uniqueUsers = (group: UserRow[]) => new Set(group.flatMap((r) => r.users)).size;

/** ClickHouse: the first query lists the affected versions, the rest are fold queries. */
function clickhouse(affected: number[], answer: (sql: string) => Record<string, unknown>[]) {
  const sent: string[] = [];
  return {
    sent,
    ch: {
      $query: async (strings: TemplateStringsArray | string, ...values: unknown[]) => {
        const sql = sqlOf(strings, values);
        sent.push(sql);
        if (/SELECT DISTINCT modelVersionId/.test(sql) && !/WITH affected/.test(sql))
          return affected.map((modelVersionId) => ({ modelVersionId }));
        return answer(sql);
      },
    },
  };
}

async function modelCtx(ch: unknown, extra: Record<string, unknown> = {}) {
  const ctx = {
    lastUpdate: new Date('2026-12-21T00:01:00Z'),
    queue: [],
    queuedModelVersions: [] as number[],
    isBeginningOfDay: false,
    versionUpdates: {} as Record<number, Record<string, number>>,
    updates: {} as Record<number, Record<string, number>>,
    idKey: 'modelId',
    addAffected: () => undefined,
    jobContext,
    pg: pgPool,
    ch,
    ...extra,
  };
  return { ...ctx, mergeLineage: await getMergeLineage(ctx as never) };
}

const run = async (tasks: (() => Promise<void>)[]) => {
  for (const task of tasks) await task();
};

describe('merged-away versions in the model metrics', () => {
  const downloads: UserRow[] = [
    { modelVersionId: TARGET, users: [1, 2, 3] },
    { modelVersionId: SOURCE, users: [3, 4] }, // user 3 downloaded both
    { modelVersionId: OTHER, users: [9] },
  ];

  it("counts a target's unique downloaders together with its merged-away versions', once each", async () => {
    const { ch } = clickhouse([TARGET, OTHER], (sql) =>
      runFold(sql, downloads, uniqueUsers).map(({ key, value }) => ({
        targetVersionId: key,
        all_time: value,
      }))
    );
    const ctx = await modelCtx(ch);

    await run(await getDownloadTasks(ctx as never));

    expect(ctx.versionUpdates).toEqual({
      [TARGET]: { modelVersionId: TARGET, downloadCount: 4 },
      [OTHER]: { modelVersionId: OTHER, downloadCount: 1 },
    });
  });

  it('counts only its own downloads when nothing was merged into it', async () => {
    await pg.exec(`DELETE FROM "ModelVersionMerge"`);
    const { ch } = clickhouse([TARGET], (sql) =>
      runFold(sql, downloads, uniqueUsers).map(({ key, value }) => ({
        targetVersionId: key,
        all_time: value,
      }))
    );
    const ctx = await modelCtx(ch);

    await run(await getDownloadTasks(ctx as never));

    expect(ctx.versionUpdates).toEqual({ [TARGET]: { modelVersionId: TARGET, downloadCount: 3 } });
  });

  it('recomputes the downloads of a queued version with no new downloads, with its merged-away versions', async () => {
    const { ch } = clickhouse([], (sql) =>
      runFold(sql, downloads, uniqueUsers).map(({ key, value }) => ({
        targetVersionId: key,
        all_time: value,
      }))
    );
    const ctx = await modelCtx(ch, { queuedModelVersions: [TARGET] });

    await run(await getDownloadTasks(ctx as never));

    expect(ctx.versionUpdates).toEqual({ [TARGET]: { modelVersionId: TARGET, downloadCount: 4 } });
  });

  it('recomputes a queued version with no new activity, with its merged-away versions', async () => {
    const generations = [
      { modelVersionId: TARGET, count: 10 },
      { modelVersionId: SOURCE, count: 5 },
    ];
    const { ch } = clickhouse([], (sql) =>
      runFold(sql, generations, (g) => g.reduce((sum, r) => sum + r.count, 0)).map(
        ({ key, value }) => ({ targetVersionId: key, all_time: value })
      )
    );
    const ctx = await modelCtx(ch, { queuedModelVersions: [TARGET] });

    await run(await getGenerationTasks(ctx as never));

    expect(ctx.versionUpdates).toEqual({
      [TARGET]: { modelVersionId: TARGET, generationCount: 15 },
    });
  });

  describe('earned Buzz', () => {
    const earnings = [
      { modelVersionId: TARGET, amount: 100 },
      { modelVersionId: SOURCE, amount: 40 },
      { modelVersionId: OTHER, amount: 7 },
    ];
    const earnedCh = (daily: number[] = [], rows = earnings) =>
      clickhouse([], (sql) =>
        runFold(sql, rows, (g) => g.reduce((sum, r) => sum + r.amount, 0), daily).map(
          ({ key, value }) => ({ targetVersionId: key, earned: value })
        )
      );

    it("sums a target paid on the last run's day with its merged-away versions on the day's first run, and only that target", async () => {
      const MERGED_INTO_OTHER = 4;
      await pg.exec(`INSERT INTO "ModelVersionMerge" VALUES (${MERGED_INTO_OTHER}, ${OTHER})`);
      const { ch, sent } = earnedCh(
        [TARGET],
        [...earnings, { modelVersionId: MERGED_INTO_OTHER, amount: 20 }]
      );
      const ctx = await modelCtx(ch, { isBeginningOfDay: true });

      await run(await getVersionBuzzEarnedTasks(ctx as never));

      expect(ctx.versionUpdates).toEqual({
        [TARGET]: { modelVersionId: TARGET, earnedAmount: 140 },
      });
      expect(sent).toHaveLength(1);
    });

    it('sums a queued target with its merged-away versions on a run that is not the first of the day', async () => {
      const { ch, sent } = earnedCh();
      const ctx = await modelCtx(ch, { queuedModelVersions: [TARGET] });

      await run(await getVersionBuzzEarnedTasks(ctx as never));

      expect(ctx.versionUpdates).toEqual({
        [TARGET]: { modelVersionId: TARGET, earnedAmount: 140 },
      });
      expect(sent).toHaveLength(1);
    });

    it('sends no query on a run that is not the first of the day with nothing queued', async () => {
      const { ch, sent } = earnedCh();
      const ctx = await modelCtx(ch);

      expect(await getVersionBuzzEarnedTasks(ctx as never)).toEqual([]);
      expect(sent).toEqual([]);
    });
  });

  it("counts a model's unique generators over its versions and the versions merged into them", async () => {
    await pg.exec(`
      INSERT INTO "ModelVersion" VALUES (${TARGET}, 10);
      INSERT INTO "ModelVersionMetric" VALUES (${TARGET}, now());
    `);
    const generators: UserRow[] = [
      { modelVersionId: TARGET, users: [1, 2] },
      { modelVersionId: SOURCE, users: [2, 5, 6] },
    ];
    const { ch } = clickhouse([], (sql) =>
      runFold(sql, generators, uniqueUsers).map(({ key, value }) => ({
        modelId: key,
        uniqueGenerators: value,
      }))
    );
    const ctx = await modelCtx(ch, {
      db: { $queryRaw: async () => [{ id: TARGET, modelId: 10 }] },
    });

    await run(await getUniqueGeneratorTasks(ctx as never));

    expect(ctx.updates[10]).toEqual({ modelId: 10, uniqueGeneratorCount: 4 });
  });
});

describe('merged-away versions in the base-model metrics', () => {
  it("counts a merged-away version's generators toward its target's base model", async () => {
    const generators: UserRow[] = [
      { modelVersionId: TARGET, users: [1] },
      { modelVersionId: SOURCE, users: [2, 3] },
      { modelVersionId: OTHER, users: [4] },
    ];
    const { ch } = clickhouse([], (sql) =>
      runFold(sql, generators, uniqueUsers).map(({ key, value }) => ({
        grp: key,
        uniqueGenerators: value,
      }))
    );
    const ctx = {
      jobContext,
      pg: pgPool,
      ch,
      baseModelUpdates: {
        '10:SDXL 1.0': { modelId: 10, baseModel: 'SDXL 1.0' },
        '10:Flux.1 D': { modelId: 10, baseModel: 'Flux.1 D' },
      } as Record<string, Record<string, unknown>>,
      db: {
        $queryRaw: async () => [
          { id: TARGET, modelId: 10, baseModel: 'SDXL 1.0' },
          { id: OTHER, modelId: 10, baseModel: 'Flux.1 D' },
        ],
      },
    };
    const withLineage = { ...ctx, mergeLineage: await getMergeLineage(ctx as never) };

    await addUniqueGeneratorCounts(withLineage as never);

    expect(withLineage.baseModelUpdates['10:SDXL 1.0'].uniqueGeneratorCount).toBe(3);
    expect(withLineage.baseModelUpdates['10:Flux.1 D'].uniqueGeneratorCount).toBe(1);
  });
});
