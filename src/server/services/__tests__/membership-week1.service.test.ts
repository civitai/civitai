import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { FliptVariantDetail } from '@civitai/flipt';
import type { SendSystemNoticesInput } from '@civitai/notifications';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type { MembershipWeek1EmailData } from '~/server/email/templates/membershipWeek1.email';
import { runMembershipWeek1Nudge, type MembershipWeek1Deps } from '../membership-week1.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20280201120000_membership_week1_enrollment/migration.sql'
  ),
  'utf8'
);
const DAY = 24 * 60 * 60 * 1000;
const GRANT = new Date('2027-02-01T10:00:00.000Z');
/** Six hours into day `n` after the grant. */
const onDay = (n: number) => new Date(GRANT.getTime() + n * DAY + DAY / 4);

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeAll(async () => {
  pg = new PGlite({
    // As the app's pool does: `timestamp` columns hold UTC.
    parsers: { 1114: (v: string) => new Date(`${v.replace(' ', 'T')}Z`) },
  });
  await pg.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY, username text, email text, "emailVerified" timestamp,
      "deletedAt" timestamp, "bannedAt" timestamp);
    CREATE TABLE "Product" (id text PRIMARY KEY, provider text, metadata jsonb);
    CREATE TABLE "Price" (id text PRIMARY KEY, interval text);
    CREATE TABLE "CustomerSubscription" ("userId" int, "buzzType" text, metadata jsonb, status text,
      "productId" text, "priceId" text, "currentPeriodStart" timestamp);
    CREATE TABLE "CustomerSubscriptionHistory" (id serial PRIMARY KEY, "userId" int, "buzzType" text,
      "startedAt" timestamp, "closedAt" timestamp);
    CREATE TABLE "UserEmailNotificationOptOut" ("userId" int, type text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    CREATE TABLE "ImageReaction" (id serial PRIMARY KEY, "userId" int, "imageId" int, reaction text);
    INSERT INTO "Product" VALUES ('card', 'Stripe', '{}'), ('code', 'Civitai', '{}'),
      ('buzz', 'Civitai', '{"buzzPurchase": true}');
    INSERT INTO "Price" VALUES ('month', 'month'), ('year', 'year');
  `);
  await pg.exec(MIGRATION);
});

type Fake = {
  flag: FliptVariantDetail | null;
  /** Users with a Membership bonus from an earlier membership. */
  earlier: number[];
  spenders: number[];
  /** [userId, day after grant] */
  activity: [number, number][];
  /** Text of the ClickHouse query that fails. */
  failing: string | null;
  notices: SendSystemNoticesInput[];
  bucket: 'queued' | 'alreadySent' | 'optedOut';
  noticeError: Error | null;
  emails: (MembershipWeek1EmailData & { userId: number })[];
  emailError: Error | null;
};
let fake: Fake;
const rule = (variantKey: string): FliptVariantDetail => ({
  match: true,
  variantKey,
  segmentKeys: ['all-users'],
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "User", "CustomerSubscription", "CustomerSubscriptionHistory",
    "UserEmailNotificationOptOut", "UserNotificationSettings", "ImageReaction", "MembershipWeek1Enrollment"`);
  fake = {
    flag: rule('nudge'),
    earlier: [],
    spenders: [],
    activity: [],
    failing: null,
    notices: [],
    bucket: 'queued',
    noticeError: null,
    emails: [],
    emailError: null,
  };
});

/** A member whose period began at GRANT; a `renewal`'s membership itself started a month earlier. */
async function member(
  id: number,
  {
    renewal = false,
    product = 'card',
    price = 'month',
    slot = 'yellow',
    metadata = {},
    hearts = 1,
    closedRow = false,
  } = {}
) {
  const started = renewal ? new Date(GRANT.getTime() - 31 * DAY) : GRANT;
  await pg.query(`INSERT INTO "User" VALUES ($1, $2, $3, now())`, [
    id,
    `user${id}`,
    `u${id}@x.test`,
  ]);
  await pg.query(`INSERT INTO "CustomerSubscription" VALUES ($1,$2,$3,'active',$4,$5,$6)`, [
    id,
    slot,
    JSON.stringify(metadata),
    product,
    price,
    GRANT.toISOString(),
  ]);
  await pg.query(
    `INSERT INTO "CustomerSubscriptionHistory" ("userId","buzzType","startedAt") VALUES ($1,$2,$3)`,
    [id, slot, started.toISOString()]
  );
  if (closedRow)
    await pg.query(
      `INSERT INTO "CustomerSubscriptionHistory" ("userId","buzzType","startedAt","closedAt")
       VALUES ($1,$2,'2026-12-01','2027-01-01')`,
      [id, slot]
    );
  for (let i = 0; i < hearts; i++)
    await pg.query(
      `INSERT INTO "ImageReaction" ("userId","imageId",reaction) VALUES ($1,$2,'Heart')`,
      [id, i + 1]
    );
}

