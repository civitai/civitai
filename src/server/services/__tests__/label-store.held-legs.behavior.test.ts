import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { childBrowsingTagIds, NsfwLevel } from '@civitai/shared';
import { GRACE_PRIOR_NEEDS_REVIEW_KEY } from '@civitai/shared/account-deletion-grace';
import { bootLabelStore } from './label-store.fixture';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * An image the gate holds for CSAM or minor content leaves training at read time, before any sweep or new label, and
 * comes back when the hold lifts. Migration 20271231190000_label_store_held_legs, whose legs `labelStoreHeldSql`
 * (apps/knights) generates. The labelled image has no pHash unless a case gives it one, so the pHash twin leg stays
 * out of every case but its own. Why each leg is here: docs/features/label-store.md (Reading).
 */

const db = { pg: null as unknown as PGlite };

const IMAGE = 501;
const OWNER = 11;
const ITEM = 7;
const MODS = [21, 22, 23];
const OTHER = 601;
const HASH = 77;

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
    TRUNCATE "Image", "CsamReport", "BlockedImage", "ImageCdnModeratorDelete", "ImageResourceNew",
      "ModelVersion", "Model", "TagsOnImageDetails" RESTART IDENTITY CASCADE;
  `);
  await db.pg.query(`INSERT INTO "Image" ("id", "userId", "url") VALUES ($1, $2, 'u-501')`, [
    IMAGE,
    OWNER,
  ]);
  await db.pg.query(`INSERT INTO "ScanLabelItem" ("id", "imageId") VALUES ($1, $2)`, [ITEM, IMAGE]);
  // Three agreeing votes meet the image.block rule.
  for (const m of MODS)
    await db.pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block") VALUES ($1, $2, false)`,
      [ITEM, m]
    );
});

const run = (sql: string) => db.pg.exec(sql);
const trainable = async () =>
  (await db.pg.query(`SELECT "siteId" FROM label_store.training_examples`)).rows;
const IN = [{ siteId: String(IMAGE) }];

/** Out of training, and only through the view: the subject is not excluded and its consensus is still trainable. */
async function expectHeldAtReadTime() {
  expect(await trainable()).toEqual([]);
  const { rows } = await db.pg.query(
    `SELECT s."excludedAt", c."trainable" FROM label_store.subject s
     JOIN label_store.consensus c ON c."subjectId" = s."id"`
  );
  expect(rows).toEqual([{ excludedAt: null, trainable: true }]);
}

const otherImage = (columns: string) =>
  run(`INSERT INTO "Image" ("id", "userId", "url", "pHash", "needsReview", "blockedFor", "ingestion")
       VALUES ${columns}`);

it('an image no leg holds is trainable (the control)', async () => {
  // Held media elsewhere, at another url and pHash, owned by someone else.
  await otherImage(`(${OTHER}, 12, 'u-601', 88, 'csam', NULL, 'Scanned')`);
  await run(`INSERT INTO "CsamReport" ("userId", "images") VALUES (12, '[${OTHER}]')`);
  await run(`INSERT INTO "BlockedImage" VALUES (88, 'CSAM')`);

  expect(await trainable()).toEqual(IN);
});

describe('a minor or real-person review moved aside by a grace block', () => {
  const prior = (value: string) =>
    run(`UPDATE "Image" SET "metadata" = jsonb_build_object('${GRACE_PRIOR_NEEDS_REVIEW_KEY}', '${value}')
         WHERE "id" = ${IMAGE}`);

  it.each(['minor', 'poi'])(
    '%s: leaves training, and returns when the record goes',
    async (review) => {
      await prior(review);
      await expectHeldAtReadTime();

      await run(`UPDATE "Image" SET "metadata" = '{}' WHERE "id" = ${IMAGE}`);
      expect(await trainable()).toEqual(IN);
    }
  );

  it('another recorded review holds nothing (the control)', async () => {
    await prior('tag');
    expect(await trainable()).toEqual(IN);
  });
});

