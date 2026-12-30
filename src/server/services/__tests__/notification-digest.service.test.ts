import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import type { NextApiRequest, NextApiResponse } from 'next';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnseenNotifications, UnseenNotificationsInput } from '@civitai/notifications';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { sendEmail } from '~/server/email/client';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as NotificationsClient from '~/server/notifications/client';
import type * as DetailFetchers from '~/server/notifications/detail-fetchers';
import type * as SilenceAges from '~/server/notifications/silence-check-ages';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';
import type * as FliptClient from '~/server/flipt/client';
import type * as ClickhouseClient from '~/server/clickhouse/client';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import { setEnv } from '~/__tests__/mocks/env.mock';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// Read when `server-domain` loads. Production's shape: civitai.red is the blue and the red host.
vi.hoisted(() => {
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_BLUE = 'civitai.red';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
});

// Replaced before anything is imported: the announcement list's memo keeps the `Date.now` it loads with.
const dateNow = vi.hoisted(() => {
  const real = Date.now;
  const control = { at: null as number | null };
  Date.now = () => control.at ?? real();
  return control;
});

const h = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
  kv: new Map<string, unknown>(),
  unseen: vi.fn(),
  isFlipt: vi.fn(),
  insert: vi.fn<(arg: unknown) => Promise<void>>(async () => undefined),
  populate: vi.fn<(items: unknown, reader: { browsingLevel?: number }) => Promise<undefined>>(
    async () => undefined
  ),
}));

vi.mock('~/server/email/client', () => ({ sendEmail: vi.fn(), isEmailConfigured: () => true }));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  dbKV: {
    get: async (key: string, defaultValue?: unknown) =>
      h.kv.has(key) ? h.kv.get(key) : defaultValue,
    set: async (key: string, value: unknown) => {
      h.kv.set(key, JSON.parse(JSON.stringify(value)));
    },
  },
}));
vi.mock('~/server/notifications/client', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsClient>()),
  notifications: { queryUnseenNotifications: h.unseen },
}));
// The digest renders from each row's own `details`, so the main-DB enrichment has nothing to add.
vi.mock('~/server/notifications/detail-fetchers', async (importOriginal) => ({
  ...(await importOriginal<typeof DetailFetchers>()),
  populateNotificationDetails: h.populate,
}));
vi.mock('~/server/notifications/silence-check-ages', async (importOriginal) => ({
  ...(await importOriginal<typeof SilenceAges>()),
  silenceCheckTypeAges: async () => [
    { type: 'new-comment', firstSeen: '2026-01-01T00:00:00.000Z' },
    { type: 'new-mention', firstSeen: '2026-01-01T00:00:00.000Z' },
  ],
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: h.isFlipt,
}));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  clickhouse: { insert: h.insert },
}));
// The real query, on this file's database.
vi.mock('@civitai/db-queries/hot-reads-5', async (importOriginal) => {
  const actual = await importOriginal<typeof HotReads5>();
  return {
    ...actual,
    listDismissedAnnouncementIds: (
      _: unknown,
      input: Parameters<typeof actual.listDismissedAnnouncementIds>[1]
    ) => actual.listDismissedAnnouncementIds(db, input),
  };
});
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof EndpointHelpers>()),
  PublicEndpoint: (handler: unknown) => handler,
}));

const { DIGEST_CURSOR_KEY, DIGEST_EXCLUDED_TYPES, DIGEST_ITEM_LIMIT, runMissedNotificationDigest } =
  await import('~/server/services/notification-digest.service');
const { getCurrentAnnouncements } = await import('~/server/services/announcement.service');
const { getEmailUnsubscribeUrl, optOutOfNotificationEmail } = await import(
  '~/server/services/notification-email.service'
);
const { MISSED_DIGEST_EMAIL_TYPE } = await import('~/server/notifications/missed-digest.constants');
const { DIGEST_EVENTS_TABLE, getDigestClickUrl, verifyDigestClick } = await import(
  '~/server/notifications/digest-tracking'
);
const { signEmailLink } = await import('~/server/services/notification-email.service');
const digestClick = (await import('~/pages/api/notifications/digest-click')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse
) => Promise<void>;
const { decode: decodeHtml } = await import('he');
const unsubscribe = (await import('~/pages/api/notifications/email-unsubscribe'))
  .default as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<void>;
const { getUserEmailSettings, toggleEmailSetting } = await import(
  '~/server/services/notification.service'
);

const MIGRATIONS = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations'
);
const migration = (dir: string) =>
  readFileSync(path.join(MIGRATIONS, dir, 'migration.sql'), 'utf8');

