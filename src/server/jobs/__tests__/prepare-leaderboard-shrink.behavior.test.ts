import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {},
  pgDbReadLong: {},
  pgDbWrite: { query: (sql: string, params?: unknown[]) => holder.db.query(sql, params) },
}));

import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { warnIfLeaderboardShrank } from '../prepare-leaderboard';

const shrinkLogs = () =>
  loggingMock.logToAxiom.mock.calls.filter(([e]) => e.name === 'leaderboard-shrank');

const TODAY = '2026-11-30';
const YESTERDAY = '2026-11-29';

async function rows(board: string, date: string, count: number) {
  await holder.db.query(
    `INSERT INTO "LeaderboardResult"("leaderboardId", date, position, "userId")
     SELECT $1, $2::date, g, g FROM generate_series(1, $3::int) g`,
    [board, date, count]
  );
}

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "LeaderboardResult" (
      "leaderboardId" text NOT NULL,
      date date NOT NULL,
      position int NOT NULL,
      "userId" int NOT NULL,
      PRIMARY KEY ("leaderboardId", date, position)
    );
  `);
});

beforeEach(async () => {
  await holder.db.exec(`TRUNCATE "LeaderboardResult"`);
  loggingMock.logToAxiom.mockClear();
});

describe('warnIfLeaderboardShrank', () => {
  it('warns when a board falls below half of its previous date, counting only its own rows', async () => {
    await rows('trainers', YESTERDAY, 1000);
    await rows('trainers', TODAY, 40);
    await rows('other', TODAY, 1000);
    await warnIfLeaderboardShrank('trainers', TODAY);
    expect(shrinkLogs()).toEqual([
      [expect.objectContaining({ type: 'warning', id: 'trainers', count: 40, previous: 1000 })],
    ]);
  });

  it("compares against the board's own last earlier date when its runs were skipped", async () => {
    await rows('trainers', '2026-11-27', 1000);
    await rows('trainers', TODAY, 40);
    await rows('other', YESTERDAY, 10);
    await warnIfLeaderboardShrank('trainers', TODAY);
    expect(shrinkLogs()).toHaveLength(1);
  });

  it('stays quiet for normal movement, a small board, a first run, and other boards', async () => {
    await rows('trainers', YESTERDAY, 1000);
    await rows('trainers', TODAY, 600);
    await rows('small', YESTERDAY, 30);
    await rows('small', TODAY, 2);
    await rows('new-board', TODAY, 3);
    await rows('other', YESTERDAY, 1000);
    await warnIfLeaderboardShrank('trainers', TODAY);
    await warnIfLeaderboardShrank('small', TODAY);
    await warnIfLeaderboardShrank('new-board', TODAY);
    expect(shrinkLogs()).toEqual([]);
  });

  it('logs and swallows a failed check instead of failing the board', async () => {
    const db = holder.db;
    holder.db = { query: async () => Promise.reject(new Error('boom')) } as never;
    try {
      await expect(warnIfLeaderboardShrank('trainers', TODAY)).resolves.toBeUndefined();
    } finally {
      holder.db = db;
    }
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'leaderboard-shrink-check-failed', message: 'boom' })
    );
  });
});
