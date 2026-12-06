import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootLabelStore,
  IMAGE_PHASH_MIGRATION,
  LISTED_IDS_MIGRATION,
  V3_HELD_PROBE_MIGRATION,
  V3_SHADOW_MIGRATION,
} from './label-store.fixture';

/**
 * `label_store.v3_image_held` as 20280108120200 redefines it (labelStoreV3HeldSql, probing per image) against the
 * definition it replaces (labelStoreHeldSql, as 20280103120000 applied it), over images that each hold, or nearly
 * hold, through one leg the probe rewrote: an own or same-url listing, a listed moderator delete, a listed pHash twin
 * on the url, and each pHash-twin source.
 */

const db = { pg: null as unknown as PGlite };

/** The held view's body as 20280103120000 wrote it, renamed. */
function oldHeldView() {
  const sql = readFileSync(V3_SHADOW_MIGRATION, 'utf8');
  const from = sql.indexOf('CREATE OR REPLACE VIEW label_store.v3_image_held AS');
  const to = sql.indexOf('FROM public."Image" img;', from);
  return (
    sql.slice(from, to).replace('label_store.v3_image_held', 'label_store.v3_image_held_old') +
    'FROM public."Image" img;'
  );
}

// [id, url, pHash, userId, needsReview, blockedFor]; every image is clean unless a row below holds it.
const IMAGES: [number, string, number | null, number, string | null, string | null][] = [
  [1, 'u1', null, 5, null, null], // control: nothing holds it
  [10, 'u10', null, 5, null, null], // listed as {"id": 10}
  [11, 'u11', null, 5, null, null], // listed bare
  [12, 'u12', null, 5, null, null], // listed as a string
  [13, 'u13', null, 5, null, null], // listed zero-padded, "013"
  [14, 'u14', null, 5, null, null], // listed as 14.0: not a digit string, so not listed
  [33, 'u33', null, 5, null, null], // a moderator delete on its url is listed, zero-padded
  [35, 'u35', null, 5, null, null], // a moderator delete on its url is up for CSAM review
  [20, 'u20', null, 5, null, null], // a listed image shares its url
  [21, 'u20', null, 5, null, null],
  [30, 'u30', null, 5, null, null], // a listed moderator delete shares its url
  [40, 'u40', null, 5, null, null], // an image on its url has the pHash of a listed image
  [41, 'u40', 400, 5, null, null],
  [42, 'u42', 400, 5, null, null], // listed, on its own url
  [43, 'u43', null, 5, null, null], // control: a url image shares a pHash with an unlisted image
  [44, 'u43', 401, 5, null, null],
  [45, 'u45', 401, 5, null, null],
  [50, 'u50', 500, 5, null, null], // twin of an image in the CSAM queue
  [51, 'u51', 500, 5, 'csam', null],
  [52, 'u52', 520, 5, null, null], // twin of an image blocked for CSAM in a comma list
  [53, 'u53', 520, 5, null, 'TOS, csam'],
  [54, 'u54', 540, 5, null, null], // control: twin of an image blocked for csamish
  [55, 'u55', 540, 5, null, 'TOS, csamish'],
  [56, 'u56', 560, 5, null, null], // twin of an image whose owner a report names
  [57, 'u57', 560, 31, null, null],
  [58, 'u58', 580, 5, null, null], // twin of an image whose owner a report names as secondary user
  [59, 'u59', 580, 32, null, null],
  [60, 'u60', 600, 5, null, null], // control: twin of an image of the placeholder owner
  [61, 'u61', 600, -1, null, null],
  [62, 'u62', 620, 5, null, null], // twin of an image under a CSAM hold
  [63, 'u63', 620, 5, null, null],
  [64, 'u64', 640, 5, null, null], // twin of an image with a CSAM scan flag
  [65, 'u65', 640, 5, null, null],
  [66, 'u66', 660, 5, null, null], // twin of an image with a moderator CSAM vote
  [67, 'u67', 660, 5, null, null],
  [68, 'u68', 680, 5, null, null], // control: twin of an image with another vote
  [69, 'u69', 680, 5, null, null],
  [70, 'u70', 700, 5, null, null], // twin of a listed image
  [71, 'u71', 700, 5, null, null],
  [72, 'u72', 720, 5, null, null], // a CSAM hash block on its pHash
  [74, 'u74', 740, 5, null, null], // control: a hash block for another reason
];

