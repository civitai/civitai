import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * Reviewing or reporting a 3D model a stranger cannot reach by id answers exactly as for an id that
 * does not exist, so the answer never tells a hidden model from a missing one. Ids are invented.
 */

const { upsertModel3DReview } = await import('~/server/services/model3d-review.service');
const { createModel3DReport } = await import('~/server/services/model3d-report.service');

const OWNER = 7;
const BANNED = 8;
const STRANGER = 99;
const MISSING = 404;

// [id, label, owner, status, deleted, nsfwLevel, tosViolation, availability]
const HIDDEN: [number, string, number, string, boolean, number, boolean, string][] = [
  [2, 'a draft', OWNER, 'Draft', false, 1, false, 'Public'],
  [3, 'a deleted model', OWNER, 'Published', true, 1, false, 'Public'],
  [4, 'a Blocked-level model', OWNER, 'Published', false, 32, false, 'Public'],
  [5, 'a ToS-removed model', OWNER, 'Published', false, 1, true, 'Public'],
  [6, 'a private model', OWNER, 'Published', false, 1, false, 'Private'],
  [7, "a banned owner's model", BANNED, 'Published', false, 1, false, 'Public'],
];

let db: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL REFERENCES "User"(id),
      status "Model3DStatus" NOT NULL, "deletedAt" TIMESTAMP(3), "nsfwLevel" INTEGER NOT NULL,
      "tosViolation" BOOLEAN NOT NULL, poi BOOLEAN NOT NULL DEFAULT false,
      availability "Availability" NOT NULL
    );
    INSERT INTO "User" (id, "bannedAt", "deletedAt") VALUES
      (${OWNER}, NULL, NULL), (${BANNED}, now(), NULL), (${STRANGER}, NULL, NULL);
  `);
  for (const [id, , owner, status, deleted, level, tos, availability] of HIDDEN)
    await db.pg.query(
      `INSERT INTO "Model3D" (id, "userId", status, "deletedAt", "nsfwLevel", "tosViolation", availability)
       VALUES ($1, $2, $3, ${deleted ? 'now()' : 'NULL'}, $4, $5, $6)`,
      [id, owner, status, level, tos, availability]
    );
});
afterAll(() => db.stop());

beforeEach(() => {
  dbMock.dbRead.model3D.findUnique.mockImplementation(((args: never) =>
    db.prisma.model3D.findUnique(args)) as never);
  dbMock.dbRead.model3D.findFirst.mockImplementation(((args: never) =>
    db.prisma.model3D.findFirst(args)) as never);
  dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null);
});

const stranger = { id: STRANGER, isModerator: false } as never;
const review = (model3dId: number) =>
  upsertModel3DReview({
    input: { model3dId, recommended: true, details: null } as never,
    user: stranger,
  });
const report = (id: number) =>
  createModel3DReport({
    input: { id, reason: 'TOSViolation', details: {} } as never,
    user: stranger,
  });

const refusal = async (call: Promise<unknown>, id: number) => {
  const error = await call.then(
    () => undefined,
    (e: { code?: string; message?: string }) => e
  );
  return (
    error && { code: error.code, message: error.message?.replace(new RegExp(`\\b${id}$`), '<id>') }
  );
};

describe.each([
  ['review upsert', review],
  ['report create', report],
] as const)('%s on a 3D model a stranger cannot reach', (_, call) => {
  it.each(HIDDEN.map(([id, label]) => [label, id] as const))(
    'answers %s as a missing id',
    async (__, id) => {
      const missing = await refusal(call(MISSING), MISSING);
      expect(missing?.code).toBe('NOT_FOUND');
      expect(await refusal(call(id), id)).toEqual(missing);
    }
  );
});
