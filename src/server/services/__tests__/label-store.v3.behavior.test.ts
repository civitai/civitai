import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BAN_REASONS_ALWAYS_REMOVING_MEDIA,
  liveCsamTextHoldText,
  MINOR_UNPUBLISH_REASONS,
} from '@civitai/shared/held-url';
import { CSAM_REPORT_LISTED_IMAGE_IDS_SQL } from '@civitai/shared/held-media';
import { submitV3Prediction } from '@civitai/db-queries/v3-shadow';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  bootLabelStore,
  LISTED_IMAGE_FUNCTIONS_MIGRATION,
  LISTED_IMAGE_TABLE_MIGRATION,
  POST_HOLD_KEY_MIGRATION,
  V3_HELD_PROBE_MIGRATION,
  V3_HELD_TWIN_PROBE_MIGRATION,
  V3_SHADOW_MIGRATION,
} from './label-store.fixture';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The V3 shadow producers' allow-list, owners and deletes (migration 20280103120000). Every leg has a case it refuses
 * and the control it passes, so a leg that stops firing fails here by name.
 */

const db = { pg: null as unknown as PGlite };
const IMAGE = 501;
const OWNER = 11;

beforeAll(async () => {
  db.pg = await PGlite.create();
  await bootLabelStore(db.pg);
  await db.pg.exec(`
    ALTER TABLE "Model" ADD COLUMN "userId" integer;
    ALTER TABLE "Model" ADD COLUMN "status" text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ModelVersion" ADD COLUMN "status" text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ModelVersion" ADD COLUMN "trainingStatus" text;
    ALTER TABLE "Model" ADD COLUMN "tosViolation" boolean NOT NULL DEFAULT false;
    ALTER TABLE "Model" ADD COLUMN IF NOT EXISTS "deletedAt" timestamp;
    CREATE TABLE "ModelFile" ("id" integer PRIMARY KEY, "modelVersionId" integer NOT NULL);
    CREATE TABLE "Article" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "tosViolation" boolean NOT NULL DEFAULT false, "ingestion" text NOT NULL DEFAULT 'Scanned');
    CREATE TABLE "Bounty" ("id" integer PRIMARY KEY, "userId" integer, "poi" boolean NOT NULL DEFAULT false);
    CREATE TABLE "Challenge" ("id" integer PRIMARY KEY, "createdById" integer,
      "ingestion" text NOT NULL DEFAULT 'Scanned');
    CREATE TABLE "Crucible" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "ingestion" text NOT NULL DEFAULT 'Scanned', "takenDownAt" timestamp);
    CREATE TABLE "Collection" ("id" integer PRIMARY KEY, "userId" integer NOT NULL);
    CREATE TABLE "Storyline" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "minorByScan" boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
      "nsfwLevel" integer NOT NULL DEFAULT 1, "moderatorNsfwLevel" integer);
    CREATE TABLE "ComicProject" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "tosViolation" boolean NOT NULL DEFAULT false, "status" text NOT NULL DEFAULT 'Active');
    CREATE TABLE "Model3D" ("id" integer PRIMARY KEY, "userId" integer NOT NULL,
      "minor" boolean NOT NULL DEFAULT false, "poi" boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false, "deletedAt" timestamp);
  `);
});

afterAll(async () => {
  await db.pg.close();
});

beforeEach(async () => {
  await db.pg.exec(`
    TRUNCATE label_store.subject, label_store.change, label_store.record_failure,
      label_store.erased_subject, label_store.erased_owner RESTART IDENTITY CASCADE;
    TRUNCATE "Image", "CsamReport", "User", "Model", "ModelVersion", "ModelFile", "Article", "Challenge",
      "Bounty", "Crucible", "Collection", "Storyline", "ComicProject", "Model3D", "Post", "TextScanHold",
      "ImageResourceNew" RESTART IDENTITY CASCADE;
  `);
  await db.pg.query(`INSERT INTO "User" ("id") VALUES ($1), (12)`, [OWNER]);
  await db.pg.query(`INSERT INTO "Image" ("id", "userId", "url") VALUES ($1, $2, 'u-501')`, [
    IMAGE,
    OWNER,
  ]);
});

const run = (sql: string) => db.pg.exec(sql);
const allowed = async (imageId: number | null = IMAGE) =>
  (await db.pg.query<{ ok: boolean | null }>(`SELECT label_store.v3_allowed($1) AS ok`, [imageId]))
    .rows[0].ok;
const ownerAllowed = async (userId: number | null) =>
  (
    await db.pg.query<{ ok: boolean | null }>(`SELECT label_store.v3_allowed_owner($1) AS ok`, [
      userId,
    ])
  ).rows[0].ok;

