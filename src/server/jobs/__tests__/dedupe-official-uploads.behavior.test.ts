import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** The official dedupe pair query against a Postgres stand-in, so its WHERE clause decides. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

import { findOfficialDedupePairs } from '~/server/jobs/dedupe-official-uploads';
import { constants } from '~/server/common/constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

const OFFICIAL = constants.system.officialUserId;
const CREATOR = OFFICIAL + 1;
const HASH = 'abc123';

const CANONICAL_VERSION = 42;
const UNLOCKED_HOST = { versionId: 10, fileId: 500 };
const LOCKED_HOST = { versionId: 11, fileId: 501 };

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, name text NOT NULL, status text NOT NULL);
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, name text NOT NULL, status text NOT NULL,
      flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL, "scannedAt" timestamp(3)
    );
    CREATE TABLE "ModelFileHash" ("fileId" int NOT NULL, type text NOT NULL, hash text NOT NULL);
    CREATE TABLE "RecommendedResource" (
      id serial PRIMARY KEY, "sourceId" int, "resourceId" int, settings jsonb
    );
  `);
  dbMock.dbRead.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const flat = Prisma.sql(strings, ...(values as never[]));
    return (await db.query(flat.text, flat.values as unknown[])).rows;
  }) as never);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    DELETE FROM "Model"; DELETE FROM "ModelVersion"; DELETE FROM "ModelFile"; DELETE FROM "ModelFileHash";
    INSERT INTO "Model" VALUES (7, ${OFFICIAL}, 'Boogu VAE', 'Published'), (8, ${CREATOR}, 'Mix', 'Published');
    INSERT INTO "ModelVersion" VALUES
      (${CANONICAL_VERSION}, 7, 'v1', 'Published', 0),
      (${UNLOCKED_HOST.versionId}, 8, 'v1', 'Published', 0),
      (${LOCKED_HOST.versionId}, 8, 'v2', 'Published', ${ModelVersionFlag.WeightsLocked});
    INSERT INTO "ModelFile" VALUES
      (900, ${CANONICAL_VERSION}, 'Model', now()),
      (${UNLOCKED_HOST.fileId}, ${UNLOCKED_HOST.versionId}, 'VAE', now()),
      (${LOCKED_HOST.fileId}, ${LOCKED_HOST.versionId}, 'VAE', now());
    INSERT INTO "ModelFileHash" VALUES
      (900, 'SHA256', '${HASH}'),
      (${UNLOCKED_HOST.fileId}, 'SHA256', '${HASH}'),
      (${LOCKED_HOST.fileId}, 'SHA256', '${HASH}');
  `);
});

describe('findOfficialDedupePairs', () => {
  it('🔴 pairs an unlocked host with the official copy and leaves a weights-locked host out', async () => {
    const pairs = await findOfficialDedupePairs(new Date(0), 10);
    expect(pairs.map((p) => [p.hostVersionId, p.hostFileId, p.canonicalFileId])).toEqual([
      [UNLOCKED_HOST.versionId, UNLOCKED_HOST.fileId, 900],
    ]);
  });
});
