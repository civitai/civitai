import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CSAM_REPORT_LISTED_IMAGE_IDS_SQL,
  csamSignalImageSql,
  heldImageSql,
  heldPHashTwinProbeSql,
  heldPHashTwinSql,
} from '@civitai/shared/held-media';

/**
 * `heldPHashTwinSql` run against the columns it reads: a copy of held bytes under another url. Read by
 * `label_store.training_examples` (docs/features/label-store.md, Reading).
 */

const db = { pg: null as unknown as PGlite };

beforeAll(async () => {
  db.pg = await PGlite.create();
  await db.pg.exec(`
    CREATE TABLE "Image" (
      id integer PRIMARY KEY, url text NOT NULL, "pHash" bigint, "userId" integer NOT NULL DEFAULT 5,
      "needsReview" text, "blockedFor" text, ingestion text NOT NULL DEFAULT 'Scanned'
    );
    CREATE TABLE "BlockedImage" (hash bigint PRIMARY KEY, reason text NOT NULL);
    CREATE TABLE "CsamReport" (
      id serial PRIMARY KEY, "userId" integer, images jsonb NOT NULL DEFAULT '[]', details jsonb
    );
    CREATE TABLE "ScanLabelItem" (id integer PRIMARY KEY, "imageId" integer NOT NULL, "voidReason" text);
    CREATE TABLE "ScanLabelFlag" ("itemId" integer NOT NULL, snapshot jsonb);
    CREATE TABLE "ScanLabelVote" ("itemId" integer NOT NULL, reason text);
  `);
  // heldPHashTwinProbeSql reads the listings through this function.
  await db.pg.exec(
    readFileSync(
      join(
        __dirname,
        '../../../../packages/civitai-db-schema/prisma/migrations/20280108120000_csam_report_listed_ids_idx/migration.sql'
      ),
      'utf8'
    ).replaceAll(' CONCURRENTLY', '')
  );
});

afterAll(async () => {
  await db.pg.close();
});

beforeEach(async () => {
  await db.pg.exec(
    `TRUNCATE "Image", "BlockedImage", "CsamReport", "ScanLabelItem", "ScanLabelFlag", "ScanLabelVote";`
  );
  // The candidate: clean on its own row, at its own url, sharing pHash 77.
  await db.pg.exec(`INSERT INTO "Image" (id, url, "pHash") VALUES (1, 'copy', 77)`);
});

/** The form under test; the probe form must read every row below as the hashed form does. */
let twinSql = heldPHashTwinSql;

const isTwin = async (id = 1) =>
  (
    await db.pg.query<{ twin: boolean }>(
      `SELECT ${twinSql('img')} AS twin FROM "Image" img WHERE img.id = $1`,
      [id]
    )
  ).rows[0].twin;

const held = (set: string) =>
  db.pg.exec(
    `INSERT INTO "Image" (id, url, "pHash") VALUES (2, 'held', 77); UPDATE "Image" SET ${set} WHERE id = 2;`
  );

