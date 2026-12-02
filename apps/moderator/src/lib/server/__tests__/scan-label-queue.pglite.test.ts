import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { LEASE_MS } from '$lib/scan-labels';
import { INQUISITOR_IMAGE_SCHEMA } from '../knights/__tests__/inquisitor-schema';

/** The withhold rule's tables less those this file makes from the migrations or itself. */
const WITHHOLD_TABLES = INQUISITOR_IMAGE_SCHEMA.replace(
  /CREATE TABLE "(?:Image|User|ScanLabelItem|ScanLabelFlag|ScanLabelVote)" \([\s\S]*?\);\n/g,
  ''
);

/**
 * The scan label queue against the real migration, applied to an in-process Postgres.
 *
 * PGlite is one connection, so claims here run one after another: these tests pin the slot
 * arithmetic (votes + other moderators' live leases), not the row lock that keeps two truly
 * simultaneous claimers apart.
 */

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

const {
  claimNext,
  castVote,
  countBlockedOpen,
  getCounters,
  getOpenFlaggerVersions,
  getVotedItemOwner,
  isControlFlaggerVersion,
  itemForToken,
  itemWithheld,
  mediaForToken,
  skipCard,
  sourceOrder,
} = await import('../scan-label.service');

const BLOCK = { block: true, reason: 'real-person', reasonComment: null } as const;
const KEEP = { block: false } as const;

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  '20261022130000_scan_label_queue',
  '20261022140000_scan_label_outcomes',
  '20261023130000_scan_label_reasons_copy',
  '20261128120000_scan_label_claim_token',
  '20271208120000_scan_label_claim_released',
  '20271231210600_scan_label_claim_release_reason',
].map((name) =>
  readFileSync(
    join(
      HERE,
      `../../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
    ),
    'utf8'
  )
);

const NOW = new Date('2026-10-13T12:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
/** A claimer with the CSAM review grant, for whom nothing is withheld. */
const granted = (userId: number) => ({ userId, csamReview: true });

let pg: PGlite;

beforeEach(async () => {
  pg = await freshPglite();
  await pg.exec(`
    CREATE TABLE "Image" (
      "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL DEFAULT 'u', "type" TEXT NOT NULL DEFAULT 'image',
      "name" TEXT, "width" INTEGER, "height" INTEGER, "pHash" BIGINT,
      "userId" INTEGER NOT NULL DEFAULT 0, "ingestion" TEXT NOT NULL DEFAULT 'Scanned'
    );
    CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "username" TEXT);
  `);
  for (const sql of MIGRATIONS) await pg.exec(sql);
  dbHandle.current = new Kysely<DB>({ dialect: pgliteDialect(pg) });
});

// A cluster holds its memory until closed; a file of them left open runs a worker out of RAM.
afterEach(() => pg.close());

async function seedItem(
  imageId: number,
  {
    votes = 0,
    blockVotes = 0,
    flaggedAt = '2026-10-13T08:00:00Z',
    version = 'scan@1',
    sources = ['orchestrator-scan'],
  }: {
    votes?: number;
    blockVotes?: number;
    flaggedAt?: string;
    version?: string;
    sources?: readonly ('orchestrator-scan' | 'xguard-prompt' | 'control-sample')[];
  } = {}
): Promise<number> {
  await pg.query(`INSERT INTO "Image" ("id", "url") VALUES ($1, $2)`, [imageId, `key-${imageId}`]);
  const lane = sources.includes('control-sample') ? 'control' : 'flagged';
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO "ScanLabelItem" ("imageId", "lane", "firstFlaggedAt", "votes", "blockVotes")
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [imageId, lane, flaggedAt, votes, blockVotes]
  );
  const itemId = rows[0].id;
  for (const source of sources)
    await pg.query(
      `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt")
       VALUES ($1, $2, $3, $4, $5)`,
      [itemId, source, version, `wf-${imageId}-${source}`, flaggedAt]
    );
  // Prior votes come from moderators 900+, so they never collide with the test's own voters.
  for (let i = 0; i < votes; i++)
    await pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block", "reason")
       VALUES ($1, $2, $3, CASE WHEN $3 THEN 'real-person' END)`,
      [itemId, 900 + i, i < blockVotes]
    );
  return itemId;
}

const item = async (itemId: number) =>
  (await pg.query<Record<string, unknown>>(`SELECT * FROM "ScanLabelItem" WHERE id = $1`, [itemId]))
    .rows[0];

