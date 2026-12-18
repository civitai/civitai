import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedImage, seedPlayer } from '../../../test/seed';
import { castVote, ensureVotePartitions, enqueueItem } from '../queue/queue.service';
import { getPlayerStatus } from '../player-status';
import { ACOLYTE_WRONG_ANSWER_SMITE, SMITES } from './config';
import {
  activeSmiteCount,
  dismissResetNotice,
  expireSmites,
  hasUnseenReset,
  issueSmite,
  playersDueForReset,
  resetPendingPlayers,
} from './smites.service';

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');
let pg: PGlite;
let db: Kysely<DB>;
const deps = { applyConsensus: async () => ({ outcome: 'applied' as const }), now: () => NOW };

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsVote","KnightsQueueItem","KnightsPlayer","NewOrderPlayer","NewOrderSmite","Image","Post" RESTART IDENTITY CASCADE`
  );
});

const smiteRows = async (id: number) =>
  (
    await pg.query<{ remaining: number; cleansedAt: Date | null; cleansedReason: string | null }>(
      `SELECT remaining, "cleansedAt", "cleansedReason" FROM "NewOrderSmite" WHERE "targetPlayerId"=$1 ORDER BY id`,
      [id]
    )
  ).rows;

async function resolveItemWith(correctVoters: number[], wrongVoters: number[], imageId = 10) {
  await seedImage(pg, imageId);
  const id = await enqueueItem(
    db,
    { questionKey: Q, imageId, source: 'test', expiresAt: null },
    NOW
  );
  for (const u of correctVoters) await castVote(db, { userId: u, itemId: id, answer: '4' }, deps);
  for (const u of wrongVoters) await castVote(db, { userId: u, itemId: id, answer: '8' }, deps);
}

describe('smites', () => {
  it('shows the hearts left in the player status', async () => {
    await seedPlayer(pg, 1);
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (1),(1)`);
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId","cleansedAt") VALUES (1, now())`);
    expect(await getPlayerStatus(db, 1)).toMatchObject({ smites: 2, maxSmites: SMITES.max });
  });

  it('shows how far the player is toward winning back the next heart', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","size","remaining") VALUES (1,25,13),(1,25,20)`
    );
    expect((await getPlayerStatus(db, 1))?.heartBack).toEqual({ done: 12, needed: 25 });
    expect((await getPlayerStatus(db, 2))?.heartBack).toBeNull();
  });

  it('works every active smite of a correct voter down by one when the item settles', async () => {
    for (const u of [1, 2, 3, 4, 5]) await seedPlayer(pg, u);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","remaining","createdAt") VALUES (1,5,$1),(1,1,$1),(5,5,$1)`,
      [new Date(NOW.getTime() - 60_000)]
    );
    await resolveItemWith([1, 2, 3, 4], [5]);
    const rows = await smiteRows(1);
    expect(rows[0]).toMatchObject({ remaining: 4, cleansedAt: null });
    expect(rows[1]).toMatchObject({ remaining: 0, cleansedReason: 'Smite expired' });
    expect(rows[1].cleansedAt).not.toBeNull();
    expect((await smiteRows(5))[0].remaining).toBe(5);
  });

  it('does not work a smite off by a correct vote cast before it', async () => {
    for (const u of [1, 2, 3, 4, 5]) await seedPlayer(pg, u);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","remaining","createdAt") VALUES (1,5,$1)`,
      [new Date(NOW.getTime() + 60_000)]
    );
    await resolveItemWith([1, 2, 3, 4], [5]);
    expect(await smiteRows(1)).toMatchObject([{ remaining: 5, cleansedAt: null }]);
  });

  it('lapses a smite after the expiry days', async () => {
    await seedPlayer(pg, 1);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","createdAt") VALUES (1,$1),(1,$2)`,
      [
        new Date(NOW.getTime() - (SMITES.expireAfterDays + 1) * 86_400_000),
        new Date(NOW.getTime() - 86_400_000),
      ]
    );
    expect(await expireSmites(db, NOW)).toBe(1);
    expect(await activeSmiteCount(db, 1)).toBe(1);
  });

  it('does not lapse the smites of a player whose reset is still due', async () => {
    await seedPlayer(pg, 1);
    await seedPlayer(pg, 2);
    const old = new Date(NOW.getTime() - (SMITES.expireAfterDays + 1) * 86_400_000);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","createdAt") VALUES (1,$1),(1,$1),(1,$1),(2,$1),(2,$1)`,
      [old]
    );
    expect(await expireSmites(db, NOW)).toBe(2);
    expect(await activeSmiteCount(db, 1)).toBe(3);
    expect(await activeSmiteCount(db, 2)).toBe(0);
  });

  it('lapses the old smites of an Acolyte whose reset is held, and only while it is held', async () => {
    await seedPlayer(pg, 1, 'Acolyte');
    await seedPlayer(pg, 2, 'Knight');
    const old = new Date(NOW.getTime() - (SMITES.expireAfterDays + 1) * 86_400_000);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","reason","createdAt") VALUES (1,$1,$2),(1,$1,$2),(1,$1,$2),(2,$1,$2),(2,$1,$2),(2,$1,$2)`,
      [ACOLYTE_WRONG_ANSWER_SMITE, old]
    );
    expect(await expireSmites(db, NOW)).toBe(0);
    expect(await expireSmites(db, NOW, { holdAcolyteWrongAnswer: true })).toBe(3);
    expect(await activeSmiteCount(db, 1)).toBe(0);
    expect(await activeSmiteCount(db, 2)).toBe(3);
  });

  it('refuses a vote while a reset is due', async () => {
    await seedPlayer(pg, 1);
    await seedImage(pg, 10);
    const id = await enqueueItem(
      db,
      { questionKey: Q, imageId: 10, source: 'test', expiresAt: null },
      NOW
    );
    await pg.query(`INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (1),(1),(1)`);
    expect(await castVote(db, { userId: 1, itemId: id, answer: '4' }, deps)).toEqual({
      status: 'rejected',
      reason: 'reset-pending',
    });
  });

  it('issues a smite as the system player and reports the active count', async () => {
    await seedPlayer(pg, 1);
    expect(await issueSmite(db, { playerId: 1, reason: 'x', now: NOW })).toBe(1);
    expect(await issueSmite(db, { playerId: 1, reason: 'x', now: NOW })).toBe(2);
    const row = (
      await pg.query<{ givenById: number; size: number }>(
        `SELECT "givenById", size FROM "NewOrderSmite" LIMIT 1`
      )
    ).rows[0];
    expect(row).toEqual({ givenById: SMITES.systemGiverId, size: SMITES.size });
  });
});

