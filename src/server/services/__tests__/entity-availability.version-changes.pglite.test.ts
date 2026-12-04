import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

vi.setConfig({ hookTimeout: 60_000 });

// The moderator's availability toggle reports the versions the Model trigger moved, run against the
// trigger function from its migration.
const CASCADE_SQL = readFileSync(
  `${__dirname}/../../../../packages/civitai-db-schema/prisma/migrations/20271231200000_model_availability_cascade_on_change/migration.sql`,
  'utf8'
);

const { entityAvailabilityUpdate } = await import('~/server/services/common.service');

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, availability "Availability" NOT NULL, "updatedAt" timestamp(3),
      meta jsonb, minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, name text NOT NULL,
      availability "Availability" NOT NULL
    );
  `);
  await db.exec(CASCADE_SQL);
  await db.exec(`
    CREATE TRIGGER trigger_update_version_availability BEFORE UPDATE OF availability ON "Model"
    FOR EACH ROW EXECUTE FUNCTION update_version_availability();
  `);
});
afterAll(() => db.close());

async function seed(models: Record<number, string>, versions: [number, number, string][]) {
  await db.exec(`TRUNCATE "Model", "ModelVersion"`);
  for (const [id, availability] of Object.entries(models))
    await db.query(`INSERT INTO "Model" (id, availability) VALUES ($1, $2)`, [id, availability]);
  for (const [id, modelId, availability] of versions)
    await db.query(`INSERT INTO "ModelVersion" VALUES ($1, $2, $3, $4)`, [
      id,
      modelId,
      `v${id}`,
      availability,
    ]);
}

// Each statement the service sends, in order.
const sent: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  const raw = pgliteRaw(db);
  const client = {
    $executeRawUnsafe: async (sql: string) => {
      sent.push(sql);
      return (await db.query(sql)).affectedRows ?? 0;
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      sent.push(strings.join('?'));
      return raw.queryRaw(strings, ...values);
    },
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      sent.push(strings.join('?'));
      return raw.executeRaw(strings, ...values);
    },
  };
  dbMock.dbWrite.$executeRawUnsafe.mockImplementation(client.$executeRawUnsafe as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(client.$queryRaw as never);
  dbMock.dbWrite.$transaction.mockImplementation((async (fn: (t: unknown) => unknown) =>
    fn(client)) as never);
});

const change = (id: number, modelId: number, from: string, to: string) => ({
  id,
  modelId,
  name: `v${id}`,
  from,
  to,
});

describe('entityAvailabilityUpdate on a Model reports the versions the change moved', () => {
  it('lists the hidden versions that adding a model back to search made Public', async () => {
    await seed({ 1: 'Unsearchable' }, [
      [10, 1, 'Public'],
      [11, 1, 'Private'],
      [12, 1, 'Unsearchable'],
      [13, 1, 'EarlyAccess'],
    ]);
    const changed = await entityAvailabilityUpdate({
      entityType: 'Model',
      entityIds: [1],
      availability: 'Public',
    });
    expect(changed).toEqual([
      change(11, 1, 'Private', 'Public'),
      change(12, 1, 'Unsearchable', 'Public'),
    ]);
  });

  it('lists every version that making the model Private hid', async () => {
    await seed({ 1: 'Public' }, [
      [10, 1, 'Public'],
      [11, 1, 'Private'],
      [12, 1, 'EarlyAccess'],
    ]);
    const changed = await entityAvailabilityUpdate({
      entityType: 'Model',
      entityIds: [1],
      availability: 'Private',
    });
    expect(changed).toEqual([
      change(10, 1, 'Public', 'Private'),
      change(12, 1, 'EarlyAccess', 'Private'),
    ]);
  });

  it('names the model each change belongs to', async () => {
    await seed({ 1: 'Private', 2: 'Private' }, [
      [10, 1, 'Private'],
      [20, 2, 'Private'],
      [30, 3, 'Private'],
    ]);
    const changed = await entityAvailabilityUpdate({
      entityType: 'Model',
      entityIds: [1, 2],
      availability: 'Public',
    });
    expect(changed).toEqual([
      change(10, 1, 'Private', 'Public'),
      change(20, 2, 'Private', 'Public'),
    ]);
  });

  // The trigger locks the Model row, then its versions; the other order can deadlock against a
  // concurrent model save. FOR UPDATE would also block inserts that reference these rows.
  it('locks the Model rows before its versions, without blocking inserts that reference them', async () => {
    await seed({ 1: 'Private' }, [[10, 1, 'Private']]);
    await entityAvailabilityUpdate({ entityType: 'Model', entityIds: [1], availability: 'Public' });
    const locks = sent.filter((sql) => /FOR NO KEY UPDATE/.test(sql));
    expect(locks[0]).toMatch(/FROM "Model" WHERE/);
    expect(sent.indexOf(locks[0])).toBeLessThan(
      sent.findIndex((sql) => /FROM "ModelVersion"/.test(sql))
    );
    expect(sent.filter((sql) => /FOR UPDATE/.test(sql))).toEqual([]);
  });

  it.each([
    ['removing it from search', 'Public', 'Unsearchable'],
    ['writing the value it already has', 'Public', 'Public'],
  ])('reports nothing when %s leaves its versions as they were', async (_, from, to) => {
    await seed({ 1: from }, [
      [10, 1, 'Public'],
      [11, 1, 'Private'],
    ]);
    const changed = await entityAvailabilityUpdate({
      entityType: 'Model',
      entityIds: [1],
      availability: to as 'Public' | 'Unsearchable',
    });
    expect(changed).toEqual([]);
    const { rows } = await db.query(`SELECT availability FROM "ModelVersion" ORDER BY id`);
    expect(rows).toEqual([{ availability: 'Public' }, { availability: 'Private' }]);
  });
});
