import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { PRE_CUTOFF_VOID_REASON } from '@civitai/shared/scan-label-void';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

vi.mock('../db', () => ({ dbRead: null, dbWrite: null }));
import {
  preCutoffScope,
  readInScopeDetail,
  readScopeCounts,
  readVoteReasons,
  ReopenFailed,
  reopenAfterVoid,
  runScopeVoid,
  voidScope,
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

const CUTOFF = new Date('2026-12-01T19:54:00Z');
const BEFORE = '2026-11-20T08:00:00Z';
const AFTER = '2026-12-01T19:54:00Z'; // at the cutoff counts as after it

let pg: PGlite;
let db: Kysely<DB>;

beforeEach(async () => {
  pg = await freshPglite();
  await pg.exec(`
    CREATE TABLE "User" (
      "id" INTEGER PRIMARY KEY, "username" TEXT, "isModerator" BOOLEAN NOT NULL DEFAULT true
    );
    -- "nsfwLevel" nullable here, to stand for a NULL the keep must read as keep.
    CREATE TABLE "Image" (
      "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL DEFAULT 'u', "pHash" BIGINT,
      "ingestion" TEXT NOT NULL DEFAULT 'Scanned', "needsReview" TEXT, "blockedFor" TEXT,
      "nsfwLevel" INTEGER DEFAULT 2, "minor" BOOLEAN NOT NULL DEFAULT false, "metadata" JSONB
    );
    CREATE TYPE "BlockImageReason" AS ENUM ('Ownership', 'CSAM', 'TOS');
    CREATE TABLE "BlockedImage" ("hash" BIGINT PRIMARY KEY, "reason" "BlockImageReason" NOT NULL);
    CREATE TABLE "CsamReport" (
      "id" SERIAL PRIMARY KEY, "userId" INTEGER, "details" JSONB, "images" JSONB NOT NULL DEFAULT '[]'
    );
  `);
  await pg.exec(migration('20261022130000_scan_label_queue'));
  await pg.exec(migration('20261022140000_scan_label_outcomes'));
  await pg.exec(migration('20261128120000_scan_label_claim_token'));
  await pg.exec(migration('20261230140000_scan_label_csam_hold'));
  await pg.exec(migration('20261231170000_scan_label_school_nsfw_reason'));
  await pg.exec(migration('20271208120000_scan_label_claim_released'));
  await applyCsamReportListing((text) => pg.exec(text));
  await pg.exec(`INSERT INTO "User" VALUES (1, 'a'), (2, 'b')`);
  // An item that outlived its image: the cascade would take it with the image.
  await pg.exec(`ALTER TABLE "ScanLabelItem" DROP CONSTRAINT "ScanLabelItem_imageId_fkey"`);
  db = new Kysely<DB>({ dialect: pgliteDialect(pg) });
});

afterEach(() => pg.close());

type Flag = { at?: string; source?: string; snapshot?: Record<string, unknown> };
type Seed = {
  image?: {
    nsfwLevel?: number | null;
    minor?: boolean;
    needsReview?: string;
    blockedFor?: string;
    pHash?: number;
  };
  noImage?: boolean;
  lane?: 'flagged' | 'control';
  firstFlaggedAt?: string;
  flags?: Flag[];
  votes?: (string | null)[];
  blockVotes?: number;
  actionResult?: string;
  status?: string;
};

let nextWorkflow = 1;
/** One item on image `imageId`, one flag before the cutoff unless `flags` says otherwise. */
async function seed(imageId: number, s: Seed = {}): Promise<number> {
  if (!s.noImage) {
    const im = s.image ?? {};
    await pg.query(
      `INSERT INTO "Image" ("id", "nsfwLevel", "minor", "needsReview", "blockedFor", "pHash")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        imageId,
        im.nsfwLevel === undefined ? 2 : im.nsfwLevel,
        im.minor ?? false,
        im.needsReview ?? null,
        im.blockedFor ?? null,
        im.pHash ?? null,
      ]
    );
  }
  const votes = s.votes ?? [];
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO "ScanLabelItem" ("imageId", "lane", "firstFlaggedAt", "status", "votes", "blockVotes", "actionResult")
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      imageId,
      s.lane ?? 'flagged',
      s.firstFlaggedAt ?? BEFORE,
      s.status ?? 'open',
      votes.length,
      s.blockVotes ?? votes.filter((r) => r !== null).length,
      s.actionResult ?? null,
    ]
  );
  const id = rows[0].id;
  for (const f of s.flags ?? [{}])
    await pg.query(
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt", "snapshot")
       VALUES ($1, $2, 'v1', $3, $4, $5)`,
      [
        id,
        f.source ?? 'xguard-prompt',
        `wf-${nextWorkflow++}`,
        f.at ?? BEFORE,
        JSON.stringify(f.snapshot ?? {}),
      ]
    );
  for (const [n, reason] of votes.entries())
    await pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block", "reason", "msOnItem", "createdAt")
       VALUES ($1, $2, $3, $4, 1000, $5)`,
      [id, n + 1, reason !== null, reason, BEFORE]
    );
  return id;
}

const statusOf = async (id: number) =>
  (
    await pg.query<{ status: string; voidReason: string | null }>(
      `SELECT "status", "voidReason" FROM "ScanLabelItem" WHERE id = $1`,
      [id]
    )
  ).rows[0];

const scope = () => preCutoffScope(CUTOFF);

describe('preCutoffScope', () => {
  let ids: Record<string, number>;

  beforeEach(async () => {
    ids = {
      stale: await seed(1),
      staleMinorBelowR: await seed(2, { image: { minor: true, nsfwLevel: 2 } }),
      staleMinorVoteBelowR: await seed(4, { image: { nsfwLevel: 2 }, votes: ['minor-sexual'] }),
      staleMinorScanFlag: await seed(3, {
        flags: [{ snapshot: { minorDetected: 'true' } }],
      }),
      flaggedAtCutoff: await seed(10, { firstFlaggedAt: AFTER, flags: [{ at: AFTER }] }),
      controlLane: await seed(11, { lane: 'control', flags: [{ source: 'control-sample' }] }),
      queueBlocked: await seed(12, { actionResult: 'blocked' }),
      lateFlag: await seed(20, { flags: [{}, { at: AFTER, source: 'orchestrator-scan' }] }),
      real: await seed(21, { flags: [{ snapshot: { animeRecognition: { label: 'Real' } } }] }),
      minorAtR: await seed(22, { image: { minor: true, nsfwLevel: 4 } }),
      minorUnrated: await seed(23, { image: { minor: true, nsfwLevel: 0 } }),
      minorNullLevel: await seed(24, { image: { minor: true, nsfwLevel: null } }),
      minorVote: await seed(25, { image: { nsfwLevel: 8 }, votes: ['minor-sexual'] }),
      schoolVote: await seed(26, { image: { nsfwLevel: 16 }, votes: ['school-nsfw'] }),
      csamNeedsReview: await seed(27, { image: { needsReview: 'csam' } }),
      csamBlockedFor: await seed(28, { image: { blockedFor: 'tos, CSAM ' } }),
      csamHash: await seed(29, { image: { pHash: 777 } }),
      csamScanFlag: await seed(30, { flags: [{ snapshot: { csam: 'true' } }] }),
      csamVote: await seed(31, { votes: ['csam-realistic'] }),
      reportListed: await seed(32),
      imageMissing: await seed(33, { noImage: true }),
      pendingBlock: await seed(34, { votes: ['other', 'bestiality'] }),
      held: await seed(35),
    };
    await pg.exec(`
      INSERT INTO "BlockedImage" VALUES (777, 'CSAM');
      INSERT INTO "CsamReport" ("images") VALUES ('["32"]');
    `);
    await pg.query(
      `INSERT INTO "ScanLabelClaim" ("itemId", "userId", "expiresAt") VALUES ($1, 1, now() + interval '5 minutes')`,
      [ids.held]
    );
  });

  const VOIDED = ['stale', 'staleMinorBelowR', 'staleMinorVoteBelowR', 'staleMinorScanFlag'];
  const KEPT = [
    'flaggedAtCutoff',
    'controlLane',
    'queueBlocked',
    'lateFlag',
    'real',
    'minorAtR',
    'minorUnrated',
    'minorNullLevel',
    'minorVote',
    'schoolVote',
    'csamNeedsReview',
    'csamBlockedFor',
    'csamHash',
    'csamScanFlag',
    'csamVote',
    'reportListed',
    'imageMissing',
    'pendingBlock',
    'held',
  ];

  it('voids the stale items and leaves every exclusion open', async () => {
    const voided = await voidScope(db, scope());
    expect(voided).toEqual(VOIDED.map((k) => ids[k]));
    for (const k of VOIDED)
      expect(await statusOf(ids[k])).toEqual({
        status: 'void',
        voidReason: PRE_CUTOFF_VOID_REASON,
      });
    for (const k of KEPT)
      expect({ k, ...(await statusOf(ids[k])) }).toEqual({ k, status: 'open', voidReason: null });
  });

  // One case per exclusion: a void that dropped any one of them takes its item and fails here.
  it.each([
    ['a flag at or after the cutoff', 'lateFlag'],
    ['a realistic flag', 'real'],
    ['a minor image at R', 'minorAtR'],
    ['a minor image, unrated', 'minorUnrated'],
    ['a minor image whose level reads NULL', 'minorNullLevel'],
    ['a moderator minor vote', 'minorVote'],
    ['a moderator school vote', 'schoolVote'],
    ['needsReview csam', 'csamNeedsReview'],
    ['blockedFor naming CSAM', 'csamBlockedFor'],
    ['a CSAM hash block', 'csamHash'],
    ['a CSAM scan flag', 'csamScanFlag'],
    ['a CSAM moderator vote', 'csamVote'],
    ['a CSAM report listing', 'reportListed'],
    ['a missing image', 'imageMissing'],
    ['a pending block majority', 'pendingBlock'],
    ['a held card', 'held'],
    ['the queue’s own block', 'queueBlocked'],
    ['a first flag at the cutoff', 'flaggedAtCutoff'],
    ['the control lane', 'controlLane'],
  ])('leaves %s open', async (_label, key) => {
    expect(await voidScope(db, scope())).not.toContain(ids[key]);
    expect((await statusOf(ids[key])).status).toBe('open');
  });

  it('counts each keep over the candidates, non-exclusive, and the void moves none of them', async () => {
    const before = await readScopeCounts(db, scope(), 4);
    expect(before).toEqual({
      open: 23,
      inScope: 4,
      held: 1,
      pendingBlock: 1,
      control: 2,
      voided: 0,
      keptLateFlag: 1,
      keptReal: 1,
      keptImageMissing: 1,
      keptLegal: 12,
      keptMinorImage: 3,
      keptMinorVote: 2,
      keptCsamNeedsReview: 1,
      keptCsamBlockedFor: 1,
      keptCsamSignal: 3,
      keptCsamReportListed: 1,
    });
    await voidScope(db, scope(), 3);
    expect(await readScopeCounts(db, scope(), 1_000)).toEqual({
      ...before,
      open: 19,
      inScope: 0,
      voided: 4,
    });
  });

  it('counts the minor scan flags it takes, by flag source, and the items it takes that have votes', async () => {
    await pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block", "msOnItem", "createdAt") VALUES ($1, 1, false, 1000, $2)`,
      [ids.staleMinorBelowR, BEFORE]
    );
    await pg.query(`UPDATE "ScanLabelItem" SET votes = 1 WHERE id = $1`, [ids.staleMinorBelowR]);
    expect(await readInScopeDetail(db, scope(), 5)).toEqual({
      withVotes: 2,
      minorScanFlags: { total: 1, bySource: { 'xguard-prompt': 1 } },
    });
  });

  it('splits each vote reason on the candidates into minor-kept, kept otherwise and voided', async () => {
    await pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block", "msOnItem", "createdAt") VALUES ($1, 1, false, 1000, $2)`,
      [ids.stale, BEFORE]
    );
    expect(await readVoteReasons(db, scope(), 5)).toEqual({
      'minor-sexual': { minorKept: 1, keptOther: 0, voided: 1 },
      'school-nsfw': { minorKept: 1, keptOther: 0, voided: 0 },
      'csam-realistic': { minorKept: 0, keptOther: 1, voided: 0 },
      other: { minorKept: 0, keptOther: 1, voided: 0 },
      bestiality: { minorKept: 0, keptOther: 1, voided: 0 },
      '(none)': { minorKept: 0, keptOther: 0, voided: 1 },
    });
  });

  it('keeps a minor vote on an unrated image and on one whose level reads NULL', async () => {
    const unrated = await seed(40, { image: { nsfwLevel: 0 }, votes: ['minor-sexual'] });
    const nullLevel = await seed(41, { image: { nsfwLevel: null }, votes: ['school-nsfw'] });
    const voided = await voidScope(db, scope());
    expect(voided).not.toContain(unrated);
    expect(voided).not.toContain(nullLevel);
  });

  describe('reopenAfterVoid', () => {
    const firstFlagged = async (id: number) =>
      (
        await pg.query<{ firstFlaggedAt: Date }>(
          `SELECT "firstFlaggedAt" FROM "ScanLabelItem" WHERE id = $1`,
          [id]
        )
      ).rows[0].firstFlaggedAt.getTime();
    const claim = (id: number, userId: number, expires: string, released = false) =>
      pg.query(
        `INSERT INTO "ScanLabelClaim" ("itemId", "userId", "expiresAt", "releasedAt")
         VALUES ($1, $2, now() + $3::interval, CASE WHEN $4 THEN now() END)`,
        [id, userId, expires, released]
      );

    it('reopens a card served after the run began, status and reason only', async () => {
      const runStart = new Date().toISOString();
      const voided = await voidScope(db, scope());
      const before = await firstFlagged(ids.stale);
      await claim(ids.stale, 1, '5 minutes');
      await claim(ids.staleMinorBelowR, 1, '-1 minute'); // lapsed before the run began
      await claim(ids.staleMinorScanFlag, 1, '5 minutes', true); // released
      expect(await reopenAfterVoid(db, scope(), voided, runStart)).toEqual({
        reopenedServed: 1,
        reopenedKept: {},
        reopenedIds: [ids.stale],
      });
      expect(await statusOf(ids.stale)).toEqual({ status: 'open', voidReason: null });
      expect(await firstFlagged(ids.stale)).toBe(before);
      for (const k of ['staleMinorBelowR', 'staleMinorVoteBelowR', 'staleMinorScanFlag'])
        expect((await statusOf(ids[k])).status).toBe('void');
    });

    it('reopens an item whose image met a keep after the run began, by keep', async () => {
      const runStart = new Date().toISOString();
      const voided = await voidScope(db, scope());
      await pg.exec(`
        UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1;
        UPDATE "Image" SET "nsfwLevel" = 8 WHERE id = 4;
      `);
      expect(await reopenAfterVoid(db, scope(), voided, runStart)).toEqual({
        reopenedServed: 0,
        reopenedKept: { keptCsamNeedsReview: 1, keptMinorVote: 1 },
        reopenedIds: [ids.stale, ids.staleMinorVoteBelowR],
      });
      expect((await statusOf(ids.staleMinorBelowR)).status).toBe('void');
    });

    it('fails loudly with the ids it did not finish', async () => {
      const voided = await voidScope(db, scope());
      const broken = { ...scope(), reopenKeeps: { bad: 'lk."noSuchColumn"' } };
      const err = await reopenAfterVoid(db, broken, voided, new Date().toISOString(), 2).catch(
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(ReopenFailed);
      expect((err as ReopenFailed).ids).toEqual(voided);
    });
  });

  it('a dry run passes every check and writes nothing; an apply with the right count commits', async () => {
    const dry = await runScopeVoid(db, scope(), { apply: false, size: 2 });
    expect(dry.voided).toBe(4);
    expect(dry.checks).toEqual({
      voidedAllInScope: true,
      voidedSubsetOfStart: true,
      controlUnchanged: true,
      pendingBlockUnchanged: true,
      keptUnchanged: true,
      openDroppedByVoided: true,
      voidedCountRose: true,
    });
    expect((await statusOf(ids.stale)).status).toBe('open');
    await expect(runScopeVoid(db, scope(), { apply: true, expected: 3 })).rejects.toThrow(
      'in scope is 4, --expect was 3: nothing written'
    );
    const run = await runScopeVoid(db, scope(), { apply: true, expected: 4 });
    expect(run.voidedIds).toEqual(VOIDED.map((k) => ids[k]));
    expect((await statusOf(ids.stale)).status).toBe('void');
  });

  it('writes the status and reason and nothing else', async () => {
    const rows = async () =>
      (await pg.query(`SELECT * FROM "ScanLabelItem" ORDER BY id`)).rows.map((r) => ({
        ...(r as Record<string, unknown>),
        status: undefined,
        voidReason: undefined,
      }));
    const before = {
      items: await rows(),
      votes: (await pg.query(`SELECT * FROM "ScanLabelVote" ORDER BY 1, 2`)).rows,
      flags: (await pg.query(`SELECT * FROM "ScanLabelFlag" ORDER BY id`)).rows,
    };
    await voidScope(db, scope());
    expect({
      items: await rows(),
      votes: (await pg.query(`SELECT * FROM "ScanLabelVote" ORDER BY 1, 2`)).rows,
      flags: (await pg.query(`SELECT * FROM "ScanLabelFlag" ORDER BY id`)).rows,
    }).toEqual(before);
  });

  it('does not take an item it voided once it is reopened as new, on a re-run with the same cutoff', async () => {
    await voidScope(db, scope());
    // A late workflow dated before the cutoff, and what the flag writer does on it: open, reason
    // cleared, flag time no earlier than now.
    await pg.query(
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt")
       VALUES ($1, 'orchestrator-scan', 'v1', 'wf-late', '2026-11-01T00:00:00Z')`,
      [ids.stale]
    );
    await pg.query(
      `UPDATE "ScanLabelItem" SET status = 'open', "voidReason" = NULL,
         "firstFlaggedAt" = GREATEST('2026-11-01T00:00:00Z'::timestamptz, now()) WHERE id = $1`,
      [ids.stale]
    );
    expect(await voidScope(db, scope())).toEqual([]);
    expect((await statusOf(ids.stale)).status).toBe('open');
  });

  it('refuses a cutoff that is not a time, or is in the future', () => {
    expect(() => preCutoffScope(new Date('nope'))).toThrow('valid cutoff');
    expect(() => preCutoffScope(new Date(Date.now() + 60_000))).toThrow('in the future');
  });
});
