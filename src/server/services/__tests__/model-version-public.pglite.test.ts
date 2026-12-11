import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { filterViewableModelVersions } from '~/server/services/model-version-visibility.service';
import { Availability, ModelModifier, ModelStatus } from '~/shared/utils/prisma/enums';

vi.setConfig({ hookTimeout: 60_000 });

const SCHEMA_DIR = path.resolve(__dirname, '../../../../packages/civitai-db-schema/prisma');
const VIEW_SQL = readFileSync(
  path.join(SCHEMA_DIR, 'programmability/model_version_public.sql'),
  'utf8'
);
const MIGRATION_SQL = readFileSync(
  path.join(SCHEMA_DIR, 'migrations/20280122120000_model_version_public/migration.sql'),
  'utf8'
);

const enumSql = (name: string, values: Record<string, string>) =>
  `CREATE TYPE "${name}" AS ENUM (${Object.values(values)
    .map((v) => `'${v}'`)
    .join(', ')});`;

// Only the columns the view reads, with the production types and defaults.
const SCHEMA = `
  ${enumSql('ModelStatus', ModelStatus)}
  ${enumSql('Availability', Availability)}
  ${enumSql('ModelModifier', ModelModifier)}
  CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3), "bannedAt" timestamp(3));
  CREATE TABLE "Model" (
    id int PRIMARY KEY,
    "userId" int NOT NULL REFERENCES "User"(id),
    status "ModelStatus" NOT NULL DEFAULT 'Draft',
    "deletedAt" timestamp(3),
    availability "Availability" NOT NULL DEFAULT 'Public',
    mode "ModelModifier",
    poi boolean NOT NULL DEFAULT false,
    unlisted boolean NOT NULL DEFAULT false,
    "tosViolation" boolean NOT NULL DEFAULT false,
    minor boolean NOT NULL DEFAULT false,
    nsfw boolean NOT NULL DEFAULT false,
    "nsfwLevel" int NOT NULL DEFAULT 0
  );
  CREATE TABLE "ModelVersion" (
    id int PRIMARY KEY,
    "modelId" int NOT NULL REFERENCES "Model"(id),
    status "ModelStatus" NOT NULL DEFAULT 'Draft',
    availability "Availability" NOT NULL DEFAULT 'Public',
    "publishedAt" timestamp(3),
    "nsfwLevel" int NOT NULL DEFAULT 0
  );
`;

// A year either side of now: far enough that the nightly clock-shift run (which moves only the JS
// clock) cannot put a fixture on the other side of the database's now().
const YEAR = 365 * 24 * 60 * 60 * 1000;
const PAST = new Date(Date.now() - YEAR).toISOString();
const FUTURE = new Date(Date.now() + YEAR).toISOString();

// Fixture k is user 100000+k owning model 200000+k with version 300000+k: the three id ranges never
// meet, so a view joining or returning the wrong column cannot pick the right row by accident.
const userId = (k: number) => 100_000 + k;
const modelId = (k: number) => 200_000 + k;
const versionId = (k: number) => 300_000 + k;

type Case = { name: string; model?: string; version?: string; user?: string; listed: boolean };

