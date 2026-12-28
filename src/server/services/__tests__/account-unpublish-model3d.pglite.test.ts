import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  publishModel3DRow,
  stampModel3DUnpublished,
  unpublishModel3DsOfBannedUser,
} from '~/server/services/model3d.service';

/**
 * The 3D model takedown SQL against real Postgres rows (civitai/civitai#12130). Ids are invented.
 */

const OWNER = 7;
const OTHER = 8;
const MOD = 1;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL,
      status "Model3DStatus" NOT NULL DEFAULT 'Draft', meta JSONB NOT NULL DEFAULT '{}',
      "publishedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
  `);
});
afterAll(() => h.stop());

beforeEach(async () => {
  installFakeCacheRedis();
  await h.pg.exec(`
    TRUNCATE "Model3D";
    INSERT INTO "Model3D" (id, "userId", status, meta, "deletedAt") VALUES
      (1, ${OWNER}, 'Published', '{"keep": "me"}', NULL),
      (2, ${OWNER}, 'Published', '[1]', NULL),
      (3, ${OWNER}, 'Draft', '{}', NULL),
      (4, ${OWNER}, 'Published', '{}', now()),
      (5, ${OTHER}, 'Published', '{}', NULL);
  `);
});

const rows = async () =>
  (
    await h.pg.query<{ id: number; status: string; meta: Record<string, unknown> }>(
      `SELECT id, status::text, meta FROM "Model3D" ORDER BY id`
    )
  ).rows;
const rowById = async (id: number) => (await rows()).find((r) => r.id === id)!;

describe('ban', () => {
  it('🔴 unpublishes only the account’s live Published rows, merging the stamp into meta', async () => {
    dbMock.dbWrite.$executeRaw.mockImplementation(((...args: unknown[]) =>
      (h.prisma.$executeRaw as (...a: unknown[]) => unknown)(...args)) as never);

    expect(await unpublishModel3DsOfBannedUser({ userId: OWNER, actorId: MOD })).toBe(2);

    const after = await rows();
    expect(after.map((r) => [r.id, r.status])).toEqual([
      [1, 'Unpublished'],
      [2, 'Unpublished'],
      [3, 'Draft'],
      [4, 'Published'],
      [5, 'Published'],
    ]);
    expect(after[0].meta).toMatchObject({
      keep: 'me',
      unpublishedBy: MOD,
      unpublishedReason: 'other',
      customMessage: 'User banned',
    });
    expect(after[1].meta).toMatchObject({ unpublishedBy: MOD });
  });
});

describe('publish', () => {
  beforeEach(() => h.pg.exec(`UPDATE "Model3D" SET status = 'Unpublished' WHERE id = 1`));

  it('🔴 the owner’s publish writes nothing over a moderator stamp', async () => {
    await stampModel3DUnpublished(h.prisma, 1, { unpublishedBy: MOD, unpublishedReason: 'other' });

    expect(await publishModel3DRow(h.prisma, { id: 1, ownerOnly: true })).toBe(0);
    expect(await rowById(1)).toMatchObject({
      status: 'Unpublished',
      meta: { keep: 'me', unpublishedBy: MOD },
    });
  });

  it('🔴 a moderator’s publish goes through and drops only the stamp keys', async () => {
    await stampModel3DUnpublished(h.prisma, 1, {
      unpublishedBy: MOD,
      unpublishedReason: 'other',
      unpublishedAt: 'x',
      customMessage: 'y',
    });

    expect(await publishModel3DRow(h.prisma, { id: 1, ownerOnly: false })).toBe(1);
    expect(await rowById(1)).toMatchObject({ status: 'Published', meta: { keep: 'me' } });
    expect(Object.keys((await rowById(1)).meta)).toEqual(['keep']);
  });

  it('the owner may republish a row with no stamp, or their own', async () => {
    expect(await publishModel3DRow(h.prisma, { id: 1, ownerOnly: true })).toBe(1);

    await h.pg.exec(
      `UPDATE "Model3D" SET status = 'Unpublished', meta = '{"unpublishedBy": ${OWNER}}' WHERE id = 1`
    );
    expect(await publishModel3DRow(h.prisma, { id: 1, ownerOnly: true })).toBe(1);
  });

  it('a deleted row is not published, and non-object meta is left as it is', async () => {
    expect(await publishModel3DRow(h.prisma, { id: 4, ownerOnly: false })).toBe(0);
    expect(await publishModel3DRow(h.prisma, { id: 2, ownerOnly: true })).toBe(1);
    expect((await rowById(2)).meta).toEqual([1]);
  });
});