const NOW = new Date('2026-11-16T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const db = pgliteKysely(() => h.pg);

// [id, email, verified, deleted, moderator]
const USERS: Array<[number, string | null, boolean, boolean, boolean]> = [
  [1, 'one@example.com', true, false, false], // unseen notifications: emailed
  [2, 'two@example.com', true, false, false], // nothing unseen
  [3, 'three@example.com', true, false, false], // opted out of the digest
  [4, 'four@example.com', false, false, false], // address never verified
  [5, 'five@example.com', true, false, false], // turned every notification off
  [6, 'six@example.com', true, false, false], // sent a digest two days ago
  [7, 'seven@example.com', true, true, false], // deleted
  [8, null, false, false, false], // no address
  [9, 'nine@example.com', true, false, true], // sent one six and a half days ago; a moderator
];
// Users 1 and 2 entered the rollout a pass ago (their start floor, eight days back) and have not
// been sent one since; the "start floor" cases below delete these rows to start from a fresh enable.
const STARTED_AT = '2026-11-08 12:00:00';

const item = (id: number, message: string, type = 'system-message') => ({
  id,
  type,
  category: 'Other' as const,
  details: { message, url: `/images/${id}` },
  createdAt: daysAgo(1),
});

/** What the notifications app answers: users 1, 6 and 9 have unseen notifications. */
function unseenFor(input: UnseenNotificationsInput): UnseenNotifications[] {
  const all: UnseenNotifications[] = [
    {
      userId: 1,
      total: 14,
      floor: false,
      items: Array.from({ length: DIGEST_ITEM_LIMIT }, (_, i) => item(100 + i, `Reply #${i}`)),
    },
    { userId: 6, total: 1, floor: false, items: [item(200, 'Six')] },
    { userId: 9, total: 1, floor: false, items: [item(300, 'Nine')] },
  ];
  const asked = new Set(input.users.map((u) => u.userId));
  return all.filter((u) => asked.has(u.userId));
}

beforeAll(async () => {
  h.pg = new PGlite();
  await h.pg.exec(`
    CREATE TABLE "User" ("id" integer PRIMARY KEY, "email" text, "emailVerified" timestamp(3),
      "deletedAt" timestamp(3), "bannedAt" timestamp(3), "isModerator" boolean DEFAULT false,
      "browsingLevel" integer, "showNsfw" boolean,
      -- After the digest's default-on cutoff, so the fixture users get it unless they opt out; the
      -- "on for whom" cases set their own.
      "createdAt" timestamp(3) NOT NULL DEFAULT '2026-12-05 09:30:00');
    CREATE TABLE "UserNotificationSettings" ("id" serial PRIMARY KEY, "userId" integer NOT NULL,
      "type" text NOT NULL, "disabledAt" timestamp(3) NOT NULL DEFAULT now());
    CREATE TYPE "DomainColor" AS ENUM ('red', 'green', 'blue', 'all');
    CREATE TABLE "Announcement" ("id" integer PRIMARY KEY, "domain" "DomainColor"[] NOT NULL,
      "disabled" boolean NOT NULL DEFAULT false, "userId" integer, "profileOnly" boolean DEFAULT false,
      "startsAt" timestamp(3), "endsAt" timestamp(3));
    CREATE TABLE "AnnouncementDismissal" ("announcementId" integer, "userId" integer);
  `);
  await h.pg.exec(migration('20261203120000_user_email_notification_opt_out'));
  const raw = pgliteRaw(h.pg);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});

afterAll(async () => {
  await h.pg.close();
});

async function seed({ withDigestTable = true, withAnnouncementIds = true } = {}) {
  await h.pg.exec(`
    DROP TABLE IF EXISTS "UserNotificationDigest";
    TRUNCATE "UserEmailNotificationOptOut", "UserNotificationSettings";
    DELETE FROM "User";
  `);
  if (withDigestTable) await h.pg.exec(migration('20271117150000_user_notification_digest'));
  if (withDigestTable && withAnnouncementIds)
    await h.pg.exec(migration('20280202120000_digest_announcement_ids'));
  for (const [id, email, verified, deleted, moderator] of USERS)
    await h.pg.query(
      `INSERT INTO "User" (id, email, "emailVerified", "deletedAt", "isModerator") VALUES ($1, $2, $3, $4, $5)`,
      [id, email, verified ? '2026-01-01' : null, deleted ? '2026-06-01' : null, moderator]
    );
  await h.pg.query(`INSERT INTO "UserEmailNotificationOptOut" ("userId", type) VALUES (3, $1)`, [
    MISSED_DIGEST_EMAIL_TYPE,
  ]);
  await h.pg.exec(`
    INSERT INTO "UserNotificationSettings" ("userId", type, "disabledAt") VALUES
      (5, 'new-comment', '2026-06-01'), (5, 'new-mention', '2026-06-01'),
      (2, 'new-comment', '2026-06-01');
  `);
  if (withDigestTable)
    await h.pg.query(
      `INSERT INTO "UserNotificationDigest" ("userId", "lastSentAt") VALUES (6, $1), (9, $2), (1, $3), (2, $3)`,
      [
        daysAgo(2).toISOString().replace('Z', ''),
        daysAgo(6.5).toISOString().replace('Z', ''),
        STARTED_AT,
      ]
    );
}

let clock = NOW;
const run = (deps: Parameters<typeof runMissedNotificationDigest>[0] = {}) =>
  runMissedNotificationDigest({
    now: () => clock,
    sleep: async () => undefined,
    read: db,
    write: db,
    batchSize: 4,
    inRollout: async () => true,
    emailEnabled: async () => true,
    ...deps,
  });

/** The user's `UserNotificationDigest.lastSentAt` as UTC wall time, or null without a row. */
async function lastSentAt(userId: number): Promise<string | null> {
  const { rows } = await h.pg.query<{ at: string }>(
    `SELECT to_char("lastSentAt", 'YYYY-MM-DD HH24:MI:SS') AS at FROM "UserNotificationDigest" WHERE "userId" = $1`,
    [userId]
  );
  return rows[0]?.at ?? null;
}

/** The `notificationDigestEvents` rows written so far. */
type Insert = { table: string; values: Record<string, unknown>[] };
const rowsOf = (table: string) =>
  h.insert.mock.calls
    .map(([arg]) => arg as Insert)
    .filter((arg) => arg.table === table)
    .flatMap((arg) => arg.values);
const digestEvents = () => rowsOf('notificationDigestEvents');
const emailEvents = () => rowsOf('emailEvents');
const sendRows = () =>
  digestEvents()
    .filter((r) => r.event === 'send')
    .map((r) => [r.userId, r.itemCount, r.cycleStartedAt, r.sentAt])
    .sort();

const mailedTo = () =>
  vi
    .mocked(sendEmail)
    .mock.calls.map(([mail]) => mail.to)
    .sort();

beforeEach(async () => {
  clock = NOW;
  h.kv.clear();
  // The settings switch reads and writes plain opt-out rows through Prisma; run those on the same
  // tables, so the switch cases hold whichever client a write goes through.
  const optOuts = dbMock.dbWrite.userEmailNotificationOptOut;
  optOuts.findMany.mockImplementation(
    (async ({ where }: { where: { userId: number } }) =>
      (
        await h.pg.query(`SELECT type FROM "UserEmailNotificationOptOut" WHERE "userId" = $1`, [
          where.userId,
        ])
      ).rows) as never
  );
  optOuts.deleteMany.mockImplementation((async ({
    where,
  }: {
    where: { userId: number; type: { in: string[] } };
  }) => ({
    count:
      (
        await h.pg.query(
          `DELETE FROM "UserEmailNotificationOptOut" WHERE "userId" = $1 AND type = any($2::text[])`,
          [where.userId, where.type.in]
        )
      ).affectedRows ?? 0,
  })) as never);
  optOuts.createMany.mockImplementation((async ({
    data,
  }: {
    data: Array<{ userId: number; type: string }>;
  }) => {
    for (const row of data)
      await h.pg.query(
        `INSERT INTO "UserEmailNotificationOptOut" ("userId", type) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [row.userId, row.type]
      );
    return { count: data.length };
  }) as never);
  vi.mocked(sendEmail).mockReset();
  h.unseen.mockReset();
  h.unseen.mockImplementation(async (input: UnseenNotificationsInput) => unseenFor(input));
  h.isFlipt.mockReset();
  h.isFlipt.mockResolvedValue(false);
  h.insert.mockClear();
  await seed();
});

// `inRollout` runs after the page is read and before any send, so it stands in for a write
// made by someone else in between.
const between =
  (sqlText: string, params: unknown[] = []) =>
  async (id: number) => {
    if (id === 1) await h.pg.query(sqlText, params);
    return true;
  };

describe('who gets the weekly digest', () => {
  it('emails only users with unseen notifications, and counts every skip by its reason', async () => {
    const result = await run();
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(result).toMatchObject({
      idle: null,
      considered: 8,
      emailed: 2,
      failed: 0,
      cycleDone: true,
      skipped: {
        'no-verified-email': 2,
        'opted-out': 1,
        'not-in-rollout': 0,
        'all-notifications-off': 1,
        'first-pass': 0,
        'recently-sent': 1,
        'none-unseen': 1,
        unrenderable: 0,
      },
    });
  });

  it("renders each user's lines at that user's saved browsing level; none saved renders at 0", async () => {
    await h.pg.exec(`UPDATE "User" SET "browsingLevel" = 1, "showNsfw" = true WHERE id = 1`);
    h.populate.mockClear();
    await run();
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    // Users are sent in id order: 1 (PG only), then 9 (no saved level).
    expect(h.populate.mock.calls.map(([, reader]) => reader.browsingLevel)).toEqual([1, 0]);
  });

  it('a level lowered after the page was read: the lines render at the new level', async () => {
    await h.pg.exec(`UPDATE "User" SET "browsingLevel" = 31, "showNsfw" = true WHERE id = 1`);
    h.populate.mockClear();
    await run({
      inRollout: between(`UPDATE "User" SET "browsingLevel" = 1 WHERE id = 1`),
    });
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(h.populate.mock.calls.map(([, reader]) => reader.browsingLevel)).toEqual([1, 0]);
  });

  it('asks only about eligible users, leaves out the types already emailed, and never re-lists a sent item', async () => {
    await run();
    const asked = h.unseen.mock.calls.flatMap(
      ([input]) => (input as UnseenNotificationsInput).users
    );
    expect(asked.map((u) => u.userId).sort()).toEqual([1, 2, 9]);
    // A user never sent one starts a week back; a user sent one since starts where it left off.
    expect(asked.find((u) => u.userId === 1)!.since).toEqual(daysAgo(7));
    expect(asked.find((u) => u.userId === 9)!.since).toEqual(daysAgo(6.5));
    const excluded = (h.unseen.mock.calls[0]![0] as UnseenNotificationsInput).excludeTypes;
    expect(excluded).toContain('service-deal-requested');
    expect(excluded).toEqual(expect.arrayContaining(DIGEST_EXCLUDED_TYPES));
    expect(excluded).toContain('system-message');
  });

  describe('account activity only', () => {
    // The notifications app leaves out the asked-for types from the list and the count alike.
    const serve = (rows: UnseenNotifications[]) =>
      h.unseen.mockImplementation(async ({ users, excludeTypes }: UnseenNotificationsInput) => {
        const asked = new Set(users.map((u) => u.userId));
        return rows
          .filter((u) => asked.has(u.userId))
          .map((u) => {
            const items = u.items.filter((i) => !(excludeTypes ?? []).includes(i.type));
            return { ...u, items, total: u.total - (u.items.length - items.length) };
          })
          .filter((u) => u.total > 0);
      });
    const promo = (type: string) => item(1, 'Something new on Civitai', type);
    const follow = () => ({
      ...item(2, 'unused', 'followed-by'),
      details: { username: 'SampleFollower' },
    });
    const forUser1 = (items: UnseenNotifications['items']): UnseenNotifications => ({
      userId: 1,
      total: items.length,
      floor: false,
      items,
    });

    // Written out, not read from the constant: a type dropped from it must fail here.
    const NOT_ACCOUNT_ACTIVITY = [
      'civitai-features',
      'system-announcement',
      'system-message',
      'join-community',
      'event-reminder',
    ];
    it.each(NOT_ACCOUNT_ACTIVITY)(
      'a user whose only unseen item is %s gets no digest',
      async (type) => {
        serve([forUser1([promo(type)])]);
        await run();
        expect(mailedTo()).not.toContain('one@example.com');
      }
    );

    it('positive control: a user whose only unseen item is account activity gets a digest', async () => {
      serve([forUser1([follow()])]);
      await run();
      expect(mailedTo()).toContain('one@example.com');
    });

    it('lists and counts only the account item when an excluded one sits beside it', async () => {
      serve([forUser1([promo('civitai-features'), follow()])]);
      await run();
      const { html, text } = mailFor('one@example.com');
      expect(html).toContain('SampleFollower has followed you!');
      expect(html).not.toContain('Something new on Civitai');
      expect(text).toContain("You have 1 notification on Civitai you haven't seen.");
      expect(text).not.toContain('and 1 more');
    });
  });

  it('skips users outside the flag rollout before asking about them', async () => {
    const result = await run({ inRollout: async (id) => id !== 1 });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['not-in-rollout']).toBe(1);
    const asked = h.unseen.mock.calls.flatMap(
      ([input]) => (input as UnseenNotificationsInput).users
    );
    expect(asked.map((u) => u.userId)).not.toContain(1);
  });

  it('sends one per user per week: a second run that week does nothing, even from a lost cursor', async () => {
    await run();
    vi.mocked(sendEmail).mockReset();

    clock = new Date(NOW.getTime() + 3 * 60 * 60 * 1000);
    expect((await run()).idle).toBe('cycle-done');

    h.kv.delete(DIGEST_CURSOR_KEY);
    const rerun = await run();
    expect(rerun.emailed).toBe(0);
    expect(rerun.skipped['recently-sent']).toBe(3);
    expect(sendEmail).not.toHaveBeenCalled();

    // The next pass starts a week after the last one did (that was the lost-cursor rerun's).
    clock = new Date(NOW.getTime() + 8 * DAY);
    await run();
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com', 'six@example.com']);
  });

  it('sends nothing while the digest table is missing', async () => {
    await seed({ withDigestTable: false });
    const result = await run();
    expect(result.idle).toBe('table-missing');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('stops at the per-run send cap and the next run carries on from there', async () => {
    const first = await run({ maxSends: 1 });
    expect(first).toMatchObject({ emailed: 1, stopped: 'send-cap', cycleDone: false });
    expect(mailedTo()).toEqual(['one@example.com']);

    const second = await run({ maxSends: 1 });
    expect(second.emailed).toBe(1);
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
  });

  it('stops for the run budget before reading a page, not only before a send', async () => {
    const result = await run({ budgetMs: 0 });
    expect(result).toMatchObject({
      considered: 0,
      emailed: 0,
      stopped: 'budget',
      cycleDone: false,
    });
    expect(h.unseen).not.toHaveBeenCalled();
  });

  it('an opt-out written after the page was read still holds: it is re-read before the send', async () => {
    // The page is read first, then each user's rollout is checked: user 1 opts out in between.
    const result = await run({
      inRollout: async (id) => {
        if (id === 1)
          await h.pg.query(
            `INSERT INTO "UserEmailNotificationOptOut" ("userId", type) VALUES (1, $1)`,
            [MISSED_DIGEST_EMAIL_TYPE]
          );
        return true;
      },
    });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['opted-out']).toBe(2);
    expect(await lastSentAt(1)).toBe(STARTED_AT);
  });

  it('an address changed after the page was read: the digest goes to the new address', async () => {
    await run({ inRollout: between(`UPDATE "User" SET email = 'new@example.com' WHERE id = 1`) });
    expect(mailedTo()).toEqual(['new@example.com', 'nine@example.com']);
  });

  it('a user banned after the page was read is not emailed', async () => {
    const result = await run({
      inRollout: between(`UPDATE "User" SET "bannedAt" = '2026-11-16' WHERE id = 1`),
    });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['no-verified-email']).toBe(3);
  });

  it('a digest another run recorded after the page was read stops this run sending a second', async () => {
    const result = await run({
      inRollout: between(
        `UPDATE "UserNotificationDigest" SET "lastSentAt" = $1 WHERE "userId" = 1`,
        [NOW.toISOString().replace('Z', '')]
      ),
    });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['recently-sent']).toBe(2);
  });

  it('records the send as of when the unseen list was read, so nothing created during the send is lost', async () => {
    // The notifications app answers five minutes after the page's read time.
    h.unseen.mockImplementation(async (input: UnseenNotificationsInput) => {
      clock = new Date(clock.getTime() + 5 * 60 * 1000);
      return unseenFor(input);
    });
    const pageReadAt = NOW.toISOString().replace('Z', '');
    await run();
    const rows = await h.pg.query<{ ok: boolean }>(
      `SELECT "lastSentAt" = $1::timestamp AS ok FROM "UserNotificationDigest" WHERE "userId" = 1`,
      [pageReadAt]
    );
    expect(rows.rows).toEqual([{ ok: true }]);
  });

  it('a failed send is not recorded, so the user is tried again on the next pass', async () => {
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('boom'));
    const result = await run();
    expect(result.failed).toBe(1);
    // User 1 failed (first in id order): its row is back at its start floor, so the next pass
    // tries it again; 9 was sent.
    expect(await lastSentAt(1)).toBe(STARTED_AT);
    expect(await lastSentAt(9)).toBe('2026-11-16 12:00:00');
  });
});

const askedUsers = () =>
  h.unseen.mock.calls.flatMap(([input]) => (input as UnseenNotificationsInput).users);

describe('the start floor: no digest lists a notification from before the user was enabled', () => {
  // Users 1 and 2 have never been in the rollout: no UserNotificationDigest row, as on a fresh
  // enable. User 1 has a backlog of 14 unseen notifications.
  beforeEach(async () => {
    await h.pg.exec(`DELETE FROM "UserNotificationDigest" WHERE "userId" IN (1, 2)`);
  });

  it('the first run after enable sends nothing for the backlog: it records the floor instead', async () => {
    const result = await run();
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['first-pass']).toBe(2);
    // Never asked about: the backlog is not even read.
    expect(askedUsers().map((u) => u.userId)).toEqual([9]);
    expect(await lastSentAt(1)).toBe('2026-11-16 12:00:00');
    expect(await lastSentAt(2)).toBe('2026-11-16 12:00:00');
  });

  it("the next digest's window starts at the floor, even when the week-back window starts earlier", async () => {
    await run();
    // A pass started early (its cursor deleted) six and a half days later: the week-back window
    // would start 2026-11-16T00:00Z, before the floor.
    h.kv.delete(DIGEST_CURSOR_KEY);
    h.unseen.mockClear();
    clock = new Date('2026-11-23T00:00:00.000Z');
    await run();
    const asked = askedUsers();
    expect(asked.find((u) => u.userId === 1)!.since).toEqual(new Date('2026-11-16T12:00:00.000Z'));
    expect(mailedTo()).toContain('one@example.com');
  });

  it('each user gets their own floor when the rollout reaches them: a later stage does not inherit the backlog', async () => {
    await h.pg.exec(`DELETE FROM "UserNotificationDigest"`);
    // Stage 1: user 1 only.
    await run({ inRollout: async (id) => id === 1 });
    expect(mailedTo()).toEqual([]);
    expect(await lastSentAt(1)).toBe('2026-11-16 12:00:00');
    expect(await lastSentAt(9)).toBeNull();

    // Stage 2, the next pass a week later: user 9 joins with a backlog of its own.
    clock = new Date('2026-11-23T12:00:00.000Z');
    h.unseen.mockClear();
    await run({ inRollout: async (id) => id === 1 || id === 9 });
    expect(mailedTo()).toEqual(['one@example.com']);
    expect(askedUsers()).toEqual([{ userId: 1, since: new Date('2026-11-16T12:00:00.000Z') }]);
    expect(await lastSentAt(9)).toBe('2026-11-23 12:00:00');

    // Stage 2's next pass: user 9's first digest starts at its own floor, not at user 1's.
    vi.mocked(sendEmail).mockReset();
    h.unseen.mockClear();
    clock = new Date('2026-11-30T12:00:00.000Z');
    await run({ inRollout: async (id) => id === 1 || id === 9 });
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(askedUsers().find((u) => u.userId === 9)!.since).toEqual(
      new Date('2026-11-23T12:00:00.000Z')
    );
  });

  it('a user outside the rollout gets no floor, so their floor is when they join, not when the job first saw them', async () => {
    await run({ inRollout: async () => false });
    expect(await lastSentAt(1)).toBeNull();
  });

  it('a floor row another run wrote first is kept, and that user is not sent to this pass', async () => {
    const result = await run({
      inRollout: between(
        `INSERT INTO "UserNotificationDigest" ("userId", "lastSentAt") VALUES (1, '2026-11-16 11:00:00')`
      ),
    });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(await lastSentAt(1)).toBe('2026-11-16 11:00:00');
    expect(result.skipped['first-pass']).toBe(1);
  });
});

describe('with the flag off for everyone', () => {
  it('a whole pass emails nobody, writes no rows, reads no notifications and finishes', async () => {
    await h.pg.exec(`DELETE FROM "UserNotificationDigest"`);
    const result = await run({ inRollout: async () => false });
    expect(result).toMatchObject({ emailed: 0, failed: 0, cycleDone: true, stopped: null });
    expect(result.skipped['not-in-rollout']).toBe(5);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(h.unseen).not.toHaveBeenCalled();
    const { rows } = await h.pg.query(`SELECT 1 FROM "UserNotificationDigest"`);
    expect(rows).toHaveLength(0);
  });
});

describe('the Flipt evaluation', () => {
  it("passes the user's id and moderator bit as context, so a userId or moderators segment can match", async () => {
    // A segment on the context: moderators only, as the moderators segment matches.
    h.isFlipt.mockImplementation(
      async (_flag: string, _entityId?: string, context?: Record<string, string>) =>
        context?.isModerator === 'true'
    );
    await run({ inRollout: undefined });
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(h.isFlipt).toHaveBeenCalledWith('missed-notification-digest', '9', {
      userId: '9',
      isModerator: 'true',
    });
    expect(h.isFlipt).toHaveBeenCalledWith('missed-notification-digest', '1', {
      userId: '1',
      isModerator: 'false',
    });
  });
});

describe('the type ages the silence check reads', () => {
  it('are the earliest disabledAt per asked type, from the real grouped read', async () => {
    // The suite mocks this module; this case runs the real query against the seeded rows.
    const { silenceCheckTypeAges } = await vi.importActual<typeof SilenceAges>(
      '~/server/notifications/silence-check-ages'
    );
    dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(h.pg).queryRaw as never);
    // Earlier than the seeded 2026-06-01 rows, so a max() or a first-row read gives other values.
    await h.pg.exec(`
      INSERT INTO "UserNotificationSettings" ("userId", type, "disabledAt") VALUES
        (9, 'new-comment', '2026-03-04 05:06:07'),
        (6, 'new-mention', '2026-04-05 06:07:08'),
        (6, 'new-like', '2026-01-01 00:00:00');
    `);
    const ages = await silenceCheckTypeAges(['new-comment', 'new-mention', 'new-follow']);
    // 'new-like' was not asked for; 'new-follow' was, but nobody has switched it off.
    expect([...ages].sort((a, b) => a.type.localeCompare(b.type))).toEqual([
      { type: 'new-comment', firstSeen: '2026-03-04T05:06:07.000Z' },
      { type: 'new-mention', firstSeen: '2026-04-05T06:07:08.000Z' },
    ]);
  });
});

describe('the notification-email kill switch', () => {
  it('with the switch off a run sends nothing and leaves the pass where it was', async () => {
    const result = await run({ emailEnabled: async () => false });
    expect(result).toMatchObject({ idle: 'email-disabled', considered: 0, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(h.unseen).not.toHaveBeenCalled();
    expect(h.kv.has(DIGEST_CURSOR_KEY)).toBe(false);
  });

  it('turned off mid-run, the run stops at its next send; turned back on, the next run carries on', async () => {
    let enabled = true;
    vi.mocked(sendEmail).mockImplementation(async () => {
      enabled = false;
      return undefined as never;
    });
    const first = await run({ emailEnabled: async () => enabled });
    expect(first).toMatchObject({ emailed: 1, stopped: 'email-disabled', cycleDone: false });
    expect(mailedTo()).toEqual(['one@example.com']);

    enabled = true;
    vi.mocked(sendEmail).mockReset();
    const second = await run({ emailEnabled: async () => enabled });
    expect(second.emailed).toBe(1);
    expect(mailedTo()).toEqual(['nine@example.com']);
  });

  it('by default it reads the notification-email-enabled KeyValue row', async () => {
    const { clearNotificationEmailEnabledCache } = await import(
      '~/server/services/notification-email.service'
    );
    clearNotificationEmailEnabledCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      key: 'notification-email-enabled',
      value: false,
    } as never);
    const off = await run({ emailEnabled: undefined });
    expect(off.idle).toBe('email-disabled');
    expect(sendEmail).not.toHaveBeenCalled();

    clearNotificationEmailEnabledCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      key: 'notification-email-enabled',
      value: true,
    } as never);
    const on = await run({ emailEnabled: undefined });
    expect(on.emailed).toBe(2);
    clearNotificationEmailEnabledCache();
  });
});

const mailFor = (to: string) =>
  vi
    .mocked(sendEmail)
    .mock.calls.map(([m]) => m)
    .find((m) => m.to === to)!;

describe('the digest email', () => {
  /** Each tracked link in the html, as the click it records. */
  const clicksIn = (html: string) =>
    [...html.matchAll(/href="([^"]+)"/g)]
      .map(([, href]) => new URL(decodeHtml(href!)))
      .filter((url) => url.pathname === '/api/notifications/digest-click')
      .map((url) => verifyDigestClick(Object.fromEntries(url.searchParams)));

  it('lists the newest ten with "and N more", and links each item and the notifications page', async () => {
    await run();
    const mail = mailFor('one@example.com');
    expect(mail.subject).toBe("You have 14 notifications you haven't seen");
    expect(mail.text).toContain(
      '- Reply #0\n  http://localhost:3000/api/notifications/digest-click?u=1&'
    );
    expect(mail.text).toContain('- Reply #9');
    expect(mail.text).toContain('and 4 more');
    expect(mail.text).toContain(
      'See all notifications: http://localhost:3000/api/notifications/digest-click?u=1&'
    );
    expect(mail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(mail.headers?.['List-Unsubscribe']).toContain(`t=${MISSED_DIGEST_EMAIL_TYPE}`);
  });

  it("each link is signed for the user, the pass, the send and the item's place, and leads to the item", async () => {
    await run();
    const mail = mailFor('one@example.com');
    // The send id the links carry is the one the message goes out with.
    expect(mail.sendId).toMatch(/^[0-9a-f-]{36}$/);
    const pass = {
      userId: 1,
      cycleStartedAt: NOW,
      notificationType: 'system-message',
      sendId: mail.sendId,
    };
    expect(clicksIn(mail.html)).toEqual([
      ...Array.from({ length: DIGEST_ITEM_LIMIT }, (_, i) => ({
        ...pass,
        position: i + 1,
        to: `/images/${100 + i}`,
      })),
      // the "See all notifications" button
      { ...pass, position: 0, notificationType: '', to: '/user/notifications' },
    ]);
    // Nine's links are signed for nine: a link is never shared between recipients.
    expect(clicksIn(mailFor('nine@example.com').html).map((c) => c?.userId)).toEqual([9, 9]);
  });

  it('a link off the site is left as it is', async () => {
    h.unseen.mockImplementation(async () => [
      {
        userId: 1,
        total: 1,
        floor: false,
        items: [
          {
            ...item(100, 'Elsewhere'),
            details: { message: 'Elsewhere', url: 'https://elsewhere.example/x' },
          },
        ],
      },
    ]);
    await run();
    const { html } = mailFor('one@example.com');
    expect(html).toContain('href="https://elsewhere.example/x"');
    expect(clicksIn(html).map((c) => c?.position)).toEqual([0]);
  });

  it('a one-click unsubscribe turns the digest off for that user', async () => {
    const query = Object.fromEntries(
      new URL(getEmailUnsubscribeUrl(1, MISSED_DIGEST_EMAIL_TYPE)).searchParams
    );
    let status = 0;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      setHeader: () => res,
      send: () => res,
    } as unknown as NextApiResponse;
    await unsubscribe(
      { method: 'POST', query, body: {}, headers: {} } as unknown as NextApiRequest,
      res
    );
    expect(status).toBe(200);

    const result = await run();
    expect(mailedTo()).toEqual(['nine@example.com']);
    expect(result.skipped['opted-out']).toBe(2);
  });
});

describe('on for whom: older accounts opt in, newer accounts opt out', () => {
  // Literal, not imported: these are what is stored, so a change to either is a data change.
  const OPT_IN = 'missed-notification-digest-opt-in';
  const OPT_OUT = 'missed-notification-digest';
  // The cutoff is 2026-12-01 01:00:00 UTC. User 1 (unseen notifications, a start floor a pass ago)
  // is the subject; nine is always emailed and is the control that the run sent at all.
  const BEFORE = '2025-06-14 08:00:00';
  const JUST_BEFORE = '2026-12-01 00:59:59.999';
  const AT_CUTOFF = '2026-12-01 01:00:00';
  const AFTER = '2027-02-03 17:45:00';

  const createdAt = (at: string) =>
    h.pg.query(`UPDATE "User" SET "createdAt" = $1 WHERE id = 1`, [at]);
  const addRow = (type: string) =>
    h.pg.query(`INSERT INTO "UserEmailNotificationOptOut" ("userId", type) VALUES (1, $1)`, [type]);
  const rowsOf1 = async () =>
    (
      await h.pg.query<{ type: string }>(
        `SELECT type FROM "UserEmailNotificationOptOut" WHERE "userId" = 1 ORDER BY type`
      )
    ).rows.map((r) => r.type);
  /** What the settings switch shows for user 1. */
  const switchOn = async () => (await getUserEmailSettings({ userId: 1 })).includes(OPT_OUT);
  /** Whether a fresh run emails user 1, after clearing what the last run sent. */
  const emailsOne = async () => {
    // A fresh pass: the last run's cursor said the pass was done.
    h.kv.clear();
    vi.mocked(sendEmail).mockReset();
    await h.pg.query(
      `UPDATE "UserNotificationDigest" SET "lastSentAt" = $1 WHERE "userId" IN (1, 9)`,
      [STARTED_AT]
    );
    await run();
    const to = mailedTo();
    expect(to).toContain('nine@example.com');
    return to.includes('one@example.com');
  };
  const unsubscribeOne = async () => {
    const query = Object.fromEntries(new URL(getEmailUnsubscribeUrl(1, OPT_OUT)).searchParams);
    let status = 0;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      setHeader: () => res,
      send: () => res,
    } as unknown as NextApiResponse;
    await unsubscribe(
      { method: 'POST', query, body: {}, headers: {} } as unknown as NextApiRequest,
      res
    );
    expect(status).toBe(200);
  };

  it.each([
    ['created long before the cutoff', BEFORE],
    ['created a millisecond before the cutoff', JUST_BEFORE],
  ])('an account %s with no row is off: not emailed, and the switch shows off', async (_, at) => {
    await createdAt(at);
    expect(await emailsOne()).toBe(false);
    expect(await switchOn()).toBe(false);
  });

  it.each([
    ['created exactly at the cutoff', AT_CUTOFF],
    ['created after the cutoff', AFTER],
  ])('an account %s with no row is on: emailed, and the switch shows on', async (_, at) => {
    await createdAt(at);
    expect(await emailsOne()).toBe(true);
    expect(await switchOn()).toBe(true);
  });

  it('an older account with no row is skipped on the page read: never asked about or looked up', async () => {
    // The page read is what keeps an older account with no opt-in row out of the rollout check and
    // the unseen query; the re-read before a send would also stop the email, but only after that
    // work.
    await createdAt(BEFORE);
    const asked: number[] = [];
    const result = await run({
      inRollout: async (id) => {
        asked.push(id);
        return true;
      },
    });
    expect(asked).toEqual([2, 5, 6, 9]);
    const looked = h.unseen.mock.calls.flatMap(([input]) =>
      (input as UnseenNotificationsInput).users.map((u) => u.userId)
    );
    expect(looked).not.toContain(1);
    expect(result.skipped['opted-out']).toBe(2);
  });

  it('with every older account reached, everyone who opted out is still off', async () => {
    h.isFlipt.mockResolvedValue(true);
    await h.pg.query(`UPDATE "User" SET "createdAt" = $1`, [BEFORE]);
    const result = await run();
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(result.skipped['opted-out']).toBe(1);
    expect(h.isFlipt.mock.calls.map(([, id]) => id)).not.toContain('3');
  });

  describe('once the older-accounts rollout reaches the account', () => {
    beforeEach(async () => {
      await createdAt(BEFORE);
      h.isFlipt.mockImplementation(
        async (flag: string, entityId: string) =>
          flag === 'missed-notification-digest-older-accounts' && entityId === '1'
      );
    });

    it('it is on without a row: emailed, and the switch shows on', async () => {
      expect(await emailsOne()).toBe(true);
      expect(await switchOn()).toBe(true);
    });

    it('an opt-out from before or after stays off, and the one-click unsubscribe still works', async () => {
      await addRow(OPT_OUT);
      expect(await emailsOne()).toBe(false);
      expect(await switchOn()).toBe(false);
      await h.pg.exec(`DELETE FROM "UserEmailNotificationOptOut" WHERE "userId" = 1`);
      await unsubscribeOne();
      expect(await rowsOf1()).toEqual([OPT_OUT]);
      expect(await emailsOne()).toBe(false);
    });

    it('its first pass sends nothing', async () => {
      await h.pg.exec(`DELETE FROM "UserNotificationDigest" WHERE "userId" = 1`);
      await run();
      expect(mailedTo()).toEqual(['nine@example.com']);
      expect(await lastSentAt(1)).toBe('2026-11-16 12:00:00');
    });
  });

  it('an older account with an opt-in row is on', async () => {
    await createdAt(BEFORE);
    await addRow(OPT_IN);
    expect(await emailsOne()).toBe(true);
    expect(await switchOn()).toBe(true);
  });

  it('an older account that opted out before stays off, and can turn it on and off from the switch', async () => {
    await createdAt(BEFORE);
    await addRow(OPT_OUT);
    expect(await emailsOne()).toBe(false);
    expect(await switchOn()).toBe(false);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: true });
    expect(await rowsOf1()).toEqual([OPT_IN]);
    expect(await switchOn()).toBe(true);
    expect(await emailsOne()).toBe(true);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: false });
    expect(await rowsOf1()).toEqual([OPT_OUT]);
    expect(await switchOn()).toBe(false);
    expect(await emailsOne()).toBe(false);
  });

  it('a newer account with an opt-out row is off, and can turn it back on from the switch', async () => {
    await createdAt(AFTER);
    await addRow(OPT_OUT);
    expect(await emailsOne()).toBe(false);
    expect(await switchOn()).toBe(false);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: true });
    expect(await switchOn()).toBe(true);
    expect(await emailsOne()).toBe(true);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: false });
    expect(await switchOn()).toBe(false);
    expect(await emailsOne()).toBe(false);
  });

  it.each([
    ['an older account that opted in', BEFORE, true],
    ['a newer account', AFTER, false],
  ])('the one-click unsubscribe turns it off for %s', async (_, at, optedIn) => {
    await createdAt(at);
    if (optedIn) await addRow(OPT_IN);
    expect(await switchOn()).toBe(true);

    await unsubscribeOne();
    expect(await rowsOf1()).toEqual([OPT_OUT]);
    expect(await switchOn()).toBe(false);
    expect(await emailsOne()).toBe(false);
  });

  it('an unsubscribe by an older account that was already off counts no unsubscribe', async () => {
    await createdAt(BEFORE);
    await unsubscribeOne();
    expect(await rowsOf1()).toEqual([OPT_OUT]);
    expect(digestEvents().filter((r) => r.event === 'unsubscribe')).toEqual([]);

    // Control: once opted in, the same link counts one.
    await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: true });
    await unsubscribeOne();
    expect(
      digestEvents()
        .filter((r) => r.event === 'unsubscribe')
        .map((r) => r.userId)
    ).toEqual([1]);
  });

  it('one switch call with the digest and another email type writes each its own rows', async () => {
    const DEAL = 'service-deal-requested';
    await createdAt(BEFORE);
    await addRow(OPT_IN);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT, DEAL], enabled: false });
    expect(await rowsOf1()).toEqual([OPT_OUT, DEAL]);
    expect(await switchOn()).toBe(false);

    await toggleEmailSetting({ userId: 1, type: [OPT_OUT, DEAL], enabled: true });
    expect(await rowsOf1()).toEqual([OPT_IN]);
    expect(await switchOn()).toBe(true);
    expect(await getUserEmailSettings({ userId: 1 })).toContain(DEAL);
  });

  it('two unsubscribes racing from an account that was on: both read on, only one reports turning it off', async () => {
    // A gate on the digest-state read holds each call until BOTH have read, so both see "on" before
    // either writes: the race is forced, not left to statement order.
    await createdAt(AFTER);
    const raw = pgliteRaw(h.pg);
    const readOn: boolean[] = [];
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      ...args: Parameters<typeof raw.queryRaw>
    ) => {
      const rows = (await raw.queryRaw(...args)) as Array<Record<string, unknown>>;
      if (rows.length === 1 && 'optedIn' in rows[0]!) {
        readOn.push(rows[0]!.optedOut === false);
        if (readOn.length === 2) release();
        await bothRead;
      }
      return rows;
    }) as never);
    let turnedOff: boolean[];
    try {
      // The service call the endpoint gates its unsubscribe event on. Its return value is asserted,
      // not the endpoint's events: run on its own, this file recorded ONE event row even when both
      // racers returned true (cause not established), so an event count cannot see the bug.
      turnedOff = await Promise.all([
        optOutOfNotificationEmail(1, OPT_OUT),
        optOutOfNotificationEmail(1, OPT_OUT),
      ]);
    } finally {
      dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
    }
    expect(readOn).toEqual([true, true]);
    expect([...turnedOff].sort()).toEqual([false, true]);
    expect(await rowsOf1()).toEqual([OPT_OUT]);

    // Sequential stand-in: a later unsubscribe link from the now-off account counts nothing.
    await unsubscribeOne();
    expect(digestEvents().filter((r) => r.event === 'unsubscribe')).toEqual([]);
  });

  it('an opt-out row wins over an opt-in row', async () => {
    await createdAt(BEFORE);
    await addRow(OPT_IN);
    await addRow(OPT_OUT);
    expect(await emailsOne()).toBe(false);
    expect(await switchOn()).toBe(false);
  });

  it('an older account that opted in and then opts out after the page was read is not sent', async () => {
    await createdAt(BEFORE);
    await addRow(OPT_IN);
    await run({
      inRollout: async (id) => {
        if (id === 1) await toggleEmailSetting({ userId: 1, type: [OPT_OUT], enabled: false });
        return true;
      },
    });
    expect(mailedTo()).toEqual(['nine@example.com']);
  });
});

describe('the digest link positions', () => {
  it("every item position stays below the rewritten links' first position", async () => {
    const { DIGEST_REWRITTEN_LINKS_FROM } = await import(
      '~/server/email/templates/missedNotificationsDigest.email'
    );
    expect(DIGEST_ITEM_LIMIT).toBeLessThan(DIGEST_REWRITTEN_LINKS_FROM);
  });
});

describe('the measurement rows', () => {
  const unsubscribeVia = async (url: string) => {
    const res = {
      status: () => res,
      setHeader: () => res,
      send: () => res,
    } as unknown as NextApiResponse;
    const query = Object.fromEntries(new URL(url).searchParams);
    await unsubscribe(
      { method: 'POST', query, body: {}, headers: {} } as unknown as NextApiRequest,
      res
    );
  };

  it('records one send row per digest sent, with the pass, the send time and the item count', async () => {
    await run();
    const pass = '2026-11-16 12:00:00.000';
    expect(sendRows()).toEqual([
      [1, DIGEST_ITEM_LIMIT, pass, pass],
      [9, 1, pass, pass],
    ]);
  });

  it('tags every digest send for emailEvents: its template, lifecycle, the pass and the user', async () => {
    await run();
    const tags = vi
      .mocked(sendEmail)
      .mock.calls.map(([mail]) => mail.tags)
      .sort((a, b) => (a.userId ?? 0) - (b.userId ?? 0));
    const pass = { template: 'missedNotificationsDigest', mailClass: 'lifecycle' };
    expect(tags).toEqual([
      { ...pass, campaign: '2026-11-16T12:00:00.000Z', userId: 1 },
      { ...pass, campaign: '2026-11-16T12:00:00.000Z', userId: 9 },
    ]);
  });

  it('records no send row for a start floor, a skip or a failed send', async () => {
    // One is a fresh start (floor); nine's send fails; everyone else is skipped.
    await h.pg.exec(`DELETE FROM "UserNotificationDigest" WHERE "userId" = 1`);
    vi.mocked(sendEmail).mockRejectedValue(new Error('rejected'));
    const result = await run();
    expect(result.skipped['first-pass']).toBe(1);
    expect(result.failed).toBe(1);
    expect(digestEvents()).toEqual([]);
  });

  it("an unsubscribe from a digest counts once, against the email's pass", async () => {
    await run();
    // The List-Unsubscribe header is `<url>`.
    const url = String(mailFor('one@example.com').headers!['List-Unsubscribe']).slice(1, -1);
    await unsubscribeVia(url);
    await unsubscribeVia(url);
    expect(digestEvents().filter((r) => r.event === 'unsubscribe')).toEqual([
      expect.objectContaining({ userId: 1, cycleStartedAt: '2026-11-16 12:00:00.000' }),
    ]);
    // And once in emailEvents, against the send the email went out as.
    expect(emailEvents()).toEqual([
      {
        time: expect.any(String),
        event: 'unsubscribe',
        sendId: mailFor('one@example.com').sendId,
        template: 'missedNotificationsDigest',
        mailClass: 'lifecycle',
        campaign: '',
        variant: '',
        userId: 1,
        position: 0,
        userAgent: '',
      },
    ]);
  });
});

describe('the digest click endpoint', () => {
  const CYCLE = NOW;
  const click = {
    userId: 42,
    cycleStartedAt: CYCLE,
    position: 3,
    notificationType: 'new-comment',
    to: '/images/7?tab=comments#c9',
  };
  const queryOf = (url: string) => Object.fromEntries(new URL(url).searchParams);
  async function call(query: Record<string, string>, method = 'GET') {
    let location: string | undefined;
    let status = 0;
    let insertsAtRedirect = -1;
    const res = {
      setHeader: () => res,
      redirect(code: number, to: string) {
        status = code;
        location = to;
        insertsAtRedirect = h.insert.mock.calls.length;
        return res;
      },
    } as unknown as NextApiResponse;
    await digestClick(
      // No session or cookie: the user comes from the link.
      { method, query, headers: { 'user-agent': 'TestMail/1.0' } } as unknown as NextApiRequest,
      res
    );
    return { status, location, insertsAtRedirect };
  }

  const insertedRows = () =>
    h.insert.mock.calls.flatMap(([arg]) => (arg as { values: Record<string, unknown>[] }).values);

  it('records the click for the user and pass in the link, then redirects to the item', async () => {
    const result = await call(queryOf(getDigestClickUrl(click)));
    expect(result).toEqual({
      status: 302,
      location: '/images/7?tab=comments#c9',
      insertsAtRedirect: 1,
    });
    expect(h.insert.mock.calls[0]![0]).toMatchObject({ table: DIGEST_EVENTS_TABLE });
    expect(insertedRows()).toEqual([
      expect.objectContaining({
        event: 'click',
        userId: 42,
        cycleStartedAt: '2026-11-16 12:00:00.000',
        position: 3,
        notificationType: 'new-comment',
        userAgent: 'TestMail/1.0',
        itemCount: 0,
      }),
    ]);
  });

  it('a link carrying the send id is also an emailEvents click, against that send', async () => {
    const sendId = '1d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const result = await call(queryOf(getDigestClickUrl({ ...click, sendId })));
    expect(result).toEqual({
      status: 302,
      location: '/images/7?tab=comments#c9',
      insertsAtRedirect: 2,
    });
    expect(digestEvents()).toEqual([
      expect.objectContaining({ event: 'click', userId: 42, position: 3 }),
    ]);
    expect(emailEvents()).toEqual([
      {
        time: expect.any(String),
        event: 'click',
        sendId,
        template: 'missedNotificationsDigest',
        mailClass: 'lifecycle',
        campaign: '2026-11-16T12:00:00.000Z',
        variant: '',
        userId: 42,
        position: 3,
        userAgent: 'TestMail/1.0',
      },
    ]);
    expect(verifyDigestClick(queryOf(getDigestClickUrl({ ...click, sendId })))).toEqual({
      ...click,
      sendId,
    });
  });

  it.each([
    ['another send', { e: '2d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f' }],
    ['no send at all', { e: undefined }],
    ['a malformed send', { e: 'not-a-uuid' }],
  ])('a link with its send id edited to %s records nothing', async (_, edit) => {
    const sendId = '1d2e3f40-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const query: Record<string, string | undefined> = {
      ...queryOf(getDigestClickUrl({ ...click, sendId })),
      ...edit,
    };
    if (query.e === undefined) delete query.e;
    const result = await call(query as Record<string, string>);
    expect(result).toMatchObject({ status: 302, location: '/user/notifications' });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('a link from before send ids (none in it) still records the digest click, and no emailEvents row', async () => {
    const result = await call(queryOf(getDigestClickUrl(click)));
    expect(result.location).toBe('/images/7?tab=comments#c9');
    expect(digestEvents()).toHaveLength(1);
    expect(emailEvents()).toEqual([]);
  });

  it('a HEAD (a link checker) redirects but records nothing', async () => {
    const result = await call(queryOf(getDigestClickUrl(click)), 'HEAD');
    expect(result.location).toBe('/images/7?tab=comments#c9');
    expect(h.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['another user', { u: '43' }],
    ['another pass', { c: String(CYCLE.getTime() + 1) }],
    ['another position', { p: '1' }],
    ['another type', { n: 'new-mention' }],
    ['another destination', { to: '/images/8' }],
    ['a forged signature', { s: '0'.repeat(32) }],
    ['no signature', { s: '' }],
  ])(
    'a link edited to name %s records nothing and lands on the notifications page',
    async (_, edit) => {
      const result = await call({ ...queryOf(getDigestClickUrl(click)), ...edit });
      expect(result).toMatchObject({ status: 302, location: '/user/notifications' });
      expect(h.insert).not.toHaveBeenCalled();
    }
  );

  it('a link with nothing in it lands on the notifications page', async () => {
    expect(await call({})).toMatchObject({ status: 302, location: '/user/notifications' });
    expect(h.insert).not.toHaveBeenCalled();
  });

  // Signed with the real key, so only the destination check stands between the link and an
  // off-site redirect.
  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example/x',
    '\\\\evil.example',
    '/.//evil.example/x',
    '/a/..//evil.example',
    '/\t/evil.example',
    'javascript:alert(1)',
    'evil.example',
  ])('never redirects off the site, even for a validly signed %j', async (to) => {
    const fields = [42, CYCLE.getTime(), 3, 'new-comment', to];
    const s = signEmailLink(`notification-digest-click:${JSON.stringify(fields)}`);
    const result = await call({
      u: '42',
      c: String(CYCLE.getTime()),
      p: '3',
      n: 'new-comment',
      to,
      s,
    });
    expect(result).toMatchObject({ status: 302, location: '/user/notifications' });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('a failed insert still redirects to the item', async () => {
    h.insert.mockRejectedValueOnce(new Error('table missing'));
    const result = await call(queryOf(getDigestClickUrl(click)));
    expect(result).toMatchObject({ status: 302, location: '/images/7?tab=comments#c9' });
  });
});

describe('homepage announcements in the digest', () => {
  type Row = {
    id: number;
    title: string;
    domain: string[];
    startsAt: Date;
    createdAt: Date;
    endsAt: Date | null;
    metadata: Record<string, unknown>;
    targets: number[];
  };
  let rows: Row[] = [];
  let minute = 0;

  async function announce(id: number, over: Partial<Row> = {}) {
    const startsAt = over.startsAt ?? daysAgo(1);
    const row: Row = {
      id,
      title: `Announcement ${id}`,
      domain: ['all'],
      createdAt: startsAt,
      endsAt: null,
      metadata: { actions: [{ type: 'button', link: `/events/${id}`, linkText: 'Go' }] },
      targets: [],
      ...over,
      startsAt,
    };
    rows.push(row);
    await h.pg.query(
      `INSERT INTO "Announcement" (id, domain, "startsAt", "endsAt") VALUES ($1, $2::"DomainColor"[], $3, $4)`,
      [id, `{${row.domain.join(',')}}`, row.startsAt.toISOString(), row.endsAt?.toISOString()]
    );
  }
  const close = (id: number, userId: number) =>
    h.pg.query(`INSERT INTO "AnnouncementDismissal" VALUES ($1, $2)`, [id, userId]);

  /** The announcement ids in the digest sent to `to`, in the order they appear; null when none was sent. */
  function announcedTo(to: string) {
    const mail = vi.mocked(sendEmail).mock.calls.find(([m]) => m.to === to)?.[0];
    if (!mail) return null;
    return [...String(mail.html).matchAll(/>Announcement (\d+)</g)].map((m) => Number(m[1]));
  }
  const nextPass = async (days = 7) => {
    clock = new Date(clock.getTime() + days * DAY);
    vi.mocked(sendEmail).mockReset();
    tick();
  };
  // The site keeps the announcement list in memory for 30 seconds.
  const tick = () => {
    dateNow.at = clock.getTime() + ++minute * 60_000;
  };

  /** Refills the site's in-memory list with an entry that has already expired, so no test sees another's. */
  async function expireSiteList() {
    dateNow.at = 8.64e15;
    dbMock.dbWrite.announcement.findMany.mockImplementation((async () => {
      dateNow.at = 0;
      return [];
    }) as never);
    await getCurrentAnnouncements({ domain: 'green' });
    expect(dateNow.at).toBe(0);
  }

  beforeEach(async () => {
    await expireSiteList();
    tick();
    setEnv({ NEXTAUTH_URL: 'https://civitai.com' });
    rows = [];
    await h.pg.exec(`TRUNCATE "Announcement", "AnnouncementDismissal"`);
    dbMock.dbWrite.announcement.findMany.mockImplementation((async ({
      where,
    }: {
      where: { domain: { hasSome: string[] } };
    }) =>
      rows
        .filter((r) => r.domain.some((d) => where.domain.hasSome.includes(d)))
        .map(({ targets, ...r }) => ({
          ...r,
          targetUsers: targets.slice(0, 1).map((userId) => ({ userId })),
        }))) as never);
    dbMock.dbRead.announcementUser.findMany.mockImplementation((async ({
      where,
    }: {
      where: { userId: number; announcementId: { in: number[] } };
    }) =>
      rows
        .filter((r) => where.announcementId.in.includes(r.id) && r.targets.includes(where.userId))
        .map((r) => ({ announcementId: r.id }))) as never);
  });
  afterEach(() => {
    dateNow.at = null;
  });

  it('lists a new one last, linked, without counting it', async () => {
    await announce(1);
    await run();
    const mail = vi.mocked(sendEmail).mock.calls.find(([m]) => m.to === 'one@example.com')![0];
    const html = String(mail.html);
    expect(announcedTo('one@example.com')).toEqual([1]);
    expect(html.indexOf('Announcement 1')).toBeGreaterThan(html.indexOf('Reply #9'));
    expect(html.indexOf('and 4 more')).toBeGreaterThan(html.indexOf('Announcement 1'));
    expect(mail.subject).toBe("You have 14 notifications you haven't seen");
    const link = decodeHtml(html.match(/href="([^"]*n=site-announcement[^"]*)"/)![1]!);
    expect(verifyDigestClick(Object.fromEntries(new URL(link).searchParams))).toMatchObject({
      userId: 1,
      position: 11,
      to: '/events/1',
    });
  });

  it('leaves out one the member closed, and only for that member', async () => {
    await announce(1);
    await announce(2);
    await close(1, 1);
    await run();
    expect(announcedTo('one@example.com')).toEqual([2]);
    expect(announcedTo('nine@example.com')).toEqual([1, 2]);
  });

  it('follows the site: audience, targeted members, domain, dates and placement', async () => {
    await announce(1);
    await announce(2, { metadata: { targetAudience: 'unauthenticated' } });
    await announce(3, { metadata: { targetAudience: 'authenticated' } });
    await announce(4, { targets: [9] });
    await announce(5, { domain: ['red'] });
    await announce(6, { domain: ['blue'] });
    await announce(7, { domain: ['green'] });
    await announce(8, { endsAt: daysAgo(0.5) });
    await announce(9, { startsAt: daysAgo(-1) });
    await announce(10, { metadata: { type: 'generator' } });
    await run();
    expect(announcedTo('one@example.com')).toEqual([1, 3, 7]);
    expect(announcedTo('nine@example.com')).toEqual([1, 3, 4, 7]);
  });

  it('with "Site announcements" switched off the digest still goes out, without them', async () => {
    await announce(1);
    await h.pg.exec(
      `INSERT INTO "UserNotificationSettings" ("userId", type) VALUES (1, 'site-announcement')`
    );
    await run();
    expect(announcedTo('one@example.com')).toEqual([]);
    expect(announcedTo('nine@example.com')).toEqual([1]);
  });

  it('sends no email for an announcement alone', async () => {
    await announce(1);
    await run();
    // User 1 shows the announcement was there to list; user 2 has nothing else unseen.
    expect(announcedTo('one@example.com')).toEqual([1]);
    expect(announcedTo('two@example.com')).toBeNull();
  });

  it('lists only those that went live since the last digest', async () => {
    await announce(1, { startsAt: daysAgo(9) });
    await announce(2, { startsAt: daysAgo(7.5) });
    await announce(3, { startsAt: daysAgo(9), createdAt: daysAgo(2) });
    await run();
    expect(announcedTo('one@example.com')).toEqual([2, 3]);
  });

  it('a run repeated from a lost cursor sends nothing again, and the next pass does not repeat it', async () => {
    await announce(1);
    await run();
    expect(announcedTo('one@example.com')).toEqual([1]);
    vi.mocked(sendEmail).mockReset();
    h.kv.clear();
    await run();
    expect(mailedTo()).toEqual([]);
    await nextPass();
    await run();
    expect(announcedTo('one@example.com')).toEqual([]);
  });

  it('one already sent stays out after a moderator moves its start date', async () => {
    await announce(1);
    await run();
    await nextPass();
    rows[0]!.startsAt = new Date(clock.getTime() - DAY);
    await announce(2, { startsAt: new Date(clock.getTime() - DAY) });
    await run();
    expect(announcedTo('one@example.com')).toEqual([2]);
  });

  it('one that goes live while the page is being sent waits for the next digest', async () => {
    await announce(1, { startsAt: new Date(NOW.getTime() + 1000) });
    await run();
    expect(announcedTo('one@example.com')).toEqual([]);
    await nextPass();
    await run();
    expect(announcedTo('one@example.com')).toEqual([1]);
  });

  it('a failed send gives the announcement back for the next try', async () => {
    await announce(1);
    vi.mocked(sendEmail).mockRejectedValue(new Error('refused'));
    expect((await run()).failed).toBe(2);
    await nextPass();
    await run();
    expect(announcedTo('one@example.com')).toEqual([1]);
  });

  it('when the announcements cannot be read the digest still goes out, without them', async () => {
    await announce(1);
    dbMock.dbWrite.announcement.findMany.mockRejectedValue(new Error('unavailable'));
    expect((await run()).cycleDone).toBe(true);
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(announcedTo('one@example.com')).toEqual([]);
  });

  it('before the migration the digest still goes out, without announcements', async () => {
    await seed({ withAnnouncementIds: false });
    await announce(1);
    await run();
    expect(mailedTo()).toEqual(['nine@example.com', 'one@example.com']);
    expect(announcedTo('one@example.com')).toEqual([]);
  });
});
