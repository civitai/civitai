import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import {
  DEFERRED_BLOCK_EFFECT_TABLE_SQL,
  SET_ASIDE_TABLE_SQL,
  TEXT_SCAN_HOLD_TABLE_SQL,
} from '../../../test/held-image-tables';
import { Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { csamReportListingSql } from '@civitai/shared/csam-report-listing-harness';

// PGlite boots a WASM Postgres; under a full parallel run that alone can pass the default hook budget.
vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));

const { fireDeferredBlockEffects } = vi.hoisted(() => ({
  fireDeferredBlockEffects: vi.fn(async (_c: unknown, _o: unknown) => undefined),
}));
vi.mock('../deferred-block-effects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deferred-block-effects')>()),
  fireDeferredBlockEffects,
}));

const { clearUserCsamFlags, clearRemovedFlagsUnlessHeld } = await import('../csam-flag-clear');

const SCHEMA =
  `
${TEXT_SCAN_HOLD_TABLE_SQL}
CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'PendingManualAssignment');
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "meta" JSONB);
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY,
  "userId" INTEGER NOT NULL,
  "needsReview" TEXT,
  "blockedFor" TEXT,
  "ingestion" "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned'
);
${SET_ASIDE_TABLE_SQL}
${DEFERRED_BLOCK_EFFECT_TABLE_SQL}
CREATE TABLE IF NOT EXISTS "Appeal" (id serial PRIMARY KEY, "entityType" text, "entityId" int, status text);
CREATE TABLE "CsamReport" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER, "reportSentAt" TIMESTAMP(3), "details" JSONB,
  "images" JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE "ModActivity" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, "activity" TEXT
);
` + csamReportListingSql();

const MOD = 9;

// Every user owns three CSAM-flagged images: two removed, one still live. A held user keeps all three.
const ban = (reasonCode: string | null, detailsInternal?: string, detailsExternal?: string) =>
  JSON.stringify({ banDetails: { reasonCode, detailsInternal, detailsExternal } });
const USERS: Record<string, { id: number; bannedAt?: boolean; meta?: string }> = {
  clean: { id: 100 },
  otherClean: { id: 101 },
  subjectSent: { id: 110 },
  subjectUnsent: { id: 111 },
  secondary: { id: 112 },
  minorBan: { id: 120, bannedAt: true, meta: ban('SexualMinor') },
  minorTrainingBan: { id: 121, bannedAt: true, meta: ban('SexualMinorTraining') },
  noReasonBan: { id: 122, bannedAt: true, meta: ban(null) },
  otherBanNoted: { id: 123, bannedAt: true, meta: ban('Other', 'see ZZFIXTURE ticket') },
  otherBanNotedExternally: { id: 126, bannedAt: true, meta: ban('Other', undefined, 'zzfixture') },
  otherBanPlain: { id: 124, bannedAt: true, meta: ban('Other', 'spam') },
  harassmentBan: { id: 125, bannedAt: true, meta: ban('Harassment') },
  chargebackBan: {
    id: 127,
    bannedAt: true,
    meta: ban('Chargeback', 'Lost payment dispute', 'A payment on this account was reversed.'),
  },
  chargebackBanNoNotes: { id: 128, bannedAt: true, meta: ban('Chargeback') },
  mismatch: { id: 140 },
  reportedImage: { id: 150 },
  reportedImageBare: { id: 152 },
  reportedImageBareString: { id: 153 },
  reportedImageStringId: { id: 154 },
  otherImageReported: { id: 151 },
  notedByPattern: { id: 160, bannedAt: true, meta: ban('Other', 'zzfixturenote') },
  otherBanUnset: { id: 161, bannedAt: true, meta: ban('Other', 'spam') },
};

let db: PGlite;

const flagged = async (userId: number) =>
  (
    await db.query<{ id: number }>(
      `SELECT id FROM "Image" WHERE "userId" = $1 AND "needsReview" = 'csam' ORDER BY id`,
      [userId]
    )
  ).rows.map((r) => r.id);