describe.each([
  ['heldPHashTwinSql', heldPHashTwinSql],
  ['heldPHashTwinProbeSql', heldPHashTwinProbeSql],
])('%s', (name, form) => {
  beforeAll(() => {
    twinSql = form;
  });
  afterAll(() => {
    twinSql = heldPHashTwinSql;
  });

  it('is false for an image whose pHash no held image has (the control)', async () => {
    await held(`"needsReview" = 'csam', "pHash" = 88`);
    expect(await isTwin()).toBe(false);
  });

  it.each([
    ['in the CSAM queue', `"needsReview" = 'csam'`],
    ['blocked as CSAM', `"blockedFor" = 'CSAM'`],
    ['blocked with CSAM in a comma list', `"blockedFor" = 'TOS, csam', ingestion = 'Blocked'`],
    [
      'blocked with CSAM in a comma list, scanned',
      `"blockedFor" = 'TOS, csam', ingestion = 'Scanned'`,
    ],
    [
      'blocked with CSAM in a comma list, errored',
      `"blockedFor" = 'TOS,CSAM', ingestion = 'Error'`,
    ],
    [
      'blocked with Csam in odd case and spacing',
      `"blockedFor" = ' Csam ,TOS', ingestion = 'Scanned'`,
    ],
  ])('is true for a copy of an image %s, under another url', async (_label, set) => {
    await held(set);
    expect(await isTwin()).toBe(true);
  });

  it.each([
    ['a CSAM hold', `INSERT INTO "ScanLabelItem" VALUES (9, 2, 'csam-hold')`],
    [
      'a CSAM scan flag',
      `INSERT INTO "ScanLabelItem" VALUES (9, 2, NULL); INSERT INTO "ScanLabelFlag" VALUES (9, '{"csam": "true"}')`,
    ],
    [
      'a moderator CSAM vote',
      `INSERT INTO "ScanLabelItem" VALUES (9, 2, NULL); INSERT INTO "ScanLabelVote" VALUES (9, 'csam-realistic')`,
    ],
  ])('is true for a copy of an image with %s on its label item', async (_label, signal) => {
    await held(`"needsReview" = NULL`);
    await db.pg.exec(signal);
    expect(await isTwin()).toBe(true);
  });

  it('is false for a copy of an image whose label item has another vote (the control)', async () => {
    await held(`"needsReview" = NULL`);
    await db.pg.exec(
      `INSERT INTO "ScanLabelItem" VALUES (9, 2, 'other'); INSERT INTO "ScanLabelVote" VALUES (9, 'school-nsfw')`
    );
    expect(await isTwin()).toBe(false);
  });

  it('is true for a pHash "BlockedImage" holds as CSAM', async () => {
    await db.pg.exec(`INSERT INTO "BlockedImage" VALUES (77, 'CSAM')`);
    expect(await isTwin()).toBe(true);
  });

  it.each([
    ['an {id} object', `'[{"id": 2}]'`],
    ['a bare id', `'[2]'`],
    ['a string id', `'["2"]'`],
  ])('is true for a copy of an image a CsamReport lists as %s', async (_label, images) => {
    await held(`url = 'held'`);
    await db.pg.exec(`INSERT INTO "CsamReport" (images) VALUES (${images}::jsonb)`);
    expect(await isTwin()).toBe(true);
  });

  it.each([
    ['its subject', `"userId"`],
    ['its secondary user', `details`],
  ])(
    'is true for a copy of an image whose owner a CsamReport names as %s',
    async (_label, column) => {
      await held(`"userId" = 9`);
      await db.pg.exec(
        column === 'details'
          ? `INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": 9}')`
          : `INSERT INTO "CsamReport" ("userId") VALUES (9)`
      );
      expect(await isTwin()).toBe(true);
    }
  );

  // Both forms read a secondaryUserId as a user when it is a digit string of at most 18 characters, compared as a
  // bigint. The probe form gets there by listing the owner's zero-padded forms. Decision: it must not use
  // heldUserSql, whose plain text equality reads "009" as no one; the zero-padded rows here go red if it does.
  it.each([
    ['a JSON number', '9', true],
    ['a string', '"9"', true],
    ['zero-padded', '"009"', true],
    ['zero-padded to 18 digits', '"000000000000000009"', true],
    ['zero-padded to 19 digits', '"0000000000000000009"', false],
    ['negative', '"-9"', false],
    ['a decimal', '"9.0"', false],
    ['with a space', '" 9"', false],
    ['another user', '90', false],
  ])('reads a secondaryUserId written as %s the same way', async (_label, secondary, expected) => {
    await held(`"userId" = 9`);
    await db.pg.exec(
      `INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": ${secondary}}')`
    );
    expect(await isTwin()).toBe(expected);
  });

  it('is true for a copy of an image of user 0, named as "00"', async () => {
    await held(`"userId" = 0`);
    await db.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": "00"}')`);
    expect(await isTwin()).toBe(true);
  });

  it.each([
    ['its subject', `INSERT INTO "CsamReport" ("userId") VALUES (-9)`],
    [
      'its secondary user',
      `INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": "-9"}')`,
    ],
  ])(
    'is false for a copy of an image of a negative owner a report names as %s',
    async (_l, report) => {
      await held(`"userId" = -9`);
      await db.pg.exec(report);
      expect(await isTwin()).toBe(false);
    }
  );

  // Every pad length, so a form dropped from the probe's list goes red here, not only in a fuzz that may miss it.
  it.each(Array.from({ length: 19 }, (_, i) => i + 1))(
    'reads user 7 zero-padded to %i digits as the bulk form does',
    async (length) => {
      await held(`"userId" = 7`);
      await db.pg.exec(
        `INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": "${'7'.padStart(
          length,
          '0'
        )}"}')`
      );
      expect(await isTwin()).toBe(length <= 18);
    }
  );

  // A pad length below the id's own must give the id itself: lpad would cut 123 to "12" or "1" and hold the twins
  // of an owner no report names.
  it.each(['"12"', '"1"', '1'])(
    'is false for a copy of an image of user 123 when a report names %s',
    async (secondary) => {
      await held(`"userId" = 123`);
      await db.pg.exec(
        `INSERT INTO "CsamReport" (details) VALUES ('{"secondaryUserId": ${secondary}}')`
      );
      expect(await isTwin()).toBe(false);
    }
  );

  it('is true for a copy of an image of a named owner, even under an AiNotVerified block', async () => {
    await held(`"userId" = 9, "blockedFor" = 'AiNotVerified'`);
    await db.pg.exec(`INSERT INTO "CsamReport" ("userId") VALUES (9)`);
    expect(await isTwin()).toBe(true);
  });

  it.each([
    ['a non-CSAM block', `"blockedFor" = 'TOS', ingestion = 'Blocked'`],
    ['a non-CSAM comma list, scanned', `"blockedFor" = 'TOS, csamish', ingestion = 'Scanned'`],
    ['another review', `"needsReview" = 'minor'`],
  ])('is false for a copy of an image with %s', async (_label, set) => {
    await held(set);
    expect(await isTwin()).toBe(false);
  });

  it('is false for a pHash "BlockedImage" holds for another reason', async () => {
    await db.pg.exec(`INSERT INTO "BlockedImage" VALUES (77, 'TOS')`);
    expect(await isTwin()).toBe(false);
  });

  // The twin set restates heldImageSql's legs as pHashes: each row below must read the same through both. A leg added to
  // one and not the other turns its row red; add a row here for any new held state.
  it.each([
    ['in the CSAM queue', `"needsReview" = 'csam'`, true],
    ['blocked as CSAM', `"blockedFor" = 'CSAM'`, true],
    [
      'blocked with CSAM in a comma list',
      `"blockedFor" = 'TOS, csam', ingestion = 'Blocked'`,
      true,
    ],
    [
      'blocked with CSAM in a comma list, scanned',
      `"blockedFor" = 'TOS, csam', ingestion = 'Scanned'`,
      true,
    ],
    [
      'blocked with CSAM in a comma list, errored',
      `"blockedFor" = 'TOS,CSAM', ingestion = 'Error'`,
      true,
    ],
    ['blocked with Csam in odd case', `"blockedFor" = ' Csam ,TOS', ingestion = 'Scanned'`, true],
    [
      'blocked for a non-CSAM reason, scanned',
      `"blockedFor" = 'TOS', ingestion = 'Scanned'`,
      false,
    ],
    ['owned by a report subject', `"userId" = 31`, true],
    ['owned by a secondary user on a report', `"userId" = 32`, true],
    // Deliberately apart: the twin holds the owner's images whatever their block (ownerHeldImageSql).
    [
      'owned by a report subject, AiNotVerified',
      `"userId" = 31, "blockedFor" = 'AiNotVerified'`,
      { own: false, twin: true },
    ],
    ['the placeholder owner', `"userId" = -1`, false],
    ['with another review', `"needsReview" = 'tag'`, false],
  ])('agrees with heldImageSql on an image %s', async (_label, set, expected) => {
    await db.pg.exec(
      `INSERT INTO "CsamReport" ("userId", details) VALUES (31, '{"secondaryUserId": 32}'), (-1, NULL)`
    );
    await held(set);
    const own = (
      await db.pg.query<{ held: boolean }>(
        `SELECT COALESCE(${heldImageSql('img')}, false) AS held FROM "Image" img WHERE img.id = 2`
      )
    ).rows[0].held;
    expect({ own, twin: await isTwin() }).toEqual(
      typeof expected === 'boolean' ? { own: expected, twin: expected } : expected
    );
  });

  it('is false, not NULL, for an image with no pHash', async () => {
    await held(`"needsReview" = 'csam'`);
    await db.pg.exec(`UPDATE "Image" SET "pHash" = NULL WHERE id = 1`);
    expect(await isTwin()).toBe(false);
  });

  it('refuses an alias it uses itself', () => {
    expect(() => form('ht_q')).toThrow();
  });

  // Rewording the leg's predicate (lower() LIKE, ~*) still passes every row test above, but stops Postgres matching
  // the partial index, and the leg reads the whole of "Image". Change the index migration with it.
  it.runIf(name === 'heldPHashTwinSql')(
    'keeps the block leg on the predicate of "Image_csam_blockedFor_pHash_idx"',
    () => {
      const migration = readFileSync(
        join(
          __dirname,
          '../../../../packages/civitai-db-schema/prisma/migrations/20271231210000_image_csam_blocked_for_phash_idx/migration.sql'
        ),
        'utf8'
      );
      const predicate = migration.match(/WHERE (.+);/)![1];
      expect(heldPHashTwinSql('img')).toContain(
        `WHERE ${predicate.replace(/"(blockedFor|pHash)"/g, 'ht_b."$1"')}`
      );
    }
  );
});

