import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  model3dListedToOthersText,
  model3dListedToOthersWhere,
} from '~/server/services/semantic-model3d-eligibility';

// The 3D feed reads the Prisma form and the semantic search the SQL form of one rule; each row
// fails exactly one clause, so a form that drops or widens a clause disagrees on that row.
const SCHEMA = `
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TABLE "User" (id int PRIMARY KEY, "bannedAt" timestamp(3), "deletedAt" timestamp(3));
  INSERT INTO "User" VALUES (1, NULL, NULL), (2, now(), NULL), (3, NULL, now());
  CREATE TABLE "Model3D" (
    id int PRIMARY KEY, "userId" int NOT NULL REFERENCES "User"(id),
    "tosViolation" boolean NOT NULL DEFAULT false, unlisted boolean NOT NULL DEFAULT false,
    availability "Availability" NOT NULL DEFAULT 'Public'
  );
  INSERT INTO "Model3D" (id, "userId", unlisted, "tosViolation", availability) VALUES
    (1, 1, false, false, 'Public'),
    (2, 1, true, false, 'Public'),
    (3, 1, false, true, 'Public'),
    (4, 1, false, false, 'Private'),
    (5, 1, false, false, 'Unsearchable'),
    (6, 1, false, false, 'EarlyAccess'),
    (7, 2, false, false, 'Public'),
    (8, 3, false, false, 'Public');
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

describe('3D model listing rule', () => {
  it('the feed and the semantic search keep the same 3D models', async () => {
    const viaWhere = (
      await h.prisma.model3D.findMany({ where: model3dListedToOthersWhere, select: { id: true } })
    ).map((r) => r.id);
    const viaText = (
      await h.prisma.$queryRawUnsafe<{ id: number }[]>(
        `SELECT m.id FROM "Model3D" m JOIN "User" u ON u.id = m."userId" WHERE ${model3dListedToOthersText()}`
      )
    ).map((r) => Number(r.id));
    expect(viaWhere.sort((a, b) => a - b)).toEqual([1, 5, 6]);
    expect(viaText.sort((a, b) => a - b)).toEqual([1, 5, 6]);
  });
});