/** What each image must read, so a parity of two broken views cannot pass. */
const HELD = [
  10, 11, 12, 13, 20, 21, 30, 33, 35, 40, 41, 42, 50, 51, 52, 53, 56, 57, 58, 59, 62, 63, 64, 65,
  66, 67, 70, 71, 72,
];

beforeAll(async () => {
  db.pg = await PGlite.create();
  await bootLabelStore(db.pg);
  await db.pg.exec(
    `SET search_path = pg_catalog, public, pg_temp; ${oldHeldView()} RESET search_path;`
  );
  for (const [id, url, pHash, userId, needsReview, blockedFor] of IMAGES)
    await db.pg.query(
      `INSERT INTO "Image" (id, url, "pHash", "userId", "needsReview", "blockedFor") VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, url, pHash, userId, needsReview, blockedFor]
    );
  await db.pg.exec(`
    INSERT INTO "CsamReport" ("userId", images, details) VALUES
      (NULL, '[{"id": 10}, 11, "12", "013", 14.0, {"id": 21}, {"id": 31}, {"id": 42}, {"id": 71}, "034", "abc", {"id": null}]', '{}'),
      (31, '[]', '{"secondaryUserId": 32}'),
      (-1, '[]', '{}');
    INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "csamReview") VALUES (31, 'u30', false), (34, 'u33', false), (36, 'u35', true);
    INSERT INTO "ScanLabelItem" (id, "imageId", "voidReason") VALUES (1, 63, 'csam-hold'), (2, 65, NULL), (3, 67, NULL), (4, 69, NULL);
    INSERT INTO "ScanLabelFlag" ("itemId", source, "flaggerVersion", "workflowId", "flaggedAt", snapshot)
      VALUES (2, 's', 'v', 'w2', now(), '{"csam": "true"}');
    INSERT INTO "ScanLabelVote" ("itemId", "userId", block, reason) VALUES (3, 1, true, 'csam-realistic'), (4, 1, true, 'tos');
    INSERT INTO "BlockedImage" (hash, reason) VALUES (720, 'CSAM'), (740, 'TOS');
  `);
});

afterAll(async () => {
  await db.pg.close();
});

const read = async (view: string) =>
  (
    await db.pg.query<{ imageId: number; notHeld: boolean }>(
      `SELECT "imageId", "notHeld" FROM label_store.${view} ORDER BY "imageId"`
    )
  ).rows;

const heldIds = (rows: { imageId: number; notHeld: boolean }[]) =>
  rows.filter((r) => !r.notHeld).map((r) => r.imageId);

describe('label_store.v3_image_held, probing per image', () => {
  it('holds exactly the images the definition it replaces holds', async () => {
    const [before, after] = [await read('v3_image_held_old'), await read('v3_image_held')];
    expect(after).toHaveLength(IMAGES.length);
    expect(heldIds(before)).toEqual(HELD);
    expect(heldIds(after)).toEqual(HELD);
    expect(after).toEqual(before);
  });

  // The red control: a listing index that misses the {"id": n} form. The parity above must see it.
  it('tells a probe that misses an {"id": n} listing apart from the old definition', async () => {
    const original = readFileSync(LISTED_IDS_MIGRATION, 'utf8');
    const broken = original.replace(
      "CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END",
      "CASE jsonb_typeof(le) WHEN 'object' THEN NULL ELSE le #>> '{}' END"
    );
    expect(broken).not.toBe(original);
    await db.pg.exec(broken.replaceAll(' CONCURRENTLY', ''));
    await db.pg.exec('REINDEX INDEX "CsamReport_listed_ids_idx"');
    try {
      const after = heldIds(await read('v3_image_held'));
      const missed = heldIds(await read('v3_image_held_old')).filter((id) => !after.includes(id));
      expect(missed).toEqual([10, 20, 21, 30, 40, 41, 42, 70, 71]);
    } finally {
      await db.pg.exec(original.replaceAll(' CONCURRENTLY', ''));
      await db.pg.exec('REINDEX INDEX "CsamReport_listed_ids_idx"');
    }
    expect(heldIds(await read('v3_image_held'))).toEqual(HELD);
  });
});

// Without a valid "Image_pHash_idx" the probing view reads the whole of "Image" per call, slower than the view it
// replaces: the migration must refuse to apply and leave the view as it was.
describe('20280108120200 without a valid "Image_pHash_idx"', () => {
  const definition = async () =>
    (
      await db.pg.query<{ def: string }>(
        `SELECT pg_get_viewdef('label_store.v3_image_held'::regclass) AS def`
      )
    ).rows[0].def;
  const probe = readFileSync(V3_HELD_PROBE_MIGRATION, 'utf8');

  it('applies once the index is valid (the control)', async () => {
    await expect(db.pg.exec(probe)).resolves.toBeDefined();
  });

  it.each([
    ['missing', 'DROP INDEX "Image_pHash_idx"'],
    ['missing on CsamReport', 'DROP INDEX "CsamReport_listed_ids_idx"'],
    [
      'invalid',
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '"Image_pHash_idx"'::regclass`,
    ],
    [
      'invalid on CsamReport',
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '"CsamReport_listed_ids_idx"'::regclass`,
    ],
    [
      'on the wrong table',
      `DROP INDEX "Image_pHash_idx"; CREATE INDEX "Image_pHash_idx" ON "CsamReport" ("userId")`,
    ],
  ])('refuses when the index is %s, and keeps the old view', async (_label, breakIndex) => {
    // Stand the old view back up, so a refused apply has something to keep.
    const old = readFileSync(V3_SHADOW_MIGRATION, 'utf8');
    const from = old.indexOf('SET search_path = pg_catalog, public, pg_temp;');
    await db.pg.exec(
      old.slice(from, old.indexOf('RESET search_path;', from)) + 'RESET search_path;'
    );
    const before = await definition();
    expect(before).not.toContain('csam_report_listed_ids');
    await db.pg.exec(breakIndex);
    try {
      // psql without ON_ERROR_STOP runs on past the raise: the statements after it must fail too.
      const rest = probe.indexOf('SET search_path');
      await expect(db.pg.exec(probe.slice(0, rest))).rejects.toThrow(/is missing or not valid/);
      await expect(db.pg.exec(probe.slice(rest))).rejects.toThrow(/current transaction is aborted/);
      await db.pg.exec('ROLLBACK');
      expect(await definition()).toBe(before);
    } finally {
      await db.pg.exec('DROP INDEX IF EXISTS "Image_pHash_idx"');
      await db.pg.exec('DROP INDEX IF EXISTS "CsamReport_listed_ids_idx"');
      await db.pg.exec(readFileSync(LISTED_IDS_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
      await db.pg.exec(readFileSync(IMAGE_PHASH_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
      await db.pg.exec(probe);
    }
  });
});

// "CsamReport_listed_ids_idx" stores what csam_report_listed_ids returned when each row was indexed. A new body
// without a REINDEX leaves old listings in the index, so a listed image reads as not held: fail-open. This pins which
// migrations define it, and its body, so that change cannot land unnoticed.
describe('public.csam_report_listed_ids', () => {
  it('keeps the body "CsamReport_listed_ids_idx" was built from', () => {
    const dir = path.dirname(path.dirname(LISTED_IDS_MIGRATION));
    const defines =
      /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:"?public"?\.)?"?csam_report_listed_ids"?\s*\(/i;
    const defining = readdirSync(dir)
      .filter((m) => existsSync(path.join(dir, m, 'migration.sql')))
      .sort()
      .reverse()
      .filter((m) => defines.test(readFileSync(path.join(dir, m, 'migration.sql'), 'utf8')));
    const reindex =
      'The same migration must REINDEX INDEX CONCURRENTLY "CsamReport_listed_ids_idx" after the new body, or listed ' +
      'images read as not held.';
    expect(defining, `A migration redefines csam_report_listed_ids. ${reindex}`).toEqual([
      path.basename(path.dirname(LISTED_IDS_MIGRATION)),
    ]);
    const newest = readFileSync(path.join(dir, defining[0], 'migration.sql'), 'utf8');
    const from = newest.search(defines);
    const body = newest.slice(from, newest.indexOf('$$;', from) + 3);
    expect(
      createHash('sha256').update(body).digest('hex'),
      `csam_report_listed_ids changed. ${reindex} Update this hash only alongside that REINDEX.`
    ).toBe('fade371b3e4decbb8c0dc34d85e2e586e8de29a8ca7b3da985390e1040a523e7');
  });
});
