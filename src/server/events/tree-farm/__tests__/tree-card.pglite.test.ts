import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { readTreeCards } from '~/server/events/tree-farm/tree-card';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

/**
 * The dressed feed card's numbers, on a real Postgres: ornaments counted, people counted once, the
 * first placers in hanging order. Ids and times invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const SHIPPED = 500;
const BARE = 501;
const ON_LINE = 502;
const OTHER_EVENT = 503;
const NOT_A_TREE = 504;

async function hang(imageId: number, placerId: number, minute: number, status = 'approved') {
  await h.prisma.$executeRaw`
    INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, "createdAt")
    VALUES ('sticker', 'image', ${imageId}, ${placerId}, ${status},
      '2026-12-09T00:00:00Z'::timestamp + ${minute}::int * interval '1 minute')
  `;
}

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "EventTree" (
      id SERIAL PRIMARY KEY, event TEXT NOT NULL, status TEXT NOT NULL, "imageId" INT
    );
    CREATE TABLE "Placement" (
      id SERIAL PRIMARY KEY,
      surface TEXT NOT NULL,
      "targetType" TEXT NOT NULL,
      "targetId" INT NOT NULL,
      "placerId" INT NOT NULL,
      status TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{"cosmeticId": 85}',
      "createdAt" TIMESTAMP(3) NOT NULL
    );
  `);
  await h.prisma.$executeRaw`
    INSERT INTO "EventTree" (event, status, "imageId") VALUES
      (${EVENT}, 'shipped', ${SHIPPED}), (${EVENT}, 'shipped', ${BARE}),
      (${EVENT}, 'line', ${ON_LINE}), ('other', 'shipped', ${OTHER_EVENT})
  `;
  // 7 hangs by 6 people: 2 hangs twice, 9 hangs before 2, 99's is taken down.
  for (const [placer, minute] of [
    [1, 0],
    [9, 1],
    [2, 2],
    [2, 3],
    [3, 4],
    [4, 5],
    [5, 6],
  ])
    await hang(SHIPPED, placer, minute);
  await hang(SHIPPED, 99, 7, 'removed');
  await hang(ON_LINE, 1, 0);
  await hang(OTHER_EVENT, 1, 0);
  await hang(NOT_A_TREE, 1, 0);
});

/** No sticker here is kept off its image; the rule itself is keptOffPlacementIds'. */
const noneKeptOff = async () => new Set<number>();

afterAll(async () => {
  await h?.stop();
});

describe('readTreeCards', () => {
  it('counts approved ornaments and distinct people, faces in hanging order', async () => {
    const cards = await readTreeCards(h.prisma, [SHIPPED], noneKeptOff);
    expect(cards[SHIPPED]).toEqual({
      imageId: SHIPPED,
      ornaments: 7,
      people: 6,
      placerIds: [1, 9, 2, 3, 4, 5],
    });
  });

  it('a shipped tree with no ornaments still has a card', async () => {
    const cards = await readTreeCards(h.prisma, [BARE], noneKeptOff);
    expect(cards[BARE]).toEqual({ imageId: BARE, ornaments: 0, people: 0, placerIds: [] });
  });

  it('a tree on the line, another event, or a plain image gets none', async () => {
    const cards = await readTreeCards(
      h.prisma,
      [ON_LINE, OTHER_EVENT, NOT_A_TREE, SHIPPED],
      noneKeptOff
    );
    expect(Object.keys(cards).map(Number)).toEqual([SHIPPED]);
  });

  it('leaves out an ornament a moderator kept off the image, and its placer if that was theirs alone', async () => {
    // Placement 2 is 9's only hang; 1 hung first and stays.
    const keptOff = async (rows: { id: number }[]) => {
      expect(rows.map((row) => row.id)).toContain(2);
      return new Set([2]);
    };
    const cards = await readTreeCards(h.prisma, [SHIPPED], keptOff);
    expect(cards[SHIPPED]).toEqual({
      imageId: SHIPPED,
      ornaments: 6,
      people: 5,
      placerIds: [1, 2, 3, 4, 5],
    });
  });
});
