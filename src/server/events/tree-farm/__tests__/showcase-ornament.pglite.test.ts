import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { showcasePicksSql } from '~/server/events/tree-farm/boards.service';
import { SHOWCASE_OFF, SHOWCASE_SETTING } from '~/server/events/showcase-hat';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

/** Which ornament a board row shows: the player's pick, only while it is an ornament they hold. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration');
  CREATE TABLE "User" (id int PRIMARY KEY, settings jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "Cosmetic" (id int PRIMARY KEY, type "CosmeticType" NOT NULL, data jsonb);
  CREATE TABLE "UserCosmetic" ("userId" int NOT NULL, "cosmeticId" int NOT NULL);
`;

const ORNAMENT = 10;
const OTHER_ORNAMENT = 11;
const HAT = 20;
const OTHER_EVENT_STICKER = 30;

let pg: PGlite;
let raw: ReturnType<typeof pgliteRaw>;

async function player(id: number, pick: unknown, holds: number[]) {
  const settings = pick === undefined ? {} : { [SHOWCASE_SETTING]: { [EVENT]: pick } };
  await pg.query(`INSERT INTO "User" (id, settings) VALUES ($1, $2)`, [
    id,
    JSON.stringify(settings),
  ]);
  for (const cosmeticId of holds)
    await pg.query(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES ($1, $2)`, [
      id,
      cosmeticId,
    ]);
}

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(SCHEMA);
  raw = pgliteRaw(pg);
  const cosmetic = (id: number, type: string, data: object) =>
    pg.query(`INSERT INTO "Cosmetic" (id, type, data) VALUES ($1, $2, $3)`, [
      id,
      type,
      JSON.stringify(data),
    ]);
  await cosmetic(ORNAMENT, 'Sticker', { event: EVENT, ornament: true, url: 'a' });
  await cosmetic(OTHER_ORNAMENT, 'Sticker', { event: EVENT, ornament: true, url: 'b' });
  await cosmetic(HAT, 'ContentDecoration', { event: EVENT, ornament: true, url: 'c' });
  await cosmetic(OTHER_EVENT_STICKER, 'Sticker', { event: 'other', ornament: true, url: 'd' });

  await player(1, ORNAMENT, [ORNAMENT, OTHER_ORNAMENT]); // picked and holds it
  await player(2, ORNAMENT, [OTHER_ORNAMENT]); // picked, since revoked
  await player(3, undefined, [ORNAMENT]); // never picked
  await player(4, SHOWCASE_OFF, [ORNAMENT]); // turned it off
  await player(5, HAT, [HAT]); // a pick that is not an ornament
  await player(6, OTHER_EVENT_STICKER, [OTHER_EVENT_STICKER]); // another event's sticker
  await player(7, OTHER_ORNAMENT, [OTHER_ORNAMENT]); // picked and holds it
  await player(8, null, [ORNAMENT]); // cleared
});

afterAll(async () => {
  await pg?.close();
});

describe('showcasePicksSql', () => {
  it('returns only a held ornament pick, per player', async () => {
    const rows = (await raw.queryRaw(showcasePicksSql([1, 2, 3, 4, 5, 6, 7, 8]))) as {
      userId: number;
      cosmeticId: number;
    }[];
    expect(rows.map((r) => [r.userId, r.cosmeticId]).sort((a, b) => a[0] - b[0])).toEqual([
      [1, ORNAMENT],
      [7, OTHER_ORNAMENT],
    ]);
  });

  it('reads only the players asked for', async () => {
    const rows = (await raw.queryRaw(showcasePicksSql([7]))) as { userId: number }[];
    expect(rows.map((r) => r.userId)).toEqual([7]);
  });
});