const activityFor = async (ids: number[]) =>
  (
    await db.query<{ userId: number; entityType: string; entityId: number; activity: string }>(
      `SELECT "userId", "entityType", "entityId", "activity" FROM "ModActivity"
       WHERE "entityId" = ANY($1::int[]) ORDER BY "entityId"`,
      [ids]
    )
  ).rows;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(SCHEMA);
  for (const { id, bannedAt, meta } of Object.values(USERS)) {
    await db.query(`INSERT INTO "User" ("id", "bannedAt", "meta") VALUES ($1, $2, $3)`, [
      id,
      bannedAt ? new Date('2026-01-01') : null,
      meta ?? null,
    ]);
    await db.query(
      `INSERT INTO "Image" ("id", "userId", "needsReview", "ingestion") VALUES
        ($1 * 10 + 1, $1, 'csam', 'Blocked'),
        ($1 * 10 + 2, $1, 'csam', 'Blocked'),
        ($1 * 10 + 3, $1, 'csam', 'Scanned')`,
      [id]
    );
  }
  await db.exec(`
    INSERT INTO "Image" ("id", "userId", "needsReview", "ingestion") VALUES (9001, 100, 'minor', 'Blocked');
    INSERT INTO "CsamReport" ("userId", "reportSentAt", "details") VALUES
      (110, '2026-01-01', '{}'),
      (111, NULL, '{}'),
      (999, '2026-01-01', '{"secondaryUserId": "112"}');
    -- Names nobody this suite owns, and lists one of 150's removed images.
    INSERT INTO "CsamReport" ("userId", "reportSentAt", "details", "images") VALUES
      (-1, NULL, '{}', '[{"id": 1501, "fileId": "f1"}]');
    -- The other forms a report may list an image in: a bare id, a bare string id, a string id.
    INSERT INTO "CsamReport" ("userId", "reportSentAt", "details", "images") VALUES
      (-1, NULL, '{}', '[1521]'),
      (-1, NULL, '{}', '["1531"]'),
      (-1, NULL, '{}', '[{"id": "1541"}]');
    -- 151's only listed image is one the clear does not touch. The rest are shapes no job writes,
    -- ids past int range among them, which every lookup must read past.
    INSERT INTO "CsamReport" ("userId", "reportSentAt", "details", "images") VALUES
      (-1, NULL, '{}', '[{"id": 1513}]'),
      (-1, NULL, '{"secondaryUserId": "99999999999"}', '{}'),
      (-1, NULL, '{"secondaryUserId": "12345678901234567890"}', '[{"id": 12345678901234567890}]'),
      (-1, NULL, '{}', '[null, 5, {"id": null}, {"id": "abc"}, {"id": 99999999999}]');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

const clear = (userId: number, expectedCount = 2) =>
  clearUserCsamFlags({ userId, expectedCount, moderatorId: MOD });

describe('clearing one user’s CSAM flags', () => {
  it('clears every removed image’s flag and only those, and logs each as a dismissal', async () => {
    const id = USERS.clean.id;

    expect(await clear(id)).toEqual({ ok: true, cleared: 2, remaining: 1 });

    expect(await flagged(id)).toEqual([id * 10 + 3]);
    expect(await activityFor([id * 10 + 1, id * 10 + 2, id * 10 + 3])).toEqual([
      { userId: MOD, entityType: 'image', entityId: id * 10 + 1, activity: 'dismissReviewFlag' },
      { userId: MOD, entityType: 'image', entityId: id * 10 + 2, activity: 'dismissReviewFlag' },
    ]);
    // Another queue's flag on the same user, and another user's CSAM flags, are untouched.
    expect((await db.query(`SELECT "needsReview" FROM "Image" WHERE id = 9001`)).rows).toEqual([
      { needsReview: 'minor' },
    ]);
    expect(await flagged(USERS.otherClean.id)).toHaveLength(3);
  });

  it('keeps the images removed', async () => {
    const id = USERS.clean.id;
    const { rows } = await db.query<{ ingestion: string }>(
      `SELECT ingestion FROM "Image" WHERE id IN ($1, $2)`,
      [id * 10 + 1, id * 10 + 2]
    );
    expect(rows.map((r) => r.ingestion)).toEqual(['Blocked', 'Blocked']);
  });

  it('clears nothing when the count differs from what the moderator confirmed', async () => {
    const id = USERS.mismatch.id;

    expect(await clear(id, 1)).toEqual({ ok: false, reason: 'changed' });

    expect(await flagged(id)).toHaveLength(3);
    expect(await activityFor([id * 10 + 1, id * 10 + 2])).toEqual([]);
  });

  it('clears a user whose only listed image is one the clear does not touch', async () => {
    expect(await clear(USERS.otherImageReported.id)).toEqual({
      ok: true,
      cleared: 2,
      remaining: 1,
    });
  });

  // A ban's notes are not a hold, whatever they name.
  it.each([
    'otherBanPlain',
    'harassmentBan',
    'otherBanNoted',
    'otherBanNotedExternally',
    'notedByPattern',
    'otherBanUnset',
    'chargebackBan',
    'chargebackBanNoNotes',
  ])('clears a user banned for another reason (%s)', async (key) => {
    expect(await clear(USERS[key].id)).toMatchObject({ ok: true, cleared: 2 });
  });
});

const HELD = [
  'subjectSent',
  'subjectUnsent',
  'secondary',
  'minorBan',
  'minorTrainingBan',
  'noReasonBan',
  'reportedImage',
  'reportedImageBare',
  'reportedImageBareString',
  'reportedImageStringId',
];

describe('a held user', () => {
  it.each(HELD)('is refused, and keeps every flag (%s)', async (key) => {
    const id = USERS[key].id;

    expect(await clear(id)).toEqual({ ok: false, reason: 'held' });

    expect(await flagged(id)).toHaveLength(3);
    expect(await activityFor([id * 10 + 1, id * 10 + 2])).toEqual([]);
  });

  // The pre-check and the UPDATE each carry the hold; this pins the UPDATE's on its own.
  it.each(HELD)('is skipped by the update itself (%s)', async (key) => {
    const kysely = dbHandle.current as Kysely<never>;
    expect(await clearRemovedFlagsUnlessHeld(kysely as never, USERS[key].id)).toEqual([]);
    expect(await flagged(USERS[key].id)).toHaveLength(3);
  });
});

describe('clearing a user whose block put effects off', () => {
  const USER = 177;
  const [A, B] = [USER * 10 + 1, USER * 10 + 2];

  it('claims and fires them once, and puts a Pending appeal back in its queue', async () => {
    await db.exec(`
      INSERT INTO "User" ("id") VALUES (${USER});
      INSERT INTO "Image" ("id", "userId", "needsReview", "ingestion") VALUES
        (${A}, ${USER}, 'csam', 'Blocked'), (${B}, ${USER}, 'csam', 'Blocked');
      INSERT INTO "ImageDeferredBlockEffect" ("imageId", "violationType") VALUES (${A}, 'gore');
      INSERT INTO "Appeal" ("entityType", "entityId", status) VALUES ('Image', ${B}, 'Pending');
    `);

    fireDeferredBlockEffects.mockClear();
    expect(await clear(USER)).toMatchObject({ ok: true, cleared: 2 });

    expect(fireDeferredBlockEffects).toHaveBeenCalledTimes(1);
    expect(fireDeferredBlockEffects).toHaveBeenCalledWith(
      [{ imageId: A, violationType: 'gore', notifyOwner: true, reportReason: null, reportIds: [] }],
      { moderatorId: MOD }
    );
    expect((await db.query(`SELECT * FROM "ImageDeferredBlockEffect"`)).rows).toEqual([]);
    expect(
      (await db.query(`SELECT id, "needsReview" FROM "Image" WHERE id IN (${A}, ${B}) ORDER BY id`))
        .rows
    ).toEqual([
      { id: A, needsReview: null },
      { id: B, needsReview: 'appeal' },
    ]);
  });

  it('never gives an image holding a CSAM block the appeal flag', async () => {
    const user = 179;
    const [csam, moderated] = [user * 10 + 1, user * 10 + 2];
    await db.exec(`
      INSERT INTO "User" ("id") VALUES (${user});
      INSERT INTO "Image" ("id", "userId", "needsReview", "blockedFor", "ingestion") VALUES
        (${csam}, ${user}, 'csam', 'CSAM', 'Blocked'), (${moderated}, ${user}, 'csam', 'moderated', 'Blocked');
      INSERT INTO "Appeal" ("entityType", "entityId", status) VALUES
        ('Image', ${csam}, 'Pending'), ('Image', ${moderated}, 'Pending');
    `);

    expect(await clear(user)).toMatchObject({ ok: true, cleared: 2 });
    expect(
      (
        await db.query(
          `SELECT id, "needsReview" FROM "Image" WHERE id IN (${csam}, ${moderated}) ORDER BY id`
        )
      ).rows
    ).toEqual([
      { id: csam, needsReview: null },
      // Control: the same clear restores it on an image under another block.
      { id: moderated, needsReview: 'appeal' },
    ]);
  });

  it('fires nothing, and keeps them, when the clear rolls back', async () => {
    const C = 1781;
    await db.exec(`
      INSERT INTO "User" ("id") VALUES (178);
      INSERT INTO "Image" ("id", "userId", "needsReview", "ingestion") VALUES (${C}, 178, 'csam', 'Blocked');
      INSERT INTO "ImageDeferredBlockEffect" ("imageId") VALUES (${C});
    `);
    fireDeferredBlockEffects.mockClear();

    expect(await clearUserCsamFlags({ userId: 178, expectedCount: 5, moderatorId: MOD })).toEqual({
      ok: false,
      reason: 'changed',
    });
    expect(fireDeferredBlockEffects).not.toHaveBeenCalled();
    expect(
      (await db.query(`SELECT "imageId" FROM "ImageDeferredBlockEffect" WHERE "imageId" = ${C}`))
        .rows
    ).toHaveLength(1);
  });
});