// The view also reads these per-image legs, which overlap the twin and each other there; each is pinned on its own
// here, and its place in the view by no-copied-label-store-leg.
describe('the per-image legs label_store.training_examples reads', () => {
  const own = async (predicate: string) =>
    (
      await db.pg.query<{ held: boolean }>(
        `SELECT COALESCE(${predicate}, false) AS held FROM "Image" img WHERE img.id = 1`
      )
    ).rows[0].held;
  const listed = `(img.id)::text IN (${CSAM_REPORT_LISTED_IMAGE_IDS_SQL})`;

  it.each([
    ['an {id} object', `'[{"id": 1}]'`],
    ['a bare id', `'[1]'`],
    ['a string id', `'["1"]'`],
  ])('an image a CsamReport lists as %s is listed', async (_label, images) => {
    await db.pg.exec(`INSERT INTO "CsamReport" (images) VALUES (${images}::jsonb)`);
    expect(await own(listed)).toBe(true);
  });

  it('an image no report lists is not (the control)', async () => {
    await db.pg.exec(`INSERT INTO "CsamReport" (images) VALUES ('[2, {"id": 3}]'::jsonb)`);
    expect(await own(listed)).toBe(false);
  });

  it('an image whose own pHash "BlockedImage" holds as CSAM carries a CSAM signal', async () => {
    await db.pg.exec(`INSERT INTO "BlockedImage" VALUES (77, 'CSAM')`);
    expect(await own(csamSignalImageSql('img'))).toBe(true);
  });

  it('a pHash blocked for another reason carries none (the control)', async () => {
    await db.pg.exec(`INSERT INTO "BlockedImage" VALUES (77, 'TOS')`);
    expect(await own(csamSignalImageSql('img'))).toBe(false);
  });
});

