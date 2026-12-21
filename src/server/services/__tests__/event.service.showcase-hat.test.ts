import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * Saving a showcase pick is the trust boundary: the hat id comes from the client. A hat the caller
 * does not hold, or one of another event, must be refused before anything is written. The ownership
 * SQL runs for real against PGlite; each refused cosmetic sits beside a held control.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { engine, settings, store, sync, showcase, creator } = vi.hoisted(() => ({
  engine: { getReadableScoredEvent: vi.fn(), assertPlayable: vi.fn(), assertReadable: vi.fn() },
  store: { settings: {} as Record<string, unknown> },
  settings: {
    patchUserSettings: vi.fn(
      async (_id: number, p: { mergeInto: Record<string, Record<string, unknown>> }) => {
        for (const [k, v] of Object.entries(p.mergeInto))
          store.settings[k] = { ...(store.settings[k] as object), ...v };
      }
    ),
    getUserSettings: vi.fn(async () => store.settings),
  },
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
    resolveShowcaseHatIds: vi.fn(async () => new Map([[5, 3]])),
    getShowcaseHatForUser: vi.fn(async (userId: number) => ({
      cosmeticId: 3,
      url: `${userId}.png`,
    })),
    SHOWCASE_EVENT: { name: 'birthday2026' },
    SHOWCASE_SETTING: 'eventShowcaseHat',
    SHOWCASE_OFF: 'off',
  },
  creator: { bustUserCreator: vi.fn() },
}));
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
  ...settings,
  cosmeticStatus: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticDetail: vi.fn() }));
vi.mock('~/server/services/image.service', () => ({ getEntityCoverImage: vi.fn() }));

const { getMyShowcaseHat, getMyShowcaseHatArt, setShowcaseHat } = await import(
  '~/server/services/event.service'
);

const user = { id: 5 };
const event = 'birthday2026';
const ORNAMENT_EVENT = 'treefarm2026';

