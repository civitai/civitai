import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as SignalClient from '~/utils/signal-client';
import { UserFlag } from '~/shared/constants/user-flags.constants';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The Postgres half of event scoring, on an in-process Postgres running the committed migrations: the
 * daily snapshot the hourly referee writes, and every standings read built from it. ClickHouse is
 * faked; the referee query itself is checked against fixtures by scripts/check-event-points-sql.mjs.
 */

const ch = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: { query: ch.query },
  clickhouseLongQueries: { query: ch.query },
}));
const signals = vi.hoisted(() => ({ topicSend: vi.fn(async (..._a: unknown[]) => undefined) }));
vi.mock('~/utils/signal-client', async (importOriginal) => ({
  ...(await importOriginal<typeof SignalClient>()),
  signalClient: signals,
}));
const failOpen = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: failOpen.log }));
const engine = vi.hoisted(() => ({ on: true }));
vi.mock('~/server/events/points/enabled', () => ({
  isEventPointsEnabled: async () => engine.on,
  isEventPointsEnabledSync: () => engine.on,
  onEventPointsSwitchOn: () => () => undefined,
}));
// The engine's self-heal runs the reconcile and settle: tested in self-heal.test.ts, not here.
vi.mock('~/server/events/points/self-heal', () => ({ healEventPoints: vi.fn() }));

const {
  getCosmeticScores,
  getEventStandings,
  getTeamScoreHistory,
  getUserCosmeticScores,
  hasStandingsSnapshot,
  refreshStandings,
  teamHourlySeries,
} = await import('~/server/events/scoring/cosmetic-placement.service');
const { refereeStageEvents, runEventPointsReferee } = await import(
  '~/server/events/points/referee'
);
const { eventPointsRefereeSql, eventPointsRefereeUsersSql } = await import(
  '~/server/events/points/referee.sql'
);
const { REFEREE_FULL_PLAN } = await import('~/server/events/points/referee-shards');
type RefereeFullPlan = typeof REFEREE_FULL_PLAN;
const { logToAxiom } = await import('~/server/logging/client');
const { isCrucibleTeamAwardRowsSql } = await import('~/server/events/scoring/crucible-team-awards');
const { eventSeasonKeys, hatTopicId, LIVE_BUCKET_MS, previewTopicId } = await import(
  '~/server/events/points/keys'
);

const MIGRATIONS = [
  '20261012130000_event_cosmetic_placement',
  '20261015120000_event_points',
  '20270103120000_event_award_result',
].map((name) =>
  path.resolve(
    __dirname,
    `../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
  )
);
const db = { pg: null as unknown as PGlite };

const BANNED = 3;
const DELETED = 4;
const EXCLUDED = 5;
// Registered first inside the new-account window, but deleted: the createdAt lookup skips it.
const DELETED_NEWBIE = 6;
const NEWBIE = 7;

const event = {
  name: 'scoretest',
  startDate: new Date('2026-11-01T00:00:00.000Z'),
  endDate: new Date('2026-12-01T00:00:00.000Z'),
  teams: ['Yellow', 'Blue', 'Pink', 'Green'] as const,
};

beforeAll(async () => {
  db.pg = new PGlite();
  await db.pg.exec(`
    CREATE TYPE "CosmeticEntity" AS ENUM ('Model', 'Image', 'Article', 'Post', 'Model3D');
    CREATE TYPE "CosmeticType" AS ENUM ('Badge', 'ContentDecoration');
    CREATE TABLE "Cosmetic" ("id" integer PRIMARY KEY, "type" "CosmeticType" NOT NULL, "data" jsonb);
    CREATE TABLE "UserCosmetic" (
      "userId" integer NOT NULL, "cosmeticId" integer NOT NULL, "claimKey" text NOT NULL,
      "equippedAt" timestamp(3), "data" jsonb, "equippedToId" integer, "equippedToType" "CosmeticEntity",
      PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
    CREATE TABLE "Image" ("id" integer PRIMARY KEY, "userId" integer NOT NULL);
    CREATE TABLE "Model" ("id" integer PRIMARY KEY, "userId" integer NOT NULL);
    CREATE TABLE "Article" ("id" integer PRIMARY KEY, "userId" integer NOT NULL);
    CREATE TABLE "User" (
      "id" integer PRIMARY KEY, "bannedAt" timestamp(3), "deletedAt" timestamp(3),
      "excludeFromLeaderboards" boolean NOT NULL DEFAULT false,
      "flags" integer NOT NULL DEFAULT 0,
      "meta" jsonb NOT NULL DEFAULT '{}',
      "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01'
    );
    -- Ids in registration order. The new-account window opens 2026-10-25 00:00: user 2 registered a
    -- second before it, DELETED_NEWBIE on it, NEWBIE a second later, user 8 after.
    INSERT INTO "User" ("id", "bannedAt", "deletedAt", "excludeFromLeaderboards", "createdAt") VALUES
      (1, NULL, NULL, false, '2020-01-01'), (2, NULL, NULL, false, '2026-10-24 23:59:59'),
      (${BANNED}, now(), NULL, false, '2026-10-24'), (${DELETED}, NULL, '2026-11-02 12:00', false, '2026-10-24'),
      (${EXCLUDED}, NULL, NULL, true, '2026-10-24'), (${DELETED_NEWBIE}, NULL, '2026-11-04 08:00', false, '2026-10-25'),
      (${NEWBIE}, NULL, NULL, false, '2026-10-25 00:00:01'), (8, NULL, NULL, false, '2026-10-30');
    UPDATE "User" SET flags = ${UserFlag.ExcludeFromEventPoints} WHERE id = ${EXCLUDED};
  `);
  // A multi-statement string runs as one implicit transaction, which CREATE INDEX CONCURRENTLY
  // refuses; it is applied on its own, as the migration says.
  for (const file of MIGRATIONS) {
    const sql = readFileSync(file, 'utf8');
    const concurrent = sql.match(/CREATE INDEX CONCURRENTLY[^;]*;/g) ?? [];
    await db.pg.exec(concurrent.reduce((rest, statement) => rest.replace(statement, ''), sql));
    for (const statement of concurrent) await db.pg.exec(statement);
  }
});

afterAll(async () => {
  await db.pg.close();
});

// sysRedis as a key-value store: the hourly job writes the snapshot here and every read serves it.
const store = {
  values: new Map<string, unknown>(),
  hashes: new Map<string, Record<string, string>>(),
};
function fakeSysRedis() {
  store.values.clear();
  store.hashes.clear();
  const sys = redisMock.sysRedis;
  sys.packed.get.mockImplementation(
    async (k: string) => structuredClone(store.values.get(k)) ?? null
  );
  sys.packed.set.mockImplementation(async (k: string, v: unknown) => {
    store.values.set(k, structuredClone(v));
    return 'OK';
  });
  sys.exists.mockImplementation(async (k: string) => Number(store.values.has(k)));
  sys.hGet.mockImplementation(async (k: string, f: string) => store.hashes.get(k)?.[f] ?? null);
  sys.hmGet.mockImplementation(async (k: string, fields: string[]) =>
    fields.map((f) => store.hashes.get(k)?.[f] ?? null)
  );
  sys.hSet.mockImplementation(async (k: string, v: Record<string, string>) => {
    store.hashes.set(k, { ...(store.hashes.get(k) ?? {}), ...v });
    return Object.keys(v).length;
  });
  sys.del.mockImplementation(
    async (keys: string[]) => keys.filter((k) => store.hashes.delete(k)).length
  );
  sys.multi.mockImplementation(() => {
    const ops: (() => void)[] = [];
    const tx = {
      rename: (a: string, b: string) => {
        ops.push(() => {
          store.hashes.set(b, store.hashes.get(a)!);
          store.hashes.delete(a);
        });
        return tx;
      },
      del: (keys: string[]) => (ops.push(() => keys.forEach((k) => store.hashes.delete(k))), tx),
      exec: async () => ops.forEach((op) => op()),
    };
    return tx;
  });
}

// Every read below runs with this on: the only proof that a read never touches Postgres. Raw, unsafe,
// transactional and the delegates a score read could plausibly reach for all throw, and since the
// reads fail soft (a thrown error can be swallowed into the same zeros), each test also ends by
// asserting none of them was called at all.
let forbidden: { mockClear: () => void; mock: { calls: unknown[] } }[] = [];
function forbidPostgres() {
  const refuse = (async () => {
    throw new Error('Postgres on the request path');
  }) as never;
  forbidden = [];
  for (const client of [dbMock.dbWrite, dbMock.dbRead]) {
    const methods = [
      ...['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe', '$transaction'].map(
        (m) => client[m]
      ),
      ...['eventCosmeticScoreDaily', 'userCosmetic', 'user', 'cosmetic'].flatMap((model) =>
        ['findMany', 'findFirst', 'findUnique', 'groupBy', 'aggregate', 'count'].map(
          (m) => client[model][m]
        )
      ),
    ];
    for (const method of methods) {
      method.mockImplementation(refuse);
      method.mockClear();
      forbidden.push(method);
    }
  }
}
// The job again, between reads.
function allowPostgres() {
  forbidden = [];
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(db.pg).queryRaw as never);
}
afterEach(() => {
  const called = forbidden.filter((method) => method.mock.calls.length).length;
  forbidden = [];
  expect(called, 'Postgres was called after forbidPostgres()').toBe(0);
});

// The hourly job's write, then Postgres goes away.
async function settle(...events: (typeof event & { scoreFrom?: Date })[]) {
  for (const e of events.length ? events : [event])
    await refreshStandings(e, dbMock.dbWrite as never);
  forbidPostgres();
}

beforeEach(async () => {
  await db.pg.exec(`TRUNCATE "EventCosmeticScoreDaily"`);
  vi.clearAllMocks();
  const raw = pgliteRaw(db.pg);
  for (const client of [dbMock.dbWrite, dbMock.dbRead]) {
    client.$executeRaw.mockImplementation(raw.executeRaw as never);
    client.$queryRaw.mockImplementation(raw.queryRaw as never);
  }
  // The array form only: the statements already ran when their promises were created, so this proves
  // ordering, not atomicity.
  dbMock.dbWrite.$transaction.mockImplementation((async (ops: Promise<unknown>[]) =>
    Promise.all(ops)) as never);
  fakeSysRedis();
});

type Day = {
  day: string;
  userId: number;
  cosmeticId: number;
  claimKey: string;
  team: string;
  points: number;
};
const day = (
  date: string,
  userId: number,
  cosmeticId: number,
  claimKey: string,
  team: string,
  points: number
): Day => ({ day: date, userId, cosmeticId, claimKey, team, points });

async function insertDays(rows: Day[]) {
  for (const r of rows)
    await db.pg.query(
      `INSERT INTO "EventCosmeticScoreDaily" (event, day, "userId", "cosmeticId", "claimKey", team, points, impressions)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7, $7)`,
      [event.name, r.day, r.userId, r.cosmeticId, r.claimKey, r.team, r.points]
    );
}

async function stored() {
  const res = await db.pg.query<Record<string, unknown>>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, "userId", "claimKey", points
     FROM "EventCosmeticScoreDaily" ORDER BY day, "userId", "claimKey"`
  );
  return res.rows.map((r) => [r.day, r.userId, r.claimKey, r.points]);
}