// The probe form reads the reports naming each twin's owner through their indexes. Written as ARRAY(SELECT ...), the
// secondary-user leg kept the same rows but Postgres read the whole of "CsamReport" once per twin, slower than the bulk
// form it replaced: this pins the plan, not just the rows.
describe('heldPHashTwinProbeSql reads "CsamReport" details through an index', () => {
  const plan = { pg: null as unknown as PGlite };

  beforeAll(async () => {
    plan.pg = await PGlite.create();
    await plan.pg.exec(`
      CREATE TABLE "Image" (
        id integer PRIMARY KEY, url text, "pHash" bigint, "userId" integer NOT NULL, "needsReview" text, "blockedFor" text
      );
      CREATE TABLE "BlockedImage" (hash bigint PRIMARY KEY, reason text NOT NULL);
      CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" integer, images jsonb NOT NULL DEFAULT '[]', details jsonb);
      CREATE TABLE "ScanLabelItem" (id integer PRIMARY KEY, "imageId" integer NOT NULL, "voidReason" text);
      CREATE TABLE "ScanLabelFlag" ("itemId" integer NOT NULL, snapshot jsonb);
      CREATE TABLE "ScanLabelVote" ("itemId" integer NOT NULL, reason text);
      INSERT INTO "Image" (id, "pHash", "userId") SELECT g, g % 100, g FROM generate_series(1, 20000) g;
      INSERT INTO "CsamReport" ("userId", details)
        SELECT g, jsonb_build_object('secondaryUserId', g + 1) FROM generate_series(1, 2000) g;
      CREATE INDEX "Image_pHash_idx" ON "Image" ("pHash");
    `);
    for (const migration of [
      '20280108120000_csam_report_listed_ids_idx',
      '20261227140000_evidence_hold_owner_held_indexes',
    ])
      await plan.pg.exec(
        readFileSync(
          join(
            __dirname,
            `../../../../packages/civitai-db-schema/prisma/migrations/${migration}/migration.sql`
          ),
          'utf8'
        ).replaceAll(' CONCURRENTLY', '')
      );
    await plan.pg.exec('ANALYZE');
  });

  afterAll(async () => {
    await plan.pg.close();
  });

  // The subject leg may run as one hashed read of "CsamReport"."userId" per statement when Postgres expects many twins;
  // that reads no details. The secondary-user leg has no such form: it must probe its index.
  it('probes "CsamReport_secondaryUserId_idx" per twin', async () => {
    const lines = (
      await plan.pg.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (COSTS OFF) SELECT ${heldPHashTwinProbeSql(
          'img'
        )} FROM "Image" img WHERE img.id = 7`
      )
    ).rows.map((r) => r['QUERY PLAN'].trim());
    expect(lines.filter((l) => l.includes('"CsamReport" ht_c'))).toEqual([
      '->  Index Scan using "CsamReport_secondaryUserId_idx" on "CsamReport" ht_c',
    ]);
  });
});