describe('career reset retry', () => {
  it('retries every player still at the limit, and not those under it', async () => {
    for (const u of [1, 2, 3]) await seedPlayer(pg, u);
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId") VALUES (1),(1),(1),(2),(2),(3),(3),(3),(3)`
    );
    await pg.query(
      `UPDATE "NewOrderSmite" SET "cleansedAt"=now() WHERE "targetPlayerId"=3 AND id > 8`
    );
    expect(await playersDueForReset(db)).toEqual([1, 3]);

    const resetPlayer = vi.fn<(id: number) => Promise<void>>(async (id) => {
      if (id === 3) throw new Error('main app down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resetPendingPlayers(db, { resetPlayer })).toEqual({ due: 2, failed: 1 });
    expect(resetPlayer.mock.calls.map((c) => c[0])).toEqual([1, 3]);
  });
});

describe('career reset hold while Acolyte smites are off', () => {
  async function seedDue() {
    // 1: Acolyte, three wrong-answer smites. 2: Acolyte, one smite for another reason. 3: Knight, three wrong-answer smites.
    // 4: Acolyte, one smite with no reason. 5: Acolyte, three wrong-answer smites and a cleansed one for another reason.
    for (const id of [1, 2, 4, 5]) await seedPlayer(pg, id, 'Acolyte');
    await seedPlayer(pg, 3, 'Knight');
    const W = ACOLYTE_WRONG_ANSWER_SMITE;
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","reason") VALUES (1,$1),(1,$1),(1,$1),(2,$1),(2,$1),(2,'Hidden check'),(3,$1),(3,$1),(3,$1),(4,$1),(4,$1),(4,NULL),(5,$1),(5,$1),(5,$1)`,
      [W]
    );
    await pg.query(
      `INSERT INTO "NewOrderSmite" ("targetPlayerId","reason","cleansedAt") VALUES (5,'Hidden check',now())`
    );
  }
  const resetsWith = async (acolyteSmites?: () => boolean) => {
    const resetPlayer = vi.fn<(id: number) => Promise<void>>(async () => undefined);
    const result = await resetPendingPlayers(db, {
      resetPlayer,
      ...(acolyteSmites ? { acolyteSmites } : {}),
    });
    return { result, reset: resetPlayer.mock.calls.map((c) => c[0]) };
  };

  it('holds the reset of an Acolyte whose active smites are all wrong-answer smites, and no one else', async () => {
    await seedDue();
    expect(await resetsWith(() => false)).toEqual({
      result: { due: 3, failed: 0 },
      reset: [2, 3, 4],
    });
  });

  it('resets everyone at the limit when Acolyte smites are on, or the switch is not wired', async () => {
    await seedDue();
    expect((await resetsWith(() => true)).reset).toEqual([1, 2, 3, 4, 5]);
    expect((await resetsWith()).reset).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('career reset notice', () => {
  const startAt = (id: number, at: Date) =>
    pg.query(`UPDATE "NewOrderPlayer" SET "startAt"=$2 WHERE "userId"=$1`, [id, at]);
  const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

  it('stays quiet about a reset from before the player first looked', async () => {
    await seedPlayer(pg, 1, 'Knight', { startAt: '2026-12-10 00:00:00' });
    expect(await hasUnseenReset(db, 1, NOW)).toBe(false);
    expect(await hasUnseenReset(db, 1, NOW)).toBe(false);
  });

  it('shows a reset that lands after the first look until dismissed, whoever or whenever did it', async () => {
    await seedPlayer(pg, 1);
    await hasUnseenReset(db, 1, NOW);
    await startAt(1, later(1));
    expect(await hasUnseenReset(db, 1, later(2))).toBe(true);
    await dismissResetNotice(db, 1, later(2));
    expect(await hasUnseenReset(db, 1, later(2))).toBe(false);
    await startAt(1, later(3));
    expect(await hasUnseenReset(db, 1, later(4))).toBe(true);
  });

  it('has nothing to show a user who has not joined', async () => {
    expect(await hasUnseenReset(db, 99, NOW)).toBe(false);
  });
});
