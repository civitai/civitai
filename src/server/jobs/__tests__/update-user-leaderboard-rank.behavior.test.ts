import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null }));
vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbReadLong: {}, pgDbWrite: {} }));
vi.mock('~/server/jobs/apply-discord-roles', () => ({ applyDiscordLeaderboardRoles: vi.fn() }));
vi.mock('~/server/jobs/job', () => ({
  createJob: (name: string, cron: string, fn: (e: unknown) => Promise<unknown>) => ({
    name,
    cron,
    // The real `run` returns { result, cancel }; keep that shape.
    run: () => ({ result: fn({ on: vi.fn() }), cancel: vi.fn() }),
  }),
  getJobDate: vi.fn(async () => [new Date(0), vi.fn()]),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { leaderboardJobs } from '../prepare-leaderboard';
import { updateLeaderboardRankForUsers } from '~/server/services/user.service';

/**
 * UserRank backs the profile rank badge and is rebuilt from the day's LeaderboardResult rows.
 * These run the real job and the real rebuild SQL.
 */
const SCHEMA = `
  CREATE TABLE "User" (id int PRIMARY KEY, "leaderboardShowcase" text);
  CREATE TABLE "Leaderboard" (id text PRIMARY KEY, title text, query text, active boolean, public boolean);
  CREATE TABLE "LeaderboardResult" (
    "leaderboardId" text, date date, "userId" int, position int, score int DEFAULT 0
  );
  CREATE TABLE "Cosmetic" (id serial PRIMARY KEY, "leaderboardId" text, "leaderboardPosition" int, data jsonb);
  CREATE TABLE "UserRank" (
    "userId" int PRIMARY KEY, "leaderboardRank" int, "leaderboardId" text,
    "leaderboardTitle" text, "leaderboardCosmetic" text
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb);
`;

const A_USER = 1; // ranks on board-a: 5 yesterday, 4 today
const B_USER = 2; // ranks on board-b: 7 yesterday, 6 today

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;
const q = (sql: string) => harness.pg.exec(sql);
const job = leaderboardJobs.find((j) => j.name === 'update-user-leaderboard-rank')!;

const rankOf = async (userId: number) => {
  const { rows } = await harness.pg.query<{ leaderboardRank: number }>(
    `SELECT "leaderboardRank" FROM "UserRank" WHERE "userId" = $1`,
    [userId]
  );
  return rows[0]?.leaderboardRank ?? null;
};

/** Board-b without today's rows or marker, as when its population failed. */
const unpopulateB = () =>
  q(`DELETE FROM "LeaderboardResult" WHERE "leaderboardId" = 'board-b' AND date = current_date;
     UPDATE "KeyValue" SET value = to_jsonb((current_date - 1)::text) WHERE key = 'leaderboard:populated:board-b';`);

beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await harness?.stop();
});

beforeEach(async () => {
  await q(`
    TRUNCATE "User", "Leaderboard", "LeaderboardResult", "Cosmetic", "UserRank", "KeyValue";
    INSERT INTO "User" (id) VALUES (${A_USER}), (${B_USER});
    INSERT INTO "Leaderboard" VALUES
      ('board-a', 'Board A', 'SELECT 1', true, true),
      ('board-b', 'Board B', 'SELECT 1', true, true);
    INSERT INTO "LeaderboardResult" ("leaderboardId", date, "userId", position) VALUES
      ('board-a', current_date - 1, ${A_USER}, 5), ('board-a', current_date, ${A_USER}, 4),
      ('board-b', current_date - 1, ${B_USER}, 7), ('board-b', current_date, ${B_USER}, 6);
    INSERT INTO "KeyValue" VALUES
      ('leaderboard:populated:board-a', to_jsonb(current_date::text)),
      ('leaderboard:populated:board-b', to_jsonb(current_date::text));
    -- Yesterday's snapshot, as left by the last successful rebuild.
    INSERT INTO "UserRank" ("userId", "leaderboardRank", "leaderboardId", "leaderboardTitle") VALUES
      (${A_USER}, 5, 'board-a', 'Board A'), (${B_USER}, 7, 'board-b', 'Board B');
  `);

  const write = dbMock.dbWrite as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const prisma = harness.prisma as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const method of ['$queryRaw', '$executeRaw', '$transaction'])
    write[method].mockImplementation((...args: unknown[]) => prisma[method](...args));
});