// One change per row from a fully public model version. `listed` is the expected answer, written
// out by hand from the rules in model_version_public.sql's header.
const CASES: Case[] = [
  { name: 'fully public', listed: true },
  ...Object.values(ModelStatus)
    .filter((s) => s !== ModelStatus.Published)
    .map((s) => ({ name: `model ${s}`, model: `status = '${s}'`, listed: false })),
  { name: 'model soft-deleted', model: `"deletedAt" = '${PAST}'`, listed: false },
  { name: 'model Private', model: `availability = 'Private'`, listed: false },
  { name: 'model Unsearchable', model: `availability = 'Unsearchable'`, listed: true },
  { name: 'model EarlyAccess', model: `availability = 'EarlyAccess'`, listed: true },
  { name: 'model taken down', model: `mode = 'TakenDown'`, listed: false },
  { name: 'model archived', model: `mode = 'Archived'`, listed: true },
  { name: 'model POI', model: `poi = true`, listed: false },
  { name: 'model unlisted', model: `unlisted = true`, listed: false },
  { name: 'model ToS violation', model: `"tosViolation" = true`, listed: false },
  { name: 'model minor', model: `minor = true`, listed: false },
  // Content level is the consumer's policy: the most mature model and version stay listed.
  { name: 'model at the top level', model: `nsfw = true, "nsfwLevel" = 32`, listed: true },
  { name: 'version at the top level', version: `"nsfwLevel" = 32`, listed: true },
  ...Object.values(ModelStatus)
    .filter((s) => s !== ModelStatus.Published)
    .map((s) => ({ name: `version ${s}`, version: `status = '${s}'`, listed: false })),
  { name: 'version Private', version: `availability = 'Private'`, listed: false },
  { name: 'version Unsearchable', version: `availability = 'Unsearchable'`, listed: true },
  { name: 'version EarlyAccess', version: `availability = 'EarlyAccess'`, listed: true },
  { name: 'version released later', version: `"publishedAt" = '${FUTURE}'`, listed: false },
  { name: 'version with no release time', version: `"publishedAt" = NULL`, listed: true },
  { name: 'owner deleted', user: `"deletedAt" = '${PAST}'`, listed: false },
  { name: 'owner banned', user: `"bannedAt" = '${PAST}'`, listed: false },
];

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(SCHEMA);
  for (const [k, c] of CASES.entries()) {
    await pg.exec(`
      INSERT INTO "User" (id) VALUES (${userId(k)});
      INSERT INTO "Model" (id, "userId", status) VALUES (${modelId(k)}, ${userId(k)}, 'Published');
      INSERT INTO "ModelVersion" (id, "modelId", status, "publishedAt")
        VALUES (${versionId(k)}, ${modelId(k)}, 'Published', '${PAST}');
      ${c.user ? `UPDATE "User" SET ${c.user} WHERE id = ${userId(k)};` : ''}
      ${c.model ? `UPDATE "Model" SET ${c.model} WHERE id = ${modelId(k)};` : ''}
      ${c.version ? `UPDATE "ModelVersion" SET ${c.version} WHERE id = ${versionId(k)};` : ''}
    `);
  }
  await pg.exec(VIEW_SQL);
});
afterAll(() => pg.close());

async function listed() {
  const { rows } = await pg.query<{ id: number; modelId: number }>(
    `SELECT id, "modelId" FROM model_version_public`
  );
  return rows;
}

