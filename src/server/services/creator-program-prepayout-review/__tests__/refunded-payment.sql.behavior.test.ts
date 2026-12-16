import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REFUNDED_PAYMENT_SQL } from '~/server/services/creator-program-prepayout-review/signals';
import { PAYMENT_REFUND_ACTIVITY_PREFIX } from '~/shared/constants/creator-program.constants';

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY);
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "entityType" text NOT NULL, "entityId" int NOT NULL,
      activity text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT now()
    );
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`TRUNCATE "User", "ModActivity"; INSERT INTO "User" (id) VALUES (1);`);
});

const activity = (activity: string, opts: { daysAgo?: number; entityType?: string } = {}) =>
  db.query(
    `INSERT INTO "ModActivity" ("entityType", "entityId", activity, "createdAt")
     VALUES ($1, 1, $2, now() - make_interval(days => $3))`,
    [opts.entityType ?? 'user', activity, opts.daysAgo ?? 1]
  );

const refunded = async () => {
  const { rows } = await db.query<{ refunded: boolean }>(
    `SELECT ${REFUNDED_PAYMENT_SQL} AS refunded FROM "User" u WHERE u.id = 1`
  );
  return rows[0].refunded;
};

describe('REFUNDED_PAYMENT_SQL', () => {
  // The webhook writes `${PAYMENT_REFUND_ACTIVITY_PREFIX}<paymentIntentId>:refund`.
  it('flags a recent refund the webhook recorded', async () => {
    await activity(`${PAYMENT_REFUND_ACTIVITY_PREFIX}pi_123:refund`);
    expect(await refunded()).toBe(true);
  });

  it('flags a recent lost dispute', async () => {
    await activity('chargeback:dp_123:banned');
    expect(await refunded()).toBe(true);
  });

  it('ignores a refund older than 120 days', async () => {
    await activity(`${PAYMENT_REFUND_ACTIVITY_PREFIX}pi_123:refund`, { daysAgo: 121 });
    expect(await refunded()).toBe(false);
  });

  it('ignores unrelated activity and rows on another entity type', async () => {
    await activity('muted');
    await activity(`${PAYMENT_REFUND_ACTIVITY_PREFIX}pi_123:refund`, { entityType: 'model' });
    expect(await refunded()).toBe(false);
  });
});
