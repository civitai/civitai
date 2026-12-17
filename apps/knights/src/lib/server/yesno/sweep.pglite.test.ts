import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedImage, seedPlayer } from '../../../test/seed';
import { ensureVotePartitions } from '../queue/queue.service';
import { importYesNo, type YesNoRow } from './import';
import { closeStrandedYesNo } from './sweep';
import { closeYesNoItemRow } from '@civitai/db/knights';
import { settleFinalItems } from '../progression/progression';
import { closeOpenYesNoItem } from './close';
import { castYesNoVote } from './vote';

const NOW = new Date('2026-12-21T12:00:00Z');
const LATER = new Date('2027-01-10T12:00:00Z'); // 20 days on

let pg: PGlite;
let db: Kysely<DB>;

const row = (id: string, imageId: number, o: Partial<YesNoRow> = {}): YesNoRow => ({
  externalId: id,
  imageId,
  axis: 'violence',
  audience: 'players',
  prompt: `Question ${id}?`,
  yesEffect: 'R4',
  noEffect: 'R3',
  meta: {},
  ...o,
});
async function seed(rows: YesNoRow[]) {
  for (const imageId of new Set(rows.map((r) => r.imageId))) await seedImage(pg, imageId);
  await importYesNo(db, rows);
  return Object.fromEntries(
    (
      await pg.query<{ id: number; externalId: string }>(
        `SELECT id, "externalId" FROM "KnightsQueueItem"`
      )
    ).rows.map((r) => [r.externalId, r.id])
  );
}
const answer = (userId: number, itemId: number, value = 'yes') =>
  castYesNoVote(db, { userId, itemId, answer: value }, { now: () => NOW });
const sweep = (now = NOW) => closeStrandedYesNo(db, { now, maxAgeDays: 14 });
const item = async (id: number) =>
  (await pg.query<Record<string, unknown>>(`SELECT * FROM "KnightsQueueItem" WHERE id=$1`, [id]))
    .rows[0];
const player = async (id: number) =>
  (
    await pg.query<{ goldPending: number; goldEarned: number; exp: number }>(
      `SELECT "goldPending","goldEarned",exp FROM "NewOrderPlayer" WHERE "userId"=$1`,
      [id]
    )
  ).rows[0];

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsVote","KnightsQueueItem","NewOrderPlayer","NewOrderSmite","KnightsPlayerDay","Image","Post" RESTART IDENTITY CASCADE; DELETE FROM "KnightsQuestion" WHERE key LIKE 'knights.yesno.%'`
  );
  for (const p of [1, 2]) await seedPlayer(pg, p);
});

describe("a held player's answers", () => {
  it('leave a question unswept and unanswered as far as the count goes', async () => {
    const ids = await seed([row('a', 10)]);
    await pg.exec(`UPDATE "NewOrderPlayer" SET "payoutBlockedAt" = now() WHERE "userId" = 1`);
    const before = (await item(ids.a)).updatedAt;
    await answer(1, ids.a);
    expect(await item(ids.a)).toMatchObject({ voteCount: 0, updatedAt: before });

    expect(await sweep(LATER)).toMatchObject({ unplayable: 0, stale: 0 });
    expect(await item(ids.a)).toMatchObject({ status: 'Open' });
  });
});

