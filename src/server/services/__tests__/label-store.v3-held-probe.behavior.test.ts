import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { notCsamReportListedImageSql } from '@civitai/shared/held-media';
import {
  bootLabelStore,
  CSAM_REPORT_USER_IDX_MIGRATION,
  IMAGE_PHASH_MIGRATION,
  LISTED_IDS_MIGRATION,
  V3_HELD_PROBE_MIGRATION,
  V3_HELD_TWIN_PROBE_MIGRATION,
  V3_SHADOW_MIGRATION,
} from './label-store.fixture';

/**
 * `label_store.v3_image_held` as 20280108120200 redefines it and 20280108130200 regenerates it on the listing table
 * (labelStoreV3HeldSql, probing per image) against the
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

  // The red control: a listing table that misses the {"id": n} form. The parity above must see it.
  it('tells a probe that misses an {"id": n} listing apart from the old definition', async () => {
    const objectForm = `'10', '21', '31', '42', '71'`;
    await db.pg.exec(`
      ALTER TABLE "CsamReportListedImage" DISABLE TRIGGER "CsamReportListedImage_refuse_direct";
      DELETE FROM "CsamReportListedImage" WHERE "imageId" IN (${objectForm});
    `);
    try {
      const after = heldIds(await read('v3_image_held'));
      const missed = heldIds(await read('v3_image_held_old')).filter((id) => !after.includes(id));
      expect(missed).toEqual([10, 20, 21, 30, 40, 41, 42, 70, 71]);
    } finally {
      await db.pg.exec(`
        INSERT INTO "CsamReportListedImage" ("reportId", "imageId")
        SELECT r.id, x FROM "CsamReport" r, csam_report_image_listings(r.images) x
        WHERE x IN (${objectForm});
        ALTER TABLE "CsamReportListedImage" ENABLE ALWAYS TRIGGER "CsamReportListedImage_refuse_direct";
      `);
    }
    expect(heldIds(await read('v3_image_held'))).toEqual(HELD);
  });

  // The view's other listing legs also hold 13, so the parity above cannot see this leg alone; label-store-flags.test.ts
  // pins the view to this generated text.
  it('reads a zero-padded listing in its own not-listed leg, which the plain form does not', async () => {
    const listed = async (options: { probe?: boolean }) =>
      (
        await db.pg.query<{ id: number }>(
          `SELECT img.id FROM "Image" img WHERE NOT (${notCsamReportListedImageSql(
            'img',
            options
          )}) ORDER BY img.id`
        )
      ).rows.map((r) => r.id);
    expect(await listed({ probe: true })).toEqual([10, 11, 12, 13, 21, 42, 71]);
    expect(await listed({})).toEqual([10, 11, 12, 21, 42, 71]);
  });
});

/** The view a migration defines, renamed so it can be read beside the live one. */
function viewAs(migration: string, name: string, edit = (sql: string) => sql) {
  const sql = readFileSync(migration, 'utf8');
  const from = sql.indexOf('SET search_path = pg_catalog, public, pg_temp;');
  const body = sql.slice(from, sql.indexOf('RESET search_path;', from));
  const renamed = edit(body).replace(
    'VIEW label_store.v3_image_held AS',
    `VIEW label_store.${name} AS`
  );
  expect(renamed).not.toBe(body);
  return db.pg.exec(renamed + 'RESET search_path;');
}

