import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

/**
 * Every change to a version's weights lock leaves one ModActivity row naming who changed it and
 * from what to what, and a change whose row cannot be written does not happen. The statement runs
 * against a Postgres stand-in.
 */

vi.setConfig({ hookTimeout: 60_000 });

import { setWeightsLocked } from '~/server/services/generation/generation.service';

const VERSION = 42;
const OTHER_BIT = ModelVersionFlag.NotEvictable;
const MOD = 7;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, flags int NOT NULL);
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "userId" int, activity text NOT NULL, "entityType" text,
      "entityId" int, "createdAt" timestamp NOT NULL DEFAULT now(), details jsonb
    );
  `);
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`
    DROP TRIGGER IF EXISTS fail_insert ON "ModActivity";
    TRUNCATE "ModelVersion", "ModActivity";
    INSERT INTO "ModelVersion" VALUES (${VERSION}, 1, ${OTHER_BIT});
  `);
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(
    (async (sql: Prisma.Sql) => (await db.query(sql.text, sql.values as unknown[])).rows) as never
  );
});

const flags = async () =>
  (await db.query<{ flags: number }>(`SELECT flags FROM "ModelVersion" WHERE id = ${VERSION}`))
    .rows[0].flags;
const audit = async () =>
  (
    await db.query<{
      userId: number;
      activity: string;
      entityType: string;
      entityId: number;
      details: unknown;
    }>(
      `SELECT "userId", activity, "entityType", "entityId", details FROM "ModActivity" ORDER BY id`
    )
  ).rows;
const set = (locked: boolean) =>
  setWeightsLocked({ id: VERSION, locked, userId: MOD, isModerator: true });

describe('setWeightsLocked', () => {
  it('writes one audit row per lock and per unlock, with the state it changed from and to', async () => {
    await set(true);
    await set(false);

    const row = {
      userId: MOD,
      activity: 'setWeightsLocked',
      entityType: 'modelVersion',
      entityId: VERSION,
    };
    expect(await audit()).toEqual([
      { ...row, details: { from: false, to: true } },
      { ...row, details: { from: true, to: false } },
    ]);
    expect(await flags()).toBe(OTHER_BIT);
  });

  it('leaves the lock as it was when its audit row cannot be written', async () => {
    await set(true);
    await db.exec(`
      CREATE OR REPLACE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'audit write failed'; END $$;
      CREATE TRIGGER fail_insert BEFORE INSERT ON "ModActivity" FOR EACH ROW EXECUTE FUNCTION fail_insert();
    `);

    await expect(set(false)).rejects.toThrow();

    expect(await flags()).toBe(OTHER_BIT | ModelVersionFlag.WeightsLocked);
  });

  it('refuses a caller who is not a moderator, and changes nothing', async () => {
    await expect(
      setWeightsLocked({ id: VERSION, locked: true, userId: MOD, isModerator: false })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(await flags()).toBe(OTHER_BIT);
    expect(await audit()).toEqual([]);
  });
});
