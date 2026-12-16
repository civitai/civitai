import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { withCollectionSubmissionLimits } from '~/server/services/collection-submission-limit';
import { TEST_DATABASE_URL } from '~/server/services/commentv3/__tests__/two-connection-pg';

/**
 * Two submissions by one user to a collection with one slot left, on two connections of real
 * Postgres. The first is held after it counted, before it writes; the second must wait for it and
 * then be refused. A single-connection database cannot interleave them, and a mocked one cannot
 * lock.
 */

const COLLECTION_ID = 10;
const USER_ID = 7;
const MAX = 2;
const schema = `collection_limit_${process.pid}`;

const admin = async (sql: string) => {
  const c = new Client({ connectionString: TEST_DATABASE_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
};

// One client per submission, each named, so the test can see which connection waits on a lock.
const clientFor = (name: string) => {
  const url = new URL(TEST_DATABASE_URL!);
  url.searchParams.set('schema', schema);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('application_name', `${schema}_${name}`);
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
};

describe.runIf(!!process.env.CI)(
  'CI provides a real Postgres for the collection limit race',
  () => {
    it('APPDATA_TEST_DATABASE_URL is set', () => {
      expect(TEST_DATABASE_URL, 'the unit job must set APPDATA_TEST_DATABASE_URL').toBeTruthy();
    });
  }
);

describe.skipIf(!TEST_DATABASE_URL)('two submissions racing for the last slot', () => {
  let first: PrismaClient;
  let second: PrismaClient;
  // Reads while both submissions hold their connections.
  let observer: Client;

  beforeAll(async () => {
    await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema};
      SET search_path TO ${schema};
      CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
      CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int NOT NULL,
        "addedById" int, status "CollectionItemStatus" NOT NULL, "imageId" int, "modelId" int,
        "articleId" int, "postId" int, "model3dId" int);`);
    first = clientFor('first');
    second = clientFor('second');
    observer = new Client({ connectionString: TEST_DATABASE_URL });
    await observer.connect();
    await observer.query(`SET search_path TO ${schema}`);
  }, 60_000);

  afterAll(async () => {
    await first?.$disconnect();
    await second?.$disconnect();
    await observer?.end();
    await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  });

  beforeEach(async () => {
    await observer.query(`TRUNCATE "CollectionItem";
      INSERT INTO "CollectionItem" ("collectionId", "addedById", status, "imageId")
      VALUES (${COLLECTION_ID}, ${USER_ID}, 'ACCEPTED', 1)`);
  });

  const submit = (client: PrismaClient, imageId: number, beforeWrite?: () => Promise<void>) => {
    dbMock.dbWrite.$transaction.mockImplementationOnce(((fn: never) =>
      client.$transaction(fn, { timeout: 20_000 })) as never);
    return withCollectionSubmissionLimits(
      {
        collections: [{ id: COLLECTION_ID, metadata: { maxItemsPerUser: MAX } }],
        items: [{ collectionId: COLLECTION_ID, addedById: USER_ID, status: 'REVIEW', imageId }],
        userId: USER_ID,
      },
      async (tx) => {
        await beforeWrite?.();
        await tx.$executeRaw`INSERT INTO "CollectionItem" ("collectionId", "addedById", status, "imageId")
          VALUES (${COLLECTION_ID}, ${USER_ID}, 'REVIEW'::"CollectionItemStatus", ${imageId})`;
      }
    );
  };

  /** Whether the second submission waits on a lock, or finishes, while the first is held. */
  const secondWaitsOrFinishes = async (done: Promise<unknown>) => {
    let finished = false;
    void done.then(
      () => (finished = true),
      () => (finished = true)
    );
    for (let i = 0; i < 200; i++) {
      const { rows } = await observer.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE application_name = $1 AND wait_event_type = 'Lock'`,
        [`${schema}_second`]
      );
      if (rows[0].n) return 'waiting';
      if (finished) return 'finished';
      await new Promise((r) => setTimeout(r, 25));
    }
    return 'timeout';
  };

  it('holds the second until the first commits, then refuses it', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const firstCounted = new Promise<void>((r) => (reached = r));

    const a = submit(first, 2, async () => {
      reached();
      await held;
    });
    await firstCounted;
    const b = submit(second, 3);

    expect(await secondWaitsOrFinishes(b)).toBe('waiting');
    release();

    const [ra, rb] = await Promise.allSettled([a, b]);
    expect(ra.status).toBe('fulfilled');
    expect(rb.status === 'rejected' && String(rb.reason)).toMatch('maximum number');
    const { rows } = await observer.query(
      `SELECT count(*)::int AS n FROM "CollectionItem" WHERE "addedById" = $1`,
      [USER_ID]
    );
    expect(rows[0].n).toBe(MAX);
  });
});
