import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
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
const { updateCosmetic } = await import('~/server/services/cosmetic.service');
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
    await expect(
      save({ id: 1, type: 'Badge', data: { set: { animated: true } } })
    ).rejects.toThrow();
    expect((await row(1)).data).toEqual({ url: 'k', animated: false });
  });

  // The schema already refuses a ContentDecoration key; this is the statement's own check.
  it("an event hat's data is not written, even past the schema", async () => {
    const hat = { type: 'hat', event: 'birthday2026', url: 'hat.png', fit: { tilt: 3 } };
    await seed({ id: 1, type: 'ContentDecoration', data: hat });
    const unchecked = { id: 1, type: 'ContentDecoration', data: { set: { fit: {} }, unset: [] } };
    await expect(patchCosmetic(unchecked as never, { userId: MOD })).rejects.toThrow();
    expect((await row(1)).data).toEqual(hat);
  });

  it('refreshes the one cached cosmetic it changed', async () => {
    await seed({ id: 4, type: 'Badge', data: BADGE });
    await save({ id: 4, type: 'Badge', name: 'Renamed' });
    expect(caches.cosmeticCache.refresh).toHaveBeenCalledExactlyOnceWith([4]);
  });
});

describe('a new image', () => {
  // Condition 3: the creator upload check runs before the UPDATE.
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

  it('refreshes the cached cosmetic', async () => {
    await seed({ id: 1, type: 'Badge', data: BADGE });
    await updateCosmetic({ id: 1, data: { name: 'Renamed' } });
    expect(caches.cosmeticCache.refresh).toHaveBeenCalledExactlyOnceWith([1]);
  });
});

// Condition 2: a creator's shop cosmetic changes through its shop item, on every catalog route.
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
    await updateCosmetic({ id: 1, data: { availableEnd: new Date('2027-01-01T00:00:00Z') } });
    expect(db.cosmetic.update).toHaveBeenCalledOnce();
  });

  it("an official cosmetic's name still changes through the REST update", async () => {
    await seed({ id: 2, type: 'Badge', data: BADGE });
    db.cosmetic.update.mockResolvedValueOnce({ id: 2, data: BADGE } as never);
    await updateCosmetic({ id: 2, data: { name: 'Renamed' } });
    expect(db.cosmetic.update).toHaveBeenCalledOnce();
  });
});

// Condition 4: ids, field names, and old and new values for name, url and window only.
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