const zeroStandings = {
  teams: [
    { team: 'Yellow', score: 0, rank: 1 },
    { team: 'Blue', score: 0, rank: 2 },
    { team: 'Pink', score: 0, rank: 3 },
    { team: 'Green', score: 0, rank: 4 },
  ],
  history: event.teams.map((team) => ({ team, scores: [] })),
  topCosmetics: [],
  topUsers: {},
  topTurfPlayers: [],
  updatedAt: new Date(0),
};

// Where the referee's live season last settled to: team awards in the snapshot are cut there.
function settledTo(iso: string) {
  const cutKey = eventSeasonKeys(event.name, 'live').cut;
  redisMock.sysRedis.get.mockImplementation(async (k: string) =>
    k === cutKey ? String(new Date(iso).getTime() / LIVE_BUCKET_MS) : null
  );
}

describe('standings', () => {
  beforeEach(async () => {
    await insertDays([
      day('2026-11-02', 1, 21, 'claimed', 'Yellow', 20),
      day('2026-11-02', 1, 21, 'txn-1', 'Yellow', 4),
      day('2026-11-02', 2, 22, 'claimed', 'Blue', 15),
      // Hidden from every standing: banned, excluded from event points, and deleted that day.
      day('2026-11-02', BANNED, 23, 'claimed', 'Pink', 100),
      day('2026-11-02', DELETED, 24, 'claimed', 'Green', 200),
      day('2026-11-02', EXCLUDED, 24, 'claimed', 'Green', 300),
      day('2026-11-03', 2, 22, 'claimed', 'Blue', 10),
    ]);
  });

  it('totals and ranks teams, leaving banned, deleted and excluded users out', async () => {
    await settle();
    const { teams } = await getEventStandings(event);
    expect(teams).toEqual([
      { team: 'Blue', score: 25, rank: 1 },
      { team: 'Yellow', score: 24, rank: 2 },
      { team: 'Pink', score: 0, rank: 3 },
      { team: 'Green', score: 0, rank: 4 },
    ]);
  });

  // Leaderboard exclusion alone must not hide someone from event standings; see sync.behavior.test.ts.
  it('counts someone excluded from leaderboards but not from event points', async () => {
    await db.pg.exec(`UPDATE "User" SET flags = 0 WHERE id = ${EXCLUDED}`);
    try {
      await settle();
      const { teams } = await getEventStandings(event);
      expect(teams.find((t) => t.team === 'Green')?.score).toBe(300);
    } finally {
      await db.pg.exec(
        `UPDATE "User" SET flags = ${UserFlag.ExcludeFromEventPoints} WHERE id = ${EXCLUDED}`
      );
    }
  });

  describe('an exclusion start (meta.eventPointsExcludedFrom)', () => {
    const excludeFrom = (value: string | null, id = EXCLUDED) =>
      db.pg.exec(
        value === null
          ? `UPDATE "User" SET meta = '{}' WHERE id = ${id}`
          : `UPDATE "User" SET meta = jsonb_build_object('eventPointsExcludedFrom', '${value}') WHERE id = ${id}`
      );
    beforeEach(() => insertDays([day('2026-11-03', EXCLUDED, 24, 'claimed', 'Green', 50)]));
    afterEach(async () => {
      await excludeFrom(null);
      await excludeFrom(null, BANNED);
    });
    const green = async () => {
      await settle();
      const { teams, history, topUsers } = await getEventStandings(event);
      return {
        score: teams.find((t) => t.team === 'Green')?.score,
        history: history
          .find((h) => h.team === 'Green')
          ?.scores.map((s) => [s.date.toISOString().slice(0, 10), s.score]),
        topUsers: topUsers.Green ?? [],
      };
    };

    it('keeps the days before it and hides the days from it', async () => {
      await excludeFrom('2026-11-03T00:00:00.000Z');
      expect(await green()).toEqual({
        score: 300,
        history: [['2026-11-02', 300]],
        topUsers: [{ userId: EXCLUDED, points: 300 }],
      });
    });

    it('reads a plain date the same way', async () => {
      await excludeFrom('2026-11-03');
      expect((await green()).score).toBe(300);
    });

    it('without it, hides the whole season', async () => {
      expect((await green()).score).toBe(0);
    });

    it('with a value it cannot read (not UTC midnight), hides the whole season', async () => {
      await excludeFrom('2026-11-03T05:00:00.000Z');
      expect((await green()).score).toBe(0);
    });

    it('never applies to a banned user', async () => {
      await excludeFrom('2026-11-03', BANNED);
      await settle();
      const { teams } = await getEventStandings(event);
      expect(teams.find((t) => t.team === 'Pink')?.score).toBe(0);
    });
  });

  // Deleted accounts are hidden from the UTC day of their delete (2026-11-02 for DELETED), not for
  // the whole season; a ban still hides the whole season.
  describe('a deleted account', () => {
    const set = (assignments: string) =>
      db.pg.exec(`UPDATE "User" SET ${assignments} WHERE id = ${DELETED}`);
    beforeEach(() => insertDays([day('2026-11-01', DELETED, 24, 'claimed', 'Green', 40)]));
    afterEach(() => set(`"bannedAt" = NULL, flags = 0, meta = '{}'`));
    const green = async () => {
      await settle();
      const { teams, history } = await getEventStandings(event);
      return {
        score: teams.find((t) => t.team === 'Green')?.score,
        history: history
          .find((h) => h.team === 'Green')
          ?.scores.map((s) => [s.date.toISOString().slice(0, 10), s.score]),
      };
    };

    it('keeps the days before its delete and hides its delete day on', async () => {
      expect(await green()).toEqual({ score: 40, history: [['2026-11-01', 40]] });
    });

    it('stays hidden the whole season when also banned', async () => {
      await set('"bannedAt" = now()');
      expect((await green()).score).toBe(0);
    });

    it('takes the earlier day when also excluded from event points', async () => {
      const flag = `flags = ${UserFlag.ExcludeFromEventPoints}`;
      await set(`${flag}, meta = '{"eventPointsExcludedFrom": "2026-11-01"}'`);
      expect((await green()).score).toBe(0);
      allowPostgres();
      await set(`${flag}, meta = '{"eventPointsExcludedFrom": "2026-11-05"}'`);
      expect((await green()).score).toBe(40);
    });
  });

  it('ranks cosmetic instances, so two copies of one design score separately', async () => {
    await settle();
    const { topCosmetics, topUsers } = await getEventStandings(event);
    expect(topCosmetics.map((c) => [c.userId, c.claimKey, c.points])).toEqual([
      [2, 'claimed', 25],
      [1, 'claimed', 20],
      [1, 'txn-1', 4],
    ]);
    expect(topUsers).toEqual({
      Blue: [{ userId: 2, points: 25 }],
      Yellow: [{ userId: 1, points: 24 }],
    });
  });

  it('builds cumulative history per team from the same snapshot', async () => {
    await settle();
    const history = await getTeamScoreHistory(event);
    const blue = history.find((h) => h.team === 'Blue')!;
    expect(blue.scores.map((s) => [s.date.toISOString().slice(0, 10), s.score])).toEqual([
      ['2026-11-02', 15],
      ['2026-11-03', 25],
    ]);
    expect(history.find((h) => h.team === 'Pink')!.scores).toEqual([]);
  });

  it('counts a team award toward the total, rank and history from its day, never toward a hat or person', async () => {
    const awarded = {
      ...event,
      scoring: {
        teamAwards: [
          { team: 'Pink', points: 40, at: new Date('2026-11-02T12:00:00.000Z'), reason: 'seed' },
          // Lands on a day Blue already scored: one point in its history, not two.
          { team: 'Blue', points: 5, at: new Date('2026-11-03T01:00:00.000Z'), reason: 'seed' },
          // Inside the event, but after the referee's cut: not settled yet.
          {
            team: 'Green',
            points: 1000,
            at: new Date('2026-11-04T06:00:00.000Z'),
            reason: 'later',
          },
        ],
      },
    };
    settledTo('2026-11-04T00:00:00.000Z');
    // The clock is past Green's award; only the referee's cut keeps it out.
    vi.useFakeTimers({ now: new Date('2026-11-05T00:00:00.000Z'), toFake: ['Date'] });
    try {
      await settle(awarded);
    } finally {
      vi.useRealTimers();
    }
    const standings = await getEventStandings(awarded);
    expect(standings.teams).toEqual([
      { team: 'Pink', score: 40, rank: 1 },
      { team: 'Blue', score: 30, rank: 2 },
      { team: 'Yellow', score: 24, rank: 3 },
      { team: 'Green', score: 0, rank: 4 },
    ]);
    const days = (team: string) =>
      standings.history
        .find((h) => h.team === team)!
        .scores.map((s) => [s.date.toISOString().slice(0, 10), s.score]);
    expect(days('Pink')).toEqual([['2026-11-02', 40]]);
    expect(days('Blue')).toEqual([
      ['2026-11-02', 15],
      ['2026-11-03', 30],
    ]);
    expect(standings.topCosmetics.map((c) => [c.userId, c.points])).toEqual([
      [2, 25],
      [1, 20],
      [1, 4],
    ]);
    expect(standings.topUsers).toEqual({
      Blue: [{ userId: 2, points: 25 }],
      Yellow: [{ userId: 1, points: 24 }],
    });
  });

  // The live base, the standings, the winner and the payout must agree on which awards count, or
  // the team shown leading all event can lose the final standings.
  it('counts no award dated before the start or at or after the end', async () => {
    const ended = {
      ...event,
      endDate: new Date('2026-11-03T00:00:00.000Z'),
      scoring: {
        teamAwards: [
          { team: 'Pink', points: 40, at: new Date('2026-10-31T23:00:00.000Z'), reason: 'early' },
          { team: 'Green', points: 50, at: new Date('2026-11-03T00:00:00.000Z'), reason: 'late' },
        ],
      },
    };
    settledTo('2026-11-10T00:00:00.000Z');
    await settle(ended);
    const { teams } = await getEventStandings(ended);
    expect(teams.map((t) => [t.team, t.score])).toEqual([
      ['Blue', 25],
      ['Yellow', 24],
      ['Pink', 0],
      ['Green', 0],
    ]);
  });

  it('reads per-cosmetic and per-user scores across days', async () => {
    await settle();
    const scores = await getCosmeticScores(event, [
      { userId: 2, cosmeticId: 22, claimKey: 'claimed' },
      { userId: 1, cosmeticId: 21, claimKey: 'txn-1' },
      { userId: 9, cosmeticId: 99, claimKey: 'nope' },
    ]);
    expect(Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, v.points]))).toEqual({
      '2:22:claimed': 25,
      '1:21:txn-1': 4,
    });
    expect(scores['2:22:claimed']).toEqual({
      userId: 2,
      cosmeticId: 22,
      claimKey: 'claimed',
      team: 'Blue',
      points: 25,
      impressions: 25,
      anonImpressions: 0,
      reactions: 0,
      comments: 0,
      stickers: 0,
      remixes: 0,
      modelLikes: 0,
    });
    expect((await getUserCosmeticScores(event, 1)).map((c) => [c.claimKey, c.points])).toEqual([
      ['claimed', 20],
      ['txn-1', 4],
    ]);
    expect(await getUserCosmeticScores(event, 9)).toEqual([]);
  });

  it('keeps a hidden owner per-cosmetic score readable (standings hide it, cosmetic reads do not)', async () => {
    await settle();
    const scores = await getCosmeticScores(event, [
      { userId: BANNED, cosmeticId: 23, claimKey: 'claimed' },
    ]);
    expect(scores[`${BANNED}:23:claimed`]?.points).toBe(100);
  });

  it('builds the hourly snapshot from the client it is given, not a replica that has not caught up', async () => {
    // A lagging replica: it has none of the rows.
    dbMock.dbRead.$queryRaw.mockImplementation((async () => []) as never);
    await settle();
    expect((await getEventStandings(event)).teams.find((t) => t.team === 'Yellow')?.score).toBe(24);
    expect((await getUserCosmeticScores(event, 1)).map((c) => c.points)).toEqual([20, 4]);
  });

  it('writes the standings with no expiry, so the final numbers outlive the event', async () => {
    await settle();
    const writes = redisMock.sysRedis.packed.set.mock.calls;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveLength(2);
    expect(redisMock.redis.packed.set).not.toHaveBeenCalled();
  });

  it('replaces the hat totals on each run: a hat whose days were removed reads as unsettled', async () => {
    await settle();
    await db.pg.exec(`DELETE FROM "EventCosmeticScoreDaily" WHERE "claimKey" = 'txn-1'`);
    allowPostgres();
    await settle();
    expect(
      await getCosmeticScores(event, [{ userId: 1, cosmeticId: 21, claimKey: 'txn-1' }])
    ).toEqual({});
    expect((await getUserCosmeticScores(event, 1)).map((c) => c.claimKey)).toEqual(['claimed']);
  });

  it('clears the hat totals when a run finds no rows at all', async () => {
    await settle();
    await db.pg.exec(`TRUNCATE "EventCosmeticScoreDaily"`);
    allowPostgres();
    await settle();
    expect(
      await getCosmeticScores(event, [{ userId: 2, cosmeticId: 22, claimKey: 'claimed' }])
    ).toEqual({});
    expect(await getUserCosmeticScores(event, 2)).toEqual([]);
  });

  it('serves an event the job has not settled yet as every team at zero, never reading Postgres', async () => {
    forbidPostgres();
    const onDegraded = vi.fn();
    expect(await getEventStandings(event, { onDegraded })).toEqual(zeroStandings);
    // Not the real standings: an edge-cached route must not keep it.
    expect(onDegraded).toHaveBeenCalledTimes(1);
    expect(await getTeamScoreHistory(event)).toEqual(zeroStandings.history);
    expect(
      await getCosmeticScores(event, [{ userId: 2, cosmeticId: 22, claimKey: 'claimed' }])
    ).toEqual({});
    expect(await getUserCosmeticScores(event, 2)).toEqual([]);
    // A miss, not a failure.
    expect(failOpen.log).not.toHaveBeenCalled();
  });

  it('knows whether a snapshot is stored, for this window only', async () => {
    expect(await hasStandingsSnapshot(event)).toBe(false);
    await settle();
    expect(await hasStandingsSnapshot(event)).toBe(true);
    expect(await hasStandingsSnapshot({ ...event, scoreFrom: new Date('2026-10-09') })).toBe(false);
  });

  it('does not call a settled read degraded', async () => {
    await settle();
    const onDegraded = vi.fn();
    expect((await getEventStandings(event, { onDegraded })).teams[0].team).toBe('Blue');
    expect(onDegraded).not.toHaveBeenCalled();
    expect(failOpen.log).not.toHaveBeenCalled();
  });

  it('never folds hats a crashed earlier run left half-written into the new totals', async () => {
    await settle();
    const hatsKey = [...store.hashes.keys()].find((k) => k.endsWith(':hats'))!;
    store.hashes.set(`${hatsKey}:next`, {
      '9:99:stale': JSON.stringify({ userId: 9, cosmeticId: 99, claimKey: 'stale', points: 5 }),
    });
    const ownersKey = hatsKey.replace(/:hats$/, ':owners');
    // An owner the new run does not have, pointing at a hat it does.
    store.hashes.set(`${ownersKey}:next`, { '9': JSON.stringify(['2:22:claimed']) });
    allowPostgres();
    await settle();
    expect(
      await getCosmeticScores(event, [{ userId: 9, cosmeticId: 99, claimKey: 'stale' }])
    ).toEqual({});
    expect(await getUserCosmeticScores(event, 9)).toEqual([]);
    // Positive control: the run itself landed.
    expect(Object.keys(store.hashes.get(hatsKey)!)).toContain('2:22:claimed');
  });

  it('keeps serving the previous totals whole when a run fails partway through writing', async () => {
    await settle();
    await insertDays([day('2026-11-04', 2, 22, 'claimed', 'Blue', 100)]);
    allowPostgres();
    // The hat totals write, then the owner index fails: the new totals are written but must not be
    // what a reader sees.
    const sys = redisMock.sysRedis;
    sys.hSet.mockClear();
    sys.hSet
      .mockImplementationOnce(sys.hSet.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('sysRedis down'));
    await expect(refreshStandings(event, dbMock.dbWrite as never)).rejects.toThrow('sysRedis down');
    expect(sys.hSet).toHaveBeenCalledTimes(2);
    forbidPostgres();
    const key = { userId: 2, cosmeticId: 22, claimKey: 'claimed' };
    expect((await getCosmeticScores(event, [key]))['2:22:claimed']?.points).toBe(25);
    expect((await getUserCosmeticScores(event, 1)).map((c) => c.points)).toEqual([20, 4]);
  });

  it('serves zeros when sysRedis is unreachable on a request, and says it degraded', async () => {
    await settle();
    redisMock.sysRedis.packed.get.mockRejectedValue(new Error('sysRedis down'));
    redisMock.sysRedis.hGet.mockRejectedValue(new Error('sysRedis down'));
    redisMock.sysRedis.hmGet.mockRejectedValue(new Error('sysRedis down'));
    const onDegraded = vi.fn();
    expect(await getEventStandings(event, { onDegraded })).toEqual(zeroStandings);
    expect(
      await getCosmeticScores(
        event,
        [{ userId: 2, cosmeticId: 22, claimKey: 'claimed' }],
        onDegraded
      )
    ).toEqual({});
    expect(await getUserCosmeticScores(event, 2, onDegraded)).toEqual([]);
    expect(onDegraded).toHaveBeenCalledTimes(3);
    expect(failOpen.log.mock.calls.map(([kind, where]) => [kind, where])).toEqual([
      ['read-degraded', 'getEventStandings'],
      ['read-degraded', 'getCosmeticScores'],
      ['read-degraded', 'getUserCosmeticScores'],
    ]);
  });

  it('serves standings and history from the stored snapshot without querying', async () => {
    const cached = {
      teams: [{ team: 'Green', score: 7, rank: 1 }],
      history: [{ team: 'Green', scores: [{ date: new Date('2026-11-02T00:00:00Z'), score: 7 }] }],
      topCosmetics: [],
      topUsers: {},
      updatedAt: new Date(),
    };
    redisMock.sysRedis.packed.get.mockResolvedValue(cached);
    forbidPostgres();

    expect(await getEventStandings(event)).toBe(cached);
    expect(await getTeamScoreHistory(event)).toBe(cached.history);
  });
});

