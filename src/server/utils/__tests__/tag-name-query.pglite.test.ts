import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { tagNameQuerySql } from '~/server/utils/tag-name-query';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Tag" ("id" int PRIMARY KEY, "name" text NOT NULL, "type" text NOT NULL);
    INSERT INTO "Tag" VALUES
      (112481, 'graphic male nudity', 'Moderation'),
      (119744, 'explicit male nudity', 'UserGenerated'),
      (5231, 'male', 'Label'),
      -- Named like the moderation tag 'sexual activity' ("sexual acts"), but not one.
      (900, 'sexual activity', 'UserGenerated');
  `);
});
afterAll(() => h?.stop());

async function search(query: string, opts?: { includeModerationAliases?: boolean }) {
  const rows = await h.prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT t."id" FROM "Tag" t WHERE ${tagNameQuerySql(query, opts)} ORDER BY t."id"`
  );
  return rows.map((row) => row.id);
}

describe('tagNameQuerySql', () => {
  it('finds a moderation tag by the label the site shows for it, when asked to', async () => {
    expect(await search('explicit male nudity', { includeModerationAliases: true })).toEqual([
      112481, 119744,
    ]);
    // The picker searches as the user types, so a start of the label finds it too.
    expect(await search('explicit m', { includeModerationAliases: true })).toEqual([
      112481, 119744,
    ]);
  });

  it('still matches a tag by its own name', async () => {
    expect(await search('graphic male', { includeModerationAliases: true })).toEqual([112481]);
    expect(await search('male', { includeModerationAliases: true })).toEqual([5231]);
  });

  it('finds by label only a tag that is a moderation tag', async () => {
    expect(await search('sexual acts', { includeModerationAliases: true })).toEqual([]);
  });

  it('adds no moderation alias for a caller that does not ask', async () => {
    expect(await search('explicit male nudity')).toEqual([119744]);
  });
});
