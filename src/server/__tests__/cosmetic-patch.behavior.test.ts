import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import type { PatchCosmeticInput } from '~/server/schema/cosmetic.schema';
import { patchCosmeticSchema } from '~/server/schema/cosmetic.schema';
import type { Tracker } from '~/server/clickhouse/client';

// The cosmetic editor's save is hand-written SQL that merges into the stored `data`, checks the type and
// refuses a creator's shop cosmetic in the same statement. This runs it against real Postgres.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
const db = dbMock.dbWrite;

const runRaw = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const flat = Prisma.sql(strings, ...(values as never[]));
  const { rows } = await holder.db.query(flat.text, flat.values as unknown[]);
  return rows;
}) as never;

const caches = vi.hoisted(() => {
  const cache = () => ({ refresh: vi.fn(), fetch: vi.fn().mockResolvedValue({}) });
  const perEntity = () =>
    Object.fromEntries(['Model', 'Image', 'Article', 'Post', 'Model3D'].map((e) => [e, cache()]));
  return {
    cosmeticCache: cache(),
    cosmeticEntityCaches: perEntity(),
    eventDecorationEntityCaches: perEntity(),
    refreshOwnedStickerCache: vi.fn(),
    userCosmeticCache: cache(),
    userOwnedStickerCache: cache(),
  };
});
vi.mock('~/server/redis/caches', () => caches);

const { patchCosmetic } = await import('~/server/services/cosmetic-edit.service');
const { deleteCosmetic, getPaginatedCosmetics, updateCosmetic } = await import(
  '~/server/services/cosmetic.service'
);
const { upsertCosmetic } = await import('~/server/services/cosmetic-shop.service');