// The preview's days stay in the table after launch. Every read counts only days from scoreFrom
// (the start by default), so they never reach the public standings or anyone's score.
// Hat Turf credits each player its own row (claimKey 'turf', the team hat's cosmeticId), so the turf
// board ranks people and the hat board ranks hats; neither shows the other's rows.
describe('top turf players', () => {
  const TEAM_HAT = 90;
  beforeEach(async () => {
    await insertDays([
      // A hat outscoring every turf player: never on the turf board.
      day('2026-11-02', 1, 21, 'claimed', 'Yellow', 500),
      day('2026-11-02', 1, TEAM_HAT, 'turf', 'Yellow', 30),
      day('2026-11-03', 1, TEAM_HAT, 'turf', 'Yellow', 12),
      day('2026-11-02', 2, TEAM_HAT + 1, 'turf', 'Blue', 50),
      day('2026-11-02', 8, TEAM_HAT + 1, 'turf', 'Blue', 0),
      day('2026-11-02', BANNED, TEAM_HAT + 2, 'turf', 'Pink', 900),
    ]);
  });

  it('ranks people by their turf points summed over days, leaving hats and hidden users out', async () => {
    await settle();
    const { topTurfPlayers } = await getEventStandings(event);
    expect(topTurfPlayers).toEqual([
      { userId: 2, team: 'Blue', points: 50 },
      { userId: 1, team: 'Yellow', points: 42 },
    ]);
  });

  it('keeps turf rows out of the top hats', async () => {
    await settle();
    const { topCosmetics } = await getEventStandings(event);
    expect(topCosmetics.map((c) => [c.userId, c.claimKey, c.points])).toEqual([
      [1, 'claimed', 500],
    ]);
  });

  it('stops at ten people', async () => {
    await insertDays(
      Array.from({ length: 12 }, (_, i) =>
        day('2026-11-04', 100 + i, TEAM_HAT, 'turf', 'Yellow', 1)
      )
    );
    await settle();
    const { topTurfPlayers } = await getEventStandings(event);
    expect(topTurfPlayers).toHaveLength(10);
  });
});