describe('update-user-leaderboard-rank', () => {
  it('rebuilds the other boards when one is not populated, carrying its previous day', async () => {
    await unpopulateB();

    await job.run({}).result;

    expect(await rankOf(A_USER)).toBe(4);
    expect(await rankOf(B_USER)).toBe(7);
  });

  it('carries a board from its latest day when it has missed more than one', async () => {
    await q(`DELETE FROM "LeaderboardResult" WHERE "leaderboardId" = 'board-b';
             INSERT INTO "LeaderboardResult" ("leaderboardId", date, "userId", position)
               VALUES ('board-b', current_date - 2, ${B_USER}, 8);
             UPDATE "KeyValue" SET value = to_jsonb((current_date - 2)::text)
               WHERE key = 'leaderboard:populated:board-b';`);

    await job.run({}).result;

    expect(await rankOf(A_USER)).toBe(4);
    expect(await rankOf(B_USER)).toBe(8);
  });

  it('carries a board that has rows for today but is not marked done', async () => {
    // Population commits in batches and marks the board only when finished, so rows alone can
    // be a partial board: read it as not yet populated.
    await q(`UPDATE "KeyValue" SET value = to_jsonb((current_date - 1)::text)
               WHERE key = 'leaderboard:populated:board-b';`);

    await job.run({}).result;

    expect(await rankOf(B_USER)).toBe(7);
  });

  it('reads today for a board the 23:00 run has already marked for tomorrow', async () => {
    await q(`UPDATE "KeyValue" SET value = to_jsonb((current_date + 1)::text)
               WHERE key = 'leaderboard:populated:board-b';`);

    await job.run({}).result;

    expect(await rankOf(B_USER)).toBe(6);
  });

  it('carries a board marked for tomorrow that has no rows for today', async () => {
    // Its run for today failed; tonight's 23:00 run finished it for tomorrow before this retry.
    await q(`DELETE FROM "LeaderboardResult" WHERE "leaderboardId" = 'board-b' AND date = current_date;
             UPDATE "KeyValue" SET value = to_jsonb((current_date + 1)::text)
               WHERE key = 'leaderboard:populated:board-b';`);

    await job.run({}).result;

    expect(await rankOf(B_USER)).toBe(7);
  });

  it('rebuilds as before when no board has a query', async () => {
    await q(`UPDATE "Leaderboard" SET active = false;`);

    await job.run({}).result;

    expect(await rankOf(A_USER)).toBe(4);
  });

  it('drops a board whose latest day is older than the carry window', async () => {
    await q(`DELETE FROM "LeaderboardResult" WHERE "leaderboardId" = 'board-b';
             INSERT INTO "LeaderboardResult" ("leaderboardId", date, "userId", position)
               VALUES ('board-b', current_date - 8, ${B_USER}, 8);
             UPDATE "KeyValue" SET value = to_jsonb((current_date - 8)::text)
               WHERE key = 'leaderboard:populated:board-b';`);

    await job.run({}).result;

    expect(await rankOf(A_USER)).toBe(4);
    expect(await rankOf(B_USER)).toBeNull();
  });

  it('retries a failed rebuild later the same day', async () => {
    // Hourly, not once a day: a missed run must get another chance before tomorrow.
    expect(job.cron.split(' ')[1]).toBe('*');

    const write = dbMock.dbWrite as unknown as Record<string, ReturnType<typeof vi.fn>>;
    write.$transaction.mockRejectedValueOnce(new Error('connection lost'));
    await expect(job.run({}).result).rejects.toThrow('connection lost');
    expect(await rankOf(A_USER)).toBe(5);

    await job.run({}).result;
    expect(await rankOf(A_USER)).toBe(4);
  });

  it('does not rebuild again once today is built', async () => {
    await job.run({}).result;
    expect(await rankOf(A_USER)).toBe(4);

    await q(`UPDATE "LeaderboardResult" SET position = 2
             WHERE "userId" = ${A_USER} AND date = current_date`);
    await job.run({}).result;

    expect(await rankOf(A_USER)).toBe(4);
  });

  it('leaves a partial day unmarked, so a board that lands later is picked up', async () => {
    await unpopulateB();
    await job.run({}).result;
    expect(await rankOf(B_USER)).toBe(7);

    await q(`INSERT INTO "LeaderboardResult" ("leaderboardId", date, "userId", position)
               VALUES ('board-b', current_date, ${B_USER}, 6);
             UPDATE "KeyValue" SET value = to_jsonb(current_date::text)
               WHERE key = 'leaderboard:populated:board-b';`);
    await job.run({}).result;

    expect(await rankOf(B_USER)).toBe(6);
  });

  it('keeps the table when no board is populated', async () => {
    // No board has today's rows, and neither day's are there to carry: a rebuild would TRUNCATE
    // and insert nothing, blanking every badge.
    await q(`DELETE FROM "LeaderboardResult";
             UPDATE "KeyValue" SET value = to_jsonb((current_date - 1)::text);`);

    const outcome = await job.run({}).result.catch((e: Error) => e);

    expect(await rankOf(A_USER)).toBe(5);
    expect(await rankOf(B_USER)).toBe(7);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('Leaderboard not populated');
  });
});

