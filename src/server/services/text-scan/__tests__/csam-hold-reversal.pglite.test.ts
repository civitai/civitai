import { readFileSync } from 'fs';
import path from 'path';
import { holdTakedownKey, takeDownPost } from '@civitai/db-queries/post-takedown';
import {
  csamQueueHeldText,
  heldUrlSql,
  postHeldImageSql,
  postTextCsamHeldText,
} from '@civitai/shared/held-url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { bootLabelStore } from '~/server/services/__tests__/label-store.fixture';
import { csamHoldBars } from '~/server/services/text-scan/csam-hold-bars';

/**
 * Reversing a Confirmed csam hold against real rows: what it ends (the hold's own hold on the text
 * and its post's takedown entry), what it keeps (the confirm, its label and every CsamReport), and
 * the two-step deploy (refused until the `Reversed` value is applied). Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { decideCsamHold, reverseCsamHold } = await import(
  '~/server/services/text-scan/csam-hold-decision'
);

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations'
);
const migration = (name: string) => readFileSync(`${MIGRATIONS}/${name}/migration.sql`, 'utf8');

const OWNER = 7;
const CONFIRMER = 10;
const REVERSER = 11;
const POST = 1;
const IMAGE = 100;
const POST_HOLD = 41;
const TEXT_HOLD = 42;
const POST_TEXT = 5;
const REASON = 'Confirmed by mistake on review.';

let pg: Awaited<ReturnType<typeof startPglitePrisma>>;
const kdb = pgliteKysely(() => pg.pg);

beforeAll(async () => {
  pg = await startPglitePrisma('');
  // The label store's fixture brings the image, post, report and hold tables; the rest are added.
  await bootLabelStore(pg.pg);
  await pg.pg.exec(`
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TABLE "JobQueue" ("entityId" int, "entityType" "EntityType", type text);
    ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "userId" int,
      ADD COLUMN IF NOT EXISTS "publishedAt" timestamp;
    ALTER TABLE "PostText" ADD COLUMN IF NOT EXISTS "updatedAt" timestamp;
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "postId" int,
      ADD COLUMN IF NOT EXISTS "needsReview" text, ADD COLUMN IF NOT EXISTS type text;
    CREATE TABLE IF NOT EXISTS "Report" (id int, reason text, status text);
    CREATE TABLE IF NOT EXISTS "ImageReport" ("imageId" int, "reportId" int);
    CREATE TABLE IF NOT EXISTS "CsamQueueSetAside" ("imageId" int, outcome text);
    ALTER TABLE "CsamReport" ADD COLUMN IF NOT EXISTS details jsonb,
      ADD COLUMN IF NOT EXISTS "reportSentAt" timestamp;
    ALTER TABLE "Model" ADD COLUMN IF NOT EXISTS meta jsonb,
      ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ModelVersion" ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'Published';
    ALTER TABLE "ImageCdnModeratorDelete" ADD COLUMN IF NOT EXISTS "userId" int;
    CREATE TABLE IF NOT EXISTS "ImageCdnShopTakedown" (url text, "userId" int);
    CREATE TABLE IF NOT EXISTS "EntityModeration" ("entityType" text, "entityId" int, status text,
      "triggeredLabels" text[], result jsonb);
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, activity text, "entityType" text,
      "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
  `);
});
afterAll(() => pg.stop());

/** A Confirmed hold, its confirm's label row, and for a Post hold the post taken down by it. */
async function seed() {
  // The three primary calls the reversal makes, run against the real rows.
  const w = dbMock.dbWrite;
  w.textScanHold.findFirst.mockImplementation(((args: never) =>
    pg.prisma.textScanHold.findFirst(args)) as never);
  w.$queryRaw.mockImplementation(((...args: never[]) =>
    (pg.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  w.$transaction.mockImplementation(((fn: never, opts: never) =>
    pg.prisma.$transaction(fn, opts)) as never);
  await pg.pg.exec(`
    TRUNCATE "User", "Post", "PostText", "Image", "CsamReport", "ModActivity", "TextScanHold",
      "EntityModeration", label_store.label, label_store.subject RESTART IDENTITY CASCADE;
    INSERT INTO "User" (id) VALUES (${OWNER});
    INSERT INTO "Post" (id, "userId", "publishedAt", metadata) VALUES (${POST}, ${OWNER}, '2026-11-01', '{}');
    INSERT INTO "Post" (id, "userId", "publishedAt", metadata) VALUES (${
      POST + 1
    }, ${OWNER}, '2026-11-01', '{}');
    INSERT INTO "PostText" (id, "postId", "csamHeld") VALUES (${POST_TEXT}, ${POST + 1}, true);
    INSERT INTO "Image" (id, url, "postId", "userId") VALUES (${IMAGE}, 'u-${IMAGE}', ${POST}, ${OWNER});
    INSERT INTO "TextScanHold" (id, "entityType", "entityId", label, "textHash", status, "userId", text,
        reason, "updatedAt", "decidedAt", "decidedById", meta)
      VALUES
      (${POST_HOLD}, 'Post', ${POST}, 'csam', 'hp', 'Confirmed', ${OWNER}, 'post text', 'r', now(),
        '2026-12-01', ${CONFIRMER}, '{"decision": "remove", "reportChoice": "none"}'),
      (${TEXT_HOLD}, 'PostText', ${POST_TEXT}, 'csam', 'ht', 'Confirmed', ${OWNER}, 'caption', 'r', now(),
        '2026-12-01', ${CONFIRMER}, '{"decision": "remove"}');
  `);
  await takeDownPost(kdb, {
    postId: POST,
    key: holdTakedownKey(POST_HOLD),
    kind: 'rules',
    by: CONFIRMER,
    reason: 'csam-text-hold',
  });
  for (const [id, type, text] of [
    [POST_HOLD, 'post_text', 'post text'],
    [TEXT_HOLD, 'post_text_text', 'caption'],
  ] as const)
    await pg.pg.query(
      `SELECT label_store.record_label(p_subject_type => $1, p_subject_id => $2,
        p_content_hash => label_store.text_hash($3), p_family => 'csam_text_hold',
        p_question => 'csam_text.verdict', p_value => 'csam', p_labeller_kind => 'moderator',
        p_source_ref => $4, p_labelled_at => '2026-12-01'::timestamptz,
        p_labeller_user_id => ${CONFIRMER}, p_reason => 'remove', p_reason_note => NULL,
        p_snapshot => '{}'::jsonb, p_owner_user_id => ${OWNER})`,
      [type, String(id === POST_HOLD ? POST : POST_TEXT), text, `TextScanHold:${id}`]
    );
}

const imageHeld = async () =>
  (
    await pg.pg.query<{ post: boolean; url: boolean }>(
      `SELECT ${postHeldImageSql('i')} AS post, ${heldUrlSql('i."url"')} AS url
       FROM "Image" i WHERE i.id = ${IMAGE}`
    )
  ).rows[0];
const holdRow = async (id: number) =>
  (
    await pg.pg.query<{ status: string; decidedById: number; meta: Record<string, unknown> }>(
      `SELECT status::text, "decidedById", meta FROM "TextScanHold" WHERE id = ${id}`
    )
  ).rows[0];
const labels = async () =>
  (
    await pg.pg.query<{ value: string; sourceRef: string; reason: string }>(
      `SELECT "value", "sourceRef", "reason" FROM label_store.label ORDER BY id`
    )
  ).rows;
const reverse = (holdId: number, actorId = REVERSER) =>
  reverseCsamHold({ holdId, reason: REASON, actor: { id: actorId } });

describe('before the Reversed migration is applied', () => {
  beforeEach(seed);

  it('refuses and leaves the hold Confirmed', async () => {
    await expect(reverse(POST_HOLD)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect((await holdRow(POST_HOLD)).status).toBe('Confirmed');
  });

  it('the held-image and csam queue readers still run', async () => {
    await expect(imageHeld()).resolves.toEqual({ post: true, url: true });
    await pg.pg.query(`SELECT ${csamQueueHeldText('Post', String(POST))} AS held`);
  });
});

describe('reversing a confirmed hold', () => {
  beforeAll(() => pg.pg.exec(migration('20280129120000_text_scan_hold_reversed')));
  beforeEach(seed);

  it("ends a Post hold's hold on the post's images and keeps the confirm", async () => {
    expect(await imageHeld()).toEqual({ post: true, url: true });

    const result = await reverse(POST_HOLD);

    expect(await imageHeld()).toEqual({ post: false, url: false });
    const row = await holdRow(POST_HOLD);
    expect(row.status).toBe('Reversed');
    expect(row.decidedById).toBe(CONFIRMER);
    expect(row.meta).toMatchObject({
      decision: 'remove',
      reportChoice: 'none',
      reversal: { by: REVERSER, reason: REASON, confirmedBy: CONFIRMER },
    });
    const { rows: posts } = await pg.pg.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM "Post" WHERE id = ${POST}`
    );
    expect(posts[0].metadata).not.toHaveProperty('takedown');
    expect(result).toMatchObject({
      status: 'Reversed',
      restore: [{ entityType: 'Post', entityId: POST }],
      warnings: [],
    });
  });

  it('writes a new not_csam label under its own source ref and keeps the csam one', async () => {
    await reverse(POST_HOLD);

    expect(await labels()).toEqual([
      { value: 'csam', sourceRef: `TextScanHold:${POST_HOLD}`, reason: 'remove' },
      { value: 'csam', sourceRef: `TextScanHold:${TEXT_HOLD}`, reason: 'remove' },
      { value: 'not_csam', sourceRef: `TextScanHold:${POST_HOLD}:reversal`, reason: 'reversal' },
    ]);
    // No consensus rule covers this question, so the current value is the subject's latest label.
    const { rows } = await pg.pg.query<{ value: string; n: number }>(
      `SELECT (array_agg(l."value" ORDER BY l."labelledAt" DESC, l.id DESC))[1] AS value, count(*)::int AS n
       FROM label_store.label l JOIN label_store.subject s ON s.id = l."subjectId"
       WHERE s."subjectType" = 'post_text' AND s."subjectId" = '${POST}'`
    );
    expect(rows).toEqual([{ value: 'not_csam', n: 2 }]);
  });

  it('adds a reversal audit row', async () => {
    await reverse(POST_HOLD);

    const { rows } = await pg.pg.query(
      `SELECT "userId", activity, "entityType", "entityId", details FROM "ModActivity"`
    );
    expect(rows).toEqual([
      {
        userId: REVERSER,
        activity: 'reverseCsamHold',
        entityType: 'textScanHold',
        entityId: POST_HOLD,
        details: expect.objectContaining({ reason: REASON, confirmedBy: String(CONFIRMER) }),
      },
    ]);
  });

  it('makes a PostText readable again', async () => {
    const held = async () =>
      (
        await pg.pg.query<{ held: boolean }>(
          `SELECT ${postTextCsamHeldText('t')} AS held FROM "PostText" t WHERE t.id = ${POST_TEXT}`
        )
      ).rows[0].held;
    expect(await held()).toBe(true);

    await reverse(TEXT_HOLD);

    expect(await held()).toBe(false);
  });

  it('leaves a PostText held while another csam hold on it is still Pending', async () => {
    await pg.pg.exec(`
      INSERT INTO "TextScanHold" (id, "entityType", "entityId", label, "textHash", status, "userId", text,
          reason, "updatedAt")
        VALUES (44, 'PostText', ${POST_TEXT}, 'csam', 'ht2', 'Pending', ${OWNER}, 'caption 2', 'r', now());
    `);

    await reverse(TEXT_HOLD);

    const { rows } = await pg.pg.query<{ csamHeld: boolean }>(
      `SELECT "csamHeld" FROM "PostText" WHERE id = ${POST_TEXT}`
    );
    expect(rows[0].csamHeld).toBe(true);
  });

  it('a dismissal releases a PostText no other csam hold stands on', async () => {
    await pg.pg.exec(`UPDATE "TextScanHold" SET status = 'Pending' WHERE id = ${TEXT_HOLD}`);

    await decideCsamHold({
      holdId: TEXT_HOLD,
      textHash: 'ht',
      decision: 'dismiss',
      actor: { id: REVERSER },
      tracker: {} as never,
    });

    const { rows } = await pg.pg.query<{ csamHeld: boolean }>(
      `SELECT "csamHeld" FROM "PostText" WHERE id = ${POST_TEXT}`
    );
    expect(rows[0].csamHeld).toBe(false);
  });

  it('a dismissal leaves a PostText held while another csam hold on it is Confirmed', async () => {
    await pg.pg.exec(`
      INSERT INTO "TextScanHold" (id, "entityType", "entityId", label, "textHash", status, "userId", text,
          reason, "updatedAt")
        VALUES (44, 'PostText', ${POST_TEXT}, 'csam', 'ht2', 'Pending', ${OWNER}, 'caption 2', 'r', now());
    `);

    await decideCsamHold({
      holdId: 44,
      textHash: 'ht2',
      decision: 'dismiss',
      actor: { id: REVERSER },
      tracker: {} as never,
    });

    const { rows } = await pg.pg.query<{ csamHeld: boolean; status: string }>(
      `SELECT t."csamHeld", h.status FROM "PostText" t, "TextScanHold" h WHERE t.id = ${POST_TEXT} AND h.id = 44`
    );
    expect(rows[0]).toEqual({ csamHeld: true, status: 'Dismissed' });
  });

  it("releases a song held for its lyrics and clears its post's takedown", async () => {
    const [song, songPost, lyricsHold] = [200, POST + 2, 43];
    await pg.pg.exec(`
      INSERT INTO "Post" (id, "userId", "publishedAt", metadata) VALUES (${songPost}, ${OWNER}, '2026-11-01', '{}');
      INSERT INTO "Image" (id, url, "postId", "userId", type, "needsReview", metadata)
        VALUES (${song}, 'u-${song}', ${songPost}, ${OWNER}, 'audio', 'csam',
          '{"csamHold": {"lyrics": ${lyricsHold}}}');
      INSERT INTO "TextScanHold" (id, "entityType", "entityId", label, "textHash", status, "userId", text,
          reason, "updatedAt", "decidedAt", "decidedById", meta)
        VALUES (${lyricsHold}, 'TrackLyrics', ${song}, 'csam', 'hl', 'Confirmed', ${OWNER}, 'lyrics', 'r',
          now(), '2026-12-01', ${CONFIRMER}, '{"decision": "remove"}');
    `);
    await takeDownPost(kdb, {
      postId: songPost,
      key: holdTakedownKey(lyricsHold),
      kind: 'rules',
      by: CONFIRMER,
      reason: 'csam-text-hold',
    });

    const result = await reverse(lyricsHold);

    const { rows: songs } = await pg.pg.query<{
      needsReview: string | null;
      metadata: Record<string, unknown>;
    }>(`SELECT "needsReview", metadata FROM "Image" WHERE id = ${song}`);
    expect(songs).toEqual([{ needsReview: null, metadata: {} }]);
    const { rows: posts } = await pg.pg.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM "Post" WHERE id = ${songPost}`
    );
    expect(posts[0].metadata).not.toHaveProperty('takedown');
    expect(result.restore).toEqual([
      expect.objectContaining({ entityType: 'Post', entityId: songPost }),
    ]);
  });

  it('keeps the images of an author named on a CSAM report held, and leaves the report alone', async () => {
    await pg.pg.exec(`INSERT INTO "CsamReport" (id, "userId", details, images)
      VALUES (1, ${OWNER}, '{"a": 1}', '[{"id": ${IMAGE}}]')`);
    const report = async () => (await pg.pg.query(`SELECT * FROM "CsamReport"`)).rows;
    const before = await report();

    const result = await reverse(POST_HOLD);

    expect(await imageHeld()).toEqual({ post: false, url: true });
    expect(await report()).toEqual(before);
    expect(result.warnings).toEqual([expect.stringContaining('named on a CSAM report')]);
  });

  it('warns when the author is banned', async () => {
    await pg.pg.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = ${OWNER}`);
    expect((await reverse(POST_HOLD)).warnings).toEqual([expect.stringContaining('banned')]);
  });

  it('says the images stay held when the confirm left no takedown entry to clear', async () => {
    // A confirm from before takedown entries unpublished the post without a `hold:<id>` entry.
    await pg.pg.exec(`UPDATE "Post" SET metadata = '{}' WHERE id = ${POST}`);

    const { restore } = await reverse(POST_HOLD);

    expect(restore).toEqual([
      expect.objectContaining({
        entityType: 'Post',
        entityId: POST,
        note: expect.stringContaining('Its images stay held until it is republished.'),
      }),
    ]);
  });

  it("lists the confirm's strike for a remove_strike decision", async () => {
    await pg.pg.exec(
      `UPDATE "TextScanHold" SET meta = '{"decision": "remove_strike"}' WHERE id = ${POST_HOLD}`
    );

    const { restore } = await reverse(POST_HOLD);

    expect(restore).toEqual([
      expect.objectContaining({ entityType: 'Post', entityId: POST }),
      expect.objectContaining({ entityType: 'User', entityId: OWNER }),
    ]);
    expect(restore[0].note).not.toContain('stay held');
  });

  it('refuses the confirmer, and a hold that is not Confirmed', async () => {
    await expect(reverse(POST_HOLD, CONFIRMER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await reverse(POST_HOLD);
    await expect(reverse(POST_HOLD)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await labels()).toHaveLength(3);
  });
});

describe('a reversed hold lets its csam verdict go, as a dismissed one does', () => {
  // Idempotent: this block also runs alone.
  beforeAll(() => pg.pg.exec(migration('20280129120000_text_scan_hold_reversed')));

  it('in the csam queue SQL', async () => {
    await seed();
    await pg.pg.exec(`
      INSERT INTO "EntityModeration" VALUES ('Post', ${POST}, 'Succeeded', '{csam}', '{"textHash": "hp"}');
      UPDATE "TextScanHold" SET status = 'Reversed' WHERE id = ${POST_HOLD};
    `);
    const held = async () =>
      (
        await pg.pg.query<{ held: boolean }>(
          `SELECT ${csamQueueHeldText('Post', String(POST))} AS held`
        )
      ).rows[0].held;

    expect(await held()).toBe(false);
    await pg.pg.exec(`UPDATE "TextScanHold" SET "textHash" = 'other' WHERE id = ${POST_HOLD}`);
    expect(await held()).toBe(true);
  });

  it('in csamHoldBars', () => {
    const verdict = { triggeredLabels: ['csam'], result: { textHash: 'hp' } };
    expect(csamHoldBars(verdict, [{ status: 'Reversed', textHash: 'hp', meta: {} }])).toBe(false);
    expect(csamHoldBars(verdict, [{ status: 'Confirmed', textHash: 'hp', meta: {} }])).toBe(true);
  });
});
