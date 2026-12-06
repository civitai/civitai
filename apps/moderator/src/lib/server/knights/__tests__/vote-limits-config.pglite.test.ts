import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { NEW_ORDER_VOTE_LIMIT_DEFAULTS } from '@civitai/shared/new-order-config';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

vi.setConfig({ hookTimeout: 60_000 });

const KEY = REDIS_SYS_KEYS.NEW_ORDER.CONFIG;

const { dbHandle, packedStore } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  packedStore: new Map<string, unknown>(),
}));

vi.mock('../../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../../redis', () => ({
  getSysRedis: () => ({
    packed: {
      // A structured clone, as a msgpack round trip would give.
      get: async (key: string) => structuredClone(packedStore.get(key) ?? null),
      set: async (key: string, value: unknown) => {
        packedStore.set(key, structuredClone(value));
      },
    },
  }),
}));

const { getVoteLimitsSettings, saveVoteLimitsConfig, getLastVoteLimitsChange } = await import(
  '../vote-limits-config.service'
);

const MOD = 7;
let db: PGlite;

const activity = async () =>
  (
    await db.query<{ userId: number; activity: string; entityType: string }>(
      `SELECT "userId","activity","entityType" FROM "ModActivity" ORDER BY "id"`
    )
  ).rows;

const LIMITS = { perMinute: 40, perHour: 600, perDay: 4500 };
const form = (limits: Record<string, unknown> = LIMITS) => ({ limits: { ...limits } });

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "User" (
      "id" INTEGER PRIMARY KEY, "username" TEXT, "bannedAt" TIMESTAMP, "muted" BOOLEAN NOT NULL DEFAULT false,
      "deletedAt" TIMESTAMP, "isModerator" BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE "ModActivity" (
      "id" SERIAL PRIMARY KEY, "userId" INTEGER, "activity" TEXT NOT NULL, "entityType" TEXT,
      "entityId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "host" TEXT
    );
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  packedStore.clear();
  await db.exec(
    `DELETE FROM "ModActivity"; DELETE FROM "User";
     INSERT INTO "User" ("id","username") VALUES (${MOD},'mod-seven');`
  );
});

describe('getVoteLimitsSettings', () => {
  it('reads an absent key as the defaults, not stored', async () => {
    expect(await getVoteLimitsSettings()).toEqual({
      stored: false,
      limits: { ...NEW_ORDER_VOTE_LIMIT_DEFAULTS },
    });
  });

  it('reads the stored limits only', async () => {
    packedStore.set(KEY, {
      ...LIMITS,
      abuseThreshold: 1000,
      autoSmiteAbusers: true,
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
    });
    expect(await getVoteLimitsSettings()).toEqual({ stored: true, limits: LIMITS });
  });
});

describe('saveVoteLimitsConfig', () => {
  it('writes all three limits over a stored config that has none', async () => {
    packedStore.set(KEY, { poolQuotas: { Knight: [1, 1, 1] } });
    const outcome = await saveVoteLimitsConfig(form({ perMinute: 30 }), MOD);
    expect(outcome).toEqual({ ok: false, error: expect.stringMatching(/per hour/i) });
    expect(await saveVoteLimitsConfig(form(), MOD)).toEqual({ ok: true, changed: true });
    expect(packedStore.get(KEY)).toEqual({ ...LIMITS, poolQuotas: { Knight: [1, 1, 1] } });
  });

  it.each([
    ['missing', { poolQuotas: { Knight: [1, 1, 1] } }],
    ['zero', { perMinute: 0, perHour: 600, perDay: 3000 }],
  ])(
    'repairs a stored limit that is %s, even when the form shows the defaults',
    async (_label, stored) => {
      packedStore.set(KEY, stored);
      const defaults = form({ perMinute: 40, perHour: 600, perDay: 3000 });
      expect(await saveVoteLimitsConfig(defaults, MOD)).toEqual({ ok: true, changed: true });
      expect(packedStore.get(KEY)).toMatchObject({ perMinute: 40, perHour: 600, perDay: 3000 });
    }
  );

  it('keeps keys the page does not own', async () => {
    const stored = {
      ...LIMITS,
      abuseThreshold: 1000,
      linkDetection: { on: true },
      poolQuotas: { Acolyte: [1, 2, 3] },
    };
    packedStore.set(KEY, stored);
    await saveVoteLimitsConfig(form({ ...LIMITS, perDay: 5000 }), MOD);
    expect(packedStore.get(KEY)).toEqual({ ...stored, perDay: 5000 });
  });

  it('leaves the stored abuse detection and auto-smite switch as they are', async () => {
    const stored = {
      ...LIMITS,
      autoSmiteAbusers: true,
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
    };
    packedStore.set(KEY, stored);
    expect(await saveVoteLimitsConfig(form({ ...LIMITS, perDay: 9000 }), MOD)).toEqual({
      ok: true,
      changed: true,
    });
    expect(packedStore.get(KEY)).toEqual({ ...stored, perDay: 9000 });
  });

  it('refuses a blank or zero limit, and writes nothing', async () => {
    for (const perMinute of ['', 0, null]) {
      const outcome = await saveVoteLimitsConfig(form({ ...LIMITS, perMinute }), MOD);
      expect(outcome.ok).toBe(false);
    }
    expect(packedStore.get(KEY)).toBeUndefined();
    expect(await activity()).toEqual([]);
  });

  it('records one audit row with the limits before and after, and none for a no-op', async () => {
    packedStore.set(KEY, {
      ...LIMITS,
      poolQuotas: { Knight: [1, 1, 1] },
      abuseDetection: { minTotalRatings: 100 },
    });
    const raised = { ...LIMITS, perDay: 5000 };
    await saveVoteLimitsConfig(form(raised), MOD);
    expect(await saveVoteLimitsConfig(form(raised), MOD)).toEqual({ ok: true, changed: false });
    const rows = await activity();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: MOD, entityType: 'NewOrderConfig' });
    expect(rows[0].activity).not.toContain('poolQuotas');
    expect(rows[0].activity).not.toContain('abuseDetection');

    const change = await getLastVoteLimitsChange();
    expect(change).toMatchObject({
      moderatorId: MOD,
      moderatorUsername: 'mod-seven',
      before: { limits: LIMITS },
      after: { limits: raised },
    });
  });
});
