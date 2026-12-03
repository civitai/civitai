import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import {
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
} from '@civitai/shared/new-order-config';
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
const form = (overrides: Record<string, unknown> = {}) => ({
  limits: { ...LIMITS },
  abuseDetection: {},
  autoSmiteAbusers: false,
  ...overrides,
});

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
      abuseDetection: {},
      autoSmiteAbusers: false,
    });
  });

  it('reads the stored limits and thresholds, leaving out the fields it does not show', async () => {
    packedStore.set(KEY, {
      ...LIMITS,
      abuseThreshold: 1000,
      autoSmiteAbusers: true,
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
    });
    expect(await getVoteLimitsSettings()).toEqual({
      stored: true,
      limits: LIMITS,
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
      autoSmiteAbusers: true,
    });
  });
});

describe('saveVoteLimitsConfig', () => {
  it('writes all three limits over a stored config that has none', async () => {
    packedStore.set(KEY, { poolQuotas: { Knight: [1, 1, 1] } });
    const outcome = await saveVoteLimitsConfig(form({ limits: { perMinute: 30 } }), MOD);
    expect(outcome).toEqual({ ok: false, error: expect.stringMatching(/per hour/i) });
    expect(await saveVoteLimitsConfig(form(), MOD)).toEqual({ ok: true, changed: true });
    expect(packedStore.get(KEY)).toEqual({
      ...LIMITS,
      autoSmiteAbusers: false,
      poolQuotas: { Knight: [1, 1, 1] },
    });
  });

  it.each([
    ['missing', { poolQuotas: { Knight: [1, 1, 1] } }],
    ['zero', { perMinute: 0, perHour: 600, perDay: 3000 }],
  ])('repairs a stored limit that is %s, even when the form shows the defaults', async (_label, stored) => {
    packedStore.set(KEY, stored);
    const defaults = form({ limits: { perMinute: 40, perHour: 600, perDay: 3000 } });
    expect(await saveVoteLimitsConfig(defaults, MOD)).toEqual({ ok: true, changed: true });
    expect(packedStore.get(KEY)).toMatchObject({ perMinute: 40, perHour: 600, perDay: 3000 });
  });

  it('keeps keys the page does not own', async () => {
    const stored = {
      ...LIMITS,
      abuseThreshold: 1000,
      linkDetection: { on: true },
      poolQuotas: { Acolyte: [1, 2, 3] },
      abuseDetection: { minTotalRatings: 100 },
    };
    packedStore.set(KEY, stored);
    await saveVoteLimitsConfig(form({ limits: { ...LIMITS, perDay: 5000 } }), MOD);
    expect(packedStore.get(KEY)).toEqual({ ...stored, perDay: 5000, autoSmiteAbusers: false });
  });

  it.each([
    ['a blank threshold', { minTotalRatings: '' }],
    ['a threshold that is not a number', { havingAvgPerMinute: 'fast' }],
    ['a smite share of 0', { smiteDominantPct: 0 }],
    ['a unique-ratings cap over the limit', { smiteMaxUniqueRatings: 99 }],
  ])('refuses %s and writes nothing', async (_label, abuseDetection) => {
    packedStore.set(KEY, { ...LIMITS });
    const outcome = await saveVoteLimitsConfig(form({ abuseDetection }), MOD);
    expect(outcome.ok).toBe(false);
    expect(packedStore.get(KEY)).toEqual({ ...LIMITS });
    expect(await activity()).toEqual([]);
  });

  it('refuses a blank or zero limit', async () => {
    for (const perMinute of ['', 0, null]) {
      const outcome = await saveVoteLimitsConfig(form({ limits: { ...LIMITS, perMinute } }), MOD);
      expect(outcome.ok).toBe(false);
    }
    expect(packedStore.get(KEY)).toBeUndefined();
  });

  it('removes a threshold set to null, so the scan uses its default', async () => {
    packedStore.set(KEY, {
      ...LIMITS,
      abuseDetection: { minTotalRatings: 100, havingAvgPerMinute: 15 },
    });
    await saveVoteLimitsConfig(form({ abuseDetection: { minTotalRatings: null } }), MOD);
    expect(packedStore.get(KEY)).toMatchObject({ abuseDetection: { havingAvgPerMinute: 15 } });
  });

  it('needs confirmation to turn auto-smite on', async () => {
    packedStore.set(KEY, { ...LIMITS });
    const refused = await saveVoteLimitsConfig(form({ autoSmiteAbusers: true }), MOD);
    expect(refused).toEqual({ ok: false, error: expect.stringMatching(/confirm/i) });
    expect(packedStore.get(KEY)).toEqual({ ...LIMITS });
    expect(
      await saveVoteLimitsConfig(form({ autoSmiteAbusers: true }), MOD, { smiteConfirmed: true })
    ).toEqual({ ok: true, changed: true });
  });

  it('needs confirmation for any threshold change while auto-smite is on', async () => {
    packedStore.set(KEY, {
      ...LIMITS,
      autoSmiteAbusers: true,
      abuseDetection: { minTotalRatings: 100 },
    });
    const lowered = form({ autoSmiteAbusers: true, abuseDetection: { minTotalRatings: 1 } });
    expect((await saveVoteLimitsConfig(lowered, MOD)).ok).toBe(false);
    const reset = form({ autoSmiteAbusers: true, abuseDetection: { minTotalRatings: null } });
    expect((await saveVoteLimitsConfig(reset, MOD)).ok).toBe(false);
    expect(packedStore.get(KEY)).toMatchObject({ abuseDetection: { minTotalRatings: 100 } });
  });

  it('saves a threshold change without confirmation while auto-smite stays off', async () => {
    packedStore.set(KEY, { ...LIMITS, abuseDetection: { minTotalRatings: 100 } });
    const outcome = await saveVoteLimitsConfig(
      form({ abuseDetection: { minTotalRatings: 50 } }),
      MOD
    );
    expect(outcome).toEqual({ ok: true, changed: true });
    expect(packedStore.get(KEY)).toMatchObject({ abuseDetection: { minTotalRatings: 50 } });
  });

  it('saves the limits without confirmation while auto-smite is on', async () => {
    packedStore.set(KEY, { ...LIMITS, autoSmiteAbusers: true });
    const outcome = await saveVoteLimitsConfig(
      form({ autoSmiteAbusers: true, limits: { ...LIMITS, perDay: 9000 } }),
      MOD
    );
    expect(outcome).toEqual({ ok: true, changed: true });
  });

  it('records one audit row with what the page owns before and after, and none for a no-op', async () => {
    packedStore.set(KEY, { ...LIMITS, poolQuotas: { Knight: [1, 1, 1] } });
    await saveVoteLimitsConfig(form({ abuseDetection: { minTotalRatings: 50 } }), MOD);
    expect(
      await saveVoteLimitsConfig(form({ abuseDetection: { minTotalRatings: 50 } }), MOD)
    ).toEqual({ ok: true, changed: false });
    const rows = await activity();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: MOD, entityType: 'NewOrderConfig' });
    expect(rows[0].activity).not.toContain('poolQuotas');

    const change = await getLastVoteLimitsChange();
    expect(change).toMatchObject({
      moderatorId: MOD,
      moderatorUsername: 'mod-seven',
      before: { limits: LIMITS, abuseDetection: {}, autoSmiteAbusers: false },
      after: { limits: LIMITS, abuseDetection: { minTotalRatings: 50 }, autoSmiteAbusers: false },
    });
  });
});