describe('claimNext order', () => {
  it('serves partly-voted items first, then the newest flag', async () => {
    const fresh = await seedItem(1, { flaggedAt: '2026-10-13T09:00:00Z' });
    const older = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    const two = await seedItem(3, { votes: 2, blockVotes: 1, flaggedAt: '2026-10-12T00:00:00Z' });
    const one = await seedItem(4, { votes: 1, flaggedAt: '2026-10-12T00:00:00Z' });

    const served: number[] = [];
    for (let userId = 1; userId <= 7; userId++)
      served.push((await claimNext(granted(userId), {}, NOW))!.itemId);

    expect(served).toEqual([two, one, one, fresh, fresh, fresh, older]);
  });

  it('gives a moderator their live lease back instead of taking a second one', async () => {
    const a = await seedItem(1);
    const b = await seedItem(2);
    const first = (await claimNext(granted(1), {}, NOW))!;
    expect(first.itemId).toBe(a);
    // b is now partly voted, so a fresh claim would rank it first.
    await castVote({ itemId: b, userId: 2, choice: KEEP, msOnItem: 1 }, NOW);
    const again = (await claimNext(granted(1), {}, later(1000)))!;
    expect(again.itemId).toBe(a);
    expect(again.token).toBe(first.token);
    const { rows } = await pg.query(`SELECT * FROM "ScanLabelClaim" WHERE "userId" = 1`);
    expect(rows).toHaveLength(1);
  });

  it('keeps a held card across a filter change, then applies the filter', async () => {
    const d12 = await seedItem(1, { flaggedAt: '2026-10-12T10:00:00Z' });
    await seedItem(2, { flaggedAt: '2026-10-13T10:00:00Z' });
    const d14 = await seedItem(3, { flaggedAt: '2026-10-14T10:00:00Z' });
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(d14);
    expect((await claimNext(granted(1), { day: '2026-10-12' }, later(1000)))!.itemId).toBe(d14);
    const { rows } = await pg.query<{ itemId: number }>(
      `SELECT "itemId" FROM "ScanLabelClaim" WHERE "userId" = 1`
    );
    expect(rows).toEqual([{ itemId: d14 }]);
    await castVote({ itemId: d14, userId: 1, choice: KEEP, msOnItem: 1 }, later(2000));
    // Unfiltered, the next card would be the 13th's.
    expect((await claimNext(granted(1), { day: '2026-10-12' }, later(3000)))!.itemId).toBe(d12);
  });

  it('moves on from a held card that is no longer open', async () => {
    const a = await seedItem(1, { flaggedAt: '2026-10-13T10:00:00Z' });
    const b = await seedItem(2, { flaggedAt: '2026-10-13T09:00:00Z' });
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(a);
    await pg.query(`UPDATE "ScanLabelItem" SET status = 'void' WHERE id = $1`, [a]);
    expect((await claimNext(granted(1), {}, later(1000)))!.itemId).toBe(b);
  });

  it('moves on from a held card the moderator already voted on', async () => {
    const a = await seedItem(1, { flaggedAt: '2026-10-13T10:00:00Z' });
    const b = await seedItem(2, { flaggedAt: '2026-10-13T09:00:00Z' });
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(a);
    // A vote from another tab that committed while this tab was claiming, so the lease survived it.
    await pg.query(
      `INSERT INTO "ScanLabelVote" ("itemId", "userId", "block") VALUES ($1, 1, false)`,
      [a]
    );
    expect((await claimNext(granted(1), {}, later(1000)))!.itemId).toBe(b);
  });

  it('never serves an item the moderator already voted on', async () => {
    const a = await seedItem(1, { votes: 1 });
    const b = await seedItem(2);
    expect((await claimNext(granted(900), {}, NOW))!.itemId).toBe(b);
    expect(a).not.toBe(b);
  });

  it('filters by flagged day and by flagger version', async () => {
    const d12 = await seedItem(1, { flaggedAt: '2026-10-12T23:59:00Z', version: 'scan@1' });
    const d13 = await seedItem(2, { flaggedAt: '2026-10-13T00:00:00Z', version: 'scan@2' });
    expect((await claimNext(granted(1), { day: '2026-10-12' }, NOW))!.itemId).toBe(d12);
    expect((await claimNext(granted(2), { flaggerVersion: 'scan@2' }, NOW))!.itemId).toBe(d13);
    expect(
      await claimNext(granted(3), { day: '2026-10-12', flaggerVersion: 'scan@2' }, NOW)
    ).toBeNull();
    expect(await getOpenFlaggerVersions()).toEqual(['scan@2', 'scan@1']);
  });

  describe('control samples stay blind', () => {
    const CONTROL_VERSION = 'control-sample@2026-10-17';
    beforeEach(async () => {
      await seedItem(1, { version: 'scan@1' });
      await seedItem(2, { version: CONTROL_VERSION, sources: ['control-sample'] });
    });

    it('never lists the control version as a filter', async () => {
      expect(await getOpenFlaggerVersions()).toEqual(['scan@1']);
    });

    it('serves and counts no control item when the control version is the filter', async () => {
      expect(await claimNext(granted(1), { flaggerVersion: CONTROL_VERSION }, NOW)).toBeNull();
      expect((await getCounters(1, { flaggerVersion: CONTROL_VERSION }, NOW)).openInFilter).toBe(0);
    });

    it('still reaches a control item by its scanner flag', async () => {
      // A control item that a scan later flags too keeps its control lane.
      await pg.query(
        `INSERT INTO "ScanLabelFlag" ("itemId", "source", "flaggerVersion", "workflowId", "flaggedAt")
         SELECT id, 'orchestrator-scan', 'scan@2', 'wf-2-scan', '2026-10-13T08:00:00Z'
         FROM "ScanLabelItem" WHERE "imageId" = 2`
      );
      expect((await getOpenFlaggerVersions()).sort()).toEqual(['scan@1', 'scan@2']);
      expect((await claimNext(granted(1), { flaggerVersion: 'scan@2' }, NOW))!.imageId).toBe(2);
      // The item is in the control lane, so only the flag's own source says scan@2 is a real version.
      expect(await isControlFlaggerVersion('scan@2')).toBe(false);
      expect(await isControlFlaggerVersion(CONTROL_VERSION)).toBe(true);
    });

    it('keeps a held card across any filter, whatever its lane', async () => {
      // In every filter below, so it is what a released lease would be replaced by.
      const other = await seedItem(3, { version: 'scan@2', flaggedAt: '2026-10-12T08:00:00Z' });
      const lanes = { flagged: () => 0.1, control: () => 0.95 };
      const filters = [
        { flaggerVersion: 'scan@2' },
        { day: '2026-10-12' },
        { day: '2026-10-12', flaggerVersion: 'scan@2' },
      ];
      let userId = 0;
      for (const votes of [0, 1]) {
        await pg.query(`UPDATE "ScanLabelItem" SET votes = $1 WHERE id <> $2`, [votes, other]);
        for (const filter of filters)
          for (const [lane, rng] of Object.entries(lanes)) {
            userId++;
            // Each moderator starts after the previous leases ran out.
            const at = later(userId * 2 * LEASE_MS);
            const held = (await claimNext(granted(userId), {}, at, rng))!.itemId;
            expect((await item(held)).lane).toBe(lane);
            expect(held).not.toBe(other);
            const kept = await claimNext(granted(userId), filter, new Date(at.getTime() + 1000));
            expect(kept!.itemId).toBe(held);
            const { rows } = await pg.query<{ itemId: number }>(
              `SELECT "itemId" FROM "ScanLabelClaim" WHERE "userId" = $1`,
              [userId]
            );
            expect(rows).toEqual([{ itemId: held }]);
          }
      }
    });

    it('recognises the control version, and only it', async () => {
      expect(await isControlFlaggerVersion(CONTROL_VERSION)).toBe(true);
      expect(await isControlFlaggerVersion('scan@1')).toBe(false);
    });
  });
});