describe('scoreFrom', () => {
  const PREVIEW_FROM = new Date('2026-10-09T00:00:00.000Z');
  const preview = { ...event, scoreFrom: PREVIEW_FROM };

  beforeEach(async () => {
    await insertDays([
      day('2026-10-20', 1, 21, 'claimed', 'Yellow', 7),
      day('2026-11-02', 1, 21, 'claimed', 'Yellow', 3),
    ]);
  });

  it('keeps preview days out of every read once the event has started', async () => {
    await settle(event, preview);
    const { teams, history } = await getEventStandings(event);
    expect(teams.find((t) => t.team === 'Yellow')?.score).toBe(3);
    expect(history.find((h) => h.team === 'Yellow')!.scores.map((x) => x.score)).toEqual([3]);
    const key = { userId: 1, cosmeticId: 21, claimKey: 'claimed' };
    expect((await getCosmeticScores(event, [key]))['1:21:claimed']?.points).toBe(3);
    expect((await getUserCosmeticScores(event, 1))[0]?.points).toBe(3);
  });

  it('positive control: read from the preview start, the same rows include the preview day', async () => {
    await settle(preview, event);
    expect((await getUserCosmeticScores(preview, 1))[0]?.points).toBe(10);
    const key = { userId: 1, cosmeticId: 21, claimKey: 'claimed' };
    expect((await getCosmeticScores(preview, [key]))['1:21:claimed']?.points).toBe(10);
    expect((await getEventStandings(preview)).teams[0]).toEqual({
      team: 'Yellow',
      score: 10,
      rank: 1,
    });
  });
});

