import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import {
  clearPostTakedown,
  holdTakedownKey,
  MANUAL_TAKEDOWN_KEY,
  takeDownPost,
} from '@civitai/db-queries/post-takedown';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { postUnpublishContextOf } from '~/server/utils/post-unpublish-context';

vi.setConfig({ hookTimeout: 60_000 });

const MIGRATIONS = `${__dirname}/../../../../packages/civitai-db-schema/prisma/migrations`;
const POST = 1;
const OWNER = 7;
const MOD = 99;
const HOLD_A = 501;
const HOLD_B = 502;
const PUBLISHED_AT = '2026-11-01T00:00:00';
const REASON = 'made-up-reason';

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TABLE "JobQueue" ("entityId" int, "entityType" "EntityType", type text);
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp, metadata jsonb, "modelVersionId" int);
    CREATE TABLE "Model" (id int PRIMARY KEY, status text NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL);
    CREATE TABLE "TextScanHold" (id int PRIMARY KEY, status text NOT NULL);
  `);
  // Both guards on the table, as in production: a kept delete's and a takedown's.
  for (const name of [
    '20271126120000_post_pending_delete_publish_guard',
    '20280126120000_post_takedown_publish_guard',
  ])
    await pg.exec(readFileSync(`${MIGRATIONS}/${name}/migration.sql`, 'utf8'));
});
afterAll(() => pg.close());

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Post", "TextScanHold", "JobQueue", "Model", "ModelVersion"`);
  await pg.exec(`INSERT INTO "Post" (id, "userId", "publishedAt", metadata)
    VALUES (${POST}, ${OWNER}, '${PUBLISHED_AT}', '{"other":1}')`);
});

const read = async () =>
  (
    await pg.query<{ publishedAt: Date | null; metadata: Record<string, any> | null }>(
      `SELECT "publishedAt", metadata FROM "Post" WHERE id = ${POST}`
    )
  ).rows[0];

const hold = (key: number, status = 'Confirmed') =>
  pg.exec(`INSERT INTO "TextScanHold" (id, status) VALUES (${key}, '${status}')`);
const byHold = (holdId: number, reason = 'hold-reason') =>
  takeDownPost(db, { postId: POST, key: holdTakedownKey(holdId), kind: 'rules', by: MOD, reason });
const byHand = (kind: 'rules' | 'other', reason = REASON) =>
  takeDownPost(db, { postId: POST, key: MANUAL_TAKEDOWN_KEY, kind, by: MOD + 1, reason });
const clear = (...keys: string[]) => clearPostTakedown(db, { postId: POST, keys });

// The publish statements of each path that can put a post up, as each one writes it.
const PUBLISHES = {
  "the owner's edit": `UPDATE "Post" SET
      "publishedAt" = CASE WHEN metadata->>'prevPublishedAt' IS NOT NULL
        THEN (metadata->>'prevPublishedAt')::timestamptz ELSE now() END,
      metadata = metadata - ARRAY['unpublishedAt', 'unpublishedBy', 'prevPublishedAt',
        'unpublishedReason', 'takedown', 'takedownClearedAt']
    WHERE id = ${POST} AND "publishedAt" IS NULL RETURNING "publishedAt"`,
  'scheduled publishing and a model or version publish': `UPDATE "Post" p SET
      "publishedAt" = CASE WHEN p.metadata->>'prevPublishedAt' IS NOT NULL
        THEN (p.metadata->>'prevPublishedAt')::timestamptz ELSE now() END,
      metadata = p.metadata - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt' - 'unpublishedReason'
    WHERE p.id = ${POST} RETURNING "publishedAt"`,
  'a crucible entry or a tree farm ship': `UPDATE "Post" SET "publishedAt" = now()
    WHERE id = ${POST} AND "publishedAt" IS NULL RETURNING "publishedAt"`,
};
const ownerEdit = PUBLISHES["the owner's edit"];

const ownerView = async (viewerIsModerator = false) =>
  postUnpublishContextOf((await read()).metadata ?? {}, 3, false, viewerIsModerator);

