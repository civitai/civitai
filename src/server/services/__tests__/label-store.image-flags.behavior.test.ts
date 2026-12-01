import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootLabelStore } from './label-store.fixture';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * An image flagged as a minor or a real person stays in the store but leaves training while the flag
 * stands, and comes back when it lifts: the flag can be lifted, so nothing is scrubbed. The rule is
 * migration 20271231180000_label_store_image_flags (civitai/civitai#11084). Runs the committed migrations.
 */

const db = { pg: null as unknown as PGlite };

const IMAGE = 501;
const ITEM = 7;
const MODS = [21, 22, 23];
const FLAGS = ['minor', 'acceptableMinor', 'poi'] as const;
const REVIEWS = ['minor', 'poi'] as const;

beforeAll(async () => {
  db.pg = await PGlite.create();
  await bootLabelStore(db.pg);
});

afterAll(async () => {
  await db.pg.close();
});

beforeEach(async () => {
  await db.pg.exec(`
    TRUNCATE label_store.subject, label_store.change, label_store.record_failure RESTART IDENTITY CASCADE;
    TRUNCATE "Image", "CsamReport" RESTART IDENTITY CASCADE;
  `);
  await db.pg.query(
    `INSERT INTO "Image" ("id", "userId", "url", "pHash") VALUES ($1, 11, 'u-501', 77)`,
    [IMAGE]
  );
  await db.pg.query(`INSERT INTO "ScanLabelItem" ("id", "imageId") VALUES ($1, $2)`, [ITEM, IMAGE]);
  // Three agreeing votes meet the image.block rule.
  for (const m of MODS)
    await db.pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block") VALUES ($1, $2, false)`,
      [ITEM, m]
    );
});

const rows = async <T = Record<string, unknown>>(sql: string) => (await db.pg.query<T>(sql)).rows;
const setImage = (set: string) => db.pg.query(`UPDATE "Image" SET ${set} WHERE "id" = ${IMAGE}`);
const trainable = () => rows(`SELECT "siteId" FROM label_store.training_examples`);
const subject = async () =>
  (
    await rows<{ excludedAt: Date | null; pHash: number | null; snapshot: unknown }>(
      `SELECT "excludedAt", "pHash", "snapshot" FROM label_store.subject`
    )
  )[0];

describe('an image flagged after it was labelled', () => {
  it('is trainable before the flag (the control)', async () => {
    expect(await trainable()).toEqual([{ siteId: String(IMAGE) }]);
  });

  it.each(FLAGS)('%s: leaves training, keeps its snapshot and pHash', async (flag) => {
    await setImage(`"${flag}" = true`);

    expect(await trainable()).toEqual([]);
    expect(await subject()).toMatchObject({
      excludedAt: null,
      pHash: 77,
      snapshot: { url: 'u-501' },
    });
  });

  it.each(FLAGS)('%s: is trainable again once the flag lifts', async (flag) => {
    await setImage(`"${flag}" = true`);
    expect(await trainable()).toEqual([]);

    await setImage(`"${flag}" = false`);
    expect(await trainable()).toEqual([{ siteId: String(IMAGE) }]);
  });

  it('a later label on a flagged image keeps it out of training and its content in place', async () => {
    await setImage(`"minor" = true`);
    await db.pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block") VALUES ($1, 24, false)`,
      [ITEM]
    );

    expect(await trainable()).toEqual([]);
    expect(await subject()).toMatchObject({ excludedAt: null, pHash: 77 });
  });

  it.each(REVIEWS)(
    'needsReview %s: leaves training, keeps its content, and returns when lifted',
    async (review) => {
      await setImage(`"needsReview" = '${review}'`);
      expect(await trainable()).toEqual([]);
      expect(await subject()).toMatchObject({ excludedAt: null, pHash: 77 });

      await setImage(`"needsReview" = NULL`);
      expect(await trainable()).toEqual([{ siteId: String(IMAGE) }]);
    }
  );

  it('another needsReview value leaves the example in place (the control)', async () => {
    await setImage(`"needsReview" = 'tag'`);

    expect(await trainable()).toEqual([{ siteId: String(IMAGE) }]);
    expect(await subject()).toMatchObject({ excludedAt: null, pHash: 77 });
  });

  it('the existing CSAM exclusion is unchanged', async () => {
    await setImage(`"blockedFor" = 'CSAM'`);
    await db.pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block") VALUES ($1, 24, false)`,
      [ITEM]
    );

    expect(await trainable()).toEqual([]);
    expect(await subject()).toMatchObject({ pHash: null, snapshot: null });
    expect((await subject()).excludedAt).not.toBeNull();
  });
});

describe('a subject whose flags cannot be read', () => {
  // Deliberate: a deleted row takes its flags with it, so a flagged image that is then deleted must not
  // come back. Do not relax this to "no row, no flag" without a stored flag to fall back on.
  it('a flagged image stays out of training once its row is deleted', async () => {
    await setImage(`"minor" = true`);
    await db.pg.query(`DELETE FROM "Image" WHERE "id" = ${IMAGE}`);

    expect(await trainable()).toEqual([]);
    expect(await subject()).toMatchObject({ excludedAt: null, pHash: 77 });
  });

  it.each(['abc', '9999999999', '99999999999'])(
    'an image subject id %s that names no Image row is held back, and the view still reads',
    async (siteId) => {
      for (const m of MODS)
        await db.pg.query(
          `SELECT label_store.record_label(
             p_subject_type => 'image', p_subject_id => $1, p_content_hash => 'h',
             p_family => 'test', p_question => 'image.block', p_value => 'clear',
             p_labeller_kind => 'moderator', p_labeller_user_id => $2, p_source_ref => $3,
             p_labelled_at => now())`,
          [siteId, m, `odd-${siteId}-${m}`]
        );
      // Trainable by its consensus, so only the view's join can hold it back.
      expect(
        await rows(
          `SELECT c."trainable" FROM label_store.consensus c JOIN label_store.subject s ON s."id" = c."subjectId" WHERE s."subjectId" = '${siteId}'`
        )
      ).toEqual([{ trainable: true }]);

      expect(await trainable()).toEqual([{ siteId: String(IMAGE) }]);
    }
  );

  it('a subject that is not an image is not held back (the control)', async () => {
    await db.pg.exec(`INSERT INTO label_store.rule VALUES ('test.text', 1, 3, true)`);
    for (const m of MODS)
      await db.pg.query(
        `SELECT label_store.record_label(
           p_subject_type => 'model_text', p_subject_id => '9', p_content_hash => 'h',
           p_family => 'test', p_question => 'test.text', p_value => 'clear',
           p_labeller_kind => 'moderator', p_labeller_user_id => $1, p_source_ref => $2,
           p_labelled_at => now())`,
        [m, `text-${m}`]
      );

    expect(await rows(`SELECT "siteId" FROM label_store.training_examples ORDER BY 1`)).toEqual([
      { siteId: String(IMAGE) },
      { siteId: '9' },
    ]);
  });
});