const MOD = 7;
const track = { retoolAudit: vi.fn() };
// An upload that passed the creator checks; a test that leaves it out runs the real ones.
const uploadPassed = vi.fn().mockResolvedValue(undefined);
const queueHash = vi.fn();
const save = (input: Record<string, unknown>, checkArtwork?: typeof uploadPassed) =>
  patchCosmetic(patchCosmeticSchema.parse(input) as PatchCosmeticInput, {
    userId: MOD,
    track: track as unknown as Tracker,
    checkArtwork,
    queueHash,
  });

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, name text NOT NULL, description text, type text NOT NULL,
      data jsonb NOT NULL, "availableStart" timestamp(3), "availableEnd" timestamp(3),
      "createdById" int, "updatedAt" timestamp(3)
    );
    CREATE TABLE "CosmeticShopItem" (id serial PRIMARY KEY, "cosmeticId" int NOT NULL, status text);
  `);
  // A server zone other than UTC, so a window written in local time would show.
  await holder.db.exec(`SET TIME ZONE 'America/Denver'`);
});

beforeEach(async () => {
  vi.clearAllMocks();
  db.$queryRaw.mockImplementation(runRaw);
  db.$transaction.mockImplementation(((run: (tx: typeof db) => unknown) => run(db)) as never);
  await holder.db.exec(`DELETE FROM "Cosmetic"; DELETE FROM "CosmeticShopItem";`);
});

type Seed = { id: number; type: string; data: unknown; name?: string; createdById?: number };
async function seed({ id, type, data, name = `cosmetic ${id}`, createdById }: Seed) {
  await holder.db.query(
    `INSERT INTO "Cosmetic" (id, name, type, data, "createdById") VALUES ($1, $2, $3, $4, $5)`,
    [id, name, type, JSON.stringify(data), createdById ?? null]
  );
}
// Runs `sql` as the save's transaction opens: after the checks that read the row, before the write.
function beforeTheWrite(sql: string) {
  db.$transaction.mockImplementation((async (run: (tx: typeof db) => unknown) => {
    await holder.db.exec(sql);
    return run(db);
  }) as never);
}
async function row(id: number) {
  const { rows } = await holder.db.query<{
    name: string;
    data: Record<string, unknown>;
    start: string | null;
  }>(
    `SELECT name, data, to_char("availableStart", 'YYYY-MM-DD"T"HH24:MI') AS start FROM "Cosmetic" WHERE id = $1`,
    [id]
  );
  return rows[0];
}

const BADGE = { url: 'old-key', animated: true, rung: 3, treeFarmMilestone: 'm1' };

describe('merging an edit into stored data', () => {
  it("a badge's new url keeps animated and the keys the editor never shows", async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await save({ id: 1, type: 'Badge', data: { set: { url: 'new-key' } } }, uploadPassed);
    expect((await row(1)).data).toEqual({ ...BADGE, url: 'new-key' });
  });

  it('unset removes only the named key', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await save({ id: 1, type: 'Badge', data: { unset: ['animated'] } });
    const { animated: _, ...rest } = BADGE;
    expect((await row(1)).data).toEqual(rest);
  });

  it("a frame's offsets replace whole and leave the legacy offset", async () => {
    const frame = { url: 'k', offset: '40%', offsets: { top: 1, right: 1, bottom: 1, left: 1 } };
    await seed({ id: 1, type: 'ProfileDecoration', data: frame });
    const offsets = { top: -5, right: 0, bottom: 2, left: 0 };
    await save({ id: 1, type: 'ProfileDecoration', data: { set: { offsets } } });
    expect((await row(1)).data).toEqual({ ...frame, offsets });
  });

  it('a row of another type is not written', async () => {
    await seed({ id: 1, type: 'ProfileBackground', data: { url: 'k', animated: false } });
    await expect(save({ id: 1, type: 'Badge', data: { set: { animated: true } } })).rejects.toThrow(
      /not a Badge/
    );
    expect((await row(1)).data).toEqual({ url: 'k', animated: false });
  });

  it('a row whose type changes before the write is not written', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    beforeTheWrite(`UPDATE "Cosmetic" SET type = 'ProfileBackground' WHERE id = 1`);
    await expect(
      save({ id: 1, type: 'Badge', data: { set: { animated: false } } })
    ).rejects.toThrow(/cannot take this edit/);
    expect((await row(1)).data).toEqual(BADGE);
  });

  // The schema refuses `fit`, which no type edits here; this is the statement's own check.
  it("an event hat's data is not written, even past the schema", async () => {
    const hat = { type: 'hat', event: 'birthday2026', url: 'hat.png', fit: { tilt: 3 } };
    await seed({ id: 1, type: 'ContentDecoration', data: hat });
    const unchecked = { id: 1, type: 'ContentDecoration', data: { set: { fit: {} }, unset: [] } };
    await expect(patchCosmetic(unchecked as never, { userId: MOD })).rejects.toThrow();
    expect((await row(1)).data).toEqual(hat);
  });

  it('a renamed event decoration refreshes every entity wearing it', async () => {
    const frame = { event: 'holiday2026', url: 'frame.png' };
    await seed({ id: 5, type: 'ContentDecoration', data: frame });
    db.userCosmetic.findMany.mockResolvedValue([
      { equippedToId: 11, equippedToType: 'Image' },
      { equippedToId: 12, equippedToType: 'Image' },
      { equippedToId: 21, equippedToType: 'Model' },
    ] as never);
    await save({ id: 5, type: 'ContentDecoration', name: 'Holiday frame' });
    expect(caches.eventDecorationEntityCaches.Image.refresh).toHaveBeenCalledExactlyOnceWith([
      11, 12,
    ]);
    expect(caches.eventDecorationEntityCaches.Model.refresh).toHaveBeenCalledExactlyOnceWith([21]);
  });

  it("a frame's new look refreshes the frame copies on every entity wearing it", async () => {
    await seed({
      id: 6,
      type: 'ContentDecoration',
      data: { cssFrame: 'linear-gradient(#ff0000, #0000ff)' },
    });
    db.userCosmetic.findMany.mockResolvedValue([
      { equippedToId: 31, equippedToType: 'Image' },
      { equippedToId: 41, equippedToType: 'Article' },
    ] as never);
    await save({
      id: 6,
      type: 'ContentDecoration',
      data: { set: { cssFrame: 'linear-gradient(#00ff00, #0000ff)' } },
    });
    expect(caches.cosmeticEntityCaches.Image.refresh).toHaveBeenCalledExactlyOnceWith([31]);
    expect(caches.cosmeticEntityCaches.Article.refresh).toHaveBeenCalledExactlyOnceWith([41]);
    expect(caches.eventDecorationEntityCaches.Image.refresh).not.toHaveBeenCalled();
  });

  it('a cosmetic outside an event refreshes no wearer copies', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await save({ id: 1, type: 'Badge', name: 'Renamed' });
    expect(db.userCosmetic.findMany).not.toHaveBeenCalled();
  });

  it('refreshes the one cached cosmetic it changed', async () => {
    await seed({ id: 4, type: 'Badge', data: BADGE });
    await save({ id: 4, type: 'Badge', name: 'Renamed' });
    expect(caches.cosmeticCache.refresh).toHaveBeenCalledExactlyOnceWith([4]);
  });
});

describe('a new image', () => {
  // The Creator Shop upload checks run before the UPDATE.
  it('a url that is not a Civitai upload is refused and the row is unchanged', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    const attempt = save({
      id: 1,
      type: 'Badge',
      data: { set: { url: 'https://example.com/a.png' } },
    });
    await expect(attempt).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect((await row(1)).data).toEqual(BADGE);
    expect(caches.cosmeticCache.refresh).not.toHaveBeenCalled();
  });

  it('is checked as the uploading moderator, for this cosmetic and type', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await save({ id: 1, type: 'Badge', data: { set: { url: 'new-key' } } }, uploadPassed);
    expect(uploadPassed).toHaveBeenCalledExactlyOnceWith({
      imageUrl: 'new-key',
      type: 'Badge',
      userId: MOD,
      cosmeticId: 1,
    });
    expect(queueHash).toHaveBeenCalledExactlyOnceWith({ id: 1, url: 'new-key' });
  });

  it('an edit that keeps the url neither re-checks nor re-hashes it', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await save(
      { id: 1, type: 'Badge', data: { set: { url: 'old-key', animated: false } } },
      uploadPassed
    );
    expect(uploadPassed).not.toHaveBeenCalled();
    expect(queueHash).not.toHaveBeenCalled();
    expect((await row(1)).data.animated).toBe(false);
  });
});

describe('the availability window', () => {
  it('stores and returns the UTC instant the editor sent, whatever the server zone', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    const saved = await save({ id: 1, type: 'Badge', availableStart: '2026-12-24T23:30:00Z' });
    expect((await row(1)).start).toBe('2026-12-24T23:30');
    expect(saved.availableStart?.toISOString()).toBe('2026-12-24T23:30:00.000Z');
  });
});

describe('the other catalog routes merge data too', () => {
  beforeEach(() => db.cosmetic.update.mockResolvedValue({ id: 1, data: BADGE } as never));

  it('a REST update keeps the keys it did not send', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await updateCosmetic({ id: 1, data: { data: { url: 'new-key' } } });
    expect((await row(1)).data).toEqual({ ...BADGE, url: 'new-key' });
  });

  it('a REST update drops only the keys it names in unsetData', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await updateCosmetic({ id: 1, data: {}, unsetData: ['rung'] });
    const { rung: _, ...rest } = BADGE;
    expect((await row(1)).data).toEqual(rest);
  });

  it('upsertCosmetic keeps the keys it did not send', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await upsertCosmetic({ id: 1, data: { animated: false } });
    expect((await row(1)).data).toEqual({ ...BADGE, animated: false });
  });

  it('a REST edit of an event decoration refreshes its wearers', async () => {
    const frame = { event: 'holiday2026', url: 'frame.png' };
    await seed({ id: 5, type: 'ContentDecoration', data: frame });
    db.cosmetic.update.mockResolvedValue({ id: 5, data: frame } as never);
    db.userCosmetic.findMany.mockResolvedValue([
      { equippedToId: 11, equippedToType: 'Image' },
    ] as never);
    await updateCosmetic({ id: 5, data: { name: 'Holiday frame' } });
    expect(caches.eventDecorationEntityCaches.Image.refresh).toHaveBeenCalledExactlyOnceWith([11]);
  });

  it('refreshes the cached cosmetic', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await updateCosmetic({ id: 1, data: { name: 'Renamed' } });
    expect(caches.cosmeticCache.refresh).toHaveBeenCalledExactlyOnceWith([1]);
  });

  it('re-hashes a changed artwork url, through the REST update and upsertCosmetic', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    db.cosmetic.findUnique.mockResolvedValue({ type: 'Badge', data: BADGE } as never);
    db.cosmetic.update.mockResolvedValue({ id: 1, data: { ...BADGE, url: 'new-key' } } as never);
    await updateCosmetic({ id: 1, data: { data: { url: 'new-key' } } }, { queueHash });
    await upsertCosmetic({ id: 1, data: { url: 'new-key' } }, { queueHash });
    expect(queueHash.mock.calls).toEqual([
      [{ id: 1, url: 'new-key' }],
      [{ id: 1, url: 'new-key' }],
    ]);
  });

  it('does not re-hash when the url is unchanged', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    db.cosmetic.findUnique.mockResolvedValue({ type: 'Badge', data: BADGE } as never);
    await updateCosmetic({ id: 1, data: { data: { animated: false } } }, { queueHash });
    expect(queueHash).not.toHaveBeenCalled();
  });
});

// A creator's shop cosmetic changes through its shop item, on every catalog route.
describe("a creator's shop cosmetic", () => {
  const CREATOR = 99;
  beforeEach(async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE, name: 'Original', createdById: CREATOR });
    await holder.db.exec(
      `INSERT INTO "CosmeticShopItem" ("cosmeticId", status) VALUES (1, 'Rejected')`
    );
  });

  it('the editor refuses its name and leaves the row', async () => {
    await expect(save({ id: 1, type: 'Badge', name: 'Renamed' })).rejects.toThrow(/shop item/);
    expect((await row(1)).name).toBe('Original');
  });

  it('the editor refuses its name when the shop item lands after the check', async () => {
    await seed({ id: 2, type: 'Badge', data: BADGE, name: 'Original', createdById: CREATOR });
    beforeTheWrite(`INSERT INTO "CosmeticShopItem" ("cosmeticId", status) VALUES (2, 'Pending')`);
    await expect(save({ id: 2, type: 'Badge', name: 'Renamed' })).rejects.toThrow(
      /cannot take this edit/
    );
    expect((await row(2)).name).toBe('Original');
  });

  it('the editor still changes its window', async () => {
    await save({ id: 1, type: 'Badge', availableStart: '2026-12-24T23:30:00Z' });
    expect((await row(1)).start).toBe('2026-12-24T23:30');
  });

  it('the REST update refuses its data', async () => {
    await expect(updateCosmetic({ id: 1, data: { data: { url: 'x' } } })).rejects.toThrow(
      /shop item/
    );
    expect(db.cosmetic.update).not.toHaveBeenCalled();
  });

  it('upsertCosmetic refuses its name', async () => {
    await expect(upsertCosmetic({ id: 1, name: 'Renamed' } as never)).rejects.toThrow(/shop item/);
    expect(db.cosmetic.update).not.toHaveBeenCalled();
  });

  it('the REST update still changes its window', async () => {
    db.cosmetic.update.mockResolvedValueOnce({ id: 1, data: BADGE } as never);
    const availableEnd = new Date('2027-01-01T00:00:00Z');
    await updateCosmetic({ id: 1, data: { availableEnd } });
    expect(db.cosmetic.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 1 },
      data: { availableEnd },
    });
  });

  it("an official cosmetic's name still changes through the REST update", async () => {
    await seed({ id: 2, type: 'Badge', data: BADGE });
    db.cosmetic.update.mockResolvedValueOnce({ id: 2, data: BADGE } as never);
    await updateCosmetic({ id: 2, data: { name: 'Renamed' } });
    expect(db.cosmetic.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 2 },
      data: { name: 'Renamed' },
    });
  });

  // A concurrent insert needs a second connection, which this harness lacks; the row lock below
  // covers that. This pins that the check reads after the row read, inside the transaction.
  it('checks for a shop item after reading the row, so one added in between is refused', async () => {
    await seed({ id: 2, type: 'Badge', data: BADGE, createdById: CREATOR });
    db.cosmetic.findUnique.mockImplementationOnce((async () => {
      await holder.db.exec(
        `INSERT INTO "CosmeticShopItem" ("cosmeticId", status) VALUES (2, 'Pending')`
      );
      return { type: 'Badge', data: BADGE };
    }) as never);
    await expect(updateCosmetic({ id: 2, data: { name: 'Renamed' } })).rejects.toThrow(/shop item/);
    expect(db.cosmetic.update).not.toHaveBeenCalled();
  });
});

// A lock is held only inside its transaction, so the lock and the write must run on the same tx.
describe('the row lock', () => {
  const LOCK = /FROM "Cosmetic" WHERE id = \? FOR UPDATE/;
  const queries = (fn: { mock: { calls: unknown[][] } }) =>
    fn.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  let tx: { $queryRaw: ReturnType<typeof vi.fn>; cosmetic: { update: ReturnType<typeof vi.fn> } };
  beforeEach(async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    tx = {
      $queryRaw: vi.fn(runRaw),
      cosmetic: { update: vi.fn().mockResolvedValue({ id: 1, type: 'Badge', data: BADGE }) },
    };
    db.$transaction.mockImplementation(((run: (t: typeof tx) => unknown) => run(tx)) as never);
  });
  const lockedThenWrote = (write: RegExp) => {
    const inTx = queries(tx.$queryRaw);
    const lock = inTx.findIndex((q) => LOCK.test(q));
    return lock !== -1 && lock < inTx.findIndex((q) => write.test(q));
  };

  it('the editor locks the row and writes in one transaction', async () => {
    await save({ id: 1, type: 'Badge', name: 'Renamed' });
    expect(lockedThenWrote(/UPDATE "Cosmetic" c/)).toBe(true);
    expect(queries(db.$queryRaw).some((q) => LOCK.test(q))).toBe(false);
  });

  it('the REST update locks the row, checks and writes in one transaction', async () => {
    await updateCosmetic({ id: 1, data: { data: { animated: false } } });
    expect(lockedThenWrote(/UPDATE "Cosmetic"\s+SET data/)).toBe(true);
    expect(queries(tx.$queryRaw).some((q) => /SELECT c.id FROM "Cosmetic" c/.test(q))).toBe(true);
    expect(tx.cosmetic.update).toHaveBeenCalled();
    expect(queries(db.$queryRaw).some((q) => LOCK.test(q))).toBe(false);
  });
});

// The audit row: ids, field names, and old and new values for name, url and window only.
describe('the audit row', () => {
  it('names what changed and carries old and new values for name, url and window only', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE, name: 'Old' });
    await save(
      {
        id: 1,
        type: 'Badge',
        name: 'New',
        description: 'words',
        availableEnd: '2027-01-01T00:00:00Z',
        data: { set: { url: 'new-key', animated: false } },
      },
      uploadPassed
    );
    expect(track.retoolAudit).toHaveBeenCalledExactlyOnceWith({
      action: 'cosmetic.edit',
      privileged: false,
      outcome: 'ok',
      payload: {
        changed: ['name', 'description', 'availableEnd'],
        dataKeys: { set: ['url', 'animated'], unset: [] },
        name: { old: 'Old', new: 'New' },
        url: { old: 'old-key', new: 'new-key' },
        window: { old: [null, null], new: [null, '2027-01-01T00:00:00.000Z'] },
      },
      affected: { cosmeticIds: [1] },
    });
  });
});

describe('the input', () => {
  it.each([
    ['a key the type does not edit', { type: 'Badge', data: { set: { offsets: {} } } }],
    ["an event hat's fit", { type: 'ContentDecoration', data: { set: { fit: {} } } }],
    ["a sticker's slug", { type: 'Sticker', data: { set: { slug: 'x' } } }],
    ['a window without a zone', { type: 'Badge', availableStart: '2026-12-24T23:30:00' }],
  ])('refuses %s', (_, input) => {
    expect(patchCosmeticSchema.safeParse({ id: 1, ...input }).success).toBe(false);
  });
});

// A CSS frame's values are painted into every viewer's stylesheet.
describe("a CSS frame's values", () => {
  const frame = (set: Record<string, unknown>) =>
    patchCosmeticSchema.safeParse({ id: 1, type: 'ContentDecoration', data: { set } }).success;

  it.each([
    'linear-gradient(45deg, #ffc146 5%, #eb4338 95%)',
    'radial-gradient(circle, #FFD700 15%, #FF8C00 50%, #FF6347 100%)',
    'repeating-linear-gradient(45deg, #a3192b 0 14px, #18452f 14px 22px)',
    'linear-gradient(45deg, #b658ff 0%, rgba(9, 2, 19, 0.95) 95%)',
    'linear-gradient(to top, #04B626 0%, #FFD700 100%), repeating-linear-gradient(90deg, #FF69B4 0%, #FFD700 20%)',
    'radial-gradient(ellipse, rgb(223, 0, 17) 5%, rgb(255, 255, 255) 95%)',
  ])('accepts the gradient %s', (cssFrame) => {
    expect(frame({ cssFrame })).toBe(true);
  });

  it.each([
    ['a url', 'linear-gradient(45deg, #fff 5%, #000 9%), url(https://example.com/x.png)'],
    ['an image-set', 'image-set("https://example.com/x.png" 1x)'],
    ['a second declaration', 'linear-gradient(45deg, #fff 5%, #000 9%); background: red'],
    ['a variable', 'linear-gradient(45deg, var(--x) 5%, #000 9%)'],
    ['a comment', 'linear-gradient(45deg, #fff 5%, #000 9%) /* top */'],
    ['an unclosed gradient', 'linear-gradient(45deg, #fff 5%, #000 9%'],
  ])('refuses a gradient with %s', (_, cssFrame) => {
    expect(frame({ cssFrame })).toBe(false);
  });

  it('takes a texture only from image.civitai.com, with whole-pixel tiles', () => {
    const size = { width: 16, height: 16 };
    const url = "url('https://image.civitai.com/a/b/original=true/texture.png')";
    expect(frame({ texture: { url, size } })).toBe(true);
    expect(frame({ texture: { url: "url('https://example.com/t.png')", size } })).toBe(false);
    expect(frame({ texture: { url, size: { width: 1.5, height: 16 } } })).toBe(false);
  });

  it('takes only the light colours and brightness steps the lights can draw', () => {
    expect(frame({ color: 'blue', brightness: 0.75 })).toBe(true);
    expect(frame({ color: 'purple' })).toBe(false);
    expect(frame({ brightness: 0.6 })).toBe(false);
  });

  it('takes a nameplate or card glow colour only as hex', () => {
    const plate = (from: string) =>
      patchCosmeticSchema.safeParse({
        id: 1,
        type: 'NamePlate',
        data: { set: { gradient: { from, to: '#000000' } } },
      }).success;
    expect(plate('#22b8cf')).toBe(true);
    expect(plate('url(https://example.com/x)')).toBe(false);
  });

  it("saves a frame's gradient and keeps its texture", async () => {
    const texture = {
      url: "url('https://image.civitai.com/t.png')",
      size: { width: 8, height: 8 },
    };
    await seed({ id: 1, type: 'ContentDecoration', data: { cssFrame: 'x', glow: true, texture } });
    const cssFrame = 'linear-gradient(45deg, #ffc146 5%, #eb4338 95%)';
    await save({ id: 1, type: 'ContentDecoration', data: { set: { cssFrame } } });
    expect((await row(1)).data).toEqual({ cssFrame, glow: true, texture });
  });
});

describe('the master list filter', () => {
  const filterFor = async (name: string) => {
    dbMock.dbRead.cosmetic.findMany.mockResolvedValue([]);
    dbMock.dbRead.cosmetic.count.mockResolvedValue(0);
    await getPaginatedCosmetics({ name, limit: 20, page: 1 } as never);
    return (dbMock.dbRead.cosmetic.findMany.mock.calls.at(-1)?.[0] as { where: unknown }).where;
  };

  it('finds a cosmetic by its id as well as by name', async () => {
    expect(await filterFor('123')).toEqual({
      OR: [{ name: { contains: '123', mode: 'insensitive' } }, { id: 123 }],
    });
  });

  it('matches only names for text', async () => {
    expect(await filterFor('ddd')).toEqual({
      OR: [{ name: { contains: 'ddd', mode: 'insensitive' } }],
    });
  });
});

// The profile picker caches every default sidebar background's name, artwork and window.
describe('the default sidebar background picker list', () => {
  const pickerCleared = () =>
    redisMock.redis.packed.set.mock.calls.some(
      ([key, value]) =>
        key === REDIS_KEYS.CACHES.DEFAULT_COSMETICS &&
        (value as { cachedAt: number }).cachedAt === 0
    );
  beforeEach(() => {
    redisMock.redis.packed.get.mockResolvedValue({ data: [], cachedAt: Date.now() });
  });

  it('is cleared when a sidebar background changes through the editor, the REST update or a delete', async () => {
    await seed({ id: 8, type: 'SidebarBackground', data: { url: 'art.png' } });
    await save({ id: 8, type: 'SidebarBackground', name: 'Aurora' });
    expect(pickerCleared()).toBe(true);

    redisMock.redis.packed.set.mockClear();
    db.cosmetic.update.mockResolvedValue({
      id: 8,
      type: 'SidebarBackground',
      data: { url: 'art.png' },
    } as never);
    await updateCosmetic({ id: 8, data: { name: 'Aurora II' } });
    expect(pickerCleared()).toBe(true);

    redisMock.redis.packed.set.mockClear();
    db.cosmetic.delete.mockResolvedValue({ type: 'SidebarBackground' } as never);
    await deleteCosmetic({ id: 8 });
    expect(pickerCleared()).toBe(true);
  });

  it('is left alone when another type changes', async () => {
    await seed({ id: 9, type: 'Badge', data: BADGE });
    await save({ id: 9, type: 'Badge', name: 'Renamed' });
    db.cosmetic.delete.mockResolvedValue({ type: 'Badge' } as never);
    await deleteCosmetic({ id: 9 });
    expect(pickerCleared()).toBe(false);
  });
});
