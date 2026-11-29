import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventPointsExcludedFromSql } from '~/server/events/player-eligibility';
import {
  getParticipationBannedUserIds,
  participationBannedFromSql,
} from '~/server/services/participation-ban';
import {
  setParticipationBan,
  type ParticipationBanEffects,
} from '~/server/services/participation-ban.service';
import { UserFlag } from '~/shared/constants/user-flags.constants';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = { db: null as unknown as PGlite, failAudit: false };
const tx = {
  $queryRawUnsafe: async (sql: string, ...params: unknown[]) =>
    (await holder.db.query(sql, params)).rows,
  // trackModActivity's tagged template, numbered the way Prisma numbers it.
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (holder.failAudit) throw new Error('ModActivity insert failed');
    const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
    return (await holder.db.query(text, values)).affectedRows ?? 0;
  },
};
// Rolls back on a throw, as Prisma's interactive transaction does.
const client = {
  $transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => {
    await holder.db.exec('BEGIN');
    try {
      const result = await fn(tx);
      await holder.db.exec('COMMIT');
      return result;
    } catch (e) {
      await holder.db.exec('ROLLBACK');
      throw e;
    }
  },
} as never;
// The primary read as Prisma would answer it, from the rows the service wrote.
const primary = {
  user: {
    findMany: async ({ where }: { where: { id: { in: number[] } } }) =>
      (
        await holder.db.query(`SELECT id, meta FROM "User" WHERE id = ANY($1::int[])`, [
          where.id.in,
        ])
      ).rows,
  },
} as never;

const TARGET = 8675309;
const OTHER = 8675310;
const MODERATOR = 990000007;

const effects = {
  refreshSession: vi.fn<ParticipationBanEffects['refreshSession']>(async () => undefined),
  syncEventStanding: vi.fn<ParticipationBanEffects['syncEventStanding']>(async () => undefined),
};

const ban = (action: 'set' | 'clear', extra: { reason?: string; gateRef?: string } = {}) =>
  setParticipationBan(
    { userId: TARGET, action, reason: 'Rule violation', moderatorId: MODERATOR, ...extra },
    client,
    effects
  );

async function meta(userId = TARGET) {
  const [row] = (
    await holder.db.query<{ meta: Record<string, unknown> | null }>(
      `SELECT meta FROM "User" WHERE id = $1`,
      [userId]
    )
  ).rows;
  return row.meta;
}
async function activities() {
  return (
    await holder.db.query<{ userId: number; entityId: number; activity: string }>(
      `SELECT "userId", "entityId", activity FROM "ModActivity" ORDER BY id`
    )
  ).rows;
}
async function scalar<T>(sql: Prisma.Sql) {
  const { rows } = await holder.db.query<{ v: T }>(sql.text, sql.values);
  return rows[0]?.v;
}

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "User" (
      id int PRIMARY KEY, meta jsonb, flags int NOT NULL DEFAULT 0,
      "bannedAt" timestamp, "deletedAt" timestamp
    );
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "userId" int, activity text NOT NULL, "entityType" text,
      "entityId" int, "createdAt" timestamp NOT NULL DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  vi.clearAllMocks();
  holder.failAudit = false;
  await holder.db.exec(`TRUNCATE "ModActivity"; DELETE FROM "User";`);
  await holder.db.query(`INSERT INTO "User" (id, meta) VALUES ($1, $2), ($3, NULL), ($4, NULL)`, [
    TARGET,
    { muteReason: 'kept', scores: { total: 5 } },
    OTHER,
    MODERATOR,
  ]);
});

