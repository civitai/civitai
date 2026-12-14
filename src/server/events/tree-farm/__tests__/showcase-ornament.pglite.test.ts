import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  boardShowcases,
  mostHungOrnamentsSql,
  showcasePicksSql,
  shownOrnaments,
} from '~/server/events/tree-farm/boards.service';
import { CosmeticFlag } from '~/shared/constants/cosmetic-flags.constants';
import { SHOWCASE_OFF, SHOWCASE_SETTING } from '~/server/events/showcase-hat';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

/** Which ornament a board row shows: the player's pick, only while it is an ornament they hold. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration');
  CREATE TABLE "User" (id int PRIMARY KEY, settings jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "Cosmetic" (id int PRIMARY KEY, type "CosmeticType" NOT NULL, data jsonb, name text);
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, "placerId" int NOT NULL, status text NOT NULL, surface text NOT NULL,
    "targetType" text NOT NULL, data jsonb NOT NULL, "createdAt" timestamp NOT NULL
  );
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
  await player(9, '10abc', [ORNAMENT]); // not a number
  await player(10, '99999999999', [ORNAMENT]); // past int range: would break the cast for everyone
});

afterAll(async () => {
  await pg?.close();
});

describe('showcasePicksSql', () => {
  it('returns only a held ornament pick, or off, per player', async () => {
    const rows = (await raw.queryRaw(showcasePicksSql([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))) as {
      userId: number;
      cosmeticId: number | null;
      off: boolean;
    }[];
    expect(
      rows.map((r) => [r.userId, r.cosmeticId, r.off]).sort((a, b) => Number(a[0]) - Number(b[0]))
    ).toEqual([
      [1, ORNAMENT, false],
      [4, null, true],
      [7, OTHER_ORNAMENT, false],
    ]);
  });

  it('reads only the players asked for', async () => {
    const rows = (await raw.queryRaw(showcasePicksSql([7]))) as { userId: number }[];
    expect(rows.map((r) => r.userId)).toEqual([7]);
  });
});

describe('mostHungOrnamentsSql', () => {
  async function hang(
    placerId: number,
    cosmeticId: number,
    at: string,
    { status = 'approved', event = EVENT }: { status?: string; event?: string } = {}
  ) {
    await pg.query(
      `INSERT INTO "Placement" ("placerId", status, surface, "targetType", data, "createdAt")
       VALUES ($1, $2, 'sticker', 'image', $3, $4)`,
      [placerId, status, JSON.stringify({ event, cosmeticId }), at]
    );
  }

  beforeAll(async () => {
    // 101: hung ORNAMENT twice and OTHER_ORNAMENT once, so ORNAMENT leads.
    await hang(101, ORNAMENT, '2026-12-09T10:00:00Z');
    await hang(101, ORNAMENT, '2026-12-09T11:00:00Z');
    await hang(101, OTHER_ORNAMENT, '2026-12-09T12:00:00Z');
    // 102: one each, so the most recently hung leads.
    await hang(102, ORNAMENT, '2026-12-09T10:00:00Z');
    await hang(102, OTHER_ORNAMENT, '2026-12-09T12:00:00Z');
    // 103: only a removed placement, another event's, and a non-ornament; none count.
    await hang(103, ORNAMENT, '2026-12-09T10:00:00Z', { status: 'removed' });
    await hang(103, ORNAMENT, '2026-12-09T10:00:00Z', { event: 'other' });
    await hang(103, HAT, '2026-12-09T10:00:00Z');
  });

  const firstPerPlayer = async (ids: number[]) => {
    const rows = (await raw.queryRaw(mostHungOrnamentsSql(ids))) as {
      userId: number;
      cosmeticId: number;
    }[];
    const first = new Map<number, number>();
    for (const row of rows) if (!first.has(row.userId)) first.set(row.userId, row.cosmeticId);
    return Object.fromEntries(first);
  };

  it('leads with the most hung ornament, then the most recently hung on a tie', async () => {
    expect(await firstPerPlayer([101, 102, 103])).toEqual({
      101: ORNAMENT,
      102: OTHER_ORNAMENT,
    });
  });

  it('reads only the players asked for', async () => {
    expect(await firstPerPlayer([102])).toEqual({ 102: OTHER_ORNAMENT });
  });
});

describe('boardShowcases', () => {
  it('shows the first owned ornament of a player who switched the showcase off', async () => {
    // Player 4 switched the showcase off; the shelf is synthetic.
    const rows = (await raw.queryRaw(showcasePicksSql([4]))) as Parameters<
      typeof boardShowcases
    >[1];
    const shelf = Array.from({ length: 12 }, (_, i) => ({
      cosmeticId: 100 + i,
      name: `ornament ${i}`,
      url: `u${i}`,
    }));
    const shown = boardShowcases([4], rows, {}, new Set(), new Map([[4, shelf]]));
    expect(rows).toEqual([expect.objectContaining({ userId: 4, off: true })]);
    expect(shown.get(4)).toEqual(shelf[0]);
  });
});

describe('shownOrnaments', () => {
  const art = (name: string, flags = 0) => ({ name, data: { url: `${name}-url` }, flags });
  const pick = (userId: number, cosmeticId: number) => ({ userId, cosmeticId });

  it('shows a pick with art, and leaves out one withheld, rated off the trees, or without art', () => {
    const shown = shownOrnaments(
      [pick(1, 10), pick(2, 11), pick(3, 12), pick(4, 13), pick(5, 14), pick(6, 15)],
      {
        10: art('ok'),
        11: art('withheld'),
        12: art('sfw-only', CosmeticFlag.SfwPlacementsOnly),
        13: art('nsfw-only', CosmeticFlag.NsfwPlacementsOnly),
        14: { name: 'no-art', data: {}, flags: 0 },
      },
      new Set([11])
    );
    expect([...shown]).toEqual([[1, { cosmeticId: 10, name: 'ok', url: 'ok-url' }]]);
  });
});