describe('closing stranded questions', () => {
  it('leaves open an answered question on a Private post, keeping its gold', async () => {
    const ids = await seed([row('a', 10)]);
    await answer(1, ids.a);
    await pg.exec(`UPDATE "Post" SET availability = 'Private' WHERE id = 10`);

    expect(await sweep()).toEqual({ unplayable: 0, stale: 0, failed: 0 });
    expect(await item(ids.a)).toMatchObject({ status: 'Open' });
    expect(await player(1)).toMatchObject({ goldPending: 100 });
  });

  it('closes a question on a Private post as stale at the maximum age, and not before', async () => {
    const ids = await seed([row('a', 10)]);
    await answer(1, ids.a);
    await pg.exec(`UPDATE "Post" SET availability = 'Private' WHERE id = 10`);

    expect(await sweep(new Date('2027-01-01T12:00:00Z'))).toEqual({
      unplayable: 0,
      stale: 0,
      failed: 0,
    });
    expect(await item(ids.a)).toMatchObject({ status: 'Open' });
    expect(await sweep(LATER)).toEqual({ unplayable: 0, stale: 1, failed: 0 });
    expect(await item(ids.a)).toMatchObject({ status: 'Closed', reason: 'stale' });
  });

  it('closes an answered question whose image is no longer shown, dropping the gold of its answers but keeping the XP', async () => {
    const ids = await seed([row('a', 10), row('b', 11)]);
    await answer(1, ids.a);
    await answer(2, ids.a, 'no');
    await answer(1, ids.b);
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'x' WHERE id = 10`);

    expect(await sweep()).toEqual({ unplayable: 1, stale: 0, failed: 0 });

    expect(await item(ids.a)).toMatchObject({ status: 'Closed', reason: 'unplayable' });
    expect(await item(ids.b)).toMatchObject({ status: 'Open' });
    const votes = await pg.query(
      `SELECT "playerId", verdict, gold, "settledAt" IS NOT NULL AS settled FROM "KnightsVote" WHERE "itemId"=$1 ORDER BY "playerId"`,
      [ids.a]
    );
    expect(votes.rows).toEqual([
      { playerId: 1, verdict: 'inconclusive', gold: 0, settled: true },
      { playerId: 2, verdict: 'inconclusive', gold: 0, settled: true },
    ]);
    // Player 1 still holds item b's pending gold; player 2 holds none. XP was paid at vote time and stays.
    expect(await player(1)).toMatchObject({ goldPending: 100, goldEarned: 0, exp: 20 });
    expect(await player(2)).toMatchObject({ goldPending: 0, goldEarned: 0, exp: 10 });
  });

  it('closes a question whose axis was switched off', async () => {
    const ids = await seed([row('a', 10)]);
    await answer(1, ids.a);
    await pg.exec(
      `UPDATE "KnightsQuestion" SET active = false WHERE key = 'knights.yesno.violence'`
    );

    expect(await sweep()).toMatchObject({ unplayable: 1 });
    expect(await item(ids.a)).toMatchObject({ status: 'Closed', reason: 'unplayable' });
  });

  it('closes a question nobody has answered for the maximum age, and leaves a recent one', async () => {
    const ids = await seed([row('old', 10), row('recent', 11)]);
    await answer(1, ids.old);
    await answer(1, ids.recent);
    await pg.exec(
      `UPDATE "KnightsQueueItem" SET "updatedAt" = '2027-01-08' WHERE id = ${ids.recent}`
    );

    expect(await sweep(LATER)).toEqual({ unplayable: 0, stale: 1, failed: 0 });
    expect(await item(ids.old)).toMatchObject({ status: 'Closed', reason: 'stale' });
    expect(await item(ids.recent)).toMatchObject({ status: 'Open' });
    expect(await player(1)).toMatchObject({ goldPending: 100 });
  });

  it("closes an unanswered question whose image is gone, and leaves alone moderators' questions and closed ones; a repeat finds nothing", async () => {
    const ids = await seed([
      row('fresh', 10),
      row('policy', 11, { audience: 'moderators' }),
      row('done', 12),
    ]);
    await pg.exec(`UPDATE "KnightsQueueItem" SET "updatedAt" = '2026-01-01'`);
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'x'`);
    await pg.exec(
      `UPDATE "KnightsQueueItem" SET status = 'Consensus', "voteCount" = 5 WHERE id = ${ids.done}`
    );

    expect(await sweep(LATER)).toEqual({ unplayable: 1, stale: 0, failed: 0 });
    expect(await item(ids.fresh)).toMatchObject({ status: 'Closed', reason: 'unplayable' });
    expect(await item(ids.policy)).toMatchObject({ status: 'Open' });
    expect(await item(ids.done)).toMatchObject({ status: 'Consensus' });
    expect(await sweep(LATER)).toEqual({ unplayable: 0, stale: 0, failed: 0 });
  });

  it('closes an unanswered question on an unpublished post, and never closes one for its age alone', async () => {
    const ids = await seed([row('unpublished', 10), row('old', 11)]);
    await pg.exec(`UPDATE "KnightsQueueItem" SET "updatedAt" = '2026-01-01'`);
    await pg.exec(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = 10`);

    expect(await sweep(LATER)).toEqual({ unplayable: 1, stale: 0, failed: 0 });
    expect(await item(ids.unpublished)).toMatchObject({ status: 'Closed', reason: 'unplayable' });
    expect(await item(ids.old)).toMatchObject({ status: 'Open' });
  });

  it('leaves open an unanswered question whose image is only hidden (a Private post)', async () => {
    const ids = await seed([row('a', 10)]);
    await pg.exec(`UPDATE "Post" SET availability = 'Private' WHERE id = 10`);

    expect(await sweep(LATER)).toEqual({ unplayable: 0, stale: 0, failed: 0 });
    expect(await item(ids.a)).toMatchObject({ status: 'Open' });
  });

  it('does not touch labels that were already written', async () => {
    const ids = await seed([row('a', 10)]);
    await answer(1, ids.a);
    await pg.exec(`UPDATE "KnightsVote" SET labelled = true`);
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'x'`);
    await sweep();
    expect((await pg.query(`SELECT labelled FROM "KnightsVote"`)).rows).toEqual([
      { labelled: true },
    ]);
  });

  it('steps over a question it cannot close, so the others still are, across pages and within the cap', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ids = await seed(
      Array.from({ length: 6 }, (_, i) => row(`q${i}`, 10 + i)) // ids 1..6
    );
    for (const id of Object.values(ids)) await answer(1, id);
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'x'`);
    await pg.exec(`
      CREATE OR REPLACE FUNCTION refuse_close() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'cannot close'; END $$;
      CREATE TRIGGER refuse_close BEFORE UPDATE ON "KnightsQueueItem"
        FOR EACH ROW WHEN (OLD.id IN (${ids.q0}, ${ids.q1}) AND NEW.status = 'Closed') EXECUTE FUNCTION refuse_close();`);
    try {
      const first = await closeStrandedYesNo(db, {
        now: NOW,
        maxAgeDays: 14,
        pageSize: 2,
        limit: 2,
      });
      expect(first).toEqual({ unplayable: 2, stale: 0, failed: 2 });
      const open = await pg.query<{ externalId: string }>(
        `SELECT "externalId" FROM "KnightsQueueItem" WHERE status = 'Open' ORDER BY id`
      );
      expect(open.rows.map((r) => r.externalId)).toEqual(['q0', 'q1', 'q4', 'q5']);

      const second = await closeStrandedYesNo(db, { now: NOW, maxAgeDays: 14, pageSize: 2 });
      expect(second).toEqual({ unplayable: 2, stale: 0, failed: 2 });
    } finally {
      await pg.exec(`DROP TRIGGER refuse_close ON "KnightsQueueItem"`);
    }
  });

  it('counts each close once, mirrors the XP a close pays (none for a no-outcome close), and stops when its time budget is spent', async () => {
    const ids = await seed([row('a', 10), row('b', 11)]);
    await answer(1, ids.a);
    await answer(2, ids.b);
    await pg.exec(`UPDATE "Image" SET "blockedFor" = 'x'`);
    const mirror = vi.fn(async () => undefined);

    expect(await closeStrandedYesNo(db, { now: NOW, maxAgeDays: 14, budgetMs: 0, mirror })).toEqual(
      {
        unplayable: 0,
        stale: 0,
        failed: 0,
      }
    );
    expect((await item(ids.a)).status).toBe('Open');

    expect(await closeStrandedYesNo(db, { now: NOW, maxAgeDays: 14, mirror })).toEqual({
      unplayable: 2,
      stale: 0,
      failed: 0,
    });
    // A close with no outcome pays no bulk XP; the vote XP was mirrored when each answer was given.
    expect(mirror).not.toHaveBeenCalled();
  });
});

describe('closing without settling (the moderator app path)', () => {
  const snapshot = async (itemId: number) => ({
    item: await item(itemId).then((i) => ({ status: i.status, reason: i.reason })),
    votes: (
      await pg.query<{
        playerId: number;
        verdict: string;
        gold: number;
        xp: number;
        settled: boolean;
      }>(
        `SELECT "playerId", verdict, gold, xp, "settledAt" IS NOT NULL AS settled FROM "KnightsVote" WHERE "itemId"=$1 ORDER BY "playerId"`,
        [itemId]
      )
    ).rows,
    players: [await player(1), await player(2)],
  });

  async function scenario(close: (itemId: number) => Promise<unknown>) {
    await pg.exec(
      `TRUNCATE "KnightsVote","KnightsQueueItem","NewOrderPlayer","NewOrderSmite","KnightsPlayerDay","Image","Post" RESTART IDENTITY CASCADE; DELETE FROM "KnightsQuestion" WHERE key LIKE 'knights.yesno.%'`
    );
    for (const p of [1, 2]) await seedPlayer(pg, p);
    const ids = await seed([row('a', 10)]);
    await answer(1, ids.a);
    await answer(2, ids.a, 'no');
    await close(ids.a);
    return snapshot(ids.a);
  }

  it('pays the same gold, XP and verdicts as closing through closeOpenYesNoItem, once the tick has settled', async () => {
    const inline = await scenario((id) => closeOpenYesNoItem(db, id, 'retired', NOW));

    const helperOnly = await scenario(async (id) => {
      await db.transaction().execute(async (trx) => {
        await trx
          .selectFrom('KnightsQueueItem')
          .select('id')
          .where('id', '=', id)
          .forUpdate()
          .execute();
        await closeYesNoItemRow(trx, id, 'retired', NOW);
      });
      expect((await snapshot(id)).votes.every((v) => !v.settled)).toBe(true);
      expect(await settleFinalItems(db, { now: NOW })).toMatchObject({ items: 1, votes: 2 });
    });

    expect(helperOnly).toEqual(inline);
    expect(inline.votes.map((v) => v.verdict)).toEqual(['inconclusive', 'inconclusive']);
    expect(inline.votes.every((v) => v.settled)).toBe(true);
  });
});
