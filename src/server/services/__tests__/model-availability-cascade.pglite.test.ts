import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ hookTimeout: 60_000 });

// A version a moderator hid stays hidden through a model save; only a real change of the model's
// availability carries over to its versions. The function is the migration's; the trigger below is
// a copy (the function writes another table, so BEFORE or AFTER behaves the same here).
const CASCADE_SQL = readFileSync(
  `${__dirname}/../../../../packages/civitai-db-schema/prisma/migrations/20271231200000_model_availability_cascade_on_change/migration.sql`,
  'utf8'
);

// Schema-built environments take the function from the programmability copy.
const PROGRAMMABILITY_SQL = readFileSync(
  `${__dirname}/../../../../packages/civitai-db-schema/prisma/programmability/model_availability_trigger.sql`,
  'utf8'
);
const functionBody = (sql: string) => {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION update_version_availability()');
  const end = sql.indexOf('LANGUAGE plpgsql;', start);
  if (start < 0 || end < 0) throw new Error('update_version_availability() not found');
  return sql.slice(start, end).replace(/\s+/g, ' ');
};

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "Model" (id int PRIMARY KEY, name text, availability "Availability" NOT NULL);
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, availability "Availability" NOT NULL
    );
  `);
  await pg.exec(CASCADE_SQL);
  await pg.exec(`
    CREATE TRIGGER trigger_update_version_availability BEFORE UPDATE OF availability ON "Model"
    FOR EACH ROW EXECUTE FUNCTION update_version_availability();
  `);
});

afterAll(async () => {
  await pg?.close();
});

async function seed(model: string, versions: string[]) {
  await pg.exec(`TRUNCATE "Model", "ModelVersion"`);
  await pg.query(`INSERT INTO "Model" VALUES (1, 'm', $1)`, [model]);
  for (const [i, v] of versions.entries())
    await pg.query(`INSERT INTO "ModelVersion" VALUES ($1, 1, $2)`, [i + 1, v]);
}

async function versions() {
  const { rows } = await pg.query<{ availability: string }>(
    `SELECT availability FROM "ModelVersion" ORDER BY id`
  );
  return rows.map((r) => r.availability);
}

beforeEach(async () => {
  await seed('Public', []);
});

describe("a model's availability write and its versions", () => {
  it('runs the same function in the migration and the programmability copy', () => {
    expect(functionBody(PROGRAMMABILITY_SQL)).toBe(functionBody(CASCADE_SQL));
  });

  it("leaves its versions alone when a save resubmits the model's availability", async () => {
    await seed('Public', ['Public', 'Private', 'Unsearchable', 'EarlyAccess']);
    await pg.exec(`UPDATE "Model" SET availability = 'Public', name = 'renamed' WHERE id = 1`);
    expect(await versions()).toEqual(['Public', 'Private', 'Unsearchable', 'EarlyAccess']);
  });

  it('makes every version but an early-access one Public when the model leaves Private', async () => {
    await seed('Private', ['Private', 'Private', 'EarlyAccess']);
    await pg.exec(`UPDATE "Model" SET availability = 'Public' WHERE id = 1`);
    expect(await versions()).toEqual(['Public', 'Public', 'EarlyAccess']);
  });

  it('makes every version Private when the model becomes Private', async () => {
    await seed('Public', ['Public', 'Unsearchable', 'EarlyAccess']);
    await pg.exec(`UPDATE "Model" SET availability = 'Private' WHERE id = 1`);
    expect(await versions()).toEqual(['Private', 'Private', 'Private']);
  });
});
