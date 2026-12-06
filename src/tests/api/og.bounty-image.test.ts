import { PGlite } from '@electric-sql/pglite';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { peopleBrowsingTagIds } from '@civitai/shared';
import { VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/**
 * A bounty's share card shows only an image a signed-out visitor is served on the bounty page.
 * Image rows live in an in-process Postgres.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.hoisted(() => {
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
});

// The card fetches its cover over HTTP; the URLs it asks for name the image it picked.
const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response(null, { status: 404 }));
vi.stubGlobal('fetch', fetchMock);

import handler from '~/pages/api/og';

// bounty id → its images, in insert order
const BLOCKED_FOR = 1;
const UNRATED = 2;
const CLEAN = 3;
const TOS_VIOLATION = 4;
const BLOCKED_THEN_CLEAN = 5;
const REPORT_LISTED = 6;
const POI_FIRST = 7;
const PEOPLE_TAG_FIRST = 8;
const TWO_CLEAN = 9;
const PG13_FIRST = 10;
const PEOPLE_TAG = peopleBrowsingTagIds[0];
const rows = [
  { id: 11, bountyId: BLOCKED_FOR, url: 'img-blocked', blockedFor: 'tos' },
  { id: 12, bountyId: UNRATED, url: 'img-unrated', nsfwLevel: 0 },
  { id: 13, bountyId: CLEAN, url: 'img-clean' },
  { id: 14, bountyId: TOS_VIOLATION, url: 'img-tos', tosViolation: true },
  { id: 15, bountyId: BLOCKED_THEN_CLEAN, url: 'img-first-blocked', blockedFor: 'tos' },
  { id: 16, bountyId: BLOCKED_THEN_CLEAN, url: 'img-second-clean' },
  { id: 17, bountyId: REPORT_LISTED, url: 'img-listed' },
  // The signed-out page's browsing rules hide a POI image and a people-tagged one.
  { id: 21, bountyId: POI_FIRST, url: 'img-poi', poi: true },
  { id: 22, bountyId: POI_FIRST, url: 'img-after-poi' },
  { id: 31, bountyId: PEOPLE_TAG_FIRST, url: 'img-people', tags: [PEOPLE_TAG] },
  { id: 32, bountyId: PEOPLE_TAG_FIRST, url: 'img-after-people' },
  // Inserted out of id order, so an unordered read returns the higher id first.
  { id: 42, bountyId: TWO_CLEAN, url: 'img-higher-id' },
  { id: 41, bountyId: TWO_CLEAN, url: 'img-lower-id' },
  // A signed-out visitor is served PG only.
  { id: 51, bountyId: PG13_FIRST, url: 'img-pg-thirteen', nsfwLevel: 2 },
  { id: 52, bountyId: PG13_FIRST, url: 'img-after-pg-thirteen' },
].map((r) => ({
  userId: 5,
  type: 'image',
  width: 10,
  height: 10,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  needsReview: null,
  blockedFor: null as string | null,
  tosViolation: false,
  minor: false,
  poi: false,
  tags: [] as number[],
  modelRestricted: false,
  ...r,
}));

beforeAll(async () => {
  const db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int, url text, type text, width int, height int,
      "nsfwLevel" int, ingestion "ImageIngestionStatus", "needsReview" text, "blockedFor" text,
      "tosViolation" boolean, minor boolean, "modelRestricted" boolean NOT NULL,
      "acceptableMinor" boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean NOT NULL);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
    CREATE TABLE "CsamReport" (id serial PRIMARY KEY, images jsonb NOT NULL DEFAULT '[]');
    INSERT INTO "CsamReport" (images) VALUES ('[{"id": 17}]');
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
  for (const r of rows) {
    await db.query(
      'INSERT INTO "Image" VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, false, $14)',
      [
        r.id,
        r.userId,
        r.url,
        r.type,
        r.width,
        r.height,
        r.nsfwLevel,
        r.ingestion,
        r.needsReview,
        r.blockedFor,
        r.tosViolation,
        r.minor,
        r.modelRestricted,
        r.poi,
      ]
    );
    for (const tagId of r.tags)
      await db.query('INSERT INTO "TagsOnImageDetails" VALUES ($1, $2, false)', [r.id, tagId]);
    await db.query('INSERT INTO "ImageConnection" VALUES ($1, $2, $3)', [
      r.id,
      r.bountyId,
      'Bounty',
    ]);
  }
  const raw = pgliteRaw(db);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(raw.queryRaw);
  // Answered from the same rows, so a card that goes back to a Prisma read with a looser filter
  // picks the image that filter lets through and fails the cases below, rather than finding none.
  (
    dbMock.dbRead.imageConnection.findFirst as unknown as ReturnType<typeof vi.fn>
  ).mockImplementation(
    async ({ where }: { where: { entityId: number; image?: Record<string, unknown> } }) => {
      const row = rows.find(
        (r) =>
          r.bountyId === where.entityId &&
          Object.entries(where.image ?? {}).every(([k, v]) => r[k as keyof typeof r] === v)
      );
      return row ? { image: row } : null;
    }
  );
});

beforeEach(() => {
  fetchMock.mockClear();
  dbMock.dbRead.bounty.findFirst.mockResolvedValue({
    name: 'B',
    description: '',
    user: { username: 'u' },
  });
  dbMock.dbRead.bountyMetric.findFirst.mockResolvedValue(null);
});

const cardImage = async (bountyId: number, headers: Record<string, string> = {}) => {
  const res = {
    status: vi.fn(() => res),
    setHeader: vi.fn(() => res),
    send: vi.fn(() => res),
    json: vi.fn(() => res),
    end: vi.fn(() => res),
  } as unknown as NextApiResponse;
  await handler(
    {
      method: 'GET',
      query: { type: 'bounty', id: String(bountyId) },
      headers,
    } as unknown as NextApiRequest,
    res
  );
  // A URL can name the image more than once.
  return [
    ...new Set(fetchMock.mock.calls.flatMap(([url]) => String(url).match(/img-[a-z-]+/g) ?? [])),
  ];
};

describe('/api/og?type=bounty image', () => {
  it('shows a scanned, rated, unblocked image (control)', async () => {
    expect(await cardImage(CLEAN)).toEqual(['img-clean']);
  });

  it.each([
    ['carries a block reason', BLOCKED_FOR],
    ['is unrated', UNRATED],
    ['violates the ToS', TOS_VIOLATION],
    // The bounty search index's exclusion.
    ['is listed on a report', REPORT_LISTED],
  ])('shows no image that %s', async (_, bountyId) => {
    expect(await cardImage(bountyId)).toEqual([]);
  });

  it('passes over a blocked image to a servable one on the same bounty', async () => {
    expect(await cardImage(BLOCKED_THEN_CLEAN)).toEqual(['img-second-clean']);
  });

  it.each([
    ['a POI image', POI_FIRST, 'img-after-poi'],
    ['a people-tagged image', PEOPLE_TAG_FIRST, 'img-after-people'],
    ['a PG13 image', PG13_FIRST, 'img-after-pg-thirteen'],
  ])('passes over %s the signed-out page hides', async (_, bountyId, shown) => {
    expect(await cardImage(bountyId)).toEqual([shown]);
  });

  it("picks the first of two servable images in the page's order", async () => {
    expect(await cardImage(TWO_CLEAN)).toEqual(['img-lower-id']);
  });

  it.each([
    ['a moderator rated PG13', 2],
    ['a moderator rated R', 4],
    ['a moderator rated X', 8],
  ])('shows no image for a bounty flagged above PG that %s', async (_, moderatorNsfwLevel) => {
    dbMock.dbRead.bounty.findFirst.mockResolvedValue({
      name: 'B',
      description: '',
      nsfw: true,
      moderatorNsfwLevel,
      user: { username: 'u' },
    });
    expect(await cardImage(CLEAN)).toEqual([]);
  });

  it('shows the image of a flagged bounty a moderator rated PG (control)', async () => {
    dbMock.dbRead.bounty.findFirst.mockResolvedValue({
      name: 'B',
      description: '',
      nsfw: true,
      moderatorNsfwLevel: 1,
      user: { username: 'u' },
    });
    expect(await cardImage(CLEAN)).toEqual(['img-clean']);
  });

  // The bounty page 404s where the 'bounties' flag is off.
  it('shows no image on a domain without bounties', async () => {
    expect(await cardImage(CLEAN, { host: 'civitai.com' })).toEqual([]);
  });

  it('shows the image on a domain with bounties (control)', async () => {
    expect(await cardImage(CLEAN, { host: 'civitai.red' })).toEqual(['img-clean']);
  });

  // The card is cached publicly, so a crawler's pick is what every visitor sees.
  it('passes over a PG13 image for a verified crawler on a mature domain', async () => {
    expect(
      await cardImage(PG13_FIRST, { host: 'civitai.red', [VERIFIED_BOT_HEADER]: 'googlebot' })
    ).toEqual(['img-after-pg-thirteen']);
  });

  it('shows a PG image for a verified crawler on a mature domain (control)', async () => {
    expect(
      await cardImage(CLEAN, { host: 'civitai.red', [VERIFIED_BOT_HEADER]: 'googlebot' })
    ).toEqual(['img-clean']);
  });
});
