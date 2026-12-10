import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { sendEmail } from '~/server/email/client';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { serviceDealNotificationTypes } from '~/server/notifications/creator-service.notifications';
import {
  clearNotificationEmailEnabledCache,
  optOutOfNotificationEmail,
  sendNotificationEmails,
} from '~/server/services/notification-email.service';

vi.mock('~/server/email/client', () => ({ sendEmail: vi.fn(), isEmailConfigured: () => true }));
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * Who gets mailed lives in SQL (the opt-out NOT EXISTS, deleted and banned users), which a mocked
 * client cannot see. Run as written against an in-process Postgres carrying the real migrations.
 */
const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations'
);
const migration = (dir: string) =>
  readFileSync(path.join(MIGRATIONS, dir, 'migration.sql'), 'utf8');
const db = { pg: null as unknown as PGlite };

const DEAL = 'service-deal-requested';
const REVIEW_DUE = serviceDealNotificationTypes.reviewDue;
/** The types 20261203120100_deal_push_default_backfill granted. */
const FIRST_DEAL_PUSH_TYPES: string[] = [
  'service-deal-requested',
  'service-deal-accepted',
  'service-deal-declined',
  'service-deal-expired',
  'service-deal-delivered',
  'service-deal-revision-requested',
  'service-deal-cancellation-requested',
  'service-deal-completed',
  'service-deal-paid-out',
];
const deal = { type: DEAL, details: { dealId: 7, offeringTitle: 'Portrait' } };

beforeAll(async () => {
  db.pg = new PGlite();
  await db.pg.exec(`
    CREATE TABLE "User" ("id" integer PRIMARY KEY, "email" text, "deletedAt" timestamp(3), "bannedAt" timestamp(3), "browsingLevel" integer, "showNsfw" boolean, "isModerator" boolean);
    CREATE TABLE "PushSubscription" ("id" serial PRIMARY KEY, "userId" integer NOT NULL);
    CREATE TABLE "UserPushSetting" ("userId" integer NOT NULL, "type" text NOT NULL, PRIMARY KEY ("userId", "type"));
  `);
  await db.pg.exec(migration('20261203120000_user_email_notification_opt_out'));

  const raw = pgliteRaw(db.pg);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});

afterAll(async () => {
  await db.pg.close();
});

beforeEach(async () => {
  vi.mocked(sendEmail).mockReset();
  clearNotificationEmailEnabledCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue({ key: 'k', value: true } as never);
  // The send quotas are counters on the cache cluster: every count is the first of its window.
  redisMock.redis.multi.mockImplementation((() => {
    const chain = { set: () => chain, incr: () => chain, exec: async () => ['OK', 1] };
    return chain;
  }) as never);
  await db.pg.exec(`
    TRUNCATE "UserEmailNotificationOptOut", "PushSubscription", "UserPushSetting";
    DELETE FROM "User";
    INSERT INTO "User" VALUES
      (1, 'one@example.com', NULL, NULL),
      (2, 'two@example.com', NULL, NULL),
      (3, NULL, NULL, NULL),
      (4, 'deleted@example.com', now(), NULL),
      (5, 'banned@example.com', NULL, now());
  `);
});

const mailedTo = () =>
  vi
    .mocked(sendEmail)
    .mock.calls.map(([mail]) => mail.to)
    .sort();

describe('notification email recipients', () => {
  it('mails users with an address who are not deleted or banned', async () => {
    await sendNotificationEmails({ ...deal, userIds: [1, 2, 3, 4, 5] });
    expect(mailedTo()).toEqual(['one@example.com', 'two@example.com']);
  });

  it('an unsubscribe stops that type and only that type', async () => {
    await optOutOfNotificationEmail(1, DEAL);
    await sendNotificationEmails({ ...deal, userIds: [1, 2] });
    expect(mailedTo()).toEqual(['two@example.com']);

    vi.mocked(sendEmail).mockReset();
    await sendNotificationEmails({
      type: 'service-deal-paid-out',
      details: deal.details,
      userIds: [1],
    });
    expect(mailedTo()).toEqual(['one@example.com']);
  });

  it('an unsubscribe for a user who no longer exists writes nothing and does not throw', async () => {
    await optOutOfNotificationEmail(999, DEAL);
    const rows = await db.pg.query(`SELECT 1 FROM "UserEmailNotificationOptOut"`);
    expect(rows.rows).toHaveLength(0);
  });
});

describe('deal push backfill', () => {
  const backfill = () => db.pg.exec(migration('20261203120100_deal_push_default_backfill'));
  const pushTypes = async (userId: number) =>
    (
      await db.pg.query<{ type: string }>(
        `SELECT "type" FROM "UserPushSetting" WHERE "userId" = $1 ORDER BY "type"`,
        [userId]
      )
    ).rows.map((r) => r.type);

  it('gives existing subscribers every deal type, and leaves anyone who chose about deals alone', async () => {
    await db.pg.exec(`
      INSERT INTO "PushSubscription" ("userId") VALUES (1), (1), (2);
      INSERT INTO "UserPushSetting" VALUES (1, 'new-mention'), (2, 'service-deal-accepted');
    `);
    await backfill();
    await backfill();

    const one = await pushTypes(1);
    expect(one).toContain('new-mention');
    expect(one.filter((t) => t.startsWith('service-deal-'))).toHaveLength(9);
    expect(await pushTypes(2)).toEqual(['service-deal-accepted']);
    expect(await pushTypes(3)).toEqual([]);
  });

  it('gives the later deal notices to subscribers who still take deal push, once', async () => {
    const later = () => db.pg.exec(migration('20271119130000_deal_notice_push_backfill'));
    await db.pg.exec(`
      INSERT INTO "PushSubscription" ("userId") VALUES (1), (2), (3), (4);
      INSERT INTO "UserPushSetting" VALUES
        (1, 'service-deal-accepted'),
        (2, 'new-mention'),
        (3, 'service-deal-accepted'), (3, 'service-deal-overdue'),
        (5, 'service-deal-accepted');
    `);
    await later();
    await later();

    // Exactly the deal types neither the first backfill nor a later one covers, spelled as the
    // registry spells them.
    expect((await pushTypes(1)).filter((t) => t !== 'service-deal-accepted')).toEqual(
      Object.values(serviceDealNotificationTypes)
        .filter((t) => !FIRST_DEAL_PUSH_TYPES.includes(t) && t !== REVIEW_DUE)
        .sort()
    );
    // Deal push turned off, a choice already made about the new notices, and no subscription.
    expect(await pushTypes(2)).toEqual(['new-mention']);
    expect(await pushTypes(3)).toEqual(['service-deal-accepted', 'service-deal-overdue']);
    expect(await pushTypes(5)).toEqual(['service-deal-accepted']);
  });

  it('gives the review reminder to subscribers who still take deal push', async () => {
    await db.pg.exec(`
      INSERT INTO "PushSubscription" ("userId") VALUES (1), (2);
      INSERT INTO "UserPushSetting" VALUES
        (1, 'service-deal-completed'),
        (2, 'new-mention'),
        (3, 'service-deal-completed');
    `);
    await db.pg.exec(migration('20271120220000_review_due_push_backfill'));

    expect(await pushTypes(1)).toEqual(['service-deal-completed', REVIEW_DUE]);
    // Deal push turned off, and no subscription.
    expect(await pushTypes(2)).toEqual(['new-mention']);
    expect(await pushTypes(3)).toEqual(['service-deal-completed']);
  });
});
