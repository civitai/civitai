import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { childBrowsingTagIds } from '@civitai/shared';
import {
  buildPHashTwinSql,
  gateKept,
  nonImageIds,
  parseExcludedTagIds,
} from '~/server/services/curation-gate';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// "KnightsImageGate" is a view over many tables; here it is a table holding its answers, so the
// test is about what the selector reads from it, not how the view computes them.
const CONTROL = 1; // passes both columns, no tags: kept
const NOT_LASTING = 2;
const NOT_MOD_REVIEW = 3;
const NO_GATE_ROW = 4;
const CHILD_TAGGED = 5; // passes both columns, carries an enabled child-browsing tag: kept
const PRIVATE_TAGGED = 6;
const DISABLED_TAG = 7; // a disabled private tag does not count: kept
const PRIVATE_TAG = 900001; // synthetic
const LATER_BATCH = 1000; // kept; read in a later batch than the rest
const PHASH_TWIN = 8; // passes the gate, but shares its pHash with a CSAM-held image: not kept
const HELD = 9; // the held original (no gate row)

let db: PGlite;
const query = async (q: Prisma.Sql) =>
  (await db.query<{ imageId: number }>(q.text, q.values as unknown[])).rows;

beforeAll(async () => {
  db = new PGlite();
  const child = childBrowsingTagIds[0];
  await db.exec(`
    CREATE TABLE "KnightsImageGate" (
      "imageId" int PRIMARY KEY, "skillCheckLasting" boolean NOT NULL, "modReviewContent" boolean NOT NULL
    );
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, type "MediaType" NOT NULL DEFAULT 'image', "pHash" bigint,
      "userId" int NOT NULL DEFAULT 5, "needsReview" text, "blockedFor" text,
      ingestion text NOT NULL DEFAULT 'Scanned'
    );
    INSERT INTO "Image" (id, type, "pHash") VALUES (${CONTROL}, 'image', 11), (101, 'video', NULL),
      (102, 'audio', NULL), (${NOT_LASTING}, 'image', 12), (${NOT_MOD_REVIEW}, 'image', 13),
      (${CHILD_TAGGED}, 'image', 15), (${PRIVATE_TAGGED}, 'image', 16), (${DISABLED_TAG}, 'image', 17),
      (${LATER_BATCH}, 'image', 18), (${PHASH_TWIN}, 'image', 77);
    INSERT INTO "Image" (id, "pHash", "needsReview") VALUES (${HELD}, 77, 'csam');
    -- The other tables heldPHashTwinSql reads; empty here.
    CREATE TABLE "BlockedImage" (hash bigint PRIMARY KEY, reason text NOT NULL);
    CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb NOT NULL DEFAULT '[]', details jsonb);
    CREATE TABLE "ScanLabelItem" (id int PRIMARY KEY, "imageId" int NOT NULL, "voidReason" text);
    CREATE TABLE "ScanLabelFlag" ("itemId" int NOT NULL, snapshot jsonb);
    CREATE TABLE "ScanLabelVote" ("itemId" int NOT NULL, reason text);
    CREATE TABLE "TagsOnImageDetails" ("imageId" int NOT NULL, "tagId" int NOT NULL, disabled boolean NOT NULL);
    INSERT INTO "KnightsImageGate" VALUES
      (${CONTROL}, true, true), (${NOT_LASTING}, false, true), (${NOT_MOD_REVIEW}, true, false),
      (${CHILD_TAGGED}, true, true), (${PRIVATE_TAGGED}, true, true), (${DISABLED_TAG}, true, true),
      (${LATER_BATCH}, true, true), (${PHASH_TWIN}, true, true);
    INSERT INTO "TagsOnImageDetails" VALUES
      (${CHILD_TAGGED}, ${child}, false), (${PRIVATE_TAGGED}, ${PRIVATE_TAG}, false),
      (${DISABLED_TAG}, ${PRIVATE_TAG}, true);
  `);
});

afterAll(async () => {
  await db?.close();
});

describe('gateKept', () => {
  const all = [
    CONTROL,
    NOT_LASTING,
    NOT_MOD_REVIEW,
    NO_GATE_ROW,
    CHILD_TAGGED,
    PRIVATE_TAGGED,
    DISABLED_TAG,
  ];

  it('keeps only ids passing both gate columns with no enabled private tag', async () => {
    const kept = await gateKept(all, [PRIVATE_TAG], query);
    expect([...kept].sort((a, b) => a - b)).toEqual([CONTROL, CHILD_TAGGED, DISABLED_TAG]);
  });

  it('applies the private tag list only when given (the control for the private leg)', async () => {
    const kept = await gateKept(all, [], query);
    expect([...kept].sort((a, b) => a - b)).toEqual([
      CONTROL,
      CHILD_TAGGED,
      PRIVATE_TAGGED,
      DISABLED_TAG,
    ]);
  });

  // Decided by the moderation lead: this gate takes no action on the child-browsing tag (the candidate
  // query still refuses Image.minor). Don't add the tag back without the moderation lead.
  it('takes no action on the child-browsing tag: an otherwise servable image with it is kept', async () => {
    const kept = await gateKept([CHILD_TAGGED, PRIVATE_TAGGED], [PRIVATE_TAG], query);
    expect([...kept]).toEqual([CHILD_TAGGED]);
  });

  it('reads every batch, not only the first', async () => {
    const ids = [CONTROL, ...Array.from({ length: 250 }, (_, i) => 500 + i), LATER_BATCH];
    const kept = await gateKept(ids, [], query);
    expect([...kept].sort((a, b) => a - b)).toEqual([CONTROL, LATER_BATCH]);
  });

  // The gate view doesn't see a copy of held bytes under another url; auto-feature checks the pHash.
  it('finds a copy of a held image by pHash; the control is not one', async () => {
    const twins = await query(buildPHashTwinSql([CONTROL, PHASH_TWIN]));
    expect(twins).toEqual([{ imageId: PHASH_TWIN }]);
  });
});

describe('nonImageIds', () => {
  it('returns the video and audio ids, not the image (the control)', async () => {
    const got = await nonImageIds([CONTROL, 101, 102], query);
    expect([...got].sort((a, b) => a - b)).toEqual([101, 102]);
  });
});

describe('parseExcludedTagIds', () => {
  it('reads a comma list and refuses anything else', () => {
    expect(parseExcludedTagIds(' 3, 4,')).toEqual([3, 4]);
    expect(() => parseExcludedTagIds('3,x')).toThrow();
    expect(() => parseExcludedTagIds('none,3')).toThrow();
  });

  it("tells unset from an explicit 'none'", () => {
    expect(parseExcludedTagIds(undefined)).toBeNull();
    expect(parseExcludedTagIds(' , ')).toBeNull();
    expect(parseExcludedTagIds(' none ')).toEqual([]);
  });
});
