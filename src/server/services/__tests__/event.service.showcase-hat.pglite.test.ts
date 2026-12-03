import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * The showcase pick is client-supplied, so who may pick what is decided by the real ownership SQL,
 * run here against PGlite. Each refused cosmetic sits beside a held control, so a predicate that
 * refuses everything fails too.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { engine, store, sync, showcase, creator } = vi.hoisted(() => {
  const store: { settings: Record<string, unknown> } = { settings: {} };
  return {
    engine: {
      getReadableScoredEvent: vi.fn(),
      assertPlayable: vi.fn(),
      assertReadable: vi.fn(),
    },
    store,
    sync: {
      syncRosterMembersWith: vi.fn(),
      rosterEvents: vi.fn(),
      defaultRosterSyncDeps: vi.fn(() => ({})),
      syncEventRosterMember: vi.fn(),
      ROSTER_SETTING: 'eventRosterOptIn',
      rosterTeam: vi.fn(),
    },
    showcase: {
      refreshShowcaseHats: vi.fn(),
      resolveShowcaseHatIds: vi.fn(async () => new Map()),
      getShowcaseHatForUser: vi.fn(),
      SHOWCASE_EVENT: { name: 'birthday2026' },
      SHOWCASE_SETTING: 'eventShowcaseHat',
      SHOWCASE_OFF: 'off',
    },
    creator: { bustUserCreator: vi.fn() },
  };
});
vi.mock('~/server/events', () => ({ eventEngine: engine }));
vi.mock('~/server/events/points/roster-sync', () => sync);
vi.mock('~/server/events/showcase-hat', () => showcase);
vi.mock('~/server/services/user-creator.service', () => creator);
vi.mock('~/server/redis/caches', () => ({
  cosmeticCache: { fetch: vi.fn() },
  eventDecorationEntityCaches: {},
  publicContentCaches: {},
  refreshOwnedStickerCache: vi.fn(),
  userBasicCache: { fetch: vi.fn() },
  profilePictureCache: { fetch: vi.fn() },
}));
vi.mock('~/server/services/user.service', () => ({
  getUserSettings: vi.fn(async () => store.settings),
  // The merge a real settings write does, kept in the test's store.
  patchUserSettings: vi.fn(
    async (_id: number, p: { mergeInto: Record<string, Record<string, unknown>> }) => {
      for (const [k, v] of Object.entries(p.mergeInto))
        store.settings[k] = { ...(store.settings[k] as object), ...v };
    }
  ),
  cosmeticStatus: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticDetail: vi.fn() }));
vi.mock('~/server/services/image.service', () => ({ getEntityCoverImage: vi.fn() }));

const { getMyShowcaseHat, setShowcaseHat } = await import('~/server/services/event.service');

const ORNAMENT_EVENT = 'treefarm2026';
const USER = 5;
const user = { id: USER };

