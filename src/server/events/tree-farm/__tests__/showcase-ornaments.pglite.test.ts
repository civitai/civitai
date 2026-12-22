import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * The showcase picker lists retired ornaments; the hang tray does not. Both read what a player
 * holds against PGlite. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { getMyShowcaseOrnaments, getMyTreeFarm } = await import(
  '~/server/events/tree-farm/tree-farm.service'
);
const { TREE_FARM_2026_EVENT: EVENT } = await import('~/shared/constants/treefarm2026.constants');

const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration');
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL DEFAULT 'x', data jsonb, type "CosmeticType" NOT NULL
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    "obtainedAt" timestamp(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, "placerId" int NOT NULL, free boolean NOT NULL DEFAULT false,
    data jsonb NOT NULL DEFAULT '{}', status text NOT NULL, "removedBy" text,
    "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
`;

const PLAYER = 1;
const OTHER = 2;
const LIVE = 501;
const RETIRED = 502;
const PLAIN_STICKER = 503;
const OTHERS_ORNAMENT = 504;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  for (const db of [dbMock.dbRead, dbMock.dbWrite])
    db.$queryRaw.mockImplementation(((...a: never[]) =>
      (h.prisma.$queryRaw as (...b: never[]) => unknown)(...a)) as never);

  await h.pg.exec(`TRUNCATE "Cosmetic", "UserCosmetic", "Placement" RESTART IDENTITY`);
  const cosmetics: [number, object][] = [
    [LIVE, { event: EVENT, ornament: true, url: 'live.png' }],
    // What the post-event job leaves: `ornament` dropped, `ornamentRetired` recorded.
    [RETIRED, { event: EVENT, ornamentRetired: true, uses: 100, url: 'retired.png' }],
    [PLAIN_STICKER, { url: 'plain.png' }],
    [OTHERS_ORNAMENT, { event: EVENT, ornament: true, url: 'other.png' }],
  ];
  for (const [id, data] of cosmetics)
    await h.pg.query(
      `INSERT INTO "Cosmetic" (id, name, data, type) VALUES ($1, $2, $3, 'Sticker')`,
      [id, `c${id}`, JSON.stringify(data)]
    );
  const held: [number, number, string, string][] = [
    [PLAYER, LIVE, 'claimed', '2026-12-10'],
    [PLAYER, RETIRED, 'claimed', '2026-12-12'],
    // A second copy of the same ornament is still one tile.
    [PLAYER, RETIRED, 'bought', '2026-12-11'],
    [PLAYER, PLAIN_STICKER, 'claimed', '2026-12-13'],
    [OTHER, OTHERS_ORNAMENT, 'claimed', '2026-12-13'],
  ];
  for (const [userId, cosmeticId, claimKey, at] of held)
    await h.pg.query(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt") VALUES ($1, $2, $3, $4)`,
      [userId, cosmeticId, claimKey, at]
    );
});

it('lists retired ornaments in the showcase picker, newest obtained first, one tile each', async () => {
  expect(await getMyShowcaseOrnaments(PLAYER)).toEqual([
    { cosmeticId: RETIRED, name: `c${RETIRED}`, url: 'retired.png' },
    { cosmeticId: LIVE, name: `c${LIVE}`, url: 'live.png' },
  ]);
});

// Decision: a retired ornament is an ordinary 100-use sticker, so it must never come back to the
// hang tray. If this fails, the picker's reader and the tray's reader have been merged again.
it('keeps retired ornaments out of the hang tray', async () => {
  const { ornaments } = await getMyTreeFarm(PLAYER);
  expect(ornaments.map((o) => o.cosmeticId)).toEqual([LIVE]);
});