describe('a takedown', () => {
  it('unpublishes a public post with the stamps and date a republish restores', async () => {
    expect(await byHand('other')).toEqual({ id: POST, userId: OWNER, wasPublic: true });

    const { publishedAt, metadata } = await read();
    expect(publishedAt).toBeNull();
    expect(metadata).toMatchObject({
      other: 1,
      prevPublishedAt: PUBLISHED_AT,
      unpublishedBy: MOD + 1,
      unpublishedReason: REASON,
      takedown: { manual: { kind: 'other', by: MOD + 1, reason: REASON } },
    });
    expect(metadata!.unpublishedAt).toBe(metadata!.takedown.manual.at);
  });

  it('marks a post with NULL metadata', async () => {
    await pg.exec(`UPDATE "Post" SET metadata = NULL`);
    await byHand('rules');

    expect((await read()).metadata).toMatchObject({
      unpublishedReason: REASON,
      takedown: { manual: { kind: 'rules' } },
    });
  });

  it('marks a draft without stamping it, so it cannot be published later', async () => {
    await pg.exec(`UPDATE "Post" SET "publishedAt" = NULL, metadata = NULL`);
    expect(await byHand('other')).toMatchObject({ wasPublic: false });

    const { metadata } = await read();
    expect(Object.keys(metadata!)).toEqual(['takedown']);
    await pg.exec(ownerEdit);
    expect((await read()).publishedAt).toBeNull();
  });

  it("keeps an earlier unpublish's stamps on a post already down, and clearing leaves them", async () => {
    const earlier = {
      unpublishedAt: '2026-11-02T00:00:00.000Z',
      unpublishedBy: 5,
      unpublishedReason: 'a-model-unpublish',
      prevPublishedAt: PUBLISHED_AT,
    };
    await pg.query(`UPDATE "Post" SET "publishedAt" = NULL, metadata = $1`, [earlier]);
    await byHand('rules');
    expect((await read()).metadata).toMatchObject(earlier);

    await clear(MANUAL_TAKEDOWN_KEY);
    expect((await read()).metadata).toEqual(earlier);
  });

  it("drops an earlier parent unpublish's stamps when the last entry goes after the parent is back up", async () => {
    const earlier = {
      unpublishedAt: '2026-11-02T00:00:00.000Z',
      unpublishedBy: 5,
      unpublishedReason: 'a-model-unpublish',
      prevPublishedAt: PUBLISHED_AT,
    };
    await pg.exec(`INSERT INTO "Model" VALUES (3, 'Published');
      INSERT INTO "ModelVersion" VALUES (30, 3, 'Published');
      UPDATE "Post" SET "modelVersionId" = 30`);
    await pg.query(`UPDATE "Post" SET "publishedAt" = NULL, metadata = $1`, [earlier]);
    await byHand('rules');

    await clear(MANUAL_TAKEDOWN_KEY);
    expect((await ownerView()).wasPublished).toBe(false);
    await pg.exec(ownerEdit);
    expect((await read()).publishedAt?.toISOString()).toBe(`${PUBLISHED_AT}.000Z`);
  });

  it("keeps a parent unpublish's stamps while the version is still down", async () => {
    const earlier = {
      unpublishedAt: '2026-11-02T00:00:00.000Z',
      unpublishedBy: 5,
      prevPublishedAt: PUBLISHED_AT,
    };
    await pg.exec(`INSERT INTO "Model" VALUES (3, 'Published');
      INSERT INTO "ModelVersion" VALUES (30, 3, 'Unpublished');
      UPDATE "Post" SET "modelVersionId" = 30`);
    await pg.query(`UPDATE "Post" SET "publishedAt" = NULL, metadata = $1`, [earlier]);
    await byHand('rules');

    await clear(MANUAL_TAKEDOWN_KEY);
    expect((await read()).metadata).toEqual(earlier);
  });

  // A private collection's hide leaves only prevPublishedAt; takedownClearedAt would stop its restore.
  it("leaves a collection-hidden post's stamps for the collection to restore", async () => {
    const hidden = { prevPublishedAt: PUBLISHED_AT, unpublishedByCollection: 7 };
    await pg.exec(`INSERT INTO "Model" VALUES (3, 'Published');
      INSERT INTO "ModelVersion" VALUES (30, 3, 'Published');
      UPDATE "Post" SET "modelVersionId" = 30`);
    await pg.query(`UPDATE "Post" SET "publishedAt" = NULL, metadata = $1`, [hidden]);
    await byHand('rules');

    await clear(MANUAL_TAKEDOWN_KEY);
    expect((await read()).metadata).toEqual(hidden);
  });
});

