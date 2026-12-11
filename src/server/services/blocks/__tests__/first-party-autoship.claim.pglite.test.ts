import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  AUTOSHIP_CLAIM_ACTIVITY,
  AUTOSHIP_HOURLY_CAP,
  claimAutoshipSlot,
} from '~/server/services/blocks/first-party-autoship.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The hourly cap on unattended approves (plan §2 step 5): a claim row per approve, counted under
// an advisory lock. The two-session race was probed on a real Postgres (one waits for the other's
// commit); PGlite serves one connection, so here the count and the window are what is pinned.

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const details = { publishRequestId: 'req_1', slug: 'official-app', version: '1.3.0' };

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY,
      "userId" int,
      activity text NOT NULL,
      "entityType" text,
      "entityId" int,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(),
      details jsonb
    );
  `);
});
afterAll(() => h?.stop());
beforeEach(() => h.pg.exec(`TRUNCATE "ModActivity"`));

const seed = (n: number, age: string, activity = AUTOSHIP_CLAIM_ACTIVITY) =>
  h.pg.query(
    `INSERT INTO "ModActivity" ("userId", activity, "entityType", "createdAt")
     SELECT -1, $1, 'publishRequest', now() - $2::interval FROM generate_series(1, $3)`,
    [activity, age, n]
  );
const claims = async () =>
  (
    await h.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "ModActivity" WHERE activity = $1`,
      [AUTOSHIP_CLAIM_ACTIVITY]
    )
  ).rows[0].n;

describe('claimAutoshipSlot against real SQL', () => {
  it(`claims the last slot at ${AUTOSHIP_HOURLY_CAP - 1} this hour and records it`, async () => {
    await seed(AUTOSHIP_HOURLY_CAP - 1, '10 minutes');
    await expect(claimAutoshipSlot(h.prisma, details)).resolves.toBe('claimed');
    expect(await claims()).toBe(AUTOSHIP_HOURLY_CAP);
    const row = await h.pg.query<{ details: unknown; userId: number }>(
      `SELECT details, "userId" FROM "ModActivity" ORDER BY id DESC LIMIT 1`
    );
    expect(row.rows[0]).toEqual({ details, userId: -1 });
  });

  it(`🔴 refuses at ${AUTOSHIP_HOURLY_CAP} this hour and writes nothing`, async () => {
    await seed(AUTOSHIP_HOURLY_CAP, '10 minutes');
    await expect(claimAutoshipSlot(h.prisma, details)).resolves.toBe('capped');
    expect(await claims()).toBe(AUTOSHIP_HOURLY_CAP);
  });

  it('🔴 the next claim after the last slot is refused', async () => {
    await seed(AUTOSHIP_HOURLY_CAP - 1, '10 minutes');
    await expect(claimAutoshipSlot(h.prisma, details)).resolves.toBe('claimed');
    await expect(claimAutoshipSlot(h.prisma, details)).resolves.toBe('capped');
  });

  it('claims older than an hour and other activities do not count', async () => {
    await seed(AUTOSHIP_HOURLY_CAP, '61 minutes');
    await seed(AUTOSHIP_HOURLY_CAP, '1 minute', 'publishRequestFirstPartyAutoApprove');
    await expect(claimAutoshipSlot(h.prisma, details)).resolves.toBe('claimed');
  });
});