// The referee's Postgres writes: which days it replaces, which it keeps, and the restriction lists it
// reads from "User".
describe('referee snapshot', () => {
  const scored = {
    ...event,
    scoring: {
      capPerActorPerOwnerPerDay: 50,
      types: { view: { weight: 1, once: 'day' as const, entities: ['Image' as const] } },
      newAccountDays: 7,
      finalizeAfterMs: 0,
    },
  };
  // An hourly run: recomputes from 2026-11-04.
  const HOURLY = new Date('2026-11-05T12:07:00.000Z');
  const keys = eventSeasonKeys(event.name, 'live');
  const strings = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  let involved: { actors: number[]; owners: number[] };
  type QueryArg = { query: string; query_params?: { actorShard?: number } };
  // The settle query runs once per actor shard; the fixture rows are all the first shard's.
  const firstShard = <T>(params: QueryArg['query_params'], rows: T[]) =>
    params?.actorShard ? [] : rows;
  const refereeRow = (date: string, points: number) => ({
    ...day(date, 1, 21, 'claimed', 'Yellow', points),
    views: points,
    reactions: 0,
    comments: 0,
    stickers: 0,
    remixes: 0,
    modelLikes: 0,
  });

  beforeEach(() => {
    strings.clear();
    hashes.clear();
    involved = { actors: [1, 2, BANNED, DELETED, EXCLUDED, NEWBIE, 8], owners: [1, BANNED] };
    const sys = redisMock.sysRedis;
    sys.get.mockImplementation(async (k: string) => strings.get(k) ?? null);
    sys.hGetAll.mockImplementation(async (k: string) => ({ ...(hashes.get(k) ?? {}) }));
    sys.del.mockImplementation(async (k: string) => Number(hashes.delete(k)));
    sys.hSet.mockImplementation(async (k: string, v: Record<string, string>) => {
      hashes.set(k, { ...(hashes.get(k) ?? {}), ...v });
      return 1;
    });
    sys.sAdd.mockResolvedValue(1);
    sys.multi.mockImplementation(() => {
      const ops: (() => void)[] = [];
      const tx = {
        rename: (a: string, b: string) => (ops.push(() => hashes.set(b, hashes.get(a)!)), tx),
        del: (k: string) => (ops.push(() => hashes.delete(k)), tx),
        set: (k: string, v: string) => (ops.push(() => strings.set(k, v)), tx),
        exec: async () => ops.forEach((op) => op()),
      };
      return tx;
    });
    ch.query.mockImplementation(async ({ query, query_params }: QueryArg) => ({
      json: async () =>
        query === eventPointsRefereeUsersSql
          ? [involved]
          : firstShard(query_params, [refereeRow('2026-11-04', 5), refereeRow('2026-11-05', 3)]),
    }));
  });

  it('replaces only the recomputed days, keeps the final ones, and bases the live total on both', async () => {
    await insertDays([
      day('2026-11-02', 1, 21, 'claimed', 'Yellow', 10),
      day('2026-11-04', 1, 21, 'claimed', 'Yellow', 99),
    ]);
    const result = await runEventPointsReferee(scored, 'live', HOURLY);

    expect(result).toMatchObject({ recomputeFrom: '2026-11-04T00:00:00.000Z' });
    expect(await stored()).toEqual([
      ['2026-11-02', 1, 'claimed', 10],
      ['2026-11-04', 1, 'claimed', 5],
      ['2026-11-05', 1, 'claimed', 3],
    ]);
    expect(hashes.get(keys.base('hat'))).toEqual({ '1:21:claimed': '18' });
    expect(hashes.get(keys.base('team'))).toEqual({ Yellow: '18' });
  });

  // The whole season in one run: the path a plan with perRun >= shards takes.
  const ONE_RUN = { shards: 4, perRun: 4 };

  // One failed night must not leave late removals and deletes unsettled for a day.
  it('runs whole-season the hour after a nightly that did not land, and only until one lands', async () => {
    redisMock.sysRedis.set.mockImplementation(async (k: string, v: string) => {
      strings.set(k, v);
      return 'OK';
    });
    const seasonStart = scored.startDate.toISOString();
    const settle = ch.query.getMockImplementation()!;
    ch.query.mockImplementation(async (arg: QueryArg) =>
      arg.query === eventPointsRefereeUsersSql ? settle(arg) : Promise.reject(new Error('boom'))
    );
    await expect(
      runEventPointsReferee(
        scored,
        'live',
        new Date('2026-11-05T03:07:00.000Z'),
        undefined,
        ONE_RUN
      )
    ).rejects.toThrow('boom');
    ch.query.mockImplementation(settle);
    const retried = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-11-05T04:07:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(retried).toMatchObject({ recomputeFrom: seasonStart });

    // Landed now: a second run that hour is an hourly one.
    const again = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-11-05T04:37:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(again).toMatchObject({ recomputeFrom: '2026-11-04T00:00:00.000Z' });
  });

  // After the end every run is whole-season; one that cannot fit must not stop the season settling.
  it('falls back to the hourly window after the end once a whole-season settle fails', async () => {
    redisMock.sysRedis.set.mockImplementation(async (k: string, v: string) => {
      strings.set(k, v);
      return 'OK';
    });
    const seasonStart = scored.startDate.toISOString();
    const settle = ch.query.getMockImplementation()!;
    ch.query.mockImplementation(async (arg: QueryArg) =>
      arg.query === eventPointsRefereeUsersSql ? settle(arg) : Promise.reject(new Error('boom'))
    );
    await expect(
      runEventPointsReferee(
        scored,
        'live',
        new Date('2026-12-01T00:10:00.000Z'),
        undefined,
        ONE_RUN
      )
    ).rejects.toThrow('boom');
    ch.query.mockImplementation(settle);
    const fallback = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-12-01T01:10:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(fallback).toMatchObject({ recomputeFrom: '2026-11-30T00:00:00.000Z' });

    // The nightly hour still tries the whole season; once one lands, every run is whole-season again.
    const nightly = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-12-01T03:10:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(nightly).toMatchObject({ recomputeFrom: seasonStart });
    const after = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-12-01T06:10:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(after).toMatchObject({ recomputeFrom: seasonStart });
  });

  // The winner is named on the first final run: not on totals with removals left un-netted.
  it('holds final while falling back, then gives it with an alert four hours past the close', async () => {
    redisMock.sysRedis.set.mockImplementation(async (k: string, v: string) => {
      strings.set(k, v);
      return 'OK';
    });
    const settle = ch.query.getMockImplementation()!;
    ch.query.mockImplementation(async (arg: QueryArg) =>
      arg.query === eventPointsRefereeUsersSql ? settle(arg) : Promise.reject(new Error('boom'))
    );
    await expect(
      runEventPointsReferee(
        scored,
        'live',
        new Date('2026-12-01T00:10:00.000Z'),
        undefined,
        ONE_RUN
      )
    ).rejects.toThrow('boom');
    // The hourly window after the end recomputes from 2026-11-30, so the rows are on it.
    ch.query.mockImplementation(async (arg: QueryArg) => ({
      json: async () =>
        arg.query === eventPointsRefereeUsersSql
          ? [involved]
          : firstShard(arg.query_params, [refereeRow('2026-11-30', 4)]),
    }));
    const alerts = () =>
      vi
        .mocked(logToAxiom)
        .mock.calls.filter(([entry]) => entry.name === 'event-points-referee-final-on-fallback');
    vi.mocked(logToAxiom).mockClear();

    const held = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-12-01T01:10:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(held).toMatchObject({ recomputeFrom: '2026-11-30T00:00:00.000Z', final: false });
    expect(alerts()).toHaveLength(0);

    const given = await runEventPointsReferee(
      scored,
      'live',
      new Date('2026-12-01T05:10:00.000Z'),
      undefined,
      ONE_RUN
    );
    expect(given).toMatchObject({ recomputeFrom: '2026-11-30T00:00:00.000Z', final: true });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0][0]).toMatchObject({ type: 'error', event: scored.name });
  });

  // A whole-season settle spread over runs must leave the snapshot exactly as one run would, and
  // touch nothing of the event's until its last shard has landed.
  describe('whole-season queue', () => {
    const QUEUED = { shards: 4, perRun: 2 };
    const NIGHTLY = new Date('2026-11-05T03:07:00.000Z');
    const NEXT_HOUR = new Date('2026-11-05T04:07:00.000Z');
    const OLD = day('2026-11-02', 1, 21, 'claimed', 'Yellow', 999);
    const { stageEvent, landedEvent } = refereeStageEvents(scored, 'live');
    type ShardArg = {
      query: string;
      query_params?: { actorShard?: number; recomputeFrom?: string };
    };
    // Every shard gives the shared hat a share, and a hat of its own on an older and a recent day;
    // only the days the query recomputes, as ClickHouse would.
    const shardRows = ({ query_params }: ShardArg) => {
      const s = query_params?.actorShard ?? 0;
      const from = String(query_params?.recomputeFrom ?? '').slice(0, 10);
      return [
        refereeRow('2026-11-02', 1 + s),
        { ...refereeRow('2026-11-03', 2 + s), userId: 10 + s, cosmeticId: 30 + s },
        { ...refereeRow('2026-11-04', 3), userId: 20 + s, cosmeticId: 40 + s },
      ].filter((r) => r.day >= from);
    };
    const snapshot = async () =>
      (
        await db.pg.query<Record<string, unknown>>(
          `SELECT event, to_char(day, 'YYYY-MM-DD') AS day, "userId", "cosmeticId", "claimKey", team,
             impressions, "anonImpressions", reactions, comments, stickers, remixes, "modelLikes",
             points
           FROM "EventCosmeticScoreDaily"
           ORDER BY event, day, "userId", "cosmeticId", "claimKey"`
        )
      ).rows;

    beforeEach(() => {
      redisMock.sysRedis.set.mockImplementation(async (k: string, v: string) => {
        strings.set(k, v);
        return 'OK';
      });
      redisMock.sysRedis.del.mockImplementation(async (k: string) =>
        Number(strings.delete(k) || hashes.delete(k))
      );
      ch.query.mockImplementation(async (arg: ShardArg) => ({
        json: async () => (arg.query === eventPointsRefereeUsersSql ? [involved] : shardRows(arg)),
      }));
    });

    // The snapshot one whole-season run leaves, from the same start.
    const whole = async () => {
      await insertDays([OLD]);
      await runEventPointsReferee(scored, 'live', NIGHTLY, undefined, ONE_RUN);
      await runEventPointsReferee(scored, 'live', NEXT_HOUR, undefined, ONE_RUN);
      const rows = await snapshot();
      await db.pg.exec(`TRUNCATE "EventCosmeticScoreDaily"`);
      strings.clear();
      hashes.clear();
      return rows;
    };

    it('promotes, once its last shard lands, exactly the snapshot one run leaves', async () => {
      const expected = await whole();
      expect(expected.filter((r) => r.day === '2026-11-02' && r.userId === 1)).toMatchObject([
        { points: 1 + 2 + 3 + 4 },
      ]);

      await insertDays([OLD]);
      const first = await runEventPointsReferee(scored, 'live', NIGHTLY, undefined, QUEUED);
      expect(first).not.toHaveProperty('queueLanded');
      // Half the shards staged: the event's own days before the hourly window are untouched.
      const event1 = (await snapshot()).filter((r) => r.event === scored.name);
      expect(event1.filter((r) => String(r.day) < '2026-11-04')).toMatchObject([{ points: 999 }]);
      expect((await snapshot()).filter((r) => r.event === landedEvent)).toHaveLength(2);

      const second = await runEventPointsReferee(scored, 'live', NEXT_HOUR, undefined, QUEUED);
      expect(second).toMatchObject({ queueLanded: true });
      expect(await snapshot()).toEqual(expected);
      expect(strings.get(keys.fullAt)).toBe(String(NIGHTLY.getTime()));
      expect(strings.has(keys.fullQueue)).toBe(false);
    });

    // The winner must be named on the queue's numbers, not on the fallback's at the hold's bound.
    it('gives final on the run that promotes a queue opened at the close', async () => {
      const plan = { shards: 16, perRun: 4 };
      const alerts = () =>
        vi
          .mocked(logToAxiom)
          .mock.calls.filter(([entry]) => entry.name === 'event-points-referee-final-on-fallback');
      vi.mocked(logToAxiom).mockClear();
      const run = (time: string) =>
        runEventPointsReferee(scored, 'live', new Date(time), undefined, plan);
      for (const time of [
        '2026-12-01T00:10:00.000Z',
        '2026-12-01T01:10:00.000Z',
        '2026-12-01T02:10:00.000Z',
      ])
        expect(await run(time), time).toMatchObject({ final: false });
      expect(await run('2026-12-01T03:10:00.000Z')).toMatchObject({
        final: true,
        queueLanded: true,
      });
      expect(alerts()).toHaveLength(0);
    });

    // The plan's quiet window, without the pause between shards a unit test cannot wait out.
    const NIGHT = { ...REFEREE_FULL_PLAN, gapMs: undefined };
    type SettleArg = ShardArg & { query_params?: { actorShards?: number } };
    // Each settle query a run sent, as shards:shard:recomputeFrom day.
    const settles = async (time: string, plan: RefereeFullPlan) => {
      ch.query.mockClear();
      const result = await runEventPointsReferee(scored, 'live', new Date(time), undefined, plan);
      const sent = (ch.query.mock.calls as [SettleArg][])
        .map(([arg]) => arg)
        .filter((arg) => arg.query === eventPointsRefereeSql)
        .map(
          ({ query_params: p }) =>
            `${p?.actorShards}:${p?.actorShard}:${String(p?.recomputeFrom).slice(0, 10)}`
        );
      return { result, sent };
    };
    const shardsOf = (shards: number, from: number, count: number, day: string) =>
      Array.from({ length: count }, (_, i) => `${shards}:${from + i}:${day}`);

    // A queue step outside the window, or the one-run season beside a step, would put a whole
    // season's query on the servers at the hours they are busiest, or two at once.
    it('steps a queue only in quiet hours, each beside the hourly settle and nothing else', async () => {
      const hourly = (day: string) => shardsOf(4, 0, 4, day);
      const night1 = await settles('2026-11-05T03:07:00.000Z', NIGHT);
      expect(night1.sent).toEqual([...shardsOf(16, 0, 4, '2026-11-01'), ...hourly('2026-11-04')]);
      const step2 = await settles('2026-11-05T04:07:00.000Z', NIGHT);
      expect(step2.sent).toEqual([...shardsOf(16, 4, 4, '2026-11-01'), ...hourly('2026-11-04')]);

      for (const time of ['2026-11-05T07:07:00.000Z', '2026-11-06T02:07:00.000Z']) {
        const { sent } = await settles(time, NIGHT);
        expect(sent, time).toEqual(
          hourly(time.startsWith('2026-11-05') ? '2026-11-04' : '2026-11-05')
        );
      }
      expect(strings.has(keys.fullQueue)).toBe(true);

      // The next window carries the same queue on, where it left off.
      const night2 = await settles('2026-11-06T03:07:00.000Z', NIGHT);
      expect(night2.sent).toEqual([...shardsOf(16, 8, 4, '2026-11-01'), ...hourly('2026-11-05')]);
    });

    // A queue cut before the finalize window closed misses the window's last removals: the winner
    // must wait for one opened after the close, not be named on the old one's numbers.
    it('replaces a queue cut before the close with one that nets the whole window', async () => {
      const plan = { shards: 8, perRun: 2, quietHours: { from: 3, to: 6 } };
      const alerts = () =>
        vi
          .mocked(logToAxiom)
          .mock.calls.filter(([entry]) => entry.name === 'event-points-referee-final-on-fallback');
      vi.mocked(logToAxiom).mockClear();
      // Six of the eight shards before the close.
      for (const time of [
        '2026-11-30T03:07:00.000Z',
        '2026-11-30T04:07:00.000Z',
        '2026-11-30T05:07:00.000Z',
      ])
        await settles(time, plan);
      const reopened = await settles('2026-12-01T03:10:00.000Z', plan);
      expect(reopened.sent.slice(0, 2)).toEqual(shardsOf(8, 0, 2, '2026-11-01'));
      for (const time of ['2026-12-01T04:10:00.000Z', '2026-12-01T05:10:00.000Z'])
        expect((await settles(time, plan)).result, time).toMatchObject({ final: false });
      const landed = await settles('2026-12-02T03:10:00.000Z', plan);
      expect(landed.result).toMatchObject({ final: true, queueLanded: true });
      expect(strings.get(keys.fullAt)).toBe(String(Date.parse('2026-12-01T03:10:00.000Z')));
      expect(alerts()).toHaveLength(0);
    });

    // A queue that cannot finish must leave players on the last good snapshot, run after run, and
    // say so; only the hourly window moves.
    it('keeps the last good snapshot while a queue step fails run after run, and alerts each time', async () => {
      await insertDays([OLD]);
      const steps = () =>
        vi
          .mocked(logToAxiom)
          .mock.calls.filter(([entry]) => entry.name === 'event-points-referee-queue');
      vi.mocked(logToAxiom).mockClear();
      await runEventPointsReferee(scored, 'live', NIGHTLY, undefined, QUEUED);
      ch.query.mockImplementation(async (arg: ShardArg) => {
        if (arg.query === eventPointsRefereeUsersSql) return { json: async () => [involved] };
        const season = String(arg.query_params?.recomputeFrom ?? '').startsWith('2026-11-01');
        if (season) throw new Error('boom');
        return { json: async () => shardRows(arg) };
      });
      for (const time of ['2026-11-05T04:07:00.000Z', '2026-11-05T05:07:00.000Z']) {
        const result = await runEventPointsReferee(
          scored,
          'live',
          new Date(time),
          undefined,
          QUEUED
        );
        expect(result, time).not.toHaveProperty('queueLanded');
        const own = (await snapshot()).filter((r) => r.event === scored.name);
        expect(
          own.filter((r) => String(r.day) < '2026-11-04'),
          time
        ).toMatchObject([{ points: 999 }]);
      }
      expect(steps()).toHaveLength(2);
      expect(strings.has(keys.fullQueue)).toBe(true);
      expect(strings.has(keys.fullAt)).toBe(false);
    });

    it('drops a dead queue’s leftovers rather than counting them into the next', async () => {
      const expected = await whole();
      await insertDays([OLD]);
      await db.pg.query(
        `INSERT INTO "EventCosmeticScoreDaily" (event, day, "userId", "cosmeticId", "claimKey", team, points)
         VALUES ($1, '2026-11-02', 1, 21, 'claimed', 'Yellow', 50),
                ($1, '2026-11-03', 99, 99, 'claimed', 'Yellow', 7),
                ($2, '2026-11-01', -4, 0, '', '', 0)`,
        [stageEvent, landedEvent]
      );
      await runEventPointsReferee(scored, 'live', NIGHTLY, undefined, QUEUED);
      await runEventPointsReferee(scored, 'live', NEXT_HOUR, undefined, QUEUED);
      expect(await snapshot()).toEqual(expected);
    });
  });

  // finalDayTotals reads the final days' counts from the snapshot, in Postgres, beside the points.
  it('bases the live counts on the final days and the recomputed ones, each type apart', async () => {
    await db.pg.query(
      `INSERT INTO "EventCosmeticScoreDaily"
         (event, day, "userId", "cosmeticId", "claimKey", team, points, impressions, reactions,
          comments, stickers, remixes, "modelLikes")
       VALUES ($1, '2026-11-02', 1, 21, 'claimed', 'Yellow', 40, 10, 2, 3, 4, 5, 6)`,
      [event.name]
    );
    await runEventPointsReferee(scored, 'live', HOURLY);
    expect(hashes.get(keys.base('count'))).toEqual({
      'view:1:21:claimed': '18',
      'reaction:1:21:claimed': '2',
      'comment:1:21:claimed': '3',
      'sticker:1:21:claimed': '4',
      'remix:1:21:claimed': '5',
      'modelLike:1:21:claimed': '6',
      settled: '1',
    });
  });

  it("adds a crucible entrant's award to the team's base only, never to a hat, owner or count", async () => {
    // The event the rally award is configured for, and an entrant's judgeable entry.
    const rally = { ...scored, name: 'birthday2026' };
    const rallyKeys = eventSeasonKeys(rally.name, 'live');
    await db.pg.exec(`
      CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
      CREATE TYPE "CrucibleStatus" AS ENUM ('Pending', 'Active', 'Completed', 'Cancelled');
      ALTER TABLE "Image"
        ADD COLUMN "postId" int, ADD COLUMN ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
        ADD COLUMN "tosViolation" boolean DEFAULT false, ADD COLUMN "needsReview" text,
        ADD COLUMN "nsfwLevel" int DEFAULT 1,
        ADD COLUMN "modelRestricted" boolean NOT NULL DEFAULT false;
      CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamptz);
      CREATE TABLE "Crucible" (id int PRIMARY KEY, status "CrucibleStatus", "nsfwLevel" int);
      CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int, "userId" int, "imageId" int);
      INSERT INTO "Post" VALUES (9001, '2026-10-01');
      INSERT INTO "Image" (id, "userId", "postId") VALUES (9001, 2, 9001);
      INSERT INTO "Crucible" VALUES (77, 'Active', 3);
      INSERT INTO "CrucibleEntry" VALUES (1, 77, 2, 9001);
    `);
    const award = {
      time: '2026-11-03 10:00:00.000',
      op: 'add',
      actorId: 2,
      entityId: 77,
      team: 'Blue',
      sourceId: 'crucibleEntry:1',
    };
    const answer = (awards: unknown[]) =>
      ch.query.mockImplementation(async ({ query, query_params }: QueryArg) => ({
        json: async () =>
          query === eventPointsRefereeUsersSql
            ? [involved]
            : isCrucibleTeamAwardRowsSql(query)
            ? awards
            : firstShard(query_params, [refereeRow('2026-11-04', 5), refereeRow('2026-11-05', 3)]),
      }));
    const bases = () =>
      Object.fromEntries(
        (['hat', 'owner', 'count', 'team'] as const).map((scope) => [
          scope,
          hashes.get(rallyKeys.base(scope)),
        ])
      );

    answer([]);
    await runEventPointsReferee(rally, 'live', HOURLY);
    const without = bases();
    answer([award]);
    await runEventPointsReferee(rally, 'live', HOURLY);
    const withAward = bases();

    expect(withAward.team).toEqual({ ...without.team, Blue: '1000' });
    expect({ ...withAward, team: undefined }).toEqual({ ...without, team: undefined });
  });

  // The engine names the winner on the first final run, so final must reach the result.
  it('reports a run final only once it settles the whole finalize window', async () => {
    expect((await runEventPointsReferee(scored, 'live', HOURLY, undefined, ONE_RUN)).final).toBe(
      false
    );
    const settlesEnd = new Date(scored.endDate.getTime() + 10 * 60 * 1000);
    expect(
      (await runEventPointsReferee(scored, 'live', settlesEnd, undefined, ONE_RUN)).final
    ).toBe(true);
  });

  describe('points per hour', () => {
    const hourlyRow = (
      date: string,
      userId: number,
      team: string,
      hours: Record<number, number>
    ) => ({
      ...refereeRow(
        date,
        Object.values(hours).reduce((a, b) => a + b, 0)
      ),
      userId,
      cosmeticId: 20 + userId,
      team,
      hours,
    });
    const answer = (rows: ReturnType<typeof hourlyRow>[]) =>
      ch.query.mockImplementation(async ({ query, query_params }: QueryArg) => ({
        json: async () =>
          query === eventPointsRefereeUsersSql ? [involved] : firstShard(query_params, rows),
      }));
    // Each team's [hour index, points] where it earned anything, and how many hours are charted.
    async function chartedHours() {
      await refreshStandings(scored, dbMock.dbWrite as never);
      const { hourly } = await getEventStandings(scored);
      return {
        start: hourly?.start.toISOString(),
        hours: hourly?.teams[0].points.length,
        earned: Object.fromEntries(
          (hourly?.teams ?? []).map(({ team, points }) => [
            team,
            points.flatMap((p, i) => (p ? [[i, p]] : [])),
          ])
        ),
      };
    }

    it('charts each team per settled UTC hour, summing its hats, up to the last whole hour', async () => {
      answer([
        hourlyRow('2026-11-04', 1, 'Yellow', { 3: 2, 23: 3 }),
        hourlyRow('2026-11-05', 1, 'Yellow', { 0: 1, 11: 2 }),
        hourlyRow('2026-11-05', 2, 'Yellow', { 0: 4 }),
        hourlyRow('2026-11-05', 8, 'Blue', { 6: 7 }),
      ]);
      await runEventPointsReferee(scored, 'live', HOURLY);
      // Cut 11:55 on the 5th: hour 11 is still filling, so the chart stops at hour 10.
      expect(await chartedHours()).toEqual({
        start: '2026-11-04T00:00:00.000Z',
        hours: 24 + 11,
        earned: {
          Yellow: [
            [3, 2],
            [23, 3],
            [24, 5],
          ],
          Blue: [[30, 7]],
          Pink: [],
          Green: [],
        },
      });
    });

    // The chart's hash is the last write of a settle and only feeds the chart: losing it must not
    // turn a landed settle into a failed one, which would hold back naming the winner.
    it('still settles, and still serves standings, when the chart hash cannot be written or read', async () => {
      answer([hourlyRow('2026-11-05', 8, 'Blue', { 6: 7 })]);
      const sys = redisMock.sysRedis;
      const write = sys.hSet.getMockImplementation()!;
      sys.hSet.mockImplementation(async (k: string, v: Record<string, string>) => {
        if (k === keys.teamHours) throw new Error('sysRedis down');
        return write(k, v);
      });
      const read = sys.hGetAll.getMockImplementation()!;
      sys.hGetAll.mockImplementation(async (k: string) => {
        if (k === keys.teamHours) throw new Error('sysRedis down');
        return read(k);
      });

      await expect(runEventPointsReferee(scored, 'live', HOURLY)).resolves.toMatchObject({
        rows: 1,
      });
      expect(hashes.get(keys.base('team'))).toEqual({ Blue: '7' });
      const standings = await refreshStandings(scored, dbMock.dbWrite as never);
      expect(standings.hourly).toBeUndefined();
      expect(standings.teams[0]).toEqual({ team: 'Blue', score: 7, rank: 1 });
    });

    it('adds a team award settled by the cut to the live team base only, never to the hourly chart', async () => {
      answer([hourlyRow('2026-11-05', 8, 'Blue', { 6: 7 })]);
      const award = (team: string, points: number, at: string) => ({
        team,
        points,
        at: new Date(at),
        reason: 'seed',
      });
      const awarded = {
        ...scored,
        scoring: {
          ...scored.scoring,
          teamAwards: [
            award('Pink', 100, '2026-11-05T09:30:00.000Z'),
            // Before the start: counts nowhere.
            award('Pink', 9, '2026-10-31T23:00:00.000Z'),
            // After the 11:55 cut: not settled yet.
            award('Green', 7, '2026-11-05T11:58:00.000Z'),
          ],
        },
      };
      await runEventPointsReferee(awarded, 'live', HOURLY);
      expect(hashes.get(keys.base('team'))).toEqual({ Blue: '7', Pink: '100' });
      expect(hashes.get(keys.base('hat'))).toEqual({ '8:28:claimed': '7' });
      expect(hashes.get(keys.base('owner'))).toEqual({ '8': '7' });
      // A Crucible's lump sum would flatten every other hour of the points-per-hour chart.
      expect((await chartedHours()).earned).toMatchObject({ Blue: [[30, 7]] });
      expect((await chartedHours()).earned.Pink ?? []).toEqual([]);

      // The same awards never reach the preview: testers' totals are their own.
      const preview = { ...awarded, previewFrom: new Date('2026-10-20T00:00:00.000Z') };
      const previewKeys = eventSeasonKeys(event.name, 'preview');
      answer([hourlyRow('2026-10-25', 8, 'Blue', { 6: 7 })]);
      await runEventPointsReferee(preview, 'preview', new Date('2026-10-25T12:07:00.000Z'));
      expect(hashes.get(previewKeys.base('team'))).toEqual({ Blue: '7' });
    });

    it('clears a recomputed day that lost its points, rather than keep the old hours', async () => {
      answer([hourlyRow('2026-11-05', 8, 'Blue', { 6: 7 })]);
      await runEventPointsReferee(scored, 'live', HOURLY);
      answer([]);
      await runEventPointsReferee(scored, 'live', HOURLY);
      expect((await chartedHours()).earned.Blue).toEqual([]);
    });
  });

  it('rerunning the same hour changes nothing', async () => {
    await insertDays([day('2026-11-02', 1, 21, 'claimed', 'Yellow', 10)]);
    await runEventPointsReferee(scored, 'live', HOURLY);
    await runEventPointsReferee(scored, 'live', HOURLY);
    expect(await stored()).toEqual([
      ['2026-11-02', 1, 'claimed', 10],
      ['2026-11-04', 1, 'claimed', 5],
      ['2026-11-05', 1, 'claimed', 3],
    ]);
    expect(hashes.get(keys.base('hat'))).toEqual({ '1:21:claimed': '18' });
  });

  // The referee runs in a job: its corrections reach the screens before it returns, read back
  // through the live read path. A preview settle after the start pushes nothing.
  it('pushes its corrections before it returns, and none for a preview settled after the start', async () => {
    vi.useFakeTimers({ now: HOURLY, toFake: ['Date'] });
    try {
      redisMock.sysRedis.hmGet.mockImplementation(async (k: string, fields: string[]) =>
        fields.map((f) => hashes.get(k)?.[f] ?? null)
      );
      // Every topic is on someone's screen; the interest set's own rules are tested in watch.test.ts.
      redisMock.sysRedis.zmScore.mockImplementation(async (_k: string, members: string[]) =>
        members.map(() => Date.now() + 60_000)
      );
      signals.topicSend.mockClear();
      const withPreview = { ...scored, previewFrom: new Date('2026-10-20T00:00:00.000Z') };
      const preview = await runEventPointsReferee(withPreview, 'preview', HOURLY);
      // The preview run did settle and correct something, so its silence is the rule's doing.
      expect(preview.changed).toBe(1);
      expect(signals.topicSend).not.toHaveBeenCalled();

      // Switched off, the live correction is counted as unpushed and nothing is sent.
      engine.on = false;
      const off = await runEventPointsReferee(scored, 'live', HOURLY);
      engine.on = true;
      expect(off).toEqual(expect.objectContaining({ changed: 1, unpushed: 1 }));
      expect(signals.topicSend).not.toHaveBeenCalled();

      // The same run with the switch on, from the same starting state.
      strings.clear();
      hashes.clear();
      const live = await runEventPointsReferee(scored, 'live', HOURLY);
      expect(live).toEqual(expect.objectContaining({ changed: 1, unpushed: 0 }));
      const topicId = hatTopicId({ ownerId: 1, cosmeticId: 21, claimKey: 'claimed' });
      expect(signals.topicSend.mock.calls).toEqual([
        [
          {
            topic: 'event-points:scoretest:teams',
            target: 'event-points:teams',
            data: { event: 'scoretest', teams: { Yellow: 8, Blue: 0, Pink: 0, Green: 0 } },
          },
        ],
        [
          {
            topic: `event-points:scoretest:hat:${topicId}`,
            target: 'event-points:hat',
            data: {
              event: 'scoretest',
              topicId,
              points: 8,
              counts: {
                impressions: 8,
                reactions: 0,
                comments: 0,
                stickers: 0,
                remixes: 0,
                modelLikes: 0,
              },
            },
          },
        ],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // During the preview its corrections go to the preview's keyed topics, which only testers hold.
  it('pushes preview corrections to the keyed topics while the preview runs', async () => {
    const PREVIEW_HOURLY = new Date('2026-10-25T05:00:00.000Z');
    vi.useFakeTimers({ now: PREVIEW_HOURLY, toFake: ['Date'] });
    try {
      redisMock.sysRedis.hmGet.mockImplementation(async (k: string, fields: string[]) =>
        fields.map((f) => hashes.get(k)?.[f] ?? null)
      );
      redisMock.sysRedis.zmScore.mockImplementation(async (_k: string, members: string[]) =>
        members.map(() => Date.now() + 60_000)
      );
      signals.topicSend.mockClear();
      const withPreview = { ...scored, previewFrom: new Date('2026-10-20T00:00:00.000Z') };
      const result = await runEventPointsReferee(withPreview, 'preview', PREVIEW_HOURLY);
      expect(result).toEqual(expect.objectContaining({ changed: 1, unpushed: 0 }));
      const hat = previewTopicId('scoretest', '1:21:claimed');
      const sent = signals.topicSend.mock.calls.map(([s]) => s as { topic: string; data: object });
      expect(sent.map((s) => s.topic)).toEqual([
        `event-points:scoretest:teams:${previewTopicId('scoretest', 'teams')}`,
        `event-points:scoretest:hat:${hat}`,
      ]);
      expect(sent[1].data).toEqual(expect.objectContaining({ topicId: hat }));
    } finally {
      vi.useRealTimers();
    }
  });

  const refereeParams = () =>
    ch.query.mock.calls.find(([{ query }]) => query !== eventPointsRefereeUsersSql)![0]
      .query_params;

  it('restricts banned, deleted and excluded people, and new accounts from the first one registered in the window', async () => {
    await runEventPointsReferee(scored, 'live', HOURLY);
    const { restrictedUsers, newAccountMinId } = refereeParams();
    expect([...restrictedUsers].sort()).toEqual([BANNED, DELETED, EXCLUDED]);
    expect(newAccountMinId).toBe(NEWBIE);
  });

  it('restricts each person from their exclusion start, deleted ones from their delete day, banned ones from the start of time', async () => {
    const from = () => {
      const { restrictedUsers, restrictedFrom } = refereeParams();
      return Object.fromEntries(
        restrictedUsers.map((id: number, i: number) => [id, restrictedFrom[i]])
      );
    };
    await runEventPointsReferee(scored, 'live', HOURLY);
    expect(from()).toEqual({ [BANNED]: 0, [DELETED]: Date.UTC(2026, 10, 2), [EXCLUDED]: 0 });

    await db.pg.exec(
      `UPDATE "User" SET meta = '{"eventPointsExcludedFrom": "2026-11-03T00:00:00.000Z"}' WHERE id IN (${EXCLUDED}, ${BANNED})`
    );
    try {
      ch.query.mockClear();
      await runEventPointsReferee(scored, 'live', HOURLY);
      expect(from()).toEqual({
        [BANNED]: 0,
        [DELETED]: Date.UTC(2026, 10, 2),
        [EXCLUDED]: Date.UTC(2026, 10, 3),
      });
    } finally {
      await db.pg.exec(`UPDATE "User" SET meta = '{}' WHERE id IN (${EXCLUDED}, ${BANNED})`);
    }
  });

  // Leaderboard exclusion alone must not stop event points; see sync.behavior.test.ts.
  it('does not restrict someone excluded from leaderboards but not from event points', async () => {
    await db.pg.exec(`UPDATE "User" SET flags = 0 WHERE id = ${EXCLUDED}`);
    try {
      await runEventPointsReferee(scored, 'live', HOURLY);
      expect([...refereeParams().restrictedUsers].sort()).toEqual([BANNED, DELETED]);
    } finally {
      await db.pg.exec(
        `UPDATE "User" SET flags = ${UserFlag.ExcludeFromEventPoints} WHERE id = ${EXCLUDED}`
      );
    }
  });

  // The createdAt lookup skips deleted accounts, and a deleted account now gives until its delete
  // day, so one registered inside the window must still lower the threshold.
  it('treats a deleted account registered inside the window as new', async () => {
    involved = { ...involved, actors: [...involved.actors, DELETED_NEWBIE] };
    await runEventPointsReferee(scored, 'live', HOURLY);
    const { restrictedUsers, restrictedFrom, newAccountMinId } = refereeParams();
    expect(newAccountMinId).toBe(DELETED_NEWBIE);
    expect(restrictedFrom[restrictedUsers.indexOf(DELETED_NEWBIE)]).toBe(Date.UTC(2026, 10, 4));
  });

  it('restricts no one as new when nobody registered inside the window', async () => {
    await runEventPointsReferee(
      { ...scored, scoring: { ...scored.scoring, newAccountDays: 0 } },
      'live',
      HOURLY
    );
    expect(refereeParams().newAccountMinId).toBe(2147483647);
  });

  it('looks the involved people up in chunks, finding a restricted one past the first chunk', async () => {
    involved = {
      actors: [...Array.from({ length: 10_000 }, (_, i) => 100_000 + i), BANNED],
      owners: [1],
    };
    await runEventPointsReferee(scored, 'live', HOURLY);
    expect(refereeParams().restrictedUsers).toEqual([BANNED]);
    // Two chunks of hidden lookups, the new-account threshold, then the frozen award results.
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(4);
  });

  it('writes no snapshot and keeps the last base when the award results cannot be read', async () => {
    const read = dbMock.dbRead.$queryRaw.getMockImplementation();
    dbMock.dbRead.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) =>
      strings.join('').includes('"EventAwardResult"')
        ? Promise.reject(new Error('replica down'))
        : read!(strings, ...values)) as never);
    await expect(runEventPointsReferee(scored, 'live', HOURLY)).rejects.toThrow('replica down');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('replaces the recomputed days in one transaction', async () => {
    await runEventPointsReferee(scored, 'live', HOURLY);
    expect(dbMock.dbWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.$transaction.mock.calls[0][0]).toHaveLength(2);
  });
});

describe('teamHourlySeries', () => {
  const day = (teams: Record<string, number[]>) => JSON.stringify(teams);
  const hoursOf = (values: Record<number, number>) =>
    Array.from({ length: 24 }, (_, h) => values[h] ?? 0);

  it('leaves an hour of a day the referee has not written as a gap, not a zero', () => {
    const series = teamHourlySeries(
      {
        '2026-11-01': day({ Blue: hoursOf({ 5: 3 }) }),
        '2026-11-03': day({ Blue: hoursOf({ 0: 2 }) }),
        cut: '2026-11-03T01:00:00.000Z',
      },
      ['Blue'],
      new Date('2026-11-01T00:00:00.000Z')
    )!;
    const points = series.teams[0].points;
    expect(points).toHaveLength(49);
    expect([points[5], points[24], points[47], points[48]]).toEqual([3, null, null, 2]);
  });

  it('starts at the first counted day, so a test run before scoreFrom is not charted', () => {
    const series = teamHourlySeries(
      {
        '2026-10-31': day({ Blue: hoursOf({ 1: 9 }) }),
        '2026-11-01': day({ Blue: hoursOf({ 1: 1 }) }),
        cut: '2026-11-01T03:00:00.000Z',
      },
      ['Blue'],
      new Date('2026-11-01T00:00:00.000Z')
    )!;
    expect(series.start.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(series.teams[0].points).toEqual([0, 1, 0]);
  });
});