describe.each(Object.entries(PUBLISHES))('a publish by %s', (_, publish) => {
  it('leaves a taken-down post down with its mark and stamps unchanged', async () => {
    await byHand('other');
    const before = await read();

    const { rows } = await pg.query<{ publishedAt: Date | null }>(publish);

    expect(rows).toEqual([{ publishedAt: null }]);
    expect(await read()).toEqual(before);
  });

  // Wrong direction: a post with no mark publishes exactly as before.
  it('publishes a post with no mark', async () => {
    await pg.exec(`UPDATE "Post" SET "publishedAt" = NULL`);
    await pg.query(publish);
    expect((await read()).publishedAt).not.toBeNull();
  });
});

// The kept delete's guard nulls the publish too; it must not run first and leave the mark stripped.
describe.each(Object.entries(PUBLISHES))(
  'a publish by %s of a post whose delete is also queued',
  (_, publish) => {
    it('keeps the takedown mark', async () => {
      await byHand('rules');
      await pg.exec(`INSERT INTO "JobQueue" VALUES (${POST}, 'Post', 'PendingDelete')`);
      const before = await read();

      await pg.query(publish);

      expect(await read()).toEqual(before);
    });
  }
);

describe("a moderator's republish", () => {
  it('goes through, restores the date and drops the mark', async () => {
    await byHold(HOLD_A);
    await pg.exec(`BEGIN; SELECT set_config('civitai.post_takedown_republish', 'on', true);
      ${ownerEdit}; COMMIT;`);

    const { publishedAt, metadata } = await read();
    expect(publishedAt?.toISOString()).toBe(`${PUBLISHED_AT}.000Z`);
    expect(metadata).toEqual({ other: 1 });
  });

  it('is only for its own transaction', async () => {
    await byHold(HOLD_A);
    await pg.exec(
      `BEGIN; SELECT set_config('civitai.post_takedown_republish', 'on', true); COMMIT;`
    );
    await pg.exec(ownerEdit);
    expect((await read()).publishedAt).toBeNull();
  });
});

describe('two takedowns', () => {
  it.each([
    ['a hold, then a manual one', [() => byHold(HOLD_A), () => byHand('other')]],
    ['a manual one, then a hold', [() => byHand('other'), () => byHold(HOLD_A)]],
    // The hold's reason is what keeps the post's media held; a later manual rule must not replace it.
    ['a hold, then a manual broken rule', [() => byHold(HOLD_A), () => byHand('rules')]],
    ['a manual broken rule, then a hold', [() => byHand('rules'), () => byHold(HOLD_A)]],
  ])("%s: the hold's stamps show, whichever came first", async (_, steps) => {
    for (const step of steps) await step();
    const { metadata } = await read();
    expect(metadata!.unpublishedReason).toBe('hold-reason');
    expect(Object.keys(metadata!.takedown).sort()).toEqual([holdTakedownKey(HOLD_A), 'manual']);
    expect((await ownerView()).takedownNotice).toBe(
      "A moderator unpublished this post because it doesn't follow our Terms of Service."
    );
  });

  it('a second manual takedown replaces the first, but never turns a broken rule into another', async () => {
    await byHand('rules', 'first');
    await byHand('other', 'second');
    expect((await read()).metadata!.takedown.manual).toMatchObject({
      kind: 'rules',
      reason: 'second',
    });
  });

  it('a manual one cleared while a confirmed hold stands: still down, stamps from the hold', async () => {
    await hold(HOLD_A);
    await byHold(HOLD_A);
    await byHand('rules');

    expect(await clear(MANUAL_TAKEDOWN_KEY)).toMatchObject({ cleared: true, stillDown: true });
    const { metadata } = await read();
    expect(Object.keys(metadata!.takedown)).toEqual([holdTakedownKey(HOLD_A)]);
    expect(metadata).toMatchObject({ unpublishedBy: MOD, unpublishedReason: 'hold-reason' });
    await pg.exec(ownerEdit);
    expect((await read()).publishedAt).toBeNull();
  });

  it('hold A then manual; clear A, then the manual one: no hold reason is left', async () => {
    await byHold(HOLD_A);
    await byHand('other');
    await hold(HOLD_A, 'Dismissed');

    await clear(holdTakedownKey(HOLD_A));
    expect((await read()).metadata).toMatchObject({
      unpublishedBy: MOD + 1,
      unpublishedReason: REASON,
    });

    await clear(MANUAL_TAKEDOWN_KEY);
    const { metadata } = await read();
    expect(JSON.stringify(metadata)).not.toContain('hold-reason');
    expect(metadata).not.toHaveProperty('takedown');
    expect(metadata).not.toHaveProperty('unpublishedReason');
  });

  it('two holds, one cleared: the other keeps the post down with its own stamps', async () => {
    await byHold(HOLD_A, 'reason-a');
    await byHold(HOLD_B, 'reason-b');

    await clear(holdTakedownKey(HOLD_B));
    expect((await read()).metadata).toMatchObject({ unpublishedReason: 'reason-a' });
    await clear(holdTakedownKey(HOLD_A));
    expect((await read()).metadata).not.toHaveProperty('takedown');
  });

  it('two holds cleared at once leave no empty mark', async () => {
    await byHold(HOLD_A);
    await byHold(HOLD_B);

    expect(await clear(holdTakedownKey(HOLD_A), holdTakedownKey(HOLD_B))).toMatchObject({
      cleared: true,
      stillDown: false,
    });
    expect((await read()).metadata).not.toHaveProperty('takedown');
  });
});

