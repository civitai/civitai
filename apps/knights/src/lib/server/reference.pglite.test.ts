import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { readWithoutJit, REFERENCE_POOL, REFERENCE_STATUS } from '@civitai/db/knights';
import { createQueueDb } from '../../test/pglite-kysely';
import { seedImage } from '../../test/seed';
import {
  EXCLUSION_TABLES,
  exclusionCases,
  extraExclusionCases,
  servableSafetyCases,
} from '../../test/skill-check-exclusions';
import { servableImage } from './image-gate';
import { servableReferences, type Pool } from './reference';
import { skillCheckEligible } from './skill-check/eligible';

let pg: PGlite;
let db: Kysely<DB>;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsReferenceImage","Image","Post",${EXCLUSION_TABLES} RESTART IDENTITY CASCADE`
  );
});

const ALL_POOLS: Pool[] = [
  REFERENCE_POOL.trials,
  REFERENCE_POOL.hiddenCheck,
  REFERENCE_POOL.skillCheck,
];
const STATUSES = [REFERENCE_STATUS.active, REFERENCE_STATUS.probation];
/** Flagged image per pool, and one left clean per pool. */
const FLAGGED = { trials: 10, hiddenCheck: 20, skillCheck: 30 } as const;
const CLEAN = { trials: 11, hiddenCheck: 21, skillCheck: 31 } as const;

async function seedPools() {
  for (const [pool, ids] of Object.entries(FLAGGED).map(
    ([pool, id]) => [pool, [id, CLEAN[pool as keyof typeof CLEAN]]] as const
  ))
    for (const id of ids) {
      await seedImage(pg, id, { nsfwLevel: 4 });
      await pg.query(
        `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","questionKey","explanation") VALUES ($1,$2,'4','core','q','why')`,
        [id, pool]
      );
    }
}

const ids = async (read: (trx: Kysely<DB>) => Promise<{ imageId: number }[]>) =>
  (await readWithoutJit(db, (trx) => read(trx as unknown as Kysely<DB>)))
    .map((row) => row.imageId)
    .sort((a, b) => a - b);

/** The filter before the per-pool CASE: the oracle the CASE must match row for row. */
const orForm = (pools: readonly Pool[]) =>
  ids((trx) =>
    trx
      .selectFrom('KnightsReferenceImage as r')
      .innerJoin('Image as img', 'img.id', 'r.imageId')
      .innerJoin('Post as p', 'p.id', 'img.postId')
      .where('r.pool', 'in', pools)
      .where('r.status', 'in', STATUSES)
      .where((eb) =>
        eb.or([
          eb.and([eb('r.pool', '!=', REFERENCE_POOL.skillCheck), servableImage(eb)]),
          eb.and([eb('r.pool', '=', REFERENCE_POOL.skillCheck), skillCheckEligible(eb)]),
        ])
      )
      .select('r.imageId')
      .execute()
  );
const caseForm = (pools: readonly Pool[]) =>
  ids((trx) => servableReferences(trx, pools, STATUSES).select('r.imageId').execute());

const POOL_SETS: Pool[][] = [
  ALL_POOLS,
  [REFERENCE_POOL.skillCheck],
  [REFERENCE_POOL.trials, REFERENCE_POOL.skillCheck],
];

describe('servableReferences per-pool CASE', () => {
  it('serves every clean row in every pool', async () => {
    await seedPools();
    expect(await caseForm(ALL_POOLS)).toEqual([10, 11, 20, 21, 30, 31]);
    expect(await caseForm(ALL_POOLS)).toEqual(await orForm(ALL_POOLS));
  });

  /** Flags only `pool`'s image; the cases seed fixed-id rows, so one image per run. */
  async function flagged(pool: keyof typeof FLAGGED, flag: (id: number) => Promise<unknown>) {
    await pg.exec(
      `TRUNCATE "KnightsReferenceImage","Image","Post",${EXCLUSION_TABLES} RESTART IDENTITY CASCADE`
    );
    await seedPools();
    await flag(FLAGGED[pool]);
    for (const pools of POOL_SETS) expect(await caseForm(pools)).toEqual(await orForm(pools));
    return caseForm(ALL_POOLS);
  }
  const cases = [
    ...exclusionCases(() => pg),
    ...extraExclusionCases(() => pg),
    ...servableSafetyCases(() => pg),
  ];

  it.each(cases)(
    'serves the same rows as the OR form under %s, in each pool',
    async (_label, flag) => {
      for (const pool of ['trials', 'hiddenCheck'] as const) await flagged(pool, flag);
      // Every case is a skill-check exclusion, so the flagged skill-check row must go.
      expect(await flagged('skillCheck', flag)).not.toContain(FLAGGED.skillCheck);
    }
  );

  it('keeps a row outside the skill-check pool that only a skill-check exclusion refuses', async () => {
    const [, flag] = exclusionCases(() => pg).find(([label]) => label.startsWith('minor-signal'))!;
    expect(await flagged('trials', flag)).toContain(FLAGGED.trials);
    expect(await flagged('hiddenCheck', flag)).toContain(FLAGGED.hiddenCheck);
  });
});