const run = (now: Date, overrides: Partial<MembershipWeek1Deps> = {}) =>
  runMembershipWeek1Nudge({
    read: db,
    write: db,
    now,
    getFlag: () => fake.flag,
    isOptOutShown: async () => true,
    queryClickhouse: async <T extends object>(query: string) => {
      if (fake.failing && query.includes(fake.failing)) throw new Error('clickhouse down');
      const rows = query.includes('Membership bonus')
        ? fake.earlier.map((userId) => ({ userId }))
        : query.includes('buzzTransactions')
        ? fake.spenders.map((userId) => ({ userId }))
        : query.includes('default.views')
        ? fake.activity
            .filter(([, day]) => GRANT.getTime() + day * DAY < now.getTime())
            .map(([userId, day]) => ({ userId, day }))
        : [];
      return rows as T[];
    },
    sendSystemNotices: async (input) => {
      if (fake.noticeError) throw fake.noticeError;
      fake.notices.push(input);
      const counts = { queued: 0, optedOut: 0, unknownUser: 0, inactiveUser: 0, alreadySent: 0 };
      counts[fake.bucket] = 1;
      return { sendId: input.sendId, mode: 'send', requested: 1, counts, samples: [], dropped: {} };
    },
    getThumbnails: async () => [{ id: 9, url: 'abc' }],
    sendEmail: async (data, userId) => {
      if (fake.emailError) throw fake.emailError;
      fake.emails.push({ ...data, userId });
    },
    ...overrides,
  });

const ledger = async () =>
  (
    await pg.query<{ userId: number; segment: string; variant: string; activeDays: number }>(
      `SELECT "userId", segment, variant, "activeDays" FROM "MembershipWeek1Enrollment" ORDER BY 1`
    )
  ).rows;
const enrolledIds = async () => (await ledger()).map((r) => r.userId);