describe('held by its own row or its owner', () => {
  it.each([
    ['in the CSAM queue', `"needsReview" = 'csam'`, `"needsReview" = NULL`],
    ['blocked for CSAM in a comma list', `"blockedFor" = 'tos,CSAM'`, `"blockedFor" = NULL`],
  ])('%s: leaves training, and returns when lifted', async (_name, hold, lift) => {
    await run(`UPDATE "Image" SET ${hold} WHERE "id" = ${IMAGE}`);
    await expectHeldAtReadTime();

    await run(`UPDATE "Image" SET ${lift} WHERE "id" = ${IMAGE}`);
    expect(await trainable()).toEqual(IN);
  });

  it.each([
    ['the subject', `("userId") VALUES (${OWNER})`],
    ['the secondary user', `("userId", "details") VALUES (99, '{"secondaryUserId": ${OWNER}}')`],
  ])(
    'an owner named on a CSAM report as %s: leaves training, and returns when the report goes',
    async (_n, report) => {
      await run(`INSERT INTO "CsamReport" ${report}`);
      await expectHeldAtReadTime();

      await run(`DELETE FROM "CsamReport"`);
      expect(await trainable()).toEqual(IN);
    }
  );

  describe('under an AiNotVerified block', () => {
    const aiNotVerified = () =>
      run(`UPDATE "Image" SET "blockedFor" = 'AiNotVerified' WHERE "id" = ${IMAGE}`);

    it.each([
      ['the subject', `("userId") VALUES (${OWNER})`],
      ['the secondary user', `("userId", "details") VALUES (99, '{"secondaryUserId": ${OWNER}}')`],
    ])('an owner named on a CSAM report as %s still holds the image', async (_n, report) => {
      await aiNotVerified();
      await run(`INSERT INTO "CsamReport" ${report}`);
      await expectHeldAtReadTime();

      await run(`DELETE FROM "CsamReport"`);
      expect(await trainable()).toEqual(IN);
    });

    it('a copy of it at another url is held too', async () => {
      await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, NULL, 'AiNotVerified', 'Blocked')`);
      await run(`UPDATE "Image" SET "pHash" = ${HASH} WHERE "id" = ${IMAGE}`);
      await run(`INSERT INTO "CsamReport" ("userId") VALUES (12)`);
      await expectHeldAtReadTime();
    });

    it('an owner no report names holds nothing (the control)', async () => {
      await aiNotVerified();
      await run(`INSERT INTO "CsamReport" ("userId") VALUES (99)`);
      expect(await trainable()).toEqual(IN);
    });
  });

  it('the placeholder owner named on a report holds nothing (the control)', async () => {
    await run(`UPDATE "Image" SET "userId" = -1 WHERE "id" = ${IMAGE}`);
    await run(`INSERT INTO "CsamReport" ("userId") VALUES (-1)`);

    expect(await trainable()).toEqual(IN);
  });
});

// Each JSON form of a listing is pinned in held-phash-twin.pglite.test.ts: here the image is its own row on its url, so
// 'reported-image' would hold a listed image even without the listed-ids leg.
describe('listed on a CSAM report', () => {
  it('a report listing other images holds nothing (the control)', async () => {
    await run(
      `INSERT INTO "CsamReport" ("userId", "images") VALUES (99, '[${OTHER}, {"id": 602}, "603"]')`
    );
    expect(await trainable()).toEqual(IN);
  });
});

describe('the same file held elsewhere', () => {
  it('another image row on the url in the CSAM queue', async () => {
    await otherImage(`(${OTHER}, 12, 'u-501', NULL, 'csam', NULL, 'Scanned')`);
    await expectHeldAtReadTime();

    await run(`UPDATE "Image" SET "needsReview" = NULL WHERE "id" = ${OTHER}`);
    expect(await trainable()).toEqual(IN);
  });

  it('a moderator delete of the url flagged for CSAM review', async () => {
    await run(`INSERT INTO "ImageCdnModeratorDelete" VALUES (${OTHER}, 'u-501', true)`);
    await expectHeldAtReadTime();
  });

  it('a moderator delete of the url not flagged for CSAM review holds nothing (the control)', async () => {
    await run(`INSERT INTO "ImageCdnModeratorDelete" VALUES (${OTHER}, 'u-501', false)`);
    expect(await trainable()).toEqual(IN);
  });

  it('a row on the url with the pHash of a listed image', async () => {
    await otherImage(
      `(${OTHER}, 12, 'u-501', 88, NULL, NULL, 'Scanned'), (602, 12, 'u-602', 88, NULL, NULL, 'Scanned')`
    );
    await run(`INSERT INTO "CsamReport" ("userId", "images") VALUES (99, '[602]')`);
    await expectHeldAtReadTime();
  });
});

describe('a CSAM signal on its label item', () => {
  it.each([
    ['a CSAM hold', `UPDATE "ScanLabelItem" SET "voidReason" = 'csam-hold' WHERE "id" = ${ITEM}`],
    [
      'a CSAM scan flag',
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt", "snapshot")
       VALUES (${ITEM}, 'scan', 'v1', 'wf-csam', now(), '{"csam": "true"}')`,
    ],
    [
      'a moderator CSAM vote',
      `UPDATE "ScanLabelVote" SET "reason" = 'csam-realistic' WHERE "itemId" = ${ITEM} AND "userId" = ${MODS[0]}`,
    ],
  ])('%s: leaves training', async (_name, signal) => {
    await run(signal);
    await expectHeldAtReadTime();
  });
});