// id -> [type, event, ornament]
const COSMETICS: Record<number, [string, string, boolean | null]> = {
  3: ['ContentDecoration', 'birthday2026', false], // held hat
  10: ['Sticker', ORNAMENT_EVENT, true], // held ornament
  11: ['Sticker', ORNAMENT_EVENT, false], // held, not an ornament
  12: ['Sticker', ORNAMENT_EVENT, null], // held, no ornament flag
  13: ['Sticker', 'other2026', true], // held ornament of another event
  14: ['ContentDecoration', ORNAMENT_EVENT, true], // held hat of the ornament event
  15: ['Sticker', ORNAMENT_EVENT, true], // an ornament nobody holds
  16: ['ContentDecoration', 'other2026', false], // held hat of another event
  17: ['Sticker', ORNAMENT_EVENT, true], // an ornament only user 6 holds
  18: ['ContentDecoration', 'birthday2026', false], // a hat only user 6 holds
  19: ['Sticker', 'birthday2026', false], // a held sticker of the hat event
};
const HELD = [3, 10, 11, 12, 13, 14, 16, 19];
const OTHER_USER = 6;
const OTHER_USER_HELD = [17, 18];
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration', 'Badge');
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, type "CosmeticType" NOT NULL, data jsonb);
    CREATE TABLE "UserCosmetic" ("userId" int NOT NULL, "cosmeticId" int NOT NULL);
  `);
  for (const [id, [type, ev, ornament]] of Object.entries(COSMETICS)) {
    const data = JSON.stringify({ event: ev, ...(ornament === null ? {} : { ornament }) });
    await db.query(`INSERT INTO "Cosmetic" VALUES ($1, $2, $3)`, [Number(id), type, data]);
  }
  for (const id of HELD)
    await db.query(`INSERT INTO "UserCosmetic" VALUES ($1, $2)`, [user.id, id]);
  for (const id of OTHER_USER_HELD)
    await db.query(`INSERT INTO "UserCosmetic" VALUES ($1, $2)`, [OTHER_USER, id]);
  const raw = pgliteRaw(db, { intParams: true });
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  store.settings = {};
  engine.getReadableScoredEvent.mockResolvedValue({ name: event });
});

it('still refuses an event with no showcase at all', async () => {
  await expect(setShowcaseHat({ event: 'other', cosmeticId: 9, user })).rejects.toThrow(
    'This event has no showcase hat'
  );
});

describe('setShowcaseHat', () => {
  it("refuses a hat the caller doesn't hold, and writes nothing", async () => {
    for (const cosmeticId of [10, 14, 15, 16, 18, 19]) {
      await expect(setShowcaseHat({ event, cosmeticId, user })).rejects.toThrow(
        "You don't have that hat"
      );
    }
    expect(settings.patchUserSettings).not.toHaveBeenCalled();
    expect(showcase.refreshShowcaseHats).not.toHaveBeenCalled();
  });

  it('saves a held hat, then refreshes every surface that shows it', async () => {
    await setShowcaseHat({ event, cosmeticId: 3, user });
    expect(settings.patchUserSettings).toHaveBeenCalledWith(5, {
      mergeInto: { eventShowcaseHat: { [event]: 3 } },
      location: 'event.service:setShowcaseHat',
    });
    expect(showcase.refreshShowcaseHats).toHaveBeenCalledWith([5]);
    expect(creator.bustUserCreator).toHaveBeenCalledWith(5);
    expect(sync.syncEventRosterMember).toHaveBeenCalledWith(5, { event, onlyIfListed: true });
  });

  it('clears the pick without an ownership read', async () => {
    await setShowcaseHat({ event, cosmeticId: null, user });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(settings.patchUserSettings).toHaveBeenCalledWith(5, {
      mergeInto: { eventShowcaseHat: { [event]: null } },
      location: 'event.service:setShowcaseHat',
    });
  });

  it('turns the hat off without an ownership read, and refreshes the surfaces that show it', async () => {
    await setShowcaseHat({ event, off: true, user });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(settings.patchUserSettings).toHaveBeenCalledWith(5, {
      mergeInto: { eventShowcaseHat: { [event]: 'off' } },
      location: 'event.service:setShowcaseHat',
    });
    expect(showcase.refreshShowcaseHats).toHaveBeenCalledWith([5]);
    expect(creator.bustUserCreator).toHaveBeenCalledWith(5);
  });

  it('turns it back on as the default hat, not a remembered pick', async () => {
    await setShowcaseHat({ event, off: false, user });
    expect(settings.patchUserSettings).toHaveBeenCalledWith(5, {
      mergeInto: { eventShowcaseHat: { [event]: null } },
      location: 'event.service:setShowcaseHat',
    });
  });

  it('refuses an event without a showcase, and one the caller cannot play', async () => {
    await expect(setShowcaseHat({ event: 'holiday2024', cosmeticId: null, user })).rejects.toThrow(
      'This event has no showcase hat'
    );
    engine.assertPlayable.mockRejectedValueOnce(new Error('The event has ended'));
    await expect(setShowcaseHat({ event, cosmeticId: null, user })).rejects.toThrow('ended');
    expect(settings.patchUserSettings).not.toHaveBeenCalled();
  });
});

describe('getMyShowcaseHatArt', () => {
  it("returns the caller's showcase hat for the showcase event", async () => {
    expect(await getMyShowcaseHatArt({ event, user })).toEqual({ cosmeticId: 3, url: '5.png' });
    expect(showcase.getShowcaseHatForUser).toHaveBeenCalledWith(5);
  });

  // The team panels ask for every scored event; only the showcase event has a hat on show.
  it('returns no hat for any other event, without a lookup', async () => {
    expect(await getMyShowcaseHatArt({ event: 'holiday2025', user })).toBeNull();
    expect(showcase.getShowcaseHatForUser).not.toHaveBeenCalled();
  });
});

describe('getMyShowcaseHat', () => {
  it('reports off with no pick and no hat showing', async () => {
    settings.getUserSettings.mockResolvedValueOnce({
      eventShowcaseHat: { [event]: 'off' },
    } as never);
    showcase.resolveShowcaseHatIds.mockResolvedValueOnce(new Map());
    expect(await getMyShowcaseHat({ event, user })).toEqual({
      pick: null,
      showing: null,
      off: true,
    });
  });

  it('reports a pick as on', async () => {
    settings.getUserSettings.mockResolvedValueOnce({ eventShowcaseHat: { [event]: 3 } } as never);
    expect(await getMyShowcaseHat({ event, user })).toEqual({ pick: 3, showing: 3, off: false });
  });
});

// Only a Tree Farm ornament (a Sticker flagged `ornament`, ornamentCosmeticSql) can be the showcase
// pick (civitai/civitai#11529).
describe('the ornament event', () => {
  // Picks close at claim close (2027-01-08); pinned so these do not start failing then.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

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
    [15, 'an ornament nobody holds'],
    [17, 'an ornament only another user holds'],
    [3, 'a held hat of another event'],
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
    dbMock.dbWrite.$queryRaw.mockClear();
    const res = await setShowcaseHat({ event: ORNAMENT_EVENT, off: true, user });
    expect(res).toEqual({ pick: null, showing: null, off: true });
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(sync.syncEventRosterMember).not.toHaveBeenCalled();
  });

  it('reads a stored pick of a held ornament', async () => {
    store.settings = { eventShowcaseHat: { [ORNAMENT_EVENT]: 10 } };
    expect(await getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).toEqual({
      pick: 10,
      showing: 10,
      off: false,
    });
  });

  it('does not show a stored pick the caller no longer holds', async () => {
    store.settings = { eventShowcaseHat: { [ORNAMENT_EVENT]: 15 } };
    expect(await getMyShowcaseHat({ event: ORNAMENT_EVENT, user })).toEqual({
      pick: null,
      showing: null,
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

// Hanging closes at the event end, but the boards show the pick until milestone claims close, so
// for the ornament event alone a pick needs read access and a time before TREE_FARM_CLAIM_END.
describe('showcase picks after the event ends', () => {
  const CLAIM_END = new Date('2027-01-08T00:00:00.000Z');
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    engine.assertPlayable.mockImplementation(async () => {
      throw new Error('This event is not running');
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    engine.assertPlayable.mockReset();
  });

  it('accepts an ornament pick 1 ms before claims close, on read access', async () => {
    vi.setSystemTime(CLAIM_END.getTime() - 1);
    const res = await setShowcaseHat({ event: ORNAMENT_EVENT, cosmeticId: 10, user });
    expect(res).toEqual({ pick: 10, showing: 10, off: false });
    expect(engine.assertReadable).toHaveBeenCalledWith(ORNAMENT_EVENT, user);
  });

  it('refuses an ornament pick once claims close, and writes nothing', async () => {
    vi.setSystemTime(CLAIM_END);
    await expect(setShowcaseHat({ event: ORNAMENT_EVENT, cosmeticId: 10, user })).rejects.toThrow(
      'Showcase picks have closed'
    );
    expect(store.settings).toEqual({});
  });

  it('still refuses every other event once it is not playable', async () => {
    vi.setSystemTime(CLAIM_END.getTime() - 1);
    await expect(setShowcaseHat({ event, cosmeticId: 3, user })).rejects.toThrow(
      'This event is not running'
    );
    expect(settings.patchUserSettings).not.toHaveBeenCalled();
  });
});