describe('setParticipationBan', () => {
  it('sets the ban beside the other meta keys, audits it with the reason, and syncs', async () => {
    const result = await ban('set', { gateRef: 'hub:request:abc' });

    expect(result).toEqual({
      userId: TARGET,
      action: 'set',
      before: false,
      after: true,
      changed: true,
    });
    const stored = await meta();
    expect(stored).toMatchObject({ muteReason: 'kept', scores: { total: 5 } });
    expect(stored?.contestBanDetails).toMatchObject({ detailsInternal: 'Rule violation' });
    // The fallback for an unreadable bannedAt is the whole season, so the writer must store a readable one.
    const { bannedAt } = stored?.contestBanDetails as { bannedAt: string };
    expect(bannedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(
      await scalar(
        Prisma.sql`SELECT ${participationBannedFromSql()}::text AS v FROM "User" u WHERE u.id = ${TARGET}`
      )
    ).toBe(bannedAt.slice(0, 10));
    expect(await getParticipationBannedUserIds([TARGET, OTHER], primary)).toEqual(
      new Set([TARGET])
    );
    expect(await activities()).toEqual([
      {
        userId: MODERATOR,
        entityId: TARGET,
        activity:
          'participationBan:set:false:true:{"reason":"Rule violation","gateRef":"hub:request:abc"}',
      },
    ]);
    expect(effects.refreshSession).toHaveBeenCalledWith(TARGET);
    expect(effects.syncEventStanding).toHaveBeenCalledWith(TARGET);
  });

  it('clear removes only the ban and is audited', async () => {
    await ban('set');
    await ban('clear', { reason: 'Appeal upheld' });

    expect(await meta()).toEqual({ muteReason: 'kept', scores: { total: 5 } });
    expect(await getParticipationBannedUserIds([TARGET], primary)).toEqual(new Set());
    expect((await activities()).map((a) => a.activity.split(':', 4).join(':'))).toEqual([
      'participationBan:set:false:true',
      'participationBan:clear:true:false',
    ]);
  });

  it('a repeat changes nothing, is still audited, and reaches nothing outside the database', async () => {
    await ban('set');
    vi.clearAllMocks();
    const result = await ban('set');
    expect(result.changed).toBe(false);
    expect(await activities()).toHaveLength(2);
    expect(effects.refreshSession).not.toHaveBeenCalled();
    expect(effects.syncEventStanding).not.toHaveBeenCalled();
  });

  it('sets the ban on an account whose meta is NULL', async () => {
    await setParticipationBan(
      { userId: OTHER, action: 'set', reason: 'x', moderatorId: MODERATOR },
      client,
      effects
    );
    expect(await getParticipationBannedUserIds([OTHER], primary)).toEqual(new Set([OTHER]));
  });

  it.each([
    ['a blank reason', { reason: '  ' }, 'A reason is required.'],
    ['an over-long reason', { reason: 'x'.repeat(1001) }, 'longer than 1000'],
  ])('refuses %s and writes nothing', async (_label, extra, message) => {
    await expect(ban('set', extra)).rejects.toThrow(message);
    expect(await meta()).not.toHaveProperty('contestBanDetails');
    expect(await activities()).toHaveLength(0);
  });

  it('refuses a moderator acting on their own account', async () => {
    await expect(
      setParticipationBan(
        { userId: MODERATOR, action: 'set', reason: 'x', moderatorId: MODERATOR },
        client,
        effects
      )
    ).rejects.toThrow('your own account');
    expect(await activities()).toHaveLength(0);
  });

  it('a ban whose audit row cannot be written is not written either', async () => {
    holder.failAudit = true;
    await expect(ban('set')).rejects.toThrow('ModActivity insert failed');
    expect(await meta()).not.toHaveProperty('contestBanDetails');
  });
});

describe('the ban in event points: forward only', () => {
  const excludedFrom = (userId: number) =>
    scalar<Date | null>(
      Prisma.sql`SELECT ${eventPointsExcludedFromSql()}::text AS v FROM "User" u WHERE u.id = ${userId}`
    );
  const setBannedAt = (bannedAt: unknown, flags = 0) =>
    holder.db.query(`UPDATE "User" SET meta = $2, flags = $3 WHERE id = $1`, [
      TARGET,
      { contestBanDetails: { bannedAt, detailsInternal: 'x' } },
      flags,
    ]);

  it('excludes from the UTC day of the ban, so points earned before it stand', async () => {
    await setBannedAt('2026-11-20T23:59:00.000Z');
    expect(await excludedFrom(TARGET)).toBe('2026-11-20');
  });

  it('takes the earlier day when an event-points exclusion started first', async () => {
    await setBannedAt('2026-11-20T10:00:00.000Z', UserFlag.ExcludeFromEventPoints);
    await holder.db.query(
      `UPDATE "User" SET meta = meta || '{"eventPointsExcludedFrom":"2026-11-10"}' WHERE id = $1`,
      [TARGET]
    );
    expect(await excludedFrom(TARGET)).toBe('2026-11-10');
  });

  it('an unreadable ban time excludes the whole season', async () => {
    await setBannedAt('not a date');
    expect(await excludedFrom(TARGET)).toBe('1970-01-01');
  });

  it('control: an account that is not banned has no exclusion', async () => {
    expect(await excludedFrom(OTHER)).toBeNull();
    expect(
      await scalar(
        Prisma.sql`SELECT ${participationBannedFromSql()}::text AS v FROM "User" u WHERE u.id = ${OTHER}`
      )
    ).toBeNull();
  });
});