// Hundreds of claims each; PGlite is slow under a loaded machine.
describe('claimNext source mix', { timeout: 60_000 }, () => {
  const UPLOAD = { sources: ['orchestrator-scan'] } as const;
  const PROMPT = { sources: ['xguard-prompt'] } as const;
  const CONTROL = { sources: ['control-sample'] } as const;

  /** Each hundredth of [0, 1) exactly once per 100 draws, interleaved. */
  const everyHundredth = () => {
    let k = 0;
    return () => (((k++ * 37) % 100) + 0.5) / 100;
  };
  /** mulberry32: a small seeded PRNG, so the counts below are fixed. */
  const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  async function seedMany(counts: { upload?: number; prompt?: number; control?: number }) {
    const sourceOf = new Map<number, string>();
    let imageId = 1;
    for (const [source, opts] of [
      ['upload', UPLOAD],
      ['prompt', PROMPT],
      ['control', CONTROL],
    ] as const)
      for (let n = 0; n < (counts[source] ?? 0); n++)
        sourceOf.set(await seedItem(imageId++, opts), source);
    return sourceOf;
  }

  async function pull(sourceOf: Map<number, string>, n: number, rng: () => number) {
    const served: Record<string, number> = {};
    for (let userId = 1; userId <= n; userId++) {
      const card = await claimNext(granted(userId), {}, NOW, rng);
      const source = card ? sourceOf.get(card.itemId)! : 'none';
      served[source] = (served[source] ?? 0) + 1;
    }
    return served;
  }

  it('serves exactly the mix over every hundred draws', async () => {
    const sourceOf = await seedMany({ upload: 30, control: 5 });
    expect(await pull(sourceOf, 100, everyHundredth())).toEqual({ upload: 90, control: 10 });
  });

  it('never serves an item only the prompt scan flagged', async () => {
    const sourceOf = await seedMany({ upload: 1, prompt: 5, control: 1 });
    expect(await pull(sourceOf, 10, everyHundredth())).toEqual({ upload: 3, control: 3, none: 4 });
  });

  it('the seeded draw converges on the mix', () => {
    const rng = seeded(7);
    const drawn: Record<string, number> = {};
    for (let n = 0; n < 100_000; n++) {
      const [first] = sourceOrder(rng);
      drawn[first] = (drawn[first] ?? 0) + 1;
    }
    expect(drawn).toEqual({ upload: 89_959, control: 10_041 });
  });

  it('serves the drawn source on every claim of a seeded run', async () => {
    const sourceOf = await seedMany({ upload: 100, control: 20 });
    const replay = seeded(7);
    const expected: Record<string, number> = {};
    for (let n = 0; n < 300; n++) {
      const [first] = sourceOrder(replay);
      expected[first] = (expected[first] ?? 0) + 1;
    }
    expect(expected).toEqual({ upload: 263, control: 37 });
    expect(await pull(sourceOf, 300, seeded(7))).toEqual(expected);
  });

  it('passes an empty source’s draws to the source left', async () => {
    const sourceOf = await seedMany({ upload: 34 });
    expect(await pull(sourceOf, 100, everyHundredth())).toEqual({ upload: 100 });
  });

  it('falls back when the drawn source holds only items the voter already voted on', async () => {
    const voted = await seedItem(1, { ...UPLOAD, votes: 1 });
    const control = await seedItem(2, CONTROL);
    const card = await claimNext(granted(900), {}, NOW, () => 0);
    expect(card!.itemId).toBe(control);
    expect(card!.itemId).not.toBe(voted);
  });

  it('files an item with both scan flags under upload, and a control item under control only', async () => {
    const both = await seedItem(1, {
      sources: ['xguard-prompt', 'orchestrator-scan'],
      flaggedAt: '2026-10-13T08:00:00Z',
    });
    // A scanner can flag an image after it was sampled; the item stays in the control lane.
    const control = await seedItem(2, {
      sources: ['control-sample', 'orchestrator-scan'],
      flaggedAt: '2026-10-13T09:00:00Z',
    });
    // 0.1 and 0.95 fall in the upload and control bands of QUEUE_MIX.
    expect((await claimNext(granted(1), {}, NOW, () => 0.1))!.itemId).toBe(both);
    expect((await claimNext(granted(2), {}, NOW, () => 0.95))!.itemId).toBe(control);
  });

  it('serves a filtered view in queue order, without drawing', async () => {
    const upload = await seedItem(1, { ...UPLOAD, flaggedAt: '2026-10-13T07:00:00Z' });
    const prompt = await seedItem(2, { ...PROMPT, flaggedAt: '2026-10-13T08:00:00Z' });
    const noDraw = () => {
      throw new Error('a filtered claim drew a source');
    };
    expect((await claimNext(granted(1), { day: '2026-10-13' }, NOW, noDraw))!.itemId).toBe(prompt);
    expect((await claimNext(granted(2), { flaggerVersion: 'scan@1' }, NOW, noDraw))!.itemId).toBe(
      prompt
    );
    expect(upload).not.toBe(prompt);
  });

  it('draws once per new claim, not when handing back a held lease', async () => {
    await seedMany({ upload: 2 });
    let draws = 0;
    const counted = () => (draws++, 0.1);
    await claimNext(granted(1), {}, NOW, counted);
    await claimNext(granted(1), {}, later(1000), counted);
    expect(draws).toBe(1);
  });
});