describe('clearing', () => {
  it("refuses a confirmed hold's entry and changes nothing", async () => {
    await hold(HOLD_A);
    await byHold(HOLD_A);
    const before = await read();

    expect(await clear(holdTakedownKey(HOLD_A))).toEqual({
      cleared: false,
      refused: 'standing-hold',
    });
    expect(await read()).toEqual(before);
    await pg.exec(ownerEdit);
    expect((await read()).publishedAt).toBeNull();
  });

  // A confirm writes the entry before the hold turns Confirmed; a clear in that window must not lift it.
  it("refuses a Pending hold's entry until the hold is dismissed", async () => {
    await hold(HOLD_A, 'Pending');
    await byHold(HOLD_A);

    expect(await clear(holdTakedownKey(HOLD_A))).toEqual({
      cleared: false,
      refused: 'standing-hold',
    });
    await pg.exec(`UPDATE "TextScanHold" SET status = 'Dismissed' WHERE id = ${HOLD_A}`);
    expect(await clear(holdTakedownKey(HOLD_A))).toMatchObject({ cleared: true, stillDown: false });
  });

  it('refuses an entry the post does not carry', async () => {
    await byHand('other');
    expect(await clear(holdTakedownKey(HOLD_A))).toEqual({ cleared: false, refused: 'no-entry' });
  });

  it('the last one: a plain unpublished post its owner publishes again at its original date', async () => {
    await byHand('rules');
    expect((await ownerView()).wasPublished).toBe(false);

    await clear(MANUAL_TAKEDOWN_KEY);
    expect(await ownerView()).toEqual({
      wasPublished: false,
      unavailable: false,
      unpublishedAt: null,
      unpublishedBy: null,
      takedownNotice: null,
      parentModelId: 3,
    });

    await pg.exec(ownerEdit);
    const { publishedAt, metadata } = await read();
    expect(publishedAt?.toISOString()).toBe(`${PUBLISHED_AT}.000Z`);
    expect(metadata).toEqual({ other: 1 });
  });

  it('the note a cleared takedown leaves goes with any publish', async () => {
    await byHand('other');
    await clear(MANUAL_TAKEDOWN_KEY);
    await pg.query(PUBLISHES['a crucible entry or a tree farm ship']);
    expect((await read()).metadata).not.toHaveProperty('takedownClearedAt');
  });
});

describe("what a taken-down post's owner reads", () => {
  it('the line for its kind, never the parent text or who took it down', async () => {
    await byHand('other');
    expect(await ownerView()).toMatchObject({
      wasPublished: false,
      unpublishedBy: null,
      takedownNotice: 'A moderator unpublished this post.',
    });
    expect((await ownerView(true)).unpublishedBy).toBe(MOD + 1);
  });
});