describe('model_version_public', () => {
  it.each(CASES.map((c, k) => [c.name, k, c.listed] as const))(
    '%s: listed is the expected answer',
    async (_name, k, expected) => {
      const ids = (await listed()).map((r) => r.id);
      expect(ids.includes(versionId(k))).toBe(expected);
    }
  );

  it('returns the version id and its own model id', async () => {
    const rows = await listed();
    const k = CASES.findIndex((c) => c.name === 'fully public');
    expect(rows).toContainEqual({ id: versionId(k), modelId: modelId(k) });
    for (const row of rows) expect(row.modelId).toBe(row.id - 100_000);
  });

  it('keeps the public version of a model whose other version is private', async () => {
    await pg.exec(`
      INSERT INTO "User" (id) VALUES (${userId(9_000)});
      INSERT INTO "Model" (id, "userId", status) VALUES (${modelId(9_000)}, ${userId(
      9_000
    )}, 'Published');
      INSERT INTO "ModelVersion" (id, "modelId", status, "publishedAt", availability) VALUES
        (${versionId(9_000)}, ${modelId(9_000)}, 'Published', '${PAST}', 'Public'),
        (${versionId(9_001)}, ${modelId(9_000)}, 'Published', '${PAST}', 'Private');
    `);
    const ids = (await listed()).map((r) => r.id);
    expect(ids).toContain(versionId(9_000));
    expect(ids).not.toContain(versionId(9_001));
  });

  it('is inlined by the planner when used as an IN filter', async () => {
    // A DISTINCT, aggregate or window in the body would keep the view as its own subquery, and the
    // plan would then name it (`Subquery Scan on model_version_public`).
    const { rows } = await pg.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT v.id FROM "ModelVersion" v WHERE v.id IN (SELECT id FROM model_version_public)`
    );
    const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).toContain('"Model" m');
    expect(plan).not.toContain('model_version_public');
  });

  it('is created by the migration with the same statement', () => {
    const statement = VIEW_SQL.slice(VIEW_SQL.indexOf('CREATE OR REPLACE VIEW')).trim();
    expect(statement.length).toBeGreaterThan(100);
    expect(MIGRATION_SQL).toContain(statement);
  });
});

describe('model_version_public against filterViewableModelVersions', () => {
  // filterViewableModelVersions (model page, by-id reads) is the one TS predicate that decides
  // whether a signed-out viewer sees a version. It reads model and version status, the release
  // time, POI and Private availability, and nothing else: every combination of those columns,
  // with the gates it does not read left clean, must get the same answer from the view.
  it('agrees on every combination of the columns the TS predicate reads', async () => {
    type Row = {
      k: number;
      modelStatus: ModelStatus;
      versionStatus: ModelStatus;
      publishedAt: string | null;
      poi: boolean;
      modelAvailability: Availability;
      versionAvailability: Availability;
    };
    const combos: Row[] = [];
    let k = 10_000;
    for (const modelStatus of Object.values(ModelStatus))
      for (const versionStatus of Object.values(ModelStatus))
        for (const publishedAt of [null, PAST, FUTURE])
          for (const poi of [false, true])
            for (const modelAvailability of Object.values(Availability))
              for (const versionAvailability of Object.values(Availability))
                combos.push({
                  k: k++,
                  modelStatus,
                  versionStatus,
                  publishedAt,
                  poi,
                  modelAvailability,
                  versionAvailability,
                });

    const lit = (v: string | null) => (v === null ? 'NULL' : `'${v}'`);
    await pg.exec(`
      INSERT INTO "User" (id) VALUES ${combos.map((c) => `(${userId(c.k)})`).join(',')};
      INSERT INTO "Model" (id, "userId", status, poi, availability) VALUES ${combos
        .map(
          (c) =>
            `(${modelId(c.k)}, ${userId(c.k)}, '${c.modelStatus}', ${c.poi}, '${
              c.modelAvailability
            }')`
        )
        .join(',')};
      INSERT INTO "ModelVersion" (id, "modelId", status, "publishedAt", availability) VALUES ${combos
        .map(
          (c) =>
            `(${versionId(c.k)}, ${modelId(c.k)}, '${c.versionStatus}', ${lit(c.publishedAt)}, '${
              c.versionAvailability
            }')`
        )
        .join(',')};
    `);

    const inView = new Set(
      (
        await pg.query<{ id: number }>(
          `SELECT id FROM model_version_public WHERE id >= ${versionId(10_000)}`
        )
      ).rows.map((r) => r.id)
    );
    const viewable = await filterViewableModelVersions(
      combos.map((c) => ({
        id: versionId(c.k),
        status: c.versionStatus,
        publishedAt: c.publishedAt === null ? null : new Date(c.publishedAt),
        availability: c.versionAvailability,
        model: {
          userId: userId(c.k),
          status: c.modelStatus,
          availability: c.modelAvailability,
          poi: c.poi,
        },
      })),
      null
    );
    const tsVisible = new Set(viewable.map((v) => v.id));

    const mismatched = combos
      .map((c) => versionId(c.k))
      .filter((id) => inView.has(id) !== tsVisible.has(id));
    // Both answers occur, so agreement cannot come from a constant.
    expect(tsVisible.size).toBeGreaterThan(0);
    expect(tsVisible.size).toBeLessThan(combos.length);
    expect(mismatched).toEqual([]);
  });
});