describe('claim tokens', () => {
  it('keeps the token of a card whose lease is refreshed', async () => {
    const it1 = await seedItem(1);
    const first = (await claimNext(granted(1), {}, NOW))!;
    expect(first.itemId).toBe(it1);
    const refreshed = (await claimNext(granted(1), {}, later(LEASE_MS + 1)))!;
    expect(refreshed.itemId).toBe(it1);
    expect(refreshed.leaseExpiresAt.getTime()).toBeGreaterThan(first.leaseExpiresAt.getTime());
    expect(refreshed.token).toBe(first.token);
  });

  it('mints a different token per claim', async () => {
    const it1 = await seedItem(1);
    const a = (await claimNext(granted(1), {}, NOW))!;
    const b = (await claimNext(granted(2), {}, NOW))!;
    expect([a.itemId, b.itemId]).toEqual([it1, it1]);
    expect(a.token).not.toBe(b.token);
  });

  it('resolves a token only for the moderator it was minted for', async () => {
    const it1 = await seedItem(1);
    const { token } = (await claimNext(granted(1), {}, NOW))!;
    expect(await itemForToken(token, 1)).toBe(it1);
    expect(await itemForToken(token, 2)).toBeNull();
  });

  it('lets a token whose lease ran out vote while a slot is free', async () => {
    const it1 = await seedItem(1);
    const { token } = (await claimNext(granted(1), {}, NOW))!;
    expect(await itemForToken(token, 1)).toBe(it1);
    expect(
      (
        await castVote(
          { itemId: it1, userId: 1, choice: KEEP, msOnItem: 1, claimToken: token },
          later(LEASE_MS + 1)
        )
      ).ok
    ).toBe(true);
  });

  it('still finds the card for a repeat vote from a second tab', async () => {
    const it1 = await seedItem(1);
    const { token } = (await claimNext(granted(1), {}, NOW))!;
    const cast = () =>
      castVote({ itemId: it1, userId: 1, choice: KEEP, msOnItem: 1, claimToken: token }, NOW);
    expect((await cast()).ok).toBe(true);
    // The vote released the lease, so only the vote can say what the token was for.
    expect(
      (await pg.query(`SELECT 1 FROM "ScanLabelClaim" WHERE token = $1`, [token])).rows
    ).toEqual([]);
    expect(await itemForToken(token, 1)).toBe(it1);
    expect(await itemForToken(token, 2)).toBeNull();
    expect(await cast()).toEqual({ ok: false, reason: 'already-voted' });
  });
});

describe('card media', () => {
  it('serves the media of a live claim to its holder only', async () => {
    await seedItem(1);
    const { token } = (await claimNext(granted(1), {}, NOW))!;
    expect(await mediaForToken(token, granted(1), NOW)).toEqual({
      url: 'key-1',
      type: 'image',
      name: null,
    });
    expect(await mediaForToken(token, granted(2), NOW)).toBeNull();
    expect(await mediaForToken('00000000-0000-4000-8000-000000000000', granted(1), NOW)).toBeNull();
  });

  // Media is served exactly while the vote would land: each state is asked of both, media first,
  // then the vote itself, on its own fresh database.
  const UNKNOWN = '00000000-0000-4000-8000-000000000000';
  const states: [string, () => Promise<{ token: string; userId: number; at: Date }>, boolean][] = [
    [
      'live',
      async () => {
        await seedItem(1);
        return { token: (await claimNext(granted(1), {}, NOW))!.token, userId: 1, at: NOW };
      },
      true,
    ],
    [
      'expired but votable',
      async () => {
        await seedItem(1);
        return {
          token: (await claimNext(granted(1), {}, NOW))!.token,
          userId: 1,
          at: later(LEASE_MS + 1),
        };
      },
      true,
    ],
    [
      'expired, slots taken',
      async () => {
        await seedItem(1, { votes: 1 });
        const { token } = (await claimNext(granted(1), {}, NOW))!;
        const at = later(LEASE_MS + 1);
        expect((await claimNext(granted(2), {}, at))?.itemId).toBeDefined();
        expect((await claimNext(granted(3), {}, at))?.itemId).toBeDefined();
        return { token, userId: 1, at };
      },
      false,
    ],
    [
      'voted',
      async () => {
        const it1 = await seedItem(1);
        const { token } = (await claimNext(granted(1), {}, NOW))!;
        await castVote(
          { itemId: it1, userId: 1, choice: KEEP, msOnItem: 1, claimToken: token },
          NOW
        );
        return { token, userId: 1, at: NOW };
      },
      false,
    ],
    [
      'foreign',
      async () => {
        await seedItem(1);
        return { token: (await claimNext(granted(1), {}, NOW))!.token, userId: 2, at: NOW };
      },
      false,
    ],
    [
      'unknown',
      async () => {
        await seedItem(1);
        await claimNext(granted(1), {}, NOW);
        return { token: UNKNOWN, userId: 1, at: NOW };
      },
      false,
    ],
  ];

  it.each(states)('agrees with the vote for a %s token', async (_, setup, lands) => {
    const { token, userId, at } = await setup();
    const media = await mediaForToken(token, granted(userId), at);
    const itemId = await itemForToken(token, userId);
    const vote =
      itemId === null
        ? null
        : await castVote({ itemId, userId, choice: KEEP, msOnItem: 1, claimToken: token }, at);
    expect(media !== null).toBe(lands);
    expect(vote?.ok === true).toBe(lands);
  });

  it('never serves media for a token the vote would not resolve', async () => {
    const voted = await seedItem(3);
    const spent = (await claimNext(granted(3), {}, NOW))!;
    expect(spent.itemId).toBe(voted);
    await castVote(
      { itemId: voted, userId: 3, choice: KEEP, msOnItem: 1, claimToken: spent.token },
      NOW
    );
    await seedItem(1);
    await seedItem(2);
    const mine = (await claimNext(granted(1), {}, NOW))!.token;
    const theirs = (await claimNext(granted(2), {}, NOW))!.token;
    const cases = [
      [mine, 1],
      [mine, 2],
      [theirs, 1],
      [theirs, 2],
      ['00000000-0000-4000-8000-000000000000', 1],
      [spent.token, 3],
      [spent.token, 1],
    ] as const;
    let served = 0;
    for (const [token, userId] of cases) {
      const media = await mediaForToken(token, granted(userId), NOW);
      if (media === null) continue;
      served++;
      // Media implies the vote's own resolver accepts the token, for the same moderator.
      expect(await itemForToken(token, userId)).not.toBeNull();
    }
    expect(served).toBeGreaterThan(0);
  });
});