/** A tiny seeded PRNG, so a fuzz failure reproduces from the seed it names. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 20280108120300 probes the twin owner's reports through "CsamReport_userId_idx" and "CsamReport_secondaryUserId_idx"
// instead of collecting every named user. Each row below is a twin pair: the candidate is clean, its twin's owner is
// named (or nearly named) by one report.
describe('label_store.v3_image_held, probing the twin owner per twin', () => {
  // [candidate id, twin owner, the report's "userId", the report's details]
  const PAIRS: [number, number, number | null, string][] = [
    [1001, 990000001, null, '{"secondaryUserId": 990000001}'], // a secondary user, canonical
    [1002, 7, null, '{"secondaryUserId": "007"}'], // zero-padded
    [1003, 8, null, '{"secondaryUserId": "000000000000000008"}'], // padded to 18 digits
    [1004, 9, null, '{"secondaryUserId": "0000000000000000009"}'], // 19 digits: names no one
    [1005, 0, null, '{"secondaryUserId": "00"}'], // user 0, padded
    [1006, 990000006, null, '{"secondaryUserId": "-990000006"}'], // negative: names no one
    [1007, 990000007, null, '{"secondaryUserId": "990000007.0"}'], // not a digit string: names no one
    [1008, 990000008, null, '{"secondaryUserId": " 990000008"}'], // not a digit string: names no one
    [1009, 990000009, 990000009, '{}'], // the report's subject
    [1010, 990000010, 990000011, '{"secondaryUserId": 990000012}'], // control: the report names other users
  ];
  const TWIN_HELD = [1001, 1002, 1003, 1005, 1009];

  beforeAll(async () => {
    await viewAs(V3_HELD_PROBE_MIGRATION, 'v3_image_held_120200');
    for (const [id, owner, reportUser, details] of PAIRS) {
      await db.pg.query(
        `INSERT INTO "Image" (id, url, "pHash", "userId") VALUES ($1, $2, $3, 5), ($4, $5, $3, $6)`,
        [id, `c${id}`, 900000 + id, id + 50000, `t${id}`, owner]
      );
      await db.pg.query(`INSERT INTO "CsamReport" ("userId", details) VALUES ($1, $2)`, [
        reportUser,
        details,
      ]);
    }
  });

  const readPairs = async (view: string) =>
    (await read(view)).filter((r) => r.imageId > 1000 && r.imageId < 2000);

  it('holds exactly the images 20280108120200 holds', async () => {
    const [before, after] = [
      await readPairs('v3_image_held_120200'),
      await readPairs('v3_image_held'),
    ];
    expect(after).toHaveLength(PAIRS.length);
    expect(heldIds(before)).toEqual(TWIN_HELD);
    expect(after).toEqual(before);
  });

  // Decision: the leg compares every zero-padded form of the owner's id, not heldUserSql's plain text equality, because
  // the bulk form it replaces reads "007" as user 7. Probing only the canonical text would release the twins of an
  // owner a report names that way. Do not swap this leg for heldUserSql.
  it('still holds the twin of an owner a report names zero-padded, as the bulk form does', async () => {
    await viewAs(V3_HELD_TWIN_PROBE_MIGRATION, 'v3_image_held_unpadded', (sql) => {
      const unpadded = sql.replace(/GREATEST\(\d+, (length\(ht_t\."userId"::text\))\)/g, '$1');
      expect(unpadded).not.toBe(sql);
      return unpadded;
    });
    const unpadded = heldIds(await readPairs('v3_image_held_unpadded'));
    const missed = TWIN_HELD.filter((id) => !unpadded.includes(id));
    expect(missed).toEqual([1002, 1003, 1005]);
    expect(heldIds(await readPairs('v3_image_held'))).toEqual(TWIN_HELD);
  });

  it('holds what 20280108120200 holds over random owners and paddings', async () => {
    const seed = 42;
    const rand = mulberry32(seed);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    // Synthetic owners. Owner 0 is also named by a fixed row above; parity holds for it all the same.
    const owner = () =>
      pick([
        () => 0,
        () => 100 + Math.floor(rand() * 900),
        () => 990000000 + Math.floor(rand() * 1000000),
        () => 2147483647,
      ])();
    const named = (id: number) => {
      const text = String(id);
      return pick([
        () => JSON.stringify({ secondaryUserId: id }),
        () => JSON.stringify({ secondaryUserId: text }),
        () =>
          JSON.stringify({
            secondaryUserId: text.padStart(
              text.length + Math.floor(rand() * (21 - text.length)),
              '0'
            ),
          }),
        () => JSON.stringify({ secondaryUserId: `-${text}` }),
        () => JSON.stringify({ secondaryUserId: `${text}.0` }),
        () => JSON.stringify({ secondaryUserId: id + 1 }),
        () => '{}',
      ])();
    };
    const owners: number[] = [];
    for (let i = 0; i < 300; i++) {
      const id = 3000 + i;
      const o = owner();
      owners.push(o);
      await db.pg.query(
        `INSERT INTO "Image" (id, url, "pHash", "userId") VALUES ($1, $2, $3, 5), ($4, $5, $3, $6)`,
        [id, `c${id}`, 8000000 + id, id + 50000, `t${id}`, o]
      );
    }
    for (let i = 0; i < 200; i++) {
      const o = pick(owners);
      await db.pg.query(`INSERT INTO "CsamReport" ("userId", details) VALUES ($1, $2)`, [
        pick([null, null, o, -o, o === 2147483647 ? o - 1 : o + 1]),
        named(o),
      ]);
    }
    const fuzzed = async (view: string) =>
      (await read(view)).filter((r) => r.imageId >= 3000 && r.imageId < 3300);
    const [before, after] = [await fuzzed('v3_image_held_120200'), await fuzzed('v3_image_held')];
    expect(after).toHaveLength(300);
    // Both outcomes occur, so the parity below is not two views agreeing on nothing.
    const held = heldIds(before).length;
    expect(held, `seed ${seed}`).toBeGreaterThan(30);
    expect(held, `seed ${seed}`).toBeLessThan(270);
    expect(after, `seed ${seed}`).toEqual(before);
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
      try {
        await expect(db.pg.exec(probe.slice(0, rest))).rejects.toThrow(/is missing or not valid/);
        await expect(db.pg.exec(probe.slice(rest))).rejects.toThrow(
          /current transaction is aborted/
        );
      } finally {
        // Here, not after the asserts: a failed assert would leave the shared database in an aborted transaction.
        await db.pg.exec('ROLLBACK');
      }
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

// The twin leg 20280108120300 writes probes "CsamReport" through two more indexes: without one, it reads the whole of
// "CsamReport" per twin.
describe('20280108120300 without a valid index it probes', () => {
  const twinProbe = readFileSync(V3_HELD_TWIN_PROBE_MIGRATION, 'utf8');
  const definition = async () =>
    (
      await db.pg.query<{ def: string }>(
        `SELECT pg_get_viewdef('label_store.v3_image_held'::regclass) AS def`
      )
    ).rows[0].def;

  it('applies once every index is valid (the control)', async () => {
    await expect(db.pg.exec(twinProbe)).resolves.toBeDefined();
    expect(await definition()).toContain('lpad(');
  });

  it.each([
    ['CsamReport_userId_idx', 'DROP INDEX "CsamReport_userId_idx"'],
    ['CsamReport_secondaryUserId_idx', 'DROP INDEX "CsamReport_secondaryUserId_idx"'],
    [
      'CsamReport_secondaryUserId_idx, invalid',
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '"CsamReport_secondaryUserId_idx"'::regclass`,
    ],
    ['Image_pHash_idx', 'DROP INDEX "Image_pHash_idx"'],
    ['CsamReport_listed_ids_idx', 'DROP INDEX "CsamReport_listed_ids_idx"'],
    [
      'CsamReport_userId_idx, on the wrong table',
      `DROP INDEX "CsamReport_userId_idx"; CREATE INDEX "CsamReport_userId_idx" ON "Image" ("userId")`,
    ],
  ])('refuses without %s, and keeps the view it had', async (_label, breakIndex) => {
    await db.pg.exec(readFileSync(V3_HELD_PROBE_MIGRATION, 'utf8'));
    const before = await definition();
    expect(before).not.toContain('lpad(');
    await db.pg.exec(breakIndex);
    try {
      const rest = twinProbe.indexOf('SET search_path');
      try {
        await expect(db.pg.exec(twinProbe.slice(0, rest))).rejects.toThrow(
          /is missing or not valid/
        );
        await expect(db.pg.exec(twinProbe.slice(rest))).rejects.toThrow(
          /current transaction is aborted/
        );
      } finally {
        await db.pg.exec('ROLLBACK');
      }
      expect(await definition()).toBe(before);
    } finally {
      for (const idx of [
        'CsamReport_userId_idx',
        'CsamReport_secondaryUserId_idx',
        'Image_pHash_idx',
        'CsamReport_listed_ids_idx',
      ])
        await db.pg.exec(`DROP INDEX IF EXISTS "${idx}"`);
      for (const m of [CSAM_REPORT_USER_IDX_MIGRATION, LISTED_IDS_MIGRATION, IMAGE_PHASH_MIGRATION])
        await db.pg.exec(readFileSync(m, 'utf8').replaceAll(' CONCURRENTLY', ''));
      await db.pg.exec(twinProbe);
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
