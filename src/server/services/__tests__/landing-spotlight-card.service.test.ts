import { serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { constants } from '~/server/common/constants';
import { createSpotlightCardSchema } from '~/server/schema/landing-spotlight-card.schema';
import {
  createSpotlightCard,
  deleteSpotlightCard,
  disableSpotlightCard,
  enableSpotlightCard,
  getSpotlightCards,
  listSpotlightCards,
  reorderSpotlightCards,
  spotlightCsamReview,
  updateSpotlightCard,
} from '~/server/services/landing-spotlight-card.service';

/**
 * Spotlight v2 cards against an in-process Postgres built from the real migrations: what the hero
 * shows, what an agent's credential may and may not do, and that a write reaches readers.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The withheld-cover and deal-file checks read through the app's Kysely client; answer them from the harness.
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => harness.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

const migration = (dir: string) =>
  fs.readFileSync(
    path.resolve(
      __dirname,
      `../../../../packages/civitai-db-schema/prisma/migrations/${dir}/migration.sql`
    ),
    'utf8'
  );

const SCHEMA = `
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Article', 'Model');
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TABLE "User" (id int PRIMARY KEY, username text, "isModerator" bool NOT NULL DEFAULT false);
  CREATE TABLE "Model" (id int PRIMARY KEY);
  CREATE TABLE "ModelVersion" (id int PRIMARY KEY);
  CREATE TABLE "Article" (id int PRIMARY KEY);
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TABLE "Post" (
    id int PRIMARY KEY, "userId" int, "publishedAt" timestamp(3),
    availability "Availability" NOT NULL DEFAULT 'Public'
  );
  CREATE TABLE "Image" (
    id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image', width int,
    height int, hash text, "nsfwLevel" int NOT NULL DEFAULT 1,
    "modelRestricted" bool NOT NULL DEFAULT false, "userId" int NOT NULL, "needsReview" text,
    "postId" int, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "blockedFor" text,
    "tosViolation" bool NOT NULL DEFAULT false, "acceptableMinor" bool NOT NULL DEFAULT false,
    minor bool NOT NULL DEFAULT false, "scannedAt" timestamp(3) DEFAULT now(),
    poi bool NOT NULL DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}'
  );
  ${serverCopyTablesSql};
  ${WITHHELD_RULE_TABLES_SQL}
  ${migration('20280107120000_landing_spotlight')}
  ${migration('20280117120000_landing_spotlight_card')}
  ${migration('20280121120000_landing_spotlight_card_color')}
  ${migration('20280121120050_landing_spotlight_card_song')}
`;

const OFFICIAL = constants.system.officialUserId;
const MOD = 4;
const CREATOR = 77;
const R = 4;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;
let db: never;
const sql = (text: string) => harness.pg.exec(text);

beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
  db = harness.prisma as never;
  await sql(`INSERT INTO "User" (id, username, "isModerator") VALUES
    (${OFFICIAL}, 'civitai', false), (${MOD}, 'mod', true), (${CREATOR}, 'someone', false)`);
});
afterAll(async () => {
  await harness?.stop();
});

let nextImageId = 1;
/** A scanned PG image uploaded by `userId` (a moderator by default): a cover a card accepts. */
async function seedImage(
  overrides: { userId?: number; nsfwLevel?: number; ingestion?: string; type?: string } = {}
) {
  const id = nextImageId++;
  const url = randomUUID();
  await sql(
    `INSERT INTO "Image" (id, url, "nsfwLevel", "userId", ingestion, type) VALUES (${id}, '${url}', ${
      overrides.nsfwLevel ?? 1
    }, ${overrides.userId ?? MOD}, '${overrides.ingestion ?? 'Scanned'}', '${
      overrides.type ?? 'image'
    }')`
  );
  return { id, url };
}

/** What a route hands the service: the request and resolveActor's apiKeyId (moderator-endpoint.ts). */
const caller = (headers: Record<string, string>, apiKeyId: number | null) =>
  ({ req: { headers, query: {}, url: '/api/mod/x' }, apiKeyId } as never);
const SESSION = caller({ cookie: 'session' }, null);
const AGENT = caller({ authorization: 'Bearer key' }, 11);
const AS_MOD = { userId: MOD, csamReview: false };

const fields = (overrides: Record<string, unknown> = {}) => ({
  surface: 'Models',
  title: 'Launch week',
  hook: 'Five new models',
  cover: { id: 1, url: randomUUID() },
  buttons: [{ label: 'Open', href: '/models/1' }],
  badges: [{ label: 'New', color: 'green' }],
  ...overrides,
});
const input = (overrides: Record<string, unknown> = {}) =>
  createSpotlightCardSchema.parse(fields(overrides));
const create = async (fields: Record<string, unknown> = {}) =>
  createSpotlightCard(input({ cover: await seedImage(), ...fields }), AS_MOD, { db });
const enable = (card: { id: number; updatedAt: Date }) =>
  enableSpotlightCard({ id: card.id, updatedAt: card.updatedAt }, { csamReview: false }, { db });
const shown = async (surface: 'Models' | 'Music' = 'Models') =>
  (await getSpotlightCards({ surface, music: true }, db)).map((card) => card.title);

beforeEach(async () => {
  installFakeCacheRedis();
  // The cover checks read images through the app's db clients; answer them from the harness.
  const raw = pgliteRaw(harness.pg, { intParams: true });
  for (const client of [dbMock.dbRead, dbMock.dbWrite]) {
    client.$queryRaw.mockImplementation(raw.queryRaw as never);
    client.image.findUnique.mockImplementation(((...a: never[]) =>
      (harness.prisma.image.findUnique as (...b: never[]) => unknown)(...a)) as never);
  }
  await sql('DELETE FROM "LandingSpotlightCard"');
});

describe('putting a card live', () => {
  it('creates it offline and puts it live only at the reviewed version', async () => {
    const card = await create();
    expect(card).toMatchObject({ live: false, skipReason: null, enabled: false });
    expect(await shown()).toEqual([]);

    await expect(
      enable({ id: card.id, updatedAt: new Date(card.updatedAt.getTime() - 1000) })
    ).rejects.toThrow(/changed since you loaded it/);

    const live = await enable(card);

    expect(live).toMatchObject({ live: true, heroPosition: 1 });
    await vi.waitFor(async () => expect(await shown()).toEqual(['Launch week']));
    const [item] = await getSpotlightCards({ surface: 'Models', music: true }, db);
    expect(item).toMatchObject({
      href: null,
      buttons: [{ label: 'Open', href: '/models/1' }],
      badges: [{ label: 'New', color: 'green' }],
      cover: { url: card.cover!.url },
    });
    expect(await shown('Music')).toEqual([]);
  });

  it('keeps each button its own style and colour', async () => {
    const buttons = [
      { label: 'Try it', href: '/generate', variant: 'white', color: 'dark' },
      { label: 'Read more', href: 'https://example.com/post' },
    ];
    const card = await create({ buttons });
    await enable(card);

    const [item] = await getSpotlightCards({ surface: 'Models', music: true }, db);
    expect(item.buttons).toEqual(buttons);
    expect(() => input({ buttons: [{ label: 'x', href: '/', variant: 'subtle' }] })).toThrow();
    expect(() => input({ buttons: [{ label: 'x', href: '/', color: 'black' }] })).toThrow();
  });

  it('gives a card the indigo panel unless it names its own colour', async () => {
    const plain = await enable(await create({ title: 'Plain' }));
    await enable(await create({ title: 'Teal', color: 'teal' }));
    expect(() => input({ color: 'black' })).toThrow();

    await vi.waitFor(async () => expect(await shown()).toHaveLength(2));
    const colours = async () =>
      Object.fromEntries(
        (await getSpotlightCards({ surface: 'Models', music: true }, db)).map((c) => [
          c.title,
          c.color,
        ])
      );
    expect(await colours()).toEqual({ Plain: 'indigo', Teal: 'teal' });

    await enable(await updateSpotlightCard({ id: plain.id, color: 'orange' }, AS_MOD, { db }));
    await vi.waitFor(async () => expect((await colours()).Plain).toBe('orange'));
  });

  it('shows a card whose stored colour was written past the service, on the default panel', async () => {
    const live = await enable(await create());
    await sql(`UPDATE "LandingSpotlightCard" SET color = 'chartreuse' WHERE id = ${live.id}`);

    const [item] = await getSpotlightCards({ surface: 'Models', music: true }, db);
    expect(item).toMatchObject({ id: live.id, color: 'indigo' });
  });

  it('takes a live card offline on any edit, until a person enables it again', async () => {
    const live = await enable(await create());
    await vi.waitFor(async () => expect(await shown()).toEqual(['Launch week']));

    const edited = await updateSpotlightCard({ id: live.id, title: 'Renamed' }, AS_MOD, { db });

    expect(edited).toMatchObject({ title: 'Renamed', live: false, enabled: false });
    await vi.waitFor(async () => expect(await shown()).toEqual([]));
  });

  it('refuses to put a card live whose cover is not public, and the read skips one that stops being', async () => {
    const unscanned = await create({ cover: await seedImage({ ingestion: 'Pending' }) });
    await expect(enable(unscanned)).rejects.toThrow(/cover not scanned yet/);
    const mature = await create({ cover: await seedImage({ nsfwLevel: R }) });
    await expect(enable(mature)).rejects.toThrow(/cover hidden or not rated PG/);

    const live = await enable(await create());
    await sql(`UPDATE "Image" SET "nsfwLevel" = ${R} WHERE id = ${live.cover!.id}`);

    expect(
      (await listSpotlightCards({ surface: 'Models', csamReview: false }, db))[0]
    ).toMatchObject({
      id: live.id,
      enabled: true,
      live: false,
      skipReason: 'cover hidden or not rated PG',
    });
  });

  it('keeps a card off the hero while its cover sits in a post that is not published', async () => {
    const live = await enable(await create());
    const coverId = live.cover!.id;
    const status = async () =>
      (await listSpotlightCards({ surface: 'Models', csamReview: false }, db))[0];
    await sql(`INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (${coverId}, ${MOD}, NULL)`);
    await sql(`UPDATE "Image" SET "postId" = ${coverId} WHERE id = ${coverId}`);
    expect(await status()).toMatchObject({ live: false, skipReason: 'cover post not published' });

    // Scheduled: still off until the post goes out.
    await sql(`UPDATE "Post" SET "publishedAt" = NOW() + interval '1 day' WHERE id = ${coverId}`);
    expect(await status()).toMatchObject({ live: false, skipReason: 'cover post not published' });

    await sql(`UPDATE "Post" SET "publishedAt" = NOW() - interval '1 day' WHERE id = ${coverId}`);
    expect(await status()).toMatchObject({ live: true, skipReason: null });

    await sql(`UPDATE "Post" SET availability = 'Private' WHERE id = ${coverId}`);
    expect(await status()).toMatchObject({ live: false, skipReason: 'cover post is private' });
  });

  it('keeps a card off the hero, and refuses to put it live, while a report lists its cover', async () => {
    const live = await enable(await create());
    const listed = await create({ title: 'Listed' });
    await sql(
      `INSERT INTO "CsamReport" ("userId", images) VALUES (${MOD}, '[${live.cover!.id}, ${
        listed.cover!.id
      }]')`
    );

    await expect(enable(listed)).rejects.toThrow(/cover hidden or not rated PG/);
    const views = await listSpotlightCards({ surface: 'Models', csamReview: true }, db);
    expect(views.find((card) => card.id === live.id)).toMatchObject({
      live: false,
      skipReason: 'cover hidden or not rated PG',
    });
    expect(await getSpotlightCards({ surface: 'Models', music: true }, db)).toEqual([]);
  });

  it('withholds a report-listed cover from a moderator without the CSAM grant', async () => {
    const card = await create();
    await sql(`INSERT INTO "CsamReport" ("userId", images) VALUES (${MOD}, '[${card.cover!.id}]')`);

    const without = await listSpotlightCards({ surface: 'Models', csamReview: false }, db);
    expect(without.find((view) => view.id === card.id)?.cover).toBeNull();
    const granted = await listSpotlightCards({ surface: 'Models', csamReview: true }, db);
    expect(granted.find((view) => view.id === card.id)?.cover).toMatchObject({
      id: card.cover!.id,
    });
  });

  it('skips a row whose stored link was written past the service', async () => {
    const live = await enable(await create());
    await sql(`UPDATE "LandingSpotlightCard" SET href = '//evil.example' WHERE id = ${live.id}`);

    expect(await getSpotlightCards({ surface: 'Models', music: true }, db)).toEqual([]);
  });

  it('shows no Music cards to a viewer without the music flag', async () => {
    await enable(await create({ surface: 'Music', title: 'Song' }));
    await vi.waitFor(async () => expect(await shown('Music')).toEqual(['Song']));
    expect(await getSpotlightCards({ surface: 'Music', music: false }, db)).toEqual([]);
  });

  it('shows at most 7 live cards, in position order', async () => {
    for (let n = 0; n < 8; n++) await enable(await create({ title: `Card ${n}` }));

    // Each create goes first, so the last one created leads.
    expect(await shown()).toEqual([
      'Card 7',
      'Card 6',
      'Card 5',
      'Card 4',
      'Card 3',
      'Card 2',
      'Card 1',
    ]);
  });
});

describe('taking cards off and ordering them', () => {
  it('lets an agent take a live card off the hero', async () => {
    const live = await enable(await create());
    await vi.waitFor(async () => expect(await shown()).toEqual(['Launch week']));

    const off = await disableSpotlightCard({ id: live.id }, { csamReview: false }, { db });

    expect(off).toMatchObject({ enabled: false, live: false, heroPosition: null });
    await vi.waitFor(async () => expect(await shown()).toEqual([]));
  });

  it('puts the ids a session sends first, in that order, and keeps the rest after them', async () => {
    const a = await enable(await create({ title: 'A' }));
    const b = await enable(await create({ title: 'B' }));
    await enable(await create({ title: 'C' }));
    await vi.waitFor(async () => expect(await shown()).toEqual(['C', 'B', 'A']));

    await reorderSpotlightCards(
      { surface: 'Models', orderedIds: [a.id, b.id] },
      { caller: SESSION },
      { db }
    );

    await vi.waitFor(async () => expect(await shown()).toEqual(['A', 'B', 'C']));
    const list = await listSpotlightCards({ surface: 'Models', csamReview: false }, db);
    expect(list.map((card) => [card.title, card.heroPosition])).toEqual([
      ['A', 1],
      ['B', 2],
      ['C', 3],
    ]);
  });
});

describe('what an agent may not do to a live card', () => {
  it('refuses its delete and reorder, which a session may do', async () => {
    const live = await enable(await create());
    const other = await create();

    await expect(deleteSpotlightCard({ id: live.id }, { caller: AGENT }, { db })).rejects.toThrow(
      /live/
    );
    await expect(
      reorderSpotlightCards({ surface: 'Models', orderedIds: [live.id] }, { caller: AGENT }, { db })
    ).rejects.toThrow(/signed-in moderator session/);

    await deleteSpotlightCard({ id: other.id }, { caller: AGENT }, { db });
    await deleteSpotlightCard({ id: live.id }, { caller: SESSION }, { db });
    expect(await listSpotlightCards({ surface: 'Models', csamReview: false }, db)).toEqual([]);
  });
});

describe('the cover', () => {
  it('takes an existing image only when a moderator or the official account uploaded it', async () => {
    await expect(create({ cover: await seedImage({ userId: CREATOR }) })).rejects.toThrow(
      /not uploaded by a moderator or the official account/
    );
    expect(await create({ cover: await seedImage({ userId: OFFICIAL }) })).toMatchObject({
      live: false,
    });
  });
});

// The song rules: docs/features/music.md, Featured.
describe('the song of a Music card', () => {
  /** Any member's public song in a published post, as v1 featured them. */
  const seedSong = async () => {
    const song = await seedImage({ userId: CREATOR, type: 'audio' });
    await sql(
      `INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (${song.id}, ${CREATOR}, NOW() - interval '1 day')`
    );
    await sql(`UPDATE "Image" SET "postId" = ${song.id} WHERE id = ${song.id}`);
    return song;
  };
  const status = async (id: number) =>
    (await listSpotlightCards({ surface: 'Music', csamReview: false }, db)).find(
      (c) => c.id === id
    );

  it('gives the hero the song to play, and drops it when the card clears it', async () => {
    const song = await seedSong();
    const card = await enable(await create({ surface: 'Music', songId: song.id }));
    expect(card.songId).toBe(song.id);
    expect(await getSpotlightCards({ surface: 'Music', music: true }, db)).toMatchObject([
      { id: card.id, songId: song.id },
    ]);

    const cleared = await enable(
      await updateSpotlightCard({ id: card.id, songId: null }, AS_MOD, { db })
    );
    expect(cleared.songId).toBeNull();
    expect(await getSpotlightCards({ surface: 'Music', music: true }, db)).toMatchObject([
      { id: card.id, songId: null },
    ]);
  });

  it('takes a song only on a Music card, and only a posted audio image, saving nothing otherwise', async () => {
    const song = await seedSong();
    const cardCount = () => harness.prisma.landingSpotlightCard.count();
    const before = await cardCount();
    await expect(create({ songId: song.id })).rejects.toThrow(/only on a Music card/);
    const picture = await seedImage({ userId: CREATOR });
    await expect(create({ surface: 'Music', songId: picture.id })).rejects.toThrow(/not a song/);
    await expect(create({ surface: 'Music', songId: 999999 })).rejects.toThrow(/not found/);
    const unposted = await seedImage({ userId: CREATOR, type: 'audio' });
    await expect(create({ surface: 'Music', songId: unposted.id })).rejects.toThrow(/in no post/);
    expect(await cardCount()).toBe(before);

    const music = await enable(await create({ surface: 'Music', title: 'Kept' }));
    await expect(
      updateSpotlightCard({ id: music.id, songId: picture.id, title: 'Changed' }, AS_MOD, { db })
    ).rejects.toThrow(/not a song/);
    expect(await status(music.id)).toMatchObject({ title: 'Kept', enabled: true, songId: null });

    const models = await create();
    await expect(
      updateSpotlightCard({ id: models.id, songId: song.id }, AS_MOD, { db })
    ).rejects.toThrow(/only on a Music card/);
  });

  it('keeps a card off the hero, and refuses to put it live, while its song is not public', async () => {
    const song = await seedSong();
    const card = await enable(await create({ surface: 'Music', songId: song.id }));
    expect(await status(card.id)).toMatchObject({ live: true, skipReason: null });

    await sql(`UPDATE "Image" SET "nsfwLevel" = 4 WHERE id = ${song.id}`);
    expect(await status(card.id)).toMatchObject({
      live: false,
      skipReason: 'song hidden or not rated PG',
    });
    await sql(`UPDATE "Image" SET "nsfwLevel" = 1 WHERE id = ${song.id}`);

    await sql(`INSERT INTO "CsamReport" ("userId", images) VALUES (${MOD}, '[${song.id}]')`);
    expect(await status(card.id)).toMatchObject({
      live: false,
      skipReason: 'song hidden or not rated PG',
    });
    await sql(`DELETE FROM "CsamReport"`);

    await sql(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = ${song.id}`);
    expect(await status(card.id)).toMatchObject({
      live: false,
      skipReason: 'song post not published',
    });
    const edited = await updateSpotlightCard({ id: card.id, title: 'Edited' }, AS_MOD, { db });
    await expect(enable(edited)).rejects.toThrow(/song post not published/);

    await sql(
      `UPDATE "Post" SET "publishedAt" = NOW() - interval '1 day', availability = 'Private' WHERE id = ${song.id}`
    );
    expect(await status(card.id)).toMatchObject({
      live: false,
      skipReason: 'song post is private',
    });
  });
});

describe('the CSAM grant', () => {
  it('comes from the csamReports flag and nothing else', () => {
    expect(spotlightCsamReview({ csamReports: true })).toEqual({ csamReview: true });
    expect(spotlightCsamReview({ csamReports: false })).toEqual({ csamReview: false });
    expect(spotlightCsamReview({})).toEqual({ csamReview: false });
    expect(
      spotlightCsamReview({ moderator: true, isModerator: true } as { csamReports?: boolean })
    ).toEqual({ csamReview: false });
  });
});

describe('a failed read', () => {
  it('serves an empty hero when the cards cannot be read', async () => {
    await enable(await create());
    const findMany = vi
      .spyOn(harness.prisma.landingSpotlightCard, 'findMany')
      .mockRejectedValue(new Error('db down'));
    try {
      installFakeCacheRedis();
      expect(await getSpotlightCards({ surface: 'Models', music: true }, db)).toEqual([]);
    } finally {
      findMany.mockRestore();
    }
  });

  it('still serves the cards when the cache is down, reading them straight from the database', async () => {
    await enable(await create());
    (redisMock.redis.packed.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('down'));

    expect(await shown()).toEqual(['Launch week']);
  });
});

describe('each surface its own hero', () => {
  it('caches Models and Music apart, and a Music write reaches Music readers', async () => {
    await enable(await create({ title: 'Model card' }));
    await vi.waitFor(async () => expect(await shown('Models')).toEqual(['Model card']));
    expect(await shown('Music')).toEqual([]);

    await enable(await create({ surface: 'Music', title: 'Song card' }));
    await vi.waitFor(async () => expect(await shown('Music')).toEqual(['Song card']));
    expect(await shown('Models')).toEqual(['Model card']);
  });
});

describe('a failed cache refresh after the write', () => {
  it('answers 503 naming the created card, so a retry updates it instead of creating another', async () => {
    const cover = await seedImage();
    (redisMock.redis.packed.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('down'));

    const error = await createSpotlightCard(input({ cover }), AS_MOD, { db }).catch((e) => e);

    const [row] = await harness.prisma.landingSpotlightCard.findMany();
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(error.message).toContain(`update to id ${row.id}`);
  });
});

describe('card links', () => {
  // The hero is shown to every visitor: only a site path or an https URL to a named host.
  it.each([
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r\\evil.example',
    'https://user@evil.example',
    'javascript:alert(1)',
    'http://example.com',
  ])('refuses %j as a card or button link', (href) => {
    expect(createSpotlightCardSchema.safeParse(fields({ href })).success).toBe(false);
    expect(
      createSpotlightCardSchema.safeParse(fields({ buttons: [{ label: 'Go', href }] })).success
    ).toBe(false);
  });

  it('accepts a site path and an https URL', () => {
    expect(input({ href: '/music?sort=new' }).href).toBe('/music?sort=new');
    expect(input({ href: 'https://example.com/a' }).href).toBe('https://example.com/a');
  });
});