describe('vote slots', () => {
  it('two claimers never share the last slot', async () => {
    const last = await seedItem(1, { votes: 2, blockVotes: 1 });
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(last);
    expect(await claimNext(granted(2), {}, later(1000))).toBeNull();
  });

  it('frees the slot once the lease expires', async () => {
    const last = await seedItem(1, { votes: 2 });
    await claimNext(granted(1), {}, NOW);
    expect((await claimNext(granted(2), {}, later(LEASE_MS + 1)))!.itemId).toBe(last);
  });

  it('does not hand an expired holder back a card someone else took the slot on', async () => {
    const last = await seedItem(1, { votes: 2 });
    await claimNext(granted(1), {}, NOW);
    expect((await claimNext(granted(2), {}, later(LEASE_MS + 1)))!.itemId).toBe(last);
    expect(await claimNext(granted(1), {}, later(LEASE_MS + 2))).toBeNull();
  });

  it('tells a repeat vote it already landed, even once the item is full or decided', async () => {
    const full = await seedItem(1);
    await claimNext(granted(1), {}, NOW);
    await claimNext(granted(2), {}, NOW);
    await claimNext(granted(3), {}, NOW);
    await castVote({ itemId: full, userId: 1, choice: KEEP, msOnItem: 1 }, later(10));
    expect(
      await castVote({ itemId: full, userId: 4, choice: KEEP, msOnItem: 1 }, later(10))
    ).toEqual({ ok: false, reason: 'full' });
    const decided = await seedItem(2, { votes: 2 });
    await castVote({ itemId: decided, userId: 1, choice: KEEP, msOnItem: 1 }, later(20));
    expect(await item(decided)).toMatchObject({ status: 'decided' });
    for (const itemId of [full, decided])
      expect(await castVote({ itemId, userId: 1, choice: KEEP, msOnItem: 1 }, later(30))).toEqual({
        ok: false,
        reason: 'already-voted',
      });
    const { rows } = await pg.query(`SELECT * FROM "ScanLabelVote" WHERE "userId" = 1`);
    expect(rows).toHaveLength(2);
  });

  it('refuses a vote on an expired lease when the others hold every slot', async () => {
    const it1 = await seedItem(1, { votes: 1 });
    await claimNext(granted(1), {}, NOW);
    await claimNext(granted(2), {}, later(LEASE_MS + 1));
    await claimNext(granted(3), {}, later(LEASE_MS + 1));
    const r = await castVote(
      { itemId: it1, userId: 1, choice: BLOCK, msOnItem: 10 },
      later(LEASE_MS + 2)
    );
    expect(r).toEqual({ ok: false, reason: 'full' });
    expect((await item(it1)).votes).toBe(1);
  });

  it('accepts a vote on an expired lease while a slot is still free', async () => {
    const it1 = await seedItem(1);
    await claimNext(granted(1), {}, NOW);
    const r = await castVote(
      { itemId: it1, userId: 1, choice: KEEP, msOnItem: 10 },
      later(LEASE_MS + 1)
    );
    expect(r.ok).toBe(true);
  });

  it('counts one vote per moderator per item', async () => {
    const it1 = await seedItem(1);
    await claimNext(granted(1), {}, NOW);
    expect((await castVote({ itemId: it1, userId: 1, choice: BLOCK, msOnItem: 5 }, NOW)).ok).toBe(
      true
    );
    expect(
      await castVote({ itemId: it1, userId: 1, choice: BLOCK, msOnItem: 5 }, later(10))
    ).toEqual({
      ok: false,
      reason: 'already-voted',
    });
    expect(await item(it1)).toMatchObject({ votes: 1, blockVotes: 1, status: 'open' });
  });

  it('refuses a fourth vote', async () => {
    const it1 = await seedItem(1, { votes: 3, blockVotes: 0 });
    await pg.query(`UPDATE "ScanLabelItem" SET status = 'decided' WHERE id = $1`, [it1]);
    expect(await castVote({ itemId: it1, userId: 1, choice: BLOCK, msOnItem: 1 }, NOW)).toEqual({
      ok: false,
      reason: 'not-open',
    });
  });

  it('releases the voter’s lease', async () => {
    const it1 = await seedItem(1);
    await claimNext(granted(1), {}, NOW);
    await castVote({ itemId: it1, userId: 1, choice: KEEP, msOnItem: 1 }, NOW);
    const { rows } = await pg.query(`SELECT * FROM "ScanLabelClaim"`);
    expect(rows).toHaveLength(0);
  });
});

