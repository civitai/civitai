import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { hiddenTagsExclusionSql } from '~/server/services/blocks/block-gated-images.logic';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const VIEWER = 7;
const OTHER = 8;
const HIDDEN_TAG = 100;
const OTHER_TAG = 200;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean NOT NULL);
    INSERT INTO "Image" VALUES (1, ${VIEWER}), (2, ${OTHER}), (3, ${OTHER}), (4, ${OTHER}), (5, ${VIEWER});
    INSERT INTO "TagsOnImageDetails" VALUES
      (1, ${HIDDEN_TAG}, false),
      (2, ${HIDDEN_TAG}, false),
      (3, ${HIDDEN_TAG}, true),
      (4, ${OTHER_TAG}, false);
  `);
});
afterAll(() => h?.stop());

async function visible(excludedTagIds: number[]) {
  const rows = await h.prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT i.id FROM "Image" i WHERE TRUE ${hiddenTagsExclusionSql(
      excludedTagIds,
      VIEWER
    )} ORDER BY i.id`
  );
  return rows.map((r) => r.id);
}

describe('hiddenTagsExclusionSql', () => {
  it("keeps the viewer's own image that carries a tag they hide", async () => {
    expect(await visible([HIDDEN_TAG])).toContain(1);
  });

  it("omits another author's image that carries a hidden tag", async () => {
    expect(await visible([HIDDEN_TAG])).not.toContain(2);
  });

  it('ignores a disabled tag row and tags the viewer does not hide', async () => {
    expect(await visible([HIDDEN_TAG])).toEqual([1, 3, 4, 5]);
  });

  it('filters nothing when the viewer hides no tags', async () => {
    expect(await visible([])).toEqual([1, 2, 3, 4, 5]);
  });
});
