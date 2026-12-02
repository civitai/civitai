import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { BLOCKED_ELSEWHERE_VOID_REASON, CSAM_HOLD_VOID_REASON } from '$lib/scan-labels';
import {
  getActionHealth,
  getDailyTotals,
  getModeratorStats,
  getQuotaReport,
  getVersionStats,
} from '../scan-label-metrics.service';

// Every call here is handed the PGlite client; the default clients must never be reached.
vi.mock('../db', () => ({ dbRead: null, dbWrite: null }));
import {
  readVoidCounts,
  runBlockedElsewhereVoid,
  voidBlockedElsewhere,
  VoidAborted,
} from '../scan-label-void';

const HERE = dirname(fileURLToPath(import.meta.url));
const migration = (name: string) =>
  readFileSync(
    join(
      HERE,
      `../../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
    ),
    'utf8'
  );

const NOW = new Date('2026-10-14T12:00:00Z');
const VOTED_AT = '2026-10-13T10:00:00Z';

let pg: PGlite;
let db: Kysely<DB>;

beforeEach(async () => {
  pg = await freshPglite();
  await pg.exec(`
    CREATE TABLE "User" (
      "id" INTEGER PRIMARY KEY, "username" TEXT, "isModerator" BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE "Image" (
      "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL DEFAULT 'u', "pHash" BIGINT,
      "ingestion" TEXT NOT NULL DEFAULT 'Scanned', "needsReview" TEXT, "blockedFor" TEXT,
      "metadata" JSONB
    );
  `);
  await pg.exec(migration('20261022130000_scan_label_queue'));
  await pg.exec(migration('20261022140000_scan_label_outcomes'));
  await pg.exec(migration('20261128120000_scan_label_claim_token'));
  await pg.exec(migration('20261230140000_scan_label_csam_hold'));
  await pg.exec(migration('20271208120000_scan_label_claim_released'));
  await pg.exec(migration('20271231210600_scan_label_claim_release_reason'));
  await pg.exec(`INSERT INTO "User" VALUES (1, 'a'), (2, 'b')`);
  await pg.exec(`INSERT INTO "ScanLabelQuota" ("userId", "updatedBy") VALUES (1, 1), (2, 1)`);
  db = new Kysely<DB>({ dialect: pgliteDialect(pg) });
});

// A cluster holds its memory until closed; a file of them left open runs a worker out of RAM.
afterEach(() => pg.close());

type Seed = {
  ingestion?: 'Scanned' | 'Blocked';
  needsReview?: string;
  status?: 'open' | 'decided' | 'void';
  voidReason?: string;
  outcome?: 'block' | 'clear';
  blockVotes?: 0 | 1 | 2;
  actionResult?: 'blocked' | 'already-blocked' | 'image-missing';
  actioned?: boolean;
  actionError?: string;
};

/** One item on its own image with two votes from users 1 and 2, `blockVotes` of them blocks. */
async function seed(imageId: number, s: Seed = {}): Promise<number> {
  await pg.query(`INSERT INTO "Image" ("id", "ingestion", "needsReview") VALUES ($1, $2, $3)`, [
    imageId,
    s.ingestion ?? 'Scanned',
    s.needsReview ?? null,
  ]);
  const blockVotes = s.blockVotes ?? 0;
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO "ScanLabelItem" ("imageId", "firstFlaggedAt", "status", "voidReason", "votes",
       "blockVotes", "outcome", "decidedAt", "actionResult", "actionedAt", "actionError")
     VALUES ($1, '2026-10-13T08:00:00Z', $2, $3, 2, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      imageId,
      s.status ?? 'open',
      s.voidReason ?? null,
      blockVotes,
      s.outcome ?? null,
      s.status === 'decided' ? VOTED_AT : null,
      s.actionResult ?? null,
      s.actioned ? VOTED_AT : null,
      s.actionError ?? null,
    ]
  );
  const id = rows[0].id;
  await pg.query(
    `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt")
     VALUES ($1, 'orchestrator-scan', 'scan@1', $2, '2026-10-13T08:00:00Z')`,
    [id, `wf-${imageId}`]
  );
  await pg.query(
    `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block", "msOnItem", "createdAt")
     VALUES ($1, 1, $2, 1000, $4), ($1, 2, $3, 3000, $4)`,
    [id, blockVotes >= 1, blockVotes >= 2, VOTED_AT]
  );
  return id;
}

const metrics = async () => ({
  actions: await getActionHealth(db),
  daily: await getDailyTotals(3, NOW, db),
  versions: await getVersionStats(db),
  moderators: await getModeratorStats(3, NOW, db),
  quota: await getQuotaReport('2026-10-14', 3, NOW, db),
});

const statusOf = async (id: number) =>
  (
    await pg.query<{ status: string; voidReason: string | null; actionResult: string | null }>(
      `SELECT "status", "voidReason", "actionResult" FROM "ScanLabelItem" WHERE id = $1`,
      [id]
    )
  ).rows[0];

describe('voidBlockedElsewhere', () => {
  let ids: Record<string, number>;

  beforeEach(async () => {
    ids = {
      unblocked: await seed(1),
      needsReviewOnly: await seed(2, { needsReview: 'minor' }),
      blocked: await seed(3, { ingestion: 'Blocked' }),
      alreadyBlocked: await seed(4, {
        ingestion: 'Blocked',
        blockVotes: 2,
        actionResult: 'already-blocked',
        actioned: true,
      }),
      // Pending and failing: a block majority whose action keeps erroring. The block sweep still owes
      // it a block, an owner notice and a violation record, so the void leaves it.
      failing: await seed(5, { ingestion: 'Blocked', blockVotes: 2, actionError: 'timeout' }),
      // The queue's own block, waiting for `decideBlockedMajorities`.
      queueBlocked: await seed(6, {
        ingestion: 'Blocked',
        blockVotes: 2,
        actionResult: 'blocked',
        actioned: true,
      }),
      held: await seed(7, {
        ingestion: 'Blocked',
        status: 'void',
        voidReason: CSAM_HOLD_VOID_REASON,
      }),
      decided: await seed(8, {
        ingestion: 'Blocked',
        status: 'decided',
        outcome: 'block',
        blockVotes: 2,
        actionResult: 'blocked',
        actioned: true,
      }),
      imageMissing: await seed(9, { blockVotes: 2, actionResult: 'image-missing', actioned: true }),
      // Claimed before its image was blocked: a vote may still come in during the lease.
      held_by_mod: await seed(10, { ingestion: 'Blocked' }),
      // Its claim lapsed, or was released by a skip.
      lapsed: await seed(11, { ingestion: 'Blocked' }),
      released: await seed(12, { ingestion: 'Blocked' }),
    };
    await pg.query(
      `INSERT INTO "ScanLabelClaim" ("itemId", "userId", "expiresAt", "releasedAt") VALUES
         ($1, 1, now() + interval '5 minutes', NULL),
         ($2, 1, now() - interval '5 minutes', NULL),
         ($3, 1, now() + interval '5 minutes', now())`,
      [ids.held_by_mod, ids.lapsed, ids.released]
    );
    // The image of 9 is deleted. The migration's cascade would take the item with it, so the FK is
    // dropped to stand for an item that outlived its image.
    await pg.exec(`
      ALTER TABLE "ScanLabelItem" DROP CONSTRAINT "ScanLabelItem_imageId_fkey";
      DELETE FROM "Image" WHERE id = 9;
    `);
  });

  it('voids the open items on a blocked or deleted image, and only those', async () => {
    const before = await readVoidCounts(db);
    const voided = await voidBlockedElsewhere(db);

    expect(voided).toEqual([
      ids.blocked,
      ids.alreadyBlocked,
      ids.imageMissing,
      ids.lapsed,
      ids.released,
    ]);
    expect(before).toEqual({
      open: 10,
      inScope: 5,
      held: 1,
      pendingBlock: 1,
      control: 2,
      voided: 0,
    });
    expect(await readVoidCounts(db)).toEqual({
      open: 5,
      inScope: 0,
      held: 1,
      pendingBlock: 1,
      control: 2,
      voided: 5,
    });
    for (const key of ['unblocked', 'needsReviewOnly', 'queueBlocked', 'held_by_mod', 'failing'])
      expect((await statusOf(ids[key])).status).toBe('open');
    expect(await statusOf(ids.held)).toMatchObject({ voidReason: CSAM_HOLD_VOID_REASON });
    expect((await statusOf(ids.decided)).status).toBe('decided');
  });

  it('writes the status and reason and nothing else', async () => {
    const snapshot = async () =>
      (await pg.query(`SELECT * FROM "ScanLabelItem" ORDER BY id`)).rows.map((r) => ({
        ...(r as Record<string, unknown>),
        status: undefined,
        voidReason: undefined,
      }));
    const rowsBefore = await snapshot();
    const votesBefore = (await pg.query(`SELECT * FROM "ScanLabelVote" ORDER BY 1, 2`)).rows;
    const imagesBefore = (await pg.query(`SELECT * FROM "Image" ORDER BY id`)).rows;

    await voidBlockedElsewhere(db);

    expect(await snapshot()).toEqual(rowsBefore);
    expect((await pg.query(`SELECT * FROM "ScanLabelVote" ORDER BY 1, 2`)).rows).toEqual(
      votesBefore
    );
    expect((await pg.query(`SELECT * FROM "Image" ORDER BY id`)).rows).toEqual(imagesBefore);
    expect(await statusOf(ids.alreadyBlocked)).toEqual({
      status: 'void',
      voidReason: BLOCKED_ELSEWHERE_VOID_REASON,
      actionResult: 'already-blocked',
    });
  });

  // The void must not move a number the metrics page has already shown: not the skipped count, not a
  // moderator's agreement, not a quota hit or miss, and not the pending block it leaves for the sweep.
  it('leaves every metric unchanged', async () => {
    const before = await metrics();
    expect(before.actions).toMatchObject({ alreadyBlockedOrGone: 2, pending: 1, failing: 1 });

    await voidBlockedElsewhere(db);

    expect(await metrics()).toEqual(before);
  });

  // Small batches put range edges between the seeded items, so an item counted twice or skipped shows.
  it('counts and voids the same items in batches of any size', async () => {
    const whole = await readVoidCounts(db, 1_000);
    for (const size of [1, 2, 5]) expect(await readVoidCounts(db, size)).toEqual(whole);

    expect(await voidBlockedElsewhere(db, 2)).toEqual([
      ids.blocked,
      ids.alreadyBlocked,
      ids.imageMissing,
      ids.lapsed,
      ids.released,
    ]);
    expect(await readVoidCounts(db, 5)).toMatchObject({ inScope: 0, voided: 5 });
  });

  it('is a no-op the second time', async () => {
    await voidBlockedElsewhere(db);
    expect(await voidBlockedElsewhere(db)).toEqual([]);
  });
  it('a dry run reports the void, passes every check and writes nothing', async () => {
    const run = await runBlockedElsewhereVoid(db, { apply: false, size: 2 });
    expect(run.voided).toBe(5);
    expect(Object.values(run.checks).every(Boolean)).toBe(true);
    expect(await statusOf(ids.blocked)).toMatchObject({ status: 'open' });
  });

  // PGlite has one session, so this write lands inside the run's transaction, after its first count:
  // the void then takes an id that was not in scope at the start, and the run must stop.
  it('stops, writing nothing, when the void takes an id that was not in scope at the start', async () => {
    const late = ids.unblocked;
    const run = runBlockedElsewhereVoid(db, {
      apply: true,
      expected: 5,
      beforeVoid: async () => {
        await pg.query(
          `UPDATE "Image" SET "ingestion" = 'Blocked'
           WHERE id = (SELECT "imageId" FROM "ScanLabelItem" WHERE id = $1)`,
          [late]
        );
      },
    });
    const err = await run.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VoidAborted);
    const { report } = err as VoidAborted;
    expect(report?.voidedIds).toContain(late);
    expect(report?.checks.voidedSubsetOfStart).toBe(false);
    expect(await statusOf(ids.blocked)).toMatchObject({ status: 'open' });
  });

  it('refuses an apply whose --expect is not the in-scope count', async () => {
    await expect(runBlockedElsewhereVoid(db, { apply: true, expected: 4 })).rejects.toThrow(
      'in scope is 5, --expect was 4: nothing written'
    );
    expect(await statusOf(ids.blocked)).toMatchObject({ status: 'open' });
  });
});

describe('per-moderator skips', () => {
  it('counts each moderator’s skips in the window, not drops, unrecorded or older ones', async () => {
    const id = await seed(1);
    const other = await seed(2);
    await pg.exec(`INSERT INTO "User" VALUES (3, 'c')`);
    const claim = (itemId: number, userId: number, at: string, reason: string | null) =>
      pg.query(
        `INSERT INTO "ScanLabelClaim" ("itemId", "userId", "expiresAt", "releasedAt", "releaseReason")
         VALUES ($1, $2, $3, $3, $4)`,
        [itemId, userId, at, reason]
      );
    // User 1 voted twice; one skip and one media-error skip count.
    await claim(id, 1, '2026-10-14T09:00:00Z', 'skip');
    await pg.query(`INSERT INTO "Image" ("id") VALUES (3)`);
    const third = (
      await pg.query<{ id: number }>(
        `INSERT INTO "ScanLabelItem" ("imageId", "firstFlaggedAt") VALUES (3, '2026-10-13T08:00:00Z') RETURNING id`
      )
    ).rows[0].id;
    await claim(other, 1, '2026-10-14T09:00:00Z', 'media-error');
    // The server's drop, a claim released before the column existed, and one before the window.
    await claim(third, 1, '2026-10-14T09:00:00Z', 'withheld');
    await claim(third, 2, '2026-10-14T09:00:00Z', null);
    await claim(third, 3, '2026-10-11T23:59:00Z', 'skip');
    // User 3 never voted in the window and only skipped: still a row.
    await claim(id, 3, '2026-10-13T09:00:00Z', 'skip');

    const byUser = Object.fromEntries(
      (await getModeratorStats(3, NOW, db)).map((m) => [
        m.userId,
        { votes: m.votes, skips: m.skips, media: m.mediaErrorSkips, rate: m.skipRate },
      ])
    );
    expect(byUser).toEqual({
      1: { votes: 2, skips: 2, media: 1, rate: 0.5 },
      2: { votes: 2, skips: 0, media: 0, rate: 0 },
      3: { votes: 0, skips: 1, media: 0, rate: 1 },
    });
  });
});