describe('update-user-leaderboard-rank — -red twin boards', () => {
  const TOP = 10; // tied #2 on images-new and images-new-red
  const RED_ONLY = 11; // #5 on images-new-red, absent from images-new
  const DIAMOND = 'diamond.png';
  const GOLD = 'gold.png';
  const SILVER = 'silver.png';

  const rankRow = async (userId: number) => {
    const { rows } = await harness.pg.query<{
      leaderboardId: string;
      leaderboardRank: number;
      leaderboardCosmetic: string | null;
    }>(
      `SELECT "leaderboardId", "leaderboardRank", "leaderboardCosmetic" FROM "UserRank" WHERE "userId" = $1`,
      [userId]
    );
    return rows[0] ?? null;
  };

  const addBoard = (id: string, title: string) =>
    q(`INSERT INTO "Leaderboard" VALUES ('${id}', '${title}', 'SELECT 1', true, true);
       INSERT INTO "KeyValue" VALUES ('leaderboard:populated:${id}', to_jsonb(current_date::text));`);
  const place = (board: string, userId: number, position: number) =>
    q(`INSERT INTO "User" (id) VALUES (${userId}) ON CONFLICT DO NOTHING;
       INSERT INTO "LeaderboardResult" ("leaderboardId", date, "userId", position)
         VALUES ('${board}', current_date, ${userId}, ${position});`);
  const tiers = (board: string) =>
    q(`INSERT INTO "Cosmetic" ("leaderboardId", "leaderboardPosition", data) VALUES
         ('${board}', 1, '{"url":"${DIAMOND}"}'),
         ('${board}', 3, '{"url":"${GOLD}"}'),
         ('${board}', 10, '{"url":"${SILVER}"}');`);

  beforeEach(async () => {
    await addBoard('images-new', 'New Master Generators');
    await addBoard('images-new-red', 'New Master Generators');
    await tiers('images-new');
  });

  it.each([
    ['the -red row first', ['images-new-red', 'images-new']],
    ['the twin row first', ['images-new', 'images-new-red']],
  ])(
    'stores the non-red board on a tie, with its badge, whichever is read first (%s)',
    async (_l, order) => {
      for (const board of order) await place(board, TOP, 2);

      await job.run({}).result;

      expect(await rankRow(TOP)).toEqual({
        leaderboardId: 'images-new',
        leaderboardRank: 2,
        leaderboardCosmetic: GOLD,
      });
    }
  );

  it('gives a member stored on the -red board the twin tier that covers their position', async () => {
    await place('images-new-red', RED_ONLY, 5);

    await job.run({}).result;

    expect(await rankRow(RED_ONLY)).toEqual({
      leaderboardId: 'images-new-red',
      leaderboardRank: 5,
      leaderboardCosmetic: SILVER,
    });
  });

  it('applies the same fallback on the per-user path', async () => {
    await place('images-new-red', RED_ONLY, 1);

    await updateLeaderboardRankForUsers({ userIds: RED_ONLY });

    expect((await rankRow(RED_ONLY))?.leaderboardCosmetic).toBe(DIAMOND);
  });

  it("keeps a -red board's own cosmetics when it has them", async () => {
    // The mature Master Generators board shape: a red board with its own art. Its tier is wider
    // than the twin's, so a lookup that merely ranked both boards' tiers would pick the twin's.
    await q(`INSERT INTO "Cosmetic" ("leaderboardId", "leaderboardPosition", data)
               VALUES ('images-new-red', 25, '{"url":"mature.png"}');`);
    await place('images-new-red', RED_ONLY, 5);

    await job.run({}).result;

    expect((await rankRow(RED_ONLY))?.leaderboardCosmetic).toBe('mature.png');
  });

  it('leaves the image empty for a -red board with no twin', async () => {
    await addBoard('lonely-red', 'Lonely');
    await place('lonely-red', RED_ONLY, 1);

    await job.run({}).result;

    expect(await rankRow(RED_ONLY)).toMatchObject({
      leaderboardId: 'lonely-red',
      leaderboardCosmetic: null,
    });
  });

  it('leaves the image empty for a non-red board with no cosmetics', async () => {
    await place('board-a', RED_ONLY, 1);

    await job.run({}).result;

    expect(await rankRow(RED_ONLY)).toMatchObject({
      leaderboardId: 'board-a',
      leaderboardCosmetic: null,
    });
  });

  it.each([
    ['the -red row first', ['a-red', 'board-a']],
    ['board-a first', ['board-a', 'a-red']],
  ])(
    'puts any -red board after a tied non-red one, even when its id sorts first (%s)',
    async (_l, order) => {
      await addBoard('a-red', 'Unrelated');
      for (const board of order) await place(board, RED_ONLY, 3);

      await job.run({}).result;

      expect((await rankRow(RED_ONLY))?.leaderboardId).toBe('board-a');
    }
  );

  it.each([
    ['board-b first', ['board-b', 'board-a']],
    ['board-a first', ['board-a', 'board-b']],
  ])('breaks a tie between unrelated boards by id (%s)', async (_l, order) => {
    for (const board of order) await place(board, RED_ONLY, 3);

    await job.run({}).result;

    expect((await rankRow(RED_ONLY))?.leaderboardId).toBe('board-a');
  });
});
