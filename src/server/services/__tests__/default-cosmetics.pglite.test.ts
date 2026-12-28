import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';

const holder: { kysely?: Kysely<DB> } = {};
vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));

const { getOfferedDefaultSidebarBackgrounds, grantDefaultCosmetics, setCosmeticDefault } =
  await import('~/server/services/default-cosmetics.service');

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const USER = 7;
const DEFAULT = 1;
const SHOP_ONLY = 2; // no Default flag
const EXPIRED_DEFAULT = 3;
const UPCOMING_DEFAULT = 4;
const DEFAULT_BADGE = 5; // Default flag on a type that is not wired
const WINDOWED_DEFAULT = 6; // open window with both ends set
const CREATOR_DEFAULT = 7; // flagged, but a creator made it: sold in their shop

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "CosmeticType" AS ENUM ('SidebarBackground', 'Badge');
    CREATE TYPE "CosmeticSource" AS ENUM ('Purchase');
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, name text NOT NULL, description text, type "CosmeticType" NOT NULL,
      source "CosmeticSource" NOT NULL DEFAULT 'Purchase', data jsonb, flags int NOT NULL DEFAULT 0,
      "availableStart" timestamp(3), "availableEnd" timestamp(3), "createdById" int,
      "updatedAt" timestamp(3)
    );
    CREATE TABLE "UserCosmetic" (
      "userId" int NOT NULL, "cosmeticId" int NOT NULL, "obtainedAt" timestamp(3) NOT NULL DEFAULT now(),
      "equippedAt" timestamp(3), data jsonb, "claimKey" text NOT NULL DEFAULT 'claimed',
      "equippedToId" int, "equippedToType" text, "forId" int, "forType" text, remaining int,
      PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
    INSERT INTO "Cosmetic" (id, name, type, flags, data, "availableStart", "availableEnd") VALUES
      (${DEFAULT}, 'Default', 'SidebarBackground', 8 | 1, '{"url":"a.png"}', null, null),
      (${SHOP_ONLY}, 'Shop only', 'SidebarBackground', 1, '{"url":"b.png"}', null, null),
      (${EXPIRED_DEFAULT}, 'Expired', 'SidebarBackground', 8, '{"url":"c.png"}', null, now() - interval '1 day'),
      (${UPCOMING_DEFAULT}, 'Upcoming', 'SidebarBackground', 8, '{"url":"d.png"}', now() + interval '1 day', null),
      (${DEFAULT_BADGE}, 'Badge', 'Badge', 8, '{"url":"e.png"}', null, null),
      (${WINDOWED_DEFAULT}, 'Windowed', 'SidebarBackground', 8, '{"url":"f.png"}',
        now() - interval '1 day', now() + interval '1 day');
    INSERT INTO "Cosmetic" (id, name, type, flags, data, "createdById") VALUES
      (${CREATOR_DEFAULT}, 'Creator', 'SidebarBackground', 8, '{"url":"g.png"}', 42);
  `);
  holder.kysely = pgliteKysely(() => h.pg);
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.pg.exec(`DELETE FROM "UserCosmetic"`);
});

const grantedIds = async () =>
  (
    await h.pg.query<{ cosmeticId: number }>(
      `SELECT "cosmeticId" FROM "UserCosmetic" WHERE "userId" = ${USER} ORDER BY 1`
    )
  ).rows.map((r) => r.cosmeticId);

describe('grantDefaultCosmetics', () => {
  it('grants an offered default once, however often it is equipped', async () => {
    await grantDefaultCosmetics({ db: h.prisma, userId: USER, cosmeticIds: [DEFAULT] });
    const again = await grantDefaultCosmetics({
      db: h.prisma,
      userId: USER,
      cosmeticIds: [DEFAULT],
    });

    expect(again).toEqual([DEFAULT]);
    expect(await grantedIds()).toEqual([DEFAULT]);
  });

  it('grants nothing that is not an offered default sidebar background', async () => {
    const granted = await grantDefaultCosmetics({
      db: h.prisma,
      userId: USER,
      cosmeticIds: [
        SHOP_ONLY,
        EXPIRED_DEFAULT,
        UPCOMING_DEFAULT,
        DEFAULT_BADGE,
        CREATOR_DEFAULT,
        999,
      ],
    });

    expect(granted).toEqual([]);
    expect(await grantedIds()).toEqual([]);
  });
});

describe('getOfferedDefaultSidebarBackgrounds', () => {
  it('offers only flagged sidebar backgrounds whose availability window is open', async () => {
    redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
    const offered = await getOfferedDefaultSidebarBackgrounds();

    expect(offered.map((c) => c.id)).toEqual([DEFAULT, WINDOWED_DEFAULT]);
  });
});

describe('setCosmeticDefault', () => {
  beforeEach(() => {
    redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
  });

  it('adds and removes a sidebar background from the offered defaults, keeping its other flags', async () => {
    await setCosmeticDefault({ id: SHOP_ONLY, isDefault: true });
    expect((await getOfferedDefaultSidebarBackgrounds()).map((c) => c.id)).toContain(SHOP_ONLY);

    await setCosmeticDefault({ id: DEFAULT, isDefault: false });
    expect((await getOfferedDefaultSidebarBackgrounds()).map((c) => c.id)).not.toContain(DEFAULT);
    const { rows } = await h.pg.query<{ id: number; flags: number }>(
      `SELECT id, flags FROM "Cosmetic" WHERE id IN (${DEFAULT}, ${SHOP_ONLY}) ORDER BY id`
    );
    expect(rows).toEqual([
      { id: DEFAULT, flags: 1 },
      { id: SHOP_ONLY, flags: 9 },
    ]);

    await setCosmeticDefault({ id: DEFAULT, isDefault: true });
    await setCosmeticDefault({ id: SHOP_ONLY, isDefault: false });
  });

  it('clears the cached picker list, so the next read sees the change', async () => {
    redisMock.redis.packed.get.mockResolvedValue({ data: [], cachedAt: Date.now() });
    redisMock.redis.packed.set.mockClear();

    await setCosmeticDefault({ id: SHOP_ONLY, isDefault: true });

    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      REDIS_KEYS.CACHES.DEFAULT_COSMETICS,
      expect.objectContaining({ cachedAt: 0 }),
      expect.anything(),
      expect.anything()
    );
    redisMock.redis.packed.get.mockResolvedValue(null);
    await setCosmeticDefault({ id: SHOP_ONLY, isDefault: false });
  });

  it('refuses another cosmetic type, and a creator-made sidebar background', async () => {
    await h.pg.exec(`UPDATE "Cosmetic" SET flags = 0 WHERE id = ${DEFAULT_BADGE}`);
    await expect(setCosmeticDefault({ id: DEFAULT_BADGE, isDefault: true })).rejects.toThrow();
    await expect(setCosmeticDefault({ id: CREATOR_DEFAULT, isDefault: false })).rejects.toThrow();
    const { rows } = await h.pg.query<{ id: number; flags: number }>(
      `SELECT id, flags FROM "Cosmetic" WHERE id IN (${DEFAULT_BADGE}, ${CREATOR_DEFAULT}) ORDER BY id`
    );
    expect(rows).toEqual([
      { id: DEFAULT_BADGE, flags: 0 },
      { id: CREATOR_DEFAULT, flags: 8 },
    ]);
    await h.pg.exec(`UPDATE "Cosmetic" SET flags = 8 WHERE id = ${DEFAULT_BADGE}`);
  });
});