describe('week-1 membership nudge', () => {
  it('enrols a first card membership and none of the excluded kinds', async () => {
    await member(1);
    await member(2, { product: 'code' });
    await member(3, { product: 'buzz' });
    await member(4, { slot: 'referral' });
    await member(5, { metadata: { membershipGiftId: 7 } });
    await member(6, { metadata: { modExtension: true } });
    await member(7, { price: 'year' });
    await member(8);
    await member(9, { closedRow: true });
    fake.earlier = [8];
    await run(onDay(1));
    expect(await ledger()).toEqual([
      { userId: 1, segment: 'new', variant: 'nudge', activeDays: 0 },
    ]);
  });

  it('enrols a renewed member who spent Buzz before and was idle on days 0-2', async () => {
    for (const id of [1, 2, 3]) await member(id, { renewal: true });
    fake.spenders = [1, 2]; // 3 spent nothing: passive, left out
    fake.activity = [
      [1, 3],
      [2, 1],
    ];
    await run(onDay(3));
    expect(await ledger()).toEqual([
      { userId: 1, segment: 'idle', variant: 'nudge', activeDays: 8 },
    ]);
    expect(fake.notices).toMatchObject([{ url: '/generate', userIds: [1] }]);
    expect(fake.emails).toMatchObject([{ kind: 'idle', userId: 1 }]);
  });

  it('treats a returning member with no Postgres history as renewing, not new', async () => {
    await member(1);
    await member(2);
    fake.earlier = [1];
    fake.spenders = [1, 2];
    await run(onDay(1), { enrolUntil: onDay(0) }); // a missed enrolment: 2 is too late on day 3
    await run(onDay(3));
    expect(await ledger()).toMatchObject([{ userId: 1, segment: 'idle' }]);
  });

  it('enrols nobody it could not check', async () => {
    await member(1);
    await member(2, { renewal: true });
    fake.spenders = [2];
    fake.failing = 'Membership bonus';
    await run(onDay(1));
    expect(await enrolledIds()).toEqual([]);
    fake.failing = 'default.reactions';
    await run(onDay(3));
    expect(await enrolledIds()).toEqual([]);
    fake.failing = null;
    await run(onDay(3));
    expect(await enrolledIds()).toEqual([2]);
  });

  it('sends the nudge arm its notice and email, and the control arm nothing', async () => {
    await member(1);
    await member(2);
    await run(onDay(1), { getFlag: (id) => rule(id === 2 ? 'control' : 'nudge') });
    expect((await ledger()).map((r) => r.variant)).toEqual(['nudge', 'control']);
    expect(fake.notices).toMatchObject([
      {
        type: 'membership-tip',
        mode: 'send',
        userIds: [1],
        url: '/user/user1/images?section=reactions&reactions=Heart',
      },
    ]);
    expect(fake.emails).toMatchObject([
      { userId: 1, to: 'u1@x.test', kind: 'new', images: [{ id: 9 }] },
    ]);
  });

  it('sends days 1, 3 and 5 once each, and one email, over a week of runs', async () => {
    await member(1);
    for (const day of [1, 1, 2, 3, 4, 5, 6, 7]) await run(onDay(day));
    expect(fake.notices.map((n) => n.sendId)).toEqual([
      'membership-week1-d1-1',
      'membership-week1-d3-1',
      'membership-week1-d5-1',
    ]);
    expect(fake.emails).toHaveLength(1);
  });

  it('stops at four active days', async () => {
    await member(1);
    await member(2);
    fake.activity = [0, 1, 2, 4].map((day) => [1, day]);
    for (const day of [1, 3, 5]) await run(onDay(day));
    expect(fake.notices.filter((n) => n.sendId.includes('-d5-')).map((n) => n.userIds)).toEqual([
      [2],
    ]);
    expect((await ledger())[0].activeDays).toBe(0b10111);
  });

  it('holds day 5 until the activity it depends on has been read', async () => {
    await member(1);
    await run(onDay(1));
    await run(onDay(3));
    fake.failing = 'default.pageViews';
    await run(onDay(5));
    expect(fake.notices).toHaveLength(2);
    fake.failing = null;
    await run(onDay(6));
    expect(fake.notices).toHaveLength(3);
  });

  it('gives a member with no hearts the email alone, pointing at the generator', async () => {
    await member(1, { hearts: 0 });
    await run(onDay(1));
    expect(fake.notices).toEqual([]);
    expect(fake.emails).toMatchObject([{ heartsPath: null, images: [] }]);
  });

  it('leaves out a member who opted out of the email, or turned the tips off', async () => {
    for (const id of [1, 2, 3]) await member(id);
    await pg.exec(`INSERT INTO "UserEmailNotificationOptOut" VALUES (1, 'membership-tip');
      INSERT INTO "UserNotificationSettings" VALUES (3, 'membership-tip')`);
    await run(onDay(1));
    expect(fake.emails.map((e) => e.userId)).toEqual([2]);
  });

  it('retries a rejected notice, counts alreadySent as sent, and never repeats a failed email', async () => {
    await member(1);
    fake.noticeError = new Error('notices down');
    await run(onDay(1));
    expect(fake.emails).toEqual([]);
    fake.noticeError = null;
    fake.bucket = 'alreadySent';
    fake.emailError = new Error('timeout');
    await run(onDay(2));
    fake.emailError = null;
    await run(onDay(2));
    expect(fake.notices).toHaveLength(1);
    expect(fake.emails).toEqual([]);
  });

  it('stops once the membership has ended', async () => {
    await member(1);
    await member(2);
    await run(onDay(1));
    await pg.exec(`UPDATE "CustomerSubscription" SET status = 'canceled' WHERE "userId" = 1`);
    await run(onDay(3));
    expect(fake.notices.filter((n) => n.sendId.includes('-d3-')).map((n) => n.userIds)).toEqual([
      [2],
    ]);
  });

  it.each([false, null])('sends nothing when the opt-out setting is hidden (%s)', async (shown) => {
    await member(1);
    await expect(run(onDay(1), { isOptOutShown: async () => shown })).rejects.toThrow(
      'membership-tips'
    );
    expect(await enrolledIds()).toEqual([]);
    expect(fake.notices).toEqual([]);
  });

  it('does nothing while the flag is off, and throws when it cannot be read', async () => {
    await member(1);
    fake.flag = { match: false, variantKey: null, segmentKeys: [] };
    expect(await run(onDay(1))).toEqual({ status: 'off' });
    fake.flag = null;
    await expect(run(onDay(1))).rejects.toThrow('could not be read');
    expect(await enrolledIds()).toEqual([]);
    expect(fake.notices).toEqual([]);
  });

  it('after enrolment ends, enrols nobody new and still sends day 3 to those enrolled', async () => {
    await member(1);
    await run(onDay(1));
    await member(2);
    await run(onDay(2), { enrolUntil: onDay(1) });
    await run(onDay(3), { enrolUntil: onDay(1) });
    expect(await enrolledIds()).toEqual([1]);
    expect(fake.notices.map((n) => n.sendId)).toContain('membership-week1-d3-1');
  });
});