describe('outcome', () => {
  const voteAs = (itemId: number, userId: number, block: boolean) =>
    castVote({ itemId, userId, choice: block ? BLOCK : KEEP, msOnItem: 1 }, NOW);

  it('signals the block majority on the second block vote only, and keeps voting to three', async () => {
    const it1 = await seedItem(1);
    const first = await voteAs(it1, 1, true);
    const second = await voteAs(it1, 2, true);
    const third = await voteAs(it1, 3, true);
    expect([first, second, third].map((r) => r.ok && r.reachedBlockMajority)).toEqual([
      false,
      true,
      false,
    ]);
    expect(await item(it1)).toMatchObject({
      votes: 3,
      blockVotes: 3,
      status: 'decided',
      outcome: 'block',
      unanimous: true,
    });
  });

  it('a split decided by the third vote signals then', async () => {
    const it1 = await seedItem(1);
    await voteAs(it1, 1, true);
    await voteAs(it1, 2, false);
    const third = await voteAs(it1, 3, true);
    expect(third).toMatchObject({ ok: true, reachedBlockMajority: true, decided: true });
    expect(await item(it1)).toMatchObject({ outcome: 'block', unanimous: false });
  });

  it('a clear majority never signals a block', async () => {
    const it1 = await seedItem(1);
    const results = [
      await voteAs(it1, 1, false),
      await voteAs(it1, 2, true),
      await voteAs(it1, 3, false),
    ];
    expect(results.some((r) => r.ok && r.reachedBlockMajority)).toBe(false);
    expect(await item(it1)).toMatchObject({
      outcome: 'clear',
      unanimous: false,
      status: 'decided',
    });
  });
});

describe('owner reveal', () => {
  const OWNER = 500;
  const ownedItem = async (imageId: number, owner = OWNER) => {
    const itemId = await seedItem(imageId);
    await pg.query(`UPDATE "Image" SET "userId" = $1 WHERE id = $2`, [owner, imageId]);
    return itemId;
  };
  beforeEach(async () => {
    await pg.query(`INSERT INTO "User" ("id", "username") VALUES (1, 'voter'), ($1, 'uploader')`, [
      OWNER,
    ]);
  });

  it('serves the card with no owner in it', async () => {
    await ownedItem(1);
    const card = await claimNext(granted(1), {}, NOW);
    expect(Object.keys(card!).sort()).toEqual(
      [
        'itemId',
        'imageId',
        'token',
        'url',
        'type',
        'name',
        'width',
        'height',
        'leaseExpiresAt',
      ].sort()
    );
  });

  it('names the image owner, not the moderator who voted', async () => {
    const it1 = await ownedItem(7);
    await claimNext(granted(1), {}, NOW);
    await castVote({ itemId: it1, userId: 1, choice: KEEP, msOnItem: 1 }, NOW);
    expect(await getVotedItemOwner(it1, 1)).toEqual({
      imageId: 7,
      ownerId: OWNER,
      ownerUsername: 'uploader',
    });
  });

  it('keeps the id of an owner whose account row is gone', async () => {
    const it1 = await ownedItem(7, 501);
    await castVote({ itemId: it1, userId: 1, choice: KEEP, msOnItem: 1 }, NOW);
    expect(await getVotedItemOwner(it1, 1)).toEqual({
      imageId: 7,
      ownerId: 501,
      ownerUsername: null,
    });
  });

  it('reveals nothing to a moderator who has not voted on the item', async () => {
    const it1 = await ownedItem(7);
    await claimNext(granted(2), {}, NOW);
    await castVote({ itemId: it1, userId: 1, choice: KEEP, msOnItem: 1 }, NOW);
    expect(await getVotedItemOwner(it1, 2)).toBeNull();
  });
});

describe('counters', () => {
  it('counts my votes today against my quota', async () => {
    const a = await seedItem(1);
    const b = await seedItem(2);
    await castVote(
      { itemId: a, userId: 1, choice: KEEP, msOnItem: 1 },
      new Date('2026-10-12T23:00:00Z')
    );
    await castVote({ itemId: b, userId: 1, choice: KEEP, msOnItem: 1 }, NOW);
    await pg.query(`INSERT INTO "ScanLabelQuota" ("userId", "dailyVotes") VALUES (1, 80)`);
    expect(await getCounters(1, {}, NOW)).toEqual({
      openInFilter: 2,
      myVotesToday: 1,
      myQuota: 80,
      decidedToday: 0,
    });
    expect((await getCounters(2, {}, NOW)).myQuota).toBe(50);
  });
});