// id -> [type, event, ornament]
const COSMETICS: Record<number, [string, string, boolean | null]> = {
  10: ['Sticker', ORNAMENT_EVENT, true], // held ornament
  11: ['Sticker', ORNAMENT_EVENT, false], // held, not an ornament
  12: ['Sticker', ORNAMENT_EVENT, null], // held, no ornament flag
  13: ['Sticker', 'other2026', true], // held ornament of another event
  14: ['ContentDecoration', ORNAMENT_EVENT, true], // held, wrong type
  15: ['Sticker', ORNAMENT_EVENT, true], // an ornament nobody holds
  20: ['ContentDecoration', 'birthday2026', false], // held hat
};
const HELD = [10, 11, 12, 13, 14, 20];

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration', 'Badge');
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, type "CosmeticType" NOT NULL, data jsonb);
    CREATE TABLE "UserCosmetic" ("userId" int NOT NULL, "cosmeticId" int NOT NULL);
  `);
  for (const [id, [type, event, ornament]] of Object.entries(COSMETICS)) {
    const data = JSON.stringify({ event, ...(ornament === null ? {} : { ornament }) });
    await db.query(`INSERT INTO "Cosmetic" VALUES ($1, $2, $3)`, [Number(id), type, data]);
  }
  for (const id of HELD) await db.query(`INSERT INTO "UserCosmetic" VALUES ($1, $2)`, [USER, id]);
  const INT4_OID = 23;
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ) => {
    const sql = Array.isArray(strings)
      ? Prisma.sql(strings as TemplateStringsArray, ...values)
      : (strings as Prisma.Sql);
    const paramTypes = sql.values.map((v) => (Number.isInteger(v) ? INT4_OID : 0));
    return (await db.query(sql.text, sql.values, { paramTypes })).rows;
  }) as never);
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  store.settings = {};
  engine.getReadableScoredEvent.mockResolvedValue({ name: 'birthday2026' });
});

describe('setShowcaseHat for the ornament event', () => {
  it('saves a held ornament and reads it back', async () => {
    const res = await setShowcaseHat({ event: ORNAMENT_EVENT, cosmeticId: 10, user });
    expect(res).toEqual({ pick: 10, showing: 10, off: false });
    expect(store.settings).toEqual({ eventShowcaseHat: { [ORNAMENT_EVENT]: 10 } });
  });

  it.each([
    [11, 'a held sticker with ornament: false'],
    [12, 'a held sticker with no ornament flag'],
    [13, 'a held ornament of another event'],
    [14, 'a held decoration of this event'],
    [15, 'an ornament the caller does not hold'],
    [20, 'a held hat of another event'],
  ])('refuses %i (%s) and writes nothing', async (cosmeticId) => {
    await expect(setShowcaseHat({ event: ORNAMENT_EVENT, cosmeticId, user })).rejects.toThrow(
      "You don't have that ornament"
    );
    expect(store.settings).toEqual({});
  });

  it('leaves every avatar surface alone', async () => {
    await setShowcaseHat({ event: ORNAMENT_EVENT, cosmeticId: 10, user });
    expect(showcase.refreshShowcaseHats).not.toHaveBeenCalled();
    expect(creator.bustUserCreator).not.toHaveBeenCalled();
    expect(sync.syncEventRosterMember).not.toHaveBeenCalled();
  });

  it('turns the showcase off without an ownership read', async () => {
    const res = await setShowcaseHat({ event: ORNAMENT_EVENT, off: true, user });
    expect(res).toEqual({ pick: null, showing: null, off: true });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(sync.syncEventRosterMember).not.toHaveBeenCalled();
  });
});

describe('setShowcaseHat for the birthday hat', () => {
  it('saves a held hat of the event', async () => {
    const res = await setShowcaseHat({ event: 'birthday2026', cosmeticId: 20, user });
    expect(store.settings).toEqual({ eventShowcaseHat: { birthday2026: 20 } });
    expect(res.pick).toBe(20);
  });

  it.each([10, 15])('refuses %i, an ornament, as a hat', async (cosmeticId) => {
    await expect(setShowcaseHat({ event: 'birthday2026', cosmeticId, user })).rejects.toThrow(
      "You don't have that hat"
    );
    expect(store.settings).toEqual({});
  });
});

describe('getMyShowcaseHat for the ornament event', () => {
  it('returns the stored pick as both pick and showing', async () => {
    store.settings = { eventShowcaseHat: { [ORNAMENT_EVENT]: 10 } };
    expect(await getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).toEqual({
      pick: 10,
      showing: 10,
      off: false,
    });
  });

  it('reads an off setting as off with no pick', async () => {
    store.settings = { eventShowcaseHat: { [ORNAMENT_EVENT]: 'off' } };
    expect(await getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).toEqual({
      pick: null,
      showing: null,
      off: true,
    });
  });

  it('is null with nothing stored', async () => {
    expect(await getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).toEqual({
      pick: null,
      showing: null,
      off: false,
    });
  });

  it('is refused when the event is not readable for the caller', async () => {
    engine.assertReadable.mockRejectedValueOnce(new Error('closed'));
    await expect(getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).rejects.toThrow();
    expect(engine.assertReadable).toHaveBeenCalledWith(ORNAMENT_EVENT, user);
  });
});
