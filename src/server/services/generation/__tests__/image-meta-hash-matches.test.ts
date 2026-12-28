import { PGlite } from '@electric-sql/pglite';
import type { vi } from 'vitest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { readImageMetaHashMatches } from '~/server/services/generation/generation.service';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

/**
 * The hash lookup behind resolveImageMeta, its real SQL on PGlite: a hash in an image's meta names
 * a weights-locked version's file, and the remix form must not resolve it to that version.
 */

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, status text, "isOfficial" boolean);
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int, status text, "publishedAt" timestamp(3),
      "createdAt" timestamp(3), meta jsonb, flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (id int PRIMARY KEY, "modelVersionId" int, type text);
    CREATE TABLE "ModelFileHash" ("fileId" int, type text, hash text);

    INSERT INTO "Model" VALUES (1, 'Published', false);
    INSERT INTO "ModelVersion" VALUES
      (10, 1, 'Published', now(), now(), NULL, 0),
      (11, 1, 'Published', now(), now(), NULL, ${ModelVersionFlag.WeightsLocked | 2});
    INSERT INTO "ModelFile" VALUES (100, 10, 'Model'), (110, 11, 'Model');
    INSERT INTO "ModelFileHash" VALUES (100, 'SHA256', 'OPENHASH'), (110, 'SHA256', 'LOCKEDHASH');
  `);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    pgliteRaw(db).queryRaw
  );
});

afterAll(async () => {
  await db.close();
});

describe('readImageMetaHashMatches', () => {
  it("resolves an unlocked version's hash and not a weights-locked one's", async () => {
    const rows = await readImageMetaHashMatches(['OPENHASH', 'LOCKEDHASH']);

    expect(rows.map((row) => [row.hash, row.modelVersionId])).toEqual([['openhash', 10]]);
  });
});