describe('an item whose image is withheld from the claimer', () => {
  const WITHOUT_GRANT = { userId: 1, csamReview: false };
  beforeEach(async () => {
    // The shared withhold rule's tables, beside the queue's own.
    await pg.exec(`
      ALTER TABLE "Image" ADD COLUMN "mimeType" TEXT,
        ADD COLUMN "needsReview" TEXT, ADD COLUMN "blockedFor" TEXT,
        ADD COLUMN minor BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "postId" INTEGER;
      ALTER TABLE "User" ADD COLUMN meta JSONB;
      ${WITHHOLD_TABLES}
    `);
  });

  // The withheld image carries no mark of its own: a copy on its url is blocked as CSAM.
  const seedWithheld = async () => {
    const withheld = await seedItem(1);
    await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
    return withheld;
  };

  it('is skipped by the claim of a moderator without the grant, who gets the next item', async () => {
    await seedWithheld();
    const open = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    expect((await claimNext(WITHOUT_GRANT, {}, NOW))!.itemId).toBe(open);
  });

  // The claim filters in its candidate query, so a run of withheld items at the head is walked in
  // one statement rather than one attempt each.
  it('walks past a run of withheld items at the head of the queue', async () => {
    for (const id of [11, 12, 13, 14, 15]) {
      await seedItem(id, { votes: 2 });
      await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES ($1, $2, 'CSAM')`, [
        100 + id,
        `key-${id}`,
      ]);
    }
    const open = await seedItem(2);
    expect((await claimNext(WITHOUT_GRANT, {}, NOW))!.itemId).toBe(open);
  });

  it('is claimed by a moderator with the grant', async () => {
    const withheld = await seedWithheld();
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(withheld);
  });

  it('is not handed back as a held lease once it becomes withheld', async () => {
    await seedItem(1);
    const first = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
    await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
    expect((await claimNext(WITHOUT_GRANT, {}, later(1000)))?.itemId).not.toBe(first.itemId);
  });

  it('has its media refused to a claimer without the grant, and served to one with it', async () => {
    await seedItem(1);
    const { token } = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
    expect(await mediaForToken(token, WITHOUT_GRANT, NOW)).toEqual({
      url: 'key-1',
      type: 'image',
      name: null,
    });
    await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
    // The grant first: the refusal below drops the card from the holder's queue.
    expect(await mediaForToken(token, granted(1), NOW)).toMatchObject({ url: 'key-1' });
    expect(await mediaForToken(token, WITHOUT_GRANT, NOW)).toBeNull();
  });
});

describe('itemWithheld', () => {
  beforeEach(async () => {
    await pg.exec(`
      ALTER TABLE "Image" ADD COLUMN "mimeType" TEXT,
        ADD COLUMN "needsReview" TEXT, ADD COLUMN "blockedFor" TEXT,
        ADD COLUMN minor BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "postId" INTEGER;
      ALTER TABLE "User" ADD COLUMN meta JSONB;
      ${WITHHOLD_TABLES}
    `);
  });

  it('is true for an item whose image became withheld, to a moderator without the grant only', async () => {
    const item = await seedItem(1);
    expect(await itemWithheld(item, false)).toBe(false);
    await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
    expect(await itemWithheld(item, false)).toBe(true);
    expect(await itemWithheld(item, true)).toBe(false);
  });
});

describe('a card its moderator cannot use', () => {
  const claimRow = async (itemId: number, userId: number) =>
    (
      await pg.query<{ expiresAt: Date; releasedAt: Date | null }>(
        `SELECT "expiresAt", "releasedAt" FROM "ScanLabelClaim" WHERE "itemId" = $1 AND "userId" = $2`,
        [itemId, userId]
      )
    ).rows[0];

  const reasonOf = async (itemId: number, userId: number) =>
    (
      await pg.query<{ releaseReason: string | null }>(
        `SELECT "releaseReason" FROM "ScanLabelClaim" WHERE "itemId" = $1 AND "userId" = $2`,
        [itemId, userId]
      )
    ).rows[0]?.releaseReason;

  it('skipped: records nothing, goes to another moderator next, and never back to the skipper', async () => {
    const skipped = await seedItem(1, { flaggedAt: '2026-10-13T09:00:00Z' });
    const other = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    const card = (await claimNext(granted(1), {}, NOW))!;
    expect(card.itemId).toBe(skipped);

    expect(await skipCard(card.token, 1, 'skip', later(1000))).toBe(true);
    expect(await item(skipped)).toMatchObject({ votes: 0, blockVotes: 0, status: 'open' });
    const { rows: votes } = await pg.query(`SELECT 1 FROM "ScanLabelVote"`);
    expect(votes).toHaveLength(0);

    expect((await claimNext(granted(1), {}, later(2000)))!.itemId).toBe(other);
    expect((await claimNext(granted(2), {}, later(2000)))!.itemId).toBe(skipped);
    // Long after every lease has run out, it still never comes back to the skipper.
    await castVote({ itemId: other, userId: 1, choice: KEEP, msOnItem: 1 }, later(3000));
    expect(await claimNext(granted(1), {}, later(10 * LEASE_MS))).toBeNull();
  });

  // Another tab still showing the card, or a server whose clock runs behind the one that took the
  // skip: neither may vote on it, load it, or get it back as a held lease.
  it('skipped: its token no longer votes or loads, even on a clock behind the skip', async () => {
    const skipped = await seedItem(1, { flaggedAt: '2026-10-13T09:00:00Z' });
    const other = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    const card = (await claimNext(granted(1), {}, NOW))!;
    await skipCard(card.token, 1, 'skip', later(2000));
    expect((await claimNext(granted(1), {}, later(1000)))!.itemId).toBe(other);
    expect(await mediaForToken(card.token, granted(1), later(1000))).toBeNull();
    expect(
      await castVote(
        { itemId: skipped, userId: 1, choice: KEEP, msOnItem: 1, claimToken: card.token },
        later(3000)
      )
    ).toEqual({ ok: false, reason: 'released' });
  });

  it('skipped: records why, the plain skip apart from one on media that failed to load', async () => {
    await seedItem(1, { flaggedAt: '2026-10-13T09:00:00Z' });
    await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    const plain = (await claimNext(granted(1), {}, NOW))!;
    await skipCard(plain.token, 1, 'skip', later(1000));
    const failed = (await claimNext(granted(1), {}, later(2000)))!;
    await skipCard(failed.token, 1, 'media-error', later(3000));
    expect(await reasonOf(plain.itemId, 1)).toBe('skip');
    expect(await reasonOf(failed.itemId, 1)).toBe('media-error');
  });

  it('skip releases nothing for a token that is not the moderator’s own claim', async () => {
    await seedItem(1);
    const card = (await claimNext(granted(1), {}, NOW))!;
    expect(await skipCard(card.token, 2, 'skip', later(1000))).toBe(false);
    expect((await claimRow(card.itemId, 1)).releasedAt).toBeNull();
  });

  // Blocked outside the queue: the queue's own blocks decide their item. Control: the Scanned item.
  it('whose image is blocked is never claimed, nor counted as open', async () => {
    await seedItem(1, { votes: 1, flaggedAt: '2026-10-13T09:00:00Z' });
    await pg.query(`UPDATE "Image" SET ingestion = 'Blocked' WHERE id = 1`);
    const scanned = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
    await seedItem(3, { flaggedAt: '2026-10-13T06:00:00Z' });
    expect((await claimNext(granted(1), {}, NOW))!.itemId).toBe(scanned);
    expect(await claimNext(granted(2), { day: '2026-10-13' }, NOW)).toMatchObject({
      itemId: scanned,
    });
    // What the cached open count subtracts, by the same rule the claim applies.
    expect(await countBlockedOpen({})).toBe(1);
    expect(await countBlockedOpen({ day: '2026-10-12' })).toBe(0);
    // Waiting for the blocked count, which a page load never does. A filter no other test counts:
    // the slow count's rate limit is per instance.
    const day = { day: '2026-10-13' };
    expect(await getCounters(3, day, NOW, undefined, 10_000)).toMatchObject({ openInFilter: 2 });
    // No redis here, so nothing was stored: a second load inside the TTL must not start another
    // slow count, and shows the plain count instead.
    expect(await getCounters(3, day, NOW, undefined, 10_000)).toMatchObject({ openInFilter: 3 });
  });

  describe('whose media is refused to its holder', () => {
    const WITHOUT_GRANT = { userId: 1, csamReview: false };
    beforeEach(async () => {
      await pg.exec(`
        ALTER TABLE "Image" ADD COLUMN "mimeType" TEXT,
          ADD COLUMN "needsReview" TEXT, ADD COLUMN "blockedFor" TEXT,
          ADD COLUMN minor BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
          ADD COLUMN "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "postId" INTEGER;
        ALTER TABLE "User" ADD COLUMN meta JSONB;
        ${WITHHOLD_TABLES}
      `);
    });

    // The drop is what frees the slot: without it the refused holder's lease keeps the last slot
    // until it runs out, and no one can vote the item in the meantime.
    it('is dropped: its slot frees at once and it never comes back to the holder', async () => {
      const refused = await seedItem(1, { votes: 2 });
      const next = await seedItem(2, { flaggedAt: '2026-10-13T07:00:00Z' });
      const card = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
      expect(card.itemId).toBe(refused);
      expect(await claimNext(granted(2), {}, later(1000))).toMatchObject({ itemId: next });

      await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
      expect(await mediaForToken(card.token, WITHOUT_GRANT, later(2000))).toBeNull();
      expect(await claimRow(refused, 1)).toMatchObject({ releasedAt: later(2000) });
      // A drop is the server's, never counted as the holder's skip.
      expect(await reasonOf(refused, 1)).toBe('withheld');
      expect(await claimNext(granted(3), {}, later(3000))).toMatchObject({ itemId: refused });

      // Even once nothing withholds it and its slot is free again, the holder is not served it.
      await pg.query(`DELETE FROM "Image" WHERE id = 99`);
      expect((await claimNext(WITHOUT_GRANT, {}, later(4000 + LEASE_MS)))?.itemId).toBe(next);
    });

    // The dropped card's media fails in the browser, which then offers a skip: that skip must not
    // rewrite the server's drop as the moderator's own skip.
    it.each(['skip', 'media-error'] as const)(
      'is dropped: a %s afterwards leaves the drop as recorded, and the page moves on',
      async (reason) => {
        const dropped = await seedItem(1);
        const card = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
        await pg.query(`INSERT INTO "Image" (id, url, "blockedFor") VALUES (99, 'key-1', 'CSAM')`);
        expect(await mediaForToken(card.token, WITHOUT_GRANT, later(1000))).toBeNull();
        expect(await skipCard(card.token, 1, reason, later(2000))).toBe(true);
        expect(await reasonOf(dropped, 1)).toBe('withheld');
        expect(await claimRow(dropped, 1)).toMatchObject({ releasedAt: later(1000) });
      }
    );

    // A failed read is likely transient: dropping on it would empty a moderator's queue in an outage.
    it('is not dropped when the withheld read fails', async () => {
      await seedItem(1);
      const card = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
      await pg.query(`ALTER TABLE "Image" RENAME COLUMN "blockedFor" TO "blockedForGone"`);
      expect(await mediaForToken(card.token, WITHOUT_GRANT, later(1000))).toBeNull();
      expect((await claimRow(card.itemId, 1)).releasedAt).toBeNull();
    });

    it('is not dropped when the refusal is only a lost slot, which a reload can win back', async () => {
      await seedItem(1, { votes: 2 });
      const card = (await claimNext(WITHOUT_GRANT, {}, NOW))!;
      // The lease runs out and another moderator takes the last slot.
      expect(await claimNext(granted(2), {}, later(LEASE_MS + 1))).toMatchObject({
        itemId: card.itemId,
      });
      expect(await mediaForToken(card.token, WITHOUT_GRANT, later(LEASE_MS + 2))).toBeNull();
      expect((await claimRow(card.itemId, 1)).releasedAt).toBeNull();
    });
  });
});