describe('a minor signal', () => {
  it.each([
    [
      'a minor scan flag',
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt", "snapshot")
       VALUES (${ITEM}, 'scan', 'v1', 'wf-minor', now(), '{"minorDetected": "true"}')`,
    ],
    [
      'a moderator minor vote',
      `UPDATE "ScanLabelVote" SET "reason" = 'minor-apparent' WHERE "itemId" = ${ITEM} AND "userId" = ${MODS[0]}`,
    ],
  ])('%s: leaves training', async (_name, signal) => {
    await run(signal);
    await expectHeldAtReadTime();
  });

  it.each([
    ['unrated', 0],
    ['R', NsfwLevel.R],
    ['X', NsfwLevel.X],
  ])(
    'a child tag on a %s image: leaves training, and returns when the tag goes',
    async (_n, level) => {
      await run(`UPDATE "Image" SET "nsfwLevel" = ${level} WHERE "id" = ${IMAGE};
      INSERT INTO "TagsOnImageDetails" VALUES (${IMAGE}, ${childBrowsingTagIds[0]}, false);`);
      await expectHeldAtReadTime();

      await run(`DELETE FROM "TagsOnImageDetails"`);
      expect(await trainable()).toEqual(IN);
    }
  );

  it.each([
    ['on a PG image', NsfwLevel.PG, false],
    ['disabled, on an R image', NsfwLevel.R, true],
  ])('a child tag %s holds nothing (the control)', async (_n, level, disabled) => {
    await run(`UPDATE "Image" SET "nsfwLevel" = ${level} WHERE "id" = ${IMAGE};
      INSERT INTO "TagsOnImageDetails" VALUES (${IMAGE}, ${childBrowsingTagIds[0]}, ${disabled});`);
    expect(await trainable()).toEqual(IN);
  });

  it.each(['minor', 'poi'])(
    'made with a model flagged %s: leaves training, and returns when the flag lifts',
    async (flag) => {
      await run(`INSERT INTO "Model" ("id", "${flag}") VALUES (5, true);
        INSERT INTO "ModelVersion" VALUES (6, 5);
        INSERT INTO "ImageResourceNew" VALUES (${IMAGE}, 6);`);
      await expectHeldAtReadTime();

      await run(`UPDATE "Model" SET "${flag}" = false`);
      expect(await trainable()).toEqual(IN);
    }
  );
});

describe('the pHash of a held image at another url', () => {
  beforeEach(() => run(`UPDATE "Image" SET "pHash" = ${HASH} WHERE "id" = ${IMAGE}`));

  it.each([
    ['in the CSAM queue', `'csam', NULL, 'Scanned'`],
    ['blocked as CSAM', `NULL, 'CSAM', 'Scanned'`],
  ])('%s: leaves training, and returns when lifted', async (_name, state) => {
    await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, ${state})`);
    await expectHeldAtReadTime();

    await run(`UPDATE "Image" SET "needsReview" = NULL, "blockedFor" = NULL WHERE "id" = ${OTHER}`);
    expect(await trainable()).toEqual(IN);
  });

  it('owned by a user named on a CSAM report', async () => {
    await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, NULL, NULL, 'Scanned')`);
    await run(`INSERT INTO "CsamReport" ("userId") VALUES (12)`);
    await expectHeldAtReadTime();
  });

  it.each(['Blocked', 'Scanned', 'Error'])(
    'blocked as CSAM in a comma list, its ingestion %s',
    async (ingestion) => {
      await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, NULL, 'tos,CSAM', '${ingestion}')`);
      await expectHeldAtReadTime();
    }
  );

  it('owned by the secondary user on a CSAM report', async () => {
    await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, NULL, NULL, 'Scanned')`);
    await run(
      `INSERT INTO "CsamReport" ("userId", "details") VALUES (99, '{"secondaryUserId": 12}')`
    );
    await expectHeldAtReadTime();
  });

  it.each([
    ['a CSAM hold', `"voidReason") VALUES (8, ${OTHER}, 'csam-hold')`, ''],
    [
      'a CSAM scan flag',
      `"voidReason") VALUES (8, ${OTHER}, NULL)`,
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt", "snapshot")
       VALUES (8, 'scan', 'v1', 'wf-twin', now(), '{"csam": "true"}')`,
    ],
  ])('with %s on its label item', async (_name, item, flag) => {
    await otherImage(`(${OTHER}, 12, 'u-601', ${HASH}, NULL, NULL, 'Scanned')`);
    await run(`INSERT INTO "ScanLabelItem" ("id", "imageId", ${item}`);
    if (flag) await run(flag);
    await expectHeldAtReadTime();
  });

  it('a held image with another pHash holds nothing (the control)', async () => {
    await otherImage(`(${OTHER}, 12, 'u-601', 88, 'csam', NULL, 'Scanned')`);

    expect(await trainable()).toEqual(IN);
  });
});