describe('v3_allowed', () => {
  it('passes a clean image of a clean owner (the control)', async () => {
    // Holds elsewhere: another owner's report and ban, another image's flags.
    await run(`INSERT INTO "User" ("id", "bannedAt") VALUES (13, now())`);
    await run(`INSERT INTO "Image" ("id", "userId", "url", "minor", "poi", "needsReview")
               VALUES (601, 12, 'u-601', true, true, 'csam')`);
    await run(`INSERT INTO "CsamReport" ("userId", "images", "details")
               VALUES (12, '[601]', '{"secondaryUserId": 13}')`);
    expect(await allowed()).toBe(true);
  });

  it.each([
    ['needsReview csam (image_excluded)', `UPDATE "Image" SET "needsReview" = 'csam'`],
    ['blockedFor CSAM (image_excluded)', `UPDATE "Image" SET "blockedFor" = 'CSAM'`],
    [
      'a CsamReport listing the image (image_excluded)',
      `INSERT INTO "CsamReport" ("userId", "images") VALUES (12, '[{"id": ${IMAGE}}]')`,
    ],
    [
      'another image sharing its file is excluded (image_excluded)',
      `INSERT INTO "Image" ("id", "userId", "url", "needsReview") VALUES (602, 12, 'u-501', 'csam')`,
    ],
    [
      'a CsamReport on the owner',
      `INSERT INTO "CsamReport" ("userId", "images") VALUES (${OWNER}, '[]')`,
    ],
    [
      'a CsamReport naming the owner as secondaryUserId',
      `INSERT INTO "CsamReport" ("userId", "details") VALUES (12, '{"secondaryUserId": "${OWNER}"}')`,
    ],
    [
      'an owner ban for a media-removing reason',
      `UPDATE "User" SET "bannedAt" = now(), "meta" = '{"banDetails": {"reasonCode": "SexualMinor"}}' WHERE "id" = ${OWNER}`,
    ],
    [
      'an owner ban with no reason code',
      `UPDATE "User" SET "bannedAt" = now(), "meta" = '{}' WHERE "id" = ${OWNER}`,
    ],
    [
      'an owner ban with null meta',
      `UPDATE "User" SET "bannedAt" = now(), "meta" = NULL WHERE "id" = ${OWNER}`,
    ],
    ['a deleted owner', `UPDATE "User" SET "deletedAt" = now() WHERE "id" = ${OWNER}`],
    ['an owner with no User row', `DELETE FROM "User" WHERE "id" = ${OWNER}`],
    ['minor-flagged', `UPDATE "Image" SET "minor" = true`],
    ['needsReview minor', `UPDATE "Image" SET "needsReview" = 'minor'`],
    ['acceptableMinor', `UPDATE "Image" SET "acceptableMinor" = true`],
    ['POI', `UPDATE "Image" SET "poi" = true`],
    ['needsReview poi', `UPDATE "Image" SET "needsReview" = 'poi'`],
  ])('refuses %s', async (_leg, hold) => {
    expect(await allowed()).toBe(true);
    await run(hold);
    expect(await allowed()).toBe(false);
  });

  it('passes an owner banned for a reason that does not remove media', async () => {
    await run(`UPDATE "User" SET "bannedAt" = now(), "meta" = '{"banDetails": {"reasonCode": "Spam"}}'
               WHERE "id" = ${OWNER}`);
    expect(await allowed()).toBe(true);
  });

  it('passes an owner a report names by a secondaryUserId that is not an id', async () => {
    await run(
      `INSERT INTO "CsamReport" ("userId", "details") VALUES (12, '{"secondaryUserId": "x${OWNER}"}')`
    );
    expect(await allowed()).toBe(true);
  });

  it('refuses each media-removing ban reason the site lists', async () => {
    for (const code of BAN_REASONS_ALWAYS_REMOVING_MEDIA) {
      await run(`UPDATE "User" SET "bannedAt" = now(),
                   "meta" = '{"banDetails": {"reasonCode": "${code}"}}' WHERE "id" = ${OWNER}`);
      expect({ code, ok: await allowed() }).toEqual({ code, ok: false });
    }
  });

  it('restates exactly BAN_REASONS_ALWAYS_REMOVING_MEDIA', () => {
    // The SQL list is a copy: this fails when either side changes alone.
    const sql = readFileSync(V3_SHADOW_MIGRATION, 'utf8');
    const list = /reasonCode}' IN \(([^)]*)\)/.exec(sql)?.[1];
    const codes = [...(list ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(codes.sort()).toEqual([...BAN_REASONS_ALWAYS_REMOVING_MEDIA].sort());
  });

  it('refuses a missing image and a NULL id, never answering NULL', async () => {
    expect(await allowed(999)).toBe(false);
    expect(await allowed(null)).toBe(false);
  });

  it.each(['minor', 'acceptableMinor', 'poi'])('refuses a NULL %s', async (column) => {
    await run(`ALTER TABLE "Image" ALTER COLUMN "${column}" DROP NOT NULL`);
    try {
      await run(`UPDATE "Image" SET "${column}" = NULL`);
      expect(await allowed()).toBe(false);
    } finally {
      await run(`UPDATE "Image" SET "${column}" = false;
                 ALTER TABLE "Image" ALTER COLUMN "${column}" SET NOT NULL`);
    }
  });
});

describe('v3_allowed_owner', () => {
  it('passes a clean owner and refuses a NULL or unknown one', async () => {
    expect(await ownerAllowed(OWNER)).toBe(true);
    expect(await ownerAllowed(null)).toBe(false);
    expect(await ownerAllowed(999)).toBe(false);
  });

  it('refuses an owner a report names as secondaryUserId', async () => {
    await run(
      `INSERT INTO "CsamReport" ("userId", "details") VALUES (12, '{"secondaryUserId": ${OWNER}}')`
    );
    expect(await ownerAllowed(OWNER)).toBe(false);
    expect(await ownerAllowed(12)).toBe(false);
  });
});

describe('v3_subject_allowed', () => {
  const subjectAllowed = async (subjectType: string, subjectId: string) =>
    (
      await db.pg.query<{ ok: boolean | null }>(
        `SELECT label_store.v3_subject_allowed($1, $2) AS ok`,
        [subjectType, subjectId]
      )
    ).rows[0].ok;

  it('judges an image by v3_allowed and a text subject by its owner', async () => {
    await run(`INSERT INTO "Article" VALUES (5, ${OWNER})`);
    expect(await subjectAllowed('image', String(IMAGE))).toBe(true);
    expect(await subjectAllowed('article_text', '5')).toBe(true);
    await run(`UPDATE "Image" SET "poi" = true`);
    expect(await subjectAllowed('image', String(IMAGE))).toBe(false);
    expect(await subjectAllowed('article_text', '5')).toBe(true);
    await run(`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`);
    expect(await subjectAllowed('article_text', '5')).toBe(false);
  });

  it('refuses an unknown type, a missing row and a malformed id', async () => {
    expect(await subjectAllowed('shop_pack', '5')).toBe(false);
    expect(await subjectAllowed('article_text', '404')).toBe(false);
    expect(await subjectAllowed('image', 'abc')).toBe(false);
  });
});

describe('subject_owner and the ownerHash submit_prediction stores', () => {
  const submit = (subjectType: string, subjectId: string, question = 'v3.test.head') =>
    db.pg.query(`SELECT label_store.submit_prediction($1, $2, 'h', $3, 'x', 'head@abc', $4)`, [
      subjectType,
      subjectId,
      question,
      `${subjectType}:${subjectId}:${question}`,
    ]);
  const ownerHashOf = async (subjectType: string, subjectId: string) =>
    (
      await db.pg.query<{ owner: string | null; expected: string }>(
        `SELECT s."ownerHash" AS owner, label_store.person_hash('owner', ${OWNER}) AS expected
         FROM label_store.subject s WHERE s."subjectType" = $1 AND s."subjectId" = $2`,
        [subjectType, subjectId]
      )
    ).rows[0];

  it.each([
    ['article_text', `INSERT INTO "Article" VALUES (5, ${OWNER})`, '5'],
    ['model_text', `INSERT INTO "Model" ("id", "userId") VALUES (5, ${OWNER})`, '5'],
    ['challenge_text', `INSERT INTO "Challenge" VALUES (5, ${OWNER})`, '5'],
    ['bounty_text', `INSERT INTO "Bounty" VALUES (5, ${OWNER})`, '5'],
    ['crucible_text', `INSERT INTO "Crucible" VALUES (5, ${OWNER})`, '5'],
    ['collection_text', `INSERT INTO "Collection" VALUES (5, ${OWNER})`, '5'],
    ['storyline_text', `INSERT INTO "Storyline" VALUES (5, ${OWNER})`, '5'],
    ['comic_text', `INSERT INTO "ComicProject" VALUES (5, ${OWNER})`, '5'],
    ['model3d_text', `INSERT INTO "Model3D" VALUES (5, ${OWNER})`, '5'],
    [
      'training_entry',
      `INSERT INTO "Model" ("id", "userId") VALUES (7, ${OWNER});
       INSERT INTO "ModelVersion" ("id", "modelId") VALUES (8, 7);
       INSERT INTO "ModelFile" VALUES (9, 8);`,
      '9:blob-1',
    ],
  ])(
    'hashes the owner of a %s, and judges it by that owner',
    async (subjectType, setup, subjectId) => {
      await run(setup);
      await submit(subjectType, subjectId);
      const row = await ownerHashOf(subjectType, subjectId);
      expect(row.owner).toBe(row.expected);
      const allowedNow = async () =>
        (
          await db.pg.query<{ ok: boolean }>(
            `SELECT label_store.v3_subject_allowed($1, $2) AS ok`,
            [subjectType, subjectId]
          )
        ).rows[0].ok;
      expect(await allowedNow()).toBe(true);
      await run(`INSERT INTO "CsamReport" ("userId") VALUES (${OWNER})`);
      expect(await allowedNow()).toBe(false);
    }
  );

  it('erases a text subject with its owner', async () => {
    await run(`INSERT INTO "Article" VALUES (5, ${OWNER})`);
    await submit('article_text', '5');
    await db.pg.query(`SELECT label_store.erase_owner($1)`, [OWNER]);
    expect((await db.pg.query(`SELECT 1 FROM label_store.subject`)).rows).toEqual([]);
  });

  it('stores no owner for a system challenge or a missing row', async () => {
    await run(`INSERT INTO "Challenge" VALUES (6, NULL)`);
    await submit('challenge_text', '6', 'text.test');
    await submit('article_text', '404', 'text.test');
    const { rows } = await db.pg.query(`SELECT "ownerHash" FROM label_store.subject`);
    expect(rows).toEqual([{ ownerHash: null }, { ownerHash: null }]);
  });

  it('refuses a V3 question on a subject the allow-list refuses, whoever calls it', async () => {
    await run(`INSERT INTO "Challenge" VALUES (6, NULL)`);
    await expect(submit('challenge_text', '6')).rejects.toThrow(/V3 subject is restricted/);
    await run(`UPDATE "Image" SET "poi" = true`);
    await expect(submit('image', String(IMAGE))).rejects.toThrow(/V3 subject is restricted/);
    // The control: a non-V3 question on the same subject is still taken.
    await submit('image', String(IMAGE), 'image.sexual_prompt');
    const { rows } = await db.pg.query(`SELECT "question" FROM label_store.prediction`);
    expect(rows).toEqual([{ question: 'image.sexual_prompt' }]);
  });
});

describe('grants', () => {
  it.each([
    'int_id(text)',
    'subject_owner(text, text)',
    'v3_allowed_owner(integer)',
    'v3_allowed(integer)',
    'v3_text_held(text, text)',
    'v3_subject_allowed(text, text)',
    'v3_route(text, text)',
    'delete_v3_predictions(bigint[])',
    'delete_predictions(text, integer)',
    'delete_v3_subject_predictions(text, text[])',
    'v3_subject_page(bigint, integer)',
    'delete_expired_v3_predictions(timestamptz)',
    'v3_erased_page(timestamptz, text, text, integer)',
  ])('a role with no grant cannot run label_store.%s', async (routine) => {
    await run(
      `DO $$ BEGIN CREATE ROLE v3_ungranted; EXCEPTION WHEN duplicate_object THEN NULL; END $$`
    );
    const { rows } = await db.pg.query<{ ok: boolean }>(
      `SELECT has_function_privilege('v3_ungranted', $1, 'EXECUTE') AS ok`,
      [`label_store.${routine}`]
    );
    expect(rows[0].ok).toBe(false);
  });
});

describe('the V3 deletes and feeds', () => {
  const submit = (subjectId: number, question: string, ref: string) =>
    db.pg.query(`SELECT label_store.submit_prediction('image', $1, 'h', $2, 'x', 'head@abc', $3)`, [
      String(subjectId),
      question,
      ref,
    ]);
  const predictions = async () =>
    (
      await db.pg.query<{ sourceRef: string; question: string }>(
        `SELECT "sourceRef", "question" FROM label_store.prediction ORDER BY "id"`
      )
    ).rows;
  const predictionChanges = async () =>
    (
      await db.pg.query<{ question: string }>(
        `SELECT "question" FROM label_store.change WHERE "kind" = 'prediction' ORDER BY "id"`
      )
    ).rows.map((r) => r.question);

  beforeEach(async () => {
    await run(`INSERT INTO "Image" ("id", "userId", "url") VALUES (502, ${OWNER}, 'u-502')`);
    await submit(IMAGE, 'v3.s2.head', 'run-a');
    await submit(502, 'v3.s2.head', 'run-a');
    await submit(IMAGE, 'v3.s1.head', 'run-b');
    // A non-V3 pipeline prediction under the same ref: no V3 delete may touch it.
    await submit(IMAGE, 'image.sexual_prompt', 'run-a');
  });

  it('delete_predictions deletes one run of V3 rows and their changes, in batches', async () => {
    const del = async (limit: number) =>
      (
        await db.pg.query<{ n: number }>(
          `SELECT label_store.delete_predictions('run-a', $1) AS n`,
          [limit]
        )
      ).rows[0].n;
    expect(await del(1)).toBe(1);
    expect(await del(5000)).toBe(1);
    expect(await del(5000)).toBe(0);
    expect(await predictions()).toEqual([
      { sourceRef: 'pipeline:run-b', question: 'v3.s1.head' },
      { sourceRef: 'pipeline:run-a', question: 'image.sexual_prompt' },
    ]);
    expect(await predictionChanges()).toEqual(['v3.s1.head', 'image.sexual_prompt']);
  });

  it("delete_predictions undoes one surface's run and leaves another surface on the same head", async () => {
    await submit(IMAGE, 'v3.uploads.rating', 'rating@abcdef012345/uploads');
    await submit(IMAGE, 'v3.training.rating', 'rating@abcdef012345/training');
    await db.pg.query(`SELECT label_store.delete_predictions('rating@abcdef012345/uploads', 5000)`);
    const left = (await predictions()).filter((p) => p.sourceRef.startsWith('pipeline:rating'));
    expect(left).toEqual([
      { sourceRef: 'pipeline:rating@abcdef012345/training', question: 'v3.training.rating' },
    ]);
  });

  it('delete_predictions refuses a limit outside 1-5000', async () => {
    await expect(
      db.pg.query(`SELECT label_store.delete_predictions('run-a', 5001)`)
    ).rejects.toThrow(/limit of 1-5000/);
    await expect(db.pg.query(`SELECT label_store.delete_predictions('run-a', 0)`)).rejects.toThrow(
      /limit of 1-5000/
    );
  });

  it('delete_v3_subject_predictions deletes every V3 row on the subjects and nothing else', async () => {
    const { rows } = await db.pg.query<{ n: number }>(
      `SELECT label_store.delete_v3_subject_predictions('image', ARRAY[$1]) AS n`,
      [String(IMAGE)]
    );
    expect(rows[0].n).toBe(2);
    expect(await predictions()).toEqual([
      { sourceRef: 'pipeline:run-a', question: 'v3.s2.head' },
      { sourceRef: 'pipeline:run-a', question: 'image.sexual_prompt' },
    ]);
  });

  it('the feeds leave out V3 questions', async () => {
    const feed = await db.pg.query<{ question: string }>(
      `SELECT "question" FROM label_store.predictions_feed`
    );
    expect(feed.rows.map((r) => r.question)).toEqual(['image.sexual_prompt']);
    // A subject change has no question; the filter must keep those.
    await run(`INSERT INTO label_store.change ("kind", "subjectId")
               SELECT 'subject', "id" FROM label_store.subject LIMIT 1`);
    const changes = await db.pg.query<{ question: string | null }>(
      `SELECT DISTINCT "question" FROM label_store.changes_feed ORDER BY "question" NULLS FIRST`
    );
    expect(changes.rows.map((r) => r.question)).toEqual([null, 'image.sexual_prompt']);
  });
});

describe('submitV3Prediction', () => {
  const write = (subjectId: string) =>
    submitV3Prediction(
      pgliteKysely(() => db.pg),
      {
        subjectType: 'image',
        subjectId,
        contentHash: 'h',
        question: 'v3.s1.head',
        value: 'pg13',
        modelRef: 'head',
        sourceRef: 'head@abcdef012345',
        predictedAt: new Date('2027-06-01T12:00:00Z'),
        confidence: 0.9,
        scores: { pg13: 0.9 },
      }
    );
  const stored = async () =>
    (
      await db.pg.query<{ sourceRef: string; question: string; value: string }>(
        `SELECT "sourceRef", "question", "value" FROM label_store.prediction`
      )
    ).rows;

  it('records a prediction on an allowed subject (the control)', async () => {
    expect(await write(String(IMAGE))).toEqual({ status: 'recorded', error: null });
    expect(await stored()).toEqual([
      { sourceRef: 'pipeline:head@abcdef012345', question: 'v3.s1.head', value: 'pg13' },
    ]);
  });

  it('writes nothing and says restricted once the subject routes away from general', async () => {
    await run(`UPDATE "Image" SET "poi" = true`);
    expect(await write(String(IMAGE))).toEqual({ status: 'restricted', error: null });
    expect(await stored()).toEqual([]);
  });
});

// The routines the apply package grants to no role: the migration strips any grant on them.
const NEVER_GRANTED = [
  'int_id(text)',
  'subject_owner(text, text)',
  'v3_allowed_owner(integer)',
  'v3_allowed(integer)',
  'v3_unpublished_minor(text, jsonb)',
  'v3_owner_media_held(integer)',
  'v3_text_held(text, text)',
  'v3_subject_allowed(text, text)',
  'delete_v3_predictions(bigint[])',
  'delete_predictions(text, integer)',
];

describe('v3_image_held and the held-media legs', () => {
  it('refuses an image until its scan completes', async () => {
    await run(`UPDATE "Image" SET "ingestion" = 'Pending'`);
    expect(await allowed()).toBe(false);
    await run(`UPDATE "Image" SET "ingestion" = 'Scanned'`);
    expect(await allowed()).toBe(true);
  });

  it.each([
    ['minor-flagged', `"minor" = true`],
    ['poi-flagged', `"poi" = true`],
    ['unscanned', `"ingestion" = 'Pending'`],
  ])(
    'refuses an image whose url twin is %s, and passes it while the twin is clear',
    async (_n, set) => {
      await run(`INSERT INTO "Image" ("id", "userId", "url") VALUES (590, 12, 'u-501')`);
      expect(await allowed()).toBe(true);
      await run(`UPDATE "Image" SET ${set} WHERE "id" = 590`);
      expect(await allowed()).toBe(false);
    }
  );

  it('passes a mature image with no minor signal (V3 scores mature content)', async () => {
    await run(`UPDATE "Image" SET "nsfwLevel" = 32`);
    expect(await allowed()).toBe(true);
  });

  it.each([
    [
      'a pending text-scan hold of any label on the image',
      `INSERT INTO "TextScanHold" ("entityType", "entityId", "label", "status", "textHash", "text", "reason", "updatedAt")
       VALUES ('Image', ${IMAGE}, 'harassment', 'Pending', 't', 't', 'r', now())`,
    ],
    [
      'a resource model flagged minor',
      `INSERT INTO "Model" ("id", "minor") VALUES (70, true);
       INSERT INTO "ModelVersion" ("id", "modelId") VALUES (71, 70);
       INSERT INTO "ImageResourceNew" VALUES (${IMAGE}, 71)`,
    ],
    [
      'a post unpublished for a CSAM text hold',
      `INSERT INTO "Post" ("id", "metadata") VALUES (80, '{"unpublishedReason": "csam-text-hold"}');
       UPDATE "Image" SET "postId" = 80`,
    ],
    [
      "a post carrying a hold's takedown entry under another takedown's reason",
      `INSERT INTO "Post" ("id", "metadata")
       VALUES (80, '{"unpublishedReason": "other", "takedown": {"manual": {}, "hold:9": {}}}');
       UPDATE "Image" SET "postId" = 80`,
    ],
  ])('refuses %s', async (_name, setup) => {
    expect(await allowed()).toBe(true);
    await run(setup);
    expect(await allowed()).toBe(false);
  });

  it("passes a post carrying only another takedown's entry", async () => {
    await run(`INSERT INTO "Post" ("id", "metadata")
               VALUES (80, '{"unpublishedReason": "other", "takedown": {"manual": {}}}');
               UPDATE "Image" SET "postId" = 80`);
    expect(await allowed()).toBe(true);
  });

  it("binds the views to public, whatever the applier's search_path", async () => {
    await run(`CREATE SCHEMA IF NOT EXISTS shadow;
               CREATE TABLE IF NOT EXISTS shadow."Image" ("id" integer PRIMARY KEY);
               SET search_path = shadow, public`);
    try {
      await run(readFileSync(V3_SHADOW_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
      // In apply order: 20280108130200 refuses a v3_image_held that 20280108120300 has not rewritten.
      await run(readFileSync(V3_HELD_PROBE_MIGRATION, 'utf8'));
      await run(readFileSync(V3_HELD_TWIN_PROBE_MIGRATION, 'utf8'));
      await run(readFileSync(LISTED_IMAGE_TABLE_MIGRATION, 'utf8'));
      await run(readFileSync(LISTED_IMAGE_FUNCTIONS_MIGRATION, 'utf8'));
      await run(readFileSync(POST_HOLD_KEY_MIGRATION, 'utf8'));
    } finally {
      await run(`RESET search_path`);
    }
    const schemas = await db.pg.query<{ nspname: string }>(
      `SELECT DISTINCT n.nspname FROM pg_rewrite r
       JOIN pg_depend d ON d.objid = r.oid
       JOIN pg_class c ON c.oid = d.refobjid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE r.ev_class IN ('label_store.v3_image_held'::regclass, 'label_store.v3_image_allowed'::regclass)
       ORDER BY 1`
    );
    expect(schemas.rows.map((r) => r.nspname)).toEqual(['label_store', 'public']);
  });

  it.each(['v3_image_held', 'v3_image_allowed'])(
    '%s is readable by no role but its owner',
    async (view) => {
      await run(`DO $$ BEGIN CREATE ROLE v3_reader; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
               GRANT USAGE ON SCHEMA label_store TO v3_reader;
               GRANT SELECT ON label_store.${view} TO v3_reader;
               GRANT EXECUTE ON FUNCTION ${NEVER_GRANTED.map((f) => `label_store.${f}`).join(
                 ', '
               )} TO v3_reader`);
      // A grant such as default privileges give is taken away when the migration runs.
      await run(readFileSync(V3_SHADOW_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
      // In apply order: 20280108130200 refuses a v3_image_held that 20280108120300 has not rewritten.
      await run(readFileSync(V3_HELD_PROBE_MIGRATION, 'utf8'));
      await run(readFileSync(V3_HELD_TWIN_PROBE_MIGRATION, 'utf8'));
      await run(readFileSync(LISTED_IMAGE_TABLE_MIGRATION, 'utf8'));
      await run(readFileSync(LISTED_IMAGE_FUNCTIONS_MIGRATION, 'utf8'));
      await run(readFileSync(POST_HOLD_KEY_MIGRATION, 'utf8'));
      // The control: the owner reads it.
      expect((await db.pg.query(`SELECT "imageId" FROM label_store.${view}`)).rows).toHaveLength(1);
      await run(`SET ROLE v3_reader`);
      try {
        await expect(db.pg.query(`SELECT 1 FROM label_store.${view}`)).rejects.toThrow(
          new RegExp(`permission denied for (view|table|relation) ${view}`)
        );
        await expect(
          db.pg.query(`SELECT label_store.v3_text_held('article_text', '1')`)
        ).rejects.toThrow(/permission denied for function v3_text_held/);
      } finally {
        await run(`RESET ROLE`);
      }
      const held = await db.pg.query<{ f: string }>(
        `SELECT f FROM unnest($1::text[]) f
         WHERE has_function_privilege('v3_reader', 'label_store.' || f, 'EXECUTE')`,
        [NEVER_GRANTED]
      );
      expect(held.rows).toEqual([]);
    }
  );
});

describe('v3_text_held', () => {
  const subjectAllowed = async (subjectType: string, subjectId: string) =>
    (
      await db.pg.query<{ ok: boolean }>(`SELECT label_store.v3_subject_allowed($1, $2) AS ok`, [
        subjectType,
        subjectId,
      ])
    ).rows[0].ok;
  const hold = (entityType: string, entityId: number, label = 'csam', status = 'Pending') =>
    run(`INSERT INTO "TextScanHold" ("entityType", "entityId", "label", "status", "textHash", "text", "reason", "updatedAt")
         VALUES ('${entityType}', ${entityId}, '${label}', '${status}', '${label}-${status}', 't', 'r', now())`);

  it('refuses a text subject under a live CSAM text hold, and no other hold', async () => {
    await run(`INSERT INTO "Article" VALUES (5, ${OWNER})`);
    await hold('Article', 5, 'csam', 'Dismissed');
    await hold('Article', 5, 'harassment', 'Pending');
    expect(await subjectAllowed('article_text', '5')).toBe(true);
    await hold('Article', 5, 'csam', 'Confirmed');
    expect(await subjectAllowed('article_text', '5')).toBe(false);
  });

  // comic_text and model3d_text have no entry: neither is a text-scan entity, so no hold exists for them.
  it.each([
    ['model_text', 'Model', `INSERT INTO "Model" ("id", "userId") VALUES (5, ${OWNER})`],
    ['bounty_text', 'Bounty', `INSERT INTO "Bounty" VALUES (5, ${OWNER})`],
    ['challenge_text', 'Challenge', `INSERT INTO "Challenge" VALUES (5, ${OWNER})`],
    ['crucible_text', 'Crucible', `INSERT INTO "Crucible" VALUES (5, ${OWNER})`],
    ['collection_text', 'Collection', `INSERT INTO "Collection" VALUES (5, ${OWNER})`],
    ['storyline_text', 'Storyline', `INSERT INTO "Storyline" VALUES (5, ${OWNER})`],
  ])('refuses a %s under its own %s CSAM text hold', async (subjectType, entity, setup) => {
    await run(setup);
    expect(await subjectAllowed(subjectType, '5')).toBe(true);
    await hold(entity, 5);
    expect(await subjectAllowed(subjectType, '5')).toBe(false);
  });

  it.each([
    [
      'article_text',
      `UPDATE "Article" SET "tosViolation" = true`,
      `INSERT INTO "Article" VALUES (5, ${OWNER})`,
    ],
    [
      'article_text',
      `UPDATE "Article" SET "ingestion" = 'Pending'`,
      `INSERT INTO "Article" VALUES (5, ${OWNER})`,
    ],
    [
      'bounty_text',
      `UPDATE "Bounty" SET "poi" = true`,
      `INSERT INTO "Bounty" VALUES (5, ${OWNER})`,
    ],
    [
      'challenge_text',
      `UPDATE "Challenge" SET "ingestion" = 'Blocked'`,
      `INSERT INTO "Challenge" VALUES (5, ${OWNER})`,
    ],
    [
      'crucible_text',
      `UPDATE "Crucible" SET "ingestion" = 'Pending'`,
      `INSERT INTO "Crucible" VALUES (5, ${OWNER})`,
    ],
    [
      'storyline_text',
      `UPDATE "Storyline" SET "minorByScan" = true`,
      `INSERT INTO "Storyline" VALUES (5, ${OWNER})`,
    ],
    [
      'storyline_text',
      `UPDATE "Storyline" SET "tosViolation" = true`,
      `INSERT INTO "Storyline" VALUES (5, ${OWNER})`,
    ],
    [
      'comic_text',
      `UPDATE "ComicProject" SET "tosViolation" = true`,
      `INSERT INTO "ComicProject" VALUES (5, ${OWNER})`,
    ],
    [
      'model3d_text',
      `UPDATE "Model3D" SET "minor" = true`,
      `INSERT INTO "Model3D" VALUES (5, ${OWNER})`,
    ],
    [
      'model3d_text',
      `UPDATE "Model3D" SET "poi" = true`,
      `INSERT INTO "Model3D" VALUES (5, ${OWNER})`,
    ],
    [
      'model3d_text',
      `UPDATE "Model3D" SET "tosViolation" = true`,
      `INSERT INTO "Model3D" VALUES (5, ${OWNER})`,
    ],
    [
      'model3d_text',
      `UPDATE "Model3D" SET "deletedAt" = now()`,
      `INSERT INTO "Model3D" VALUES (5, ${OWNER})`,
    ],
    [
      'crucible_text',
      `UPDATE "Crucible" SET "takenDownAt" = now()`,
      `INSERT INTO "Crucible" VALUES (5, ${OWNER})`,
    ],
    [
      'comic_text',
      `UPDATE "ComicProject" SET "status" = 'Deleted'`,
      `INSERT INTO "ComicProject" VALUES (5, ${OWNER})`,
    ],
    [
      'model_text',
      `UPDATE "Model" SET "deletedAt" = now()`,
      `INSERT INTO "Model" ("id", "userId") VALUES (5, ${OWNER})`,
    ],
    [
      'storyline_text',
      `UPDATE "Storyline" SET "nsfwLevel" = 0`,
      `INSERT INTO "Storyline" VALUES (5, ${OWNER})`,
    ],
  ])('refuses a %s once %s', async (subjectType, flag, setup) => {
    await run(setup);
    expect(await subjectAllowed(subjectType, '5')).toBe(true);
    await run(flag);
    expect(await subjectAllowed(subjectType, '5')).toBe(false);
  });

  it('routes a storyline whose title scan has not run once a moderator has rated it', async () => {
    await run(`INSERT INTO "Storyline" ("id", "userId", "nsfwLevel") VALUES (5, ${OWNER}, 0)`);
    expect(await subjectAllowed('storyline_text', '5')).toBe(false);
    await run(`UPDATE "Storyline" SET "moderatorNsfwLevel" = 1`);
    expect(await subjectAllowed('storyline_text', '5')).toBe(true);
  });

  // trainingDataContentRestrictedSql's image half: any image posted to the version.
  it.each([[`"needsReview" = 'minor'`], [`"blockedFor" = 'tos'`], [`"ingestion" = 'Blocked'`]])(
    'refuses a training entry once an image posted to its version has %s',
    async (held) => {
      await run(`INSERT INTO "Model" ("id", "userId") VALUES (7, ${OWNER});
               INSERT INTO "ModelVersion" ("id", "modelId") VALUES (8, 7);
               INSERT INTO "ModelFile" VALUES (9, 8);
               INSERT INTO "Post" ("id", "modelVersionId") VALUES (40, 8);
               INSERT INTO "Image" ("id", "userId", "url", "postId") VALUES (41, ${OWNER}, 'u-41', 40)`);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(true);
      await run(`UPDATE "Image" SET ${held} WHERE "id" = 41`);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
    }
  );

  it('refuses the text of a model handed to the placeholder owner -1', async () => {
    await run(`INSERT INTO "User" ("id") VALUES (-1);
               INSERT INTO "Model" ("id", "userId") VALUES (5, ${OWNER}), (6, -1)`);
    expect(await subjectAllowed('model_text', '5')).toBe(true);
    expect(await subjectAllowed('model_text', '6')).toBe(false);
  });

  it.each([
    ['under CSAM review', `UPDATE "Image" SET "needsReview" = 'csam' WHERE "id" = ${IMAGE}`],
    ['blocked for CSAM', `UPDATE "Image" SET "blockedFor" = 'CSAM' WHERE "id" = ${IMAGE}`],
    ['listed on a report', `INSERT INTO "CsamReport" ("images") VALUES ('[{"id": ${IMAGE}}]')`],
  ])('refuses the text of an owner with an image %s', async (_, held) => {
    await run(`INSERT INTO "Article" VALUES (5, ${OWNER})`);
    expect(await subjectAllowed('article_text', '5')).toBe(true);
    await run(held);
    expect(await subjectAllowed('article_text', '5')).toBe(false);
  });

  it('reads report listings as CSAM_REPORT_LISTED_IMAGE_IDS_SQL', () => {
    expect(readFileSync(LISTED_IMAGE_FUNCTIONS_MIGRATION, 'utf8')).toContain(
      `SELECT ri."userId" FROM (${CSAM_REPORT_LISTED_IMAGE_IDS_SQL}) l`
    );
  });

  it.each(MINOR_UNPUBLISH_REASONS)(
    'refuses a model and its training entries once unpublished as %s',
    async (reason) => {
      await run(`INSERT INTO "Model" ("id", "userId") VALUES (7, ${OWNER});
                 INSERT INTO "ModelVersion" ("id", "modelId") VALUES (8, 7);
                 INSERT INTO "ModelFile" VALUES (9, 8);`);
      expect(await subjectAllowed('model_text', '7')).toBe(true);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(true);
      await run(`UPDATE "Model" SET "meta" = '{"unpublishedReason": "${reason}"}'`);
      expect(await subjectAllowed('model_text', '7')).toBe(false);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
    }
  );

  // Minor-class models and versions route restricted, never general (the V3 router ruling and the 11/19 minor rule):
  // the same signals the image rule reads, so all three subject types follow one rule.
  const model = () =>
    run(`INSERT INTO "Model" ("id", "userId") VALUES (7, ${OWNER});
         INSERT INTO "ModelVersion" ("id", "modelId") VALUES (8, 7), (18, 7);
         INSERT INTO "ModelFile" VALUES (9, 8), (19, 18);`);

  it.each(MINOR_UNPUBLISH_REASONS)(
    'refuses the training entries of a version unpublished as %s under a clean model',
    async (reason) => {
      await model();
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(true);
      await run(`UPDATE "ModelVersion" SET "status" = 'UnpublishedViolation',
                 "meta" = '{"unpublishedReason": "${reason}"}' WHERE "id" = 8`);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
      expect(await subjectAllowed('training_entry', '19:blob-1')).toBe(true);
    }
  );

  // Moderation ruling (2026-12-03): a version-only minor take-down routes its model's text restricted too, and
  // only while some version is still taken down; recomputed from current state, never sticky.
  it.each(MINOR_UNPUBLISH_REASONS)(
    "refuses a model's text while any of its versions is unpublished as %s, and passes it once lifted",
    async (reason) => {
      await model();
      expect(await subjectAllowed('model_text', '7')).toBe(true);
      await run(`UPDATE "ModelVersion" SET "status" = 'UnpublishedViolation',
                 "meta" = '{"unpublishedReason": "${reason}"}' WHERE "id" = 8`);
      expect(await subjectAllowed('model_text', '7')).toBe(false);
      await run(`UPDATE "ModelVersion" SET "status" = 'Published', "meta" = '{}' WHERE "id" = 8`);
      expect(await subjectAllowed('model_text', '7')).toBe(true);
    }
  );

  it.each([
    ['no reason', `'{}'`],
    ['a reason that is not a string', `'{"unpublishedReason": 1}'`],
    ['no meta', 'NULL'],
  ])('refuses a version taken down for a violation with %s', async (_, meta) => {
    await model();
    await run(
      `UPDATE "ModelVersion" SET "status" = 'Unpublished', "meta" = ${meta} WHERE "id" = 8`
    );
    // The control: an owner's own unpublish carries no reason and holds nothing.
    expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(true);
    await run(`UPDATE "ModelVersion" SET "status" = 'UnpublishedViolation' WHERE "id" = 8`);
    expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
  });

  it('refuses the text and training entries of a model taken down for a violation with no reason', async () => {
    await model();
    await run(`UPDATE "Model" SET "status" = 'Unpublished', "meta" = '{}'`);
    expect(await subjectAllowed('model_text', '7')).toBe(true);
    await run(`UPDATE "Model" SET "status" = 'UnpublishedViolation'`);
    expect(await subjectAllowed('model_text', '7')).toBe(false);
    expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
  });

  it.each(['Paused', 'Denied'])(
    'refuses the training entries of a version whose training data is %s, and no other',
    async (status) => {
      await model();
      await run(`UPDATE "ModelVersion" SET "trainingStatus" = 'Processing' WHERE "id" = 18`);
      // The control: a version that never trained, and one in another training state, hold nothing.
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(true);
      expect(await subjectAllowed('training_entry', '19:blob-1')).toBe(true);
      await run(`UPDATE "ModelVersion" SET "trainingStatus" = '${status}' WHERE "id" = 8`);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
      expect(await subjectAllowed('training_entry', '19:blob-1')).toBe(true);
    }
  );

  it.each(['minor', 'poi', 'tosViolation'])(
    'refuses the text and training entries of a model marked %s',
    async (flag) => {
      await model();
      expect(await subjectAllowed('model_text', '7')).toBe(true);
      await run(`UPDATE "Model" SET "${flag}" = true`);
      expect(await subjectAllowed('model_text', '7')).toBe(false);
      expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
    }
  );

  it("refuses a training entry under its model's CSAM text hold, and one whose file is gone", async () => {
    await run(`INSERT INTO "Model" ("id", "userId") VALUES (7, ${OWNER});
               INSERT INTO "ModelVersion" ("id", "modelId") VALUES (8, 7);
               INSERT INTO "ModelFile" VALUES (9, 8);`);
    expect(await subjectAllowed('training_entry', '10:blob-1')).toBe(false);
    await hold('Model', 7);
    expect(await subjectAllowed('training_entry', '9:blob-1')).toBe(false);
  });

  it("fails when held-url's CSAM text-hold test changes and the migration's two copies do not", () => {
    const migration = readFileSync(V3_SHADOW_MIGRATION, 'utf8');
    expect(migration.split(liveCsamTextHoldText('h')).length - 1).toBe(2);
  });
});

describe('v3_route', () => {
  const route = async (subjectType: string, subjectId: string) =>
    (
      await db.pg.query<{ route: string }>(`SELECT label_store.v3_route($1, $2) AS route`, [
        subjectType,
        subjectId,
      ])
    ).rows[0].route;

  it('routes an allowed subject to general, and a held, missing or unknown one to restricted', async () => {
    expect(await route('image', String(IMAGE))).toBe('general');
    expect(await route('image', '404')).toBe('restricted');
    expect(await route('shop_pack', '5')).toBe('restricted');
    await run(`UPDATE "Image" SET "poi" = true`);
    expect(await route('image', String(IMAGE))).toBe('restricted');
  });

  it('writes nothing to general for a route value it does not know', async () => {
    const write = () =>
      submitV3Prediction(
        pgliteKysely(() => db.pg),
        {
          subjectType: 'image',
          subjectId: String(IMAGE),
          contentHash: 'h',
          question: 'v3.s1.head',
          value: 'pg13',
          modelRef: 'head',
          sourceRef: 'head@abcdef012345',
          predictedAt: new Date('2027-06-01T12:00:00Z'),
          confidence: 0.9,
          scores: { pg13: 0.9 },
        }
      );
    await run('BEGIN');
    try {
      // A class a later migration might add: everything that is not 'general' must fail closed.
      await run(`CREATE OR REPLACE FUNCTION label_store.v3_route(p_subject_type TEXT, p_subject_id TEXT)
                 RETURNS TEXT LANGUAGE sql AS $$ SELECT 'restricted_x' $$`);
      expect(await write()).toEqual({ status: 'restricted', error: null });
      await expect(
        db.pg.query(
          `SELECT label_store.submit_prediction('image', $1, 'h', 'v3.s1.head', 'x', 'head@abc', 'r1')`,
          [String(IMAGE)]
        )
      ).rejects.toThrow(/V3 subject is restricted/);
    } finally {
      await run('ROLLBACK');
    }
    expect((await db.pg.query(`SELECT 1 FROM label_store.prediction`)).rows).toEqual([]);
    // The control: the real router sends it to general.
    expect(await write()).toEqual({ status: 'recorded', error: null });
  });
});
