import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { sendEmail } from '~/server/email/client';
import {
  clearNotificationEmailEnabledCache,
  getEmailUnsubscribeUrl,
  NOTIFICATION_EMAIL_ENABLED_KEY,
  NOTIFICATION_EMAIL_TYPE_HOURLY_CAP,
  NOTIFICATION_EMAIL_USER_DAILY_CAP,
  sendNotificationEmails,
  verifyEmailUnsubscribe,
} from '~/server/services/notification-email.service';
import { getUserEmailSettings, toggleEmailSetting } from '~/server/services/notification.service';
import {
  emailNotificationTypeList,
  emailOptOutTypeList,
} from '~/server/notifications/utils.notifications';
import { MISSED_DIGEST_EMAIL_TYPE } from '~/server/notifications/missed-digest.constants';
import { REDIS_KEYS } from '~/server/redis/client';

vi.mock('~/server/email/client', () => ({ sendEmail: vi.fn(), isEmailConfigured: () => true }));

const DEAL = 'service-deal-requested';
const deal = { type: DEAL, details: { dealId: 7, offeringTitle: 'Portrait' } };

const counters = new Map<string, number>();
/** Every `SET` the cap MULTIs sent: `[key, value, options]`. */
let capSets: unknown[][] = [];
let redisDown: false | 'all' | 'user-quota' = false;

beforeEach(() => {
  vi.mocked(sendEmail).mockReset();
  clearNotificationEmailEnabledCache();
  counters.clear();
  redisDown = false;
  dbMock.dbRead.keyValue.findUnique.mockImplementation((async ({ where }: any) =>
    where.key === NOTIFICATION_EMAIL_ENABLED_KEY
      ? { key: where.key, value: true }
      : null) as never);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1, email: 'a@example.com' }] as never);
  redisMock.redis.incrBy.mockImplementation((async (key: string, by: number) => {
    if (redisDown === 'all') throw new Error('redis down');
    if (
      redisDown === 'user-quota' &&
      key.startsWith(REDIS_KEYS.SYSTEM.NOTIFICATION_EMAIL_USER_QUOTA)
    )
      throw new Error('redis down');
    const next = (counters.get(key) ?? 0) + by;
    counters.set(key, next);
    return next;
  }) as never);
  // A cap is counted by SET NX EX + INCR in one MULTI; its INCR lands on the counter above.
  capSets = [];
  redisMock.redis.multi.mockImplementation((() => {
    const queued: Array<() => unknown> = [];
    const chain = {
      set: (...a: unknown[]) => {
        capSets.push(a);
        queued.push(() => 'OK');
        return chain;
      },
      incr: (key: string) => {
        queued.push(() => redisMock.redis.incrBy(key, 1));
        return chain;
      },
      exec: async () => Promise.all(queued.map((op) => op())),
    };
    return chain;
  }) as never);
});

describe('sendNotificationEmails', () => {
  it('emails a deal notification with a one-click unsubscribe header', async () => {
    const outcome = await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(outcome.sent).toBe(1);
    const mail = vi.mocked(sendEmail).mock.calls[0]![0];
    expect(mail.to).toBe('a@example.com');
    expect(mail.html).toContain('Portrait');
    expect(mail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(mail.headers?.['List-Unsubscribe']).toContain('email-unsubscribe');
  });

  it('sends nothing while the KeyValue switch is absent', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null as never);
    const outcome = await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(outcome.skipped).toBe('disabled');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing for a type without defaultEmail, even with the switch on', async () => {
    const outcome = await sendNotificationEmails({
      type: 'new-mention',
      details: {},
      userIds: [1],
    });
    expect(outcome.skipped).toBe('not-email-type');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('never emails a new article from a followed creator', async () => {
    const outcome = await sendNotificationEmails({
      type: 'new-article-from-following',
      details: { articleId: 11, articleTitle: 'A mature title', articleNsfwLevel: 4 },
      userIds: [1],
    });
    expect(outcome.skipped).toBe('not-email-type');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("renders each recipient's line at that recipient's saved level", async () => {
    // No email type renders by level today; enlist the one that does, for this case only.
    const type = 'new-article-from-following';
    emailNotificationTypeList.push(type);
    try {
      dbMock.dbRead.article.findMany.mockResolvedValue([
        {
          id: 11,
          title: 'A mature title',
          nsfwLevel: 4,
          status: 'Published',
          ingestion: 'Scanned',
          tosViolation: false,
          unlisted: false,
          availability: 'Public',
          user: { id: 7, username: 'author' },
        },
      ] as never);
      dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([
        { id: 1, email: 'all@example.com', browsingLevel: 31, showNsfw: true, isModerator: false },
        { id: 2, email: 'pg@example.com', browsingLevel: 1, showNsfw: true, isModerator: false },
      ] as never);
      const outcome = await sendNotificationEmails({
        type,
        details: { articleId: 11, username: 'author', articleNsfwLevel: 4 },
        userIds: [1, 2],
      });
      expect(outcome.sent).toBe(2);
      const html = Object.fromEntries(
        vi.mocked(sendEmail).mock.calls.map(([mail]) => [mail.to, mail.html as string])
      );
      expect(html['all@example.com']).toContain('A mature title');
      expect(html['pg@example.com']).not.toContain('A mature title');
      expect(html['pg@example.com']).toContain('hidden at your current browsing level');
    } finally {
      emailNotificationTypeList.splice(emailNotificationTypeList.indexOf(type), 1);
    }
  });

  it('stops a user at the daily cap', async () => {
    for (let i = 0; i < NOTIFICATION_EMAIL_USER_DAILY_CAP + 5; i++)
      await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(sendEmail).toHaveBeenCalledTimes(NOTIFICATION_EMAIL_USER_DAILY_CAP);
  });

  it('sends nothing when Redis is down', async () => {
    redisDown = 'all';
    const outcome = await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(outcome.failed).toBe(1);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('escapes user content in the email body', async () => {
    await sendNotificationEmails({
      type: DEAL,
      details: { dealId: 7, offeringTitle: '<script>x</script>' },
      userIds: [1],
    });
    const mail = vi.mocked(sendEmail).mock.calls[0]![0];
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('sends the type its hourly ceiling and stops at the next one', async () => {
    const typeKeyPrefix = `${REDIS_KEYS.SYSTEM.NOTIFICATION_EMAIL_TYPE_QUOTA}:${DEAL}:`;
    counters.set('type-count', NOTIFICATION_EMAIL_TYPE_HOURLY_CAP - 1);
    const real = redisMock.redis.incrBy.getMockImplementation()!;
    redisMock.redis.incrBy.mockImplementation((async (key: string, by: number) =>
      key.startsWith(typeKeyPrefix) ? real('type-count', by) : real(key, by)) as never);
    await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const outcome = await sendNotificationEmails({ ...deal, userIds: [2] });
    expect(outcome.capped).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('counts both caps on the cache cluster, not in system Redis', async () => {
    redisMock.sysRedis.incrBy.mockClear();
    await sendNotificationEmails({ ...deal, userIds: [1] });
    expect([...counters.keys()].sort()).toEqual([
      expect.stringMatching(/^system:notification-email-type-quota:/),
      expect.stringMatching(/^system:notification-email-user-quota:1:/),
    ]);
    expect(redisMock.sysRedis.incrBy).not.toHaveBeenCalled();
  });

  it('creates each cap key with its TTL in the same MULTI as the count', async () => {
    await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(capSets).toEqual([
      [
        expect.stringMatching(/^system:notification-email-type-quota:/),
        '0',
        { NX: true, EX: 7200 },
      ],
      [
        expect.stringMatching(/^system:notification-email-user-quota:1:/),
        '0',
        { NX: true, EX: 172800 },
      ],
    ]);
  });

  it('sends nothing when only the per-user cap cannot be read', async () => {
    redisDown = 'user-quota';
    await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("never logs the recipient's address when a send fails", async () => {
    vi.mocked(sendEmail).mockRejectedValue(new Error('Email(s) (a@example.com) could not be sent'));
    const outcome = await sendNotificationEmails({ ...deal, userIds: [1] });
    expect(outcome.failed).toBe(1);
    expect(loggingMock.logToAxiom).toHaveBeenCalled();
    expect(JSON.stringify(loggingMock.logToAxiom.mock.calls)).not.toContain('a@example.com');
  });
});

describe('unsubscribe signature', () => {
  const sigOf = (url: string) => new URL(url).searchParams.get('s')!;

  it('without a usable server secret, mails nothing and refuses every link', async () => {
    const sig = sigOf(getEmailUnsubscribeUrl(1, DEAL));
    setEnv({ NEXTAUTH_SECRET: '7-chars' });
    try {
      await sendNotificationEmails({ ...deal, userIds: [1] });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(verifyEmailUnsubscribe(1, DEAL, sig)).toBe(false);
    } finally {
      resetEnv();
    }
  });

  it('accepts its own link and rejects it for another user or type', () => {
    const sig = sigOf(getEmailUnsubscribeUrl(1, DEAL));
    expect(verifyEmailUnsubscribe(1, DEAL, sig)).toBe(true);
    expect(verifyEmailUnsubscribe(2, DEAL, sig)).toBe(false);
    expect(verifyEmailUnsubscribe(1, 'service-deal-paid-out', sig)).toBe(false);
    expect(verifyEmailUnsubscribe(1, DEAL, 'short')).toBe(false);
  });
});

/** The digest-state read (`getMissedDigestEmailOn`): an account created on `createdAt`, no digest rows. */
const digestState = (createdAt: string) =>
  dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([
    { createdAt: new Date(createdAt), optedOut: false, optedIn: false },
  ] as never);

describe('getUserEmailSettings', () => {
  it('a newer account with no rows gets email for every email type, and the weekly digest', async () => {
    dbMock.dbWrite.userEmailNotificationOptOut.findMany.mockResolvedValue([] as never);
    digestState('2027-01-10T06:00:00.000Z');
    const types = await getUserEmailSettings({ userId: 1 });
    expect(types).toContain(DEAL);
    expect(types).toContain(MISSED_DIGEST_EMAIL_TYPE);
    expect(types).toHaveLength(emailOptOutTypeList.length);
  });

  it('an older account with no rows gets every email type but the weekly digest', async () => {
    dbMock.dbWrite.userEmailNotificationOptOut.findMany.mockResolvedValue([] as never);
    digestState('2025-03-02T06:00:00.000Z');
    const types = await getUserEmailSettings({ userId: 1 });
    expect(types).toContain(DEAL);
    expect(types).not.toContain(MISSED_DIGEST_EMAIL_TYPE);
    expect(types).toHaveLength(emailOptOutTypeList.length - 1);
  });

  it('an opt-out row turns that one type off', async () => {
    dbMock.dbWrite.userEmailNotificationOptOut.findMany.mockResolvedValue([
      { type: DEAL },
    ] as never);
    digestState('2027-01-10T06:00:00.000Z');
    const types = await getUserEmailSettings({ userId: 1 });
    expect(types).not.toContain(DEAL);
    expect(types).toHaveLength(emailOptOutTypeList.length - 1);
  });
});

describe('toggleEmailSetting', () => {
  it('turning email off writes the opt-out row', async () => {
    await toggleEmailSetting({ userId: 1, type: [DEAL], enabled: false });
    expect(dbMock.dbWrite.userEmailNotificationOptOut.createMany).toHaveBeenCalledWith({
      data: [{ userId: 1, type: DEAL }],
      skipDuplicates: true,
    });
  });

  // The digest's rows themselves are exercised against Postgres in notification-digest.service.test.
  it('turning the weekly digest off drops its opt-in row and writes its opt-out row', async () => {
    dbMock.dbWrite.$executeRaw.mockClear();
    dbMock.dbWrite.userEmailNotificationOptOut.createMany.mockClear();
    await toggleEmailSetting({ userId: 1, type: [MISSED_DIGEST_EMAIL_TYPE], enabled: false });
    // Values in order: the user, the type deleted, the user, the type inserted, the user.
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledWith(
      expect.anything(),
      1,
      'missed-notification-digest-opt-in',
      1,
      'missed-notification-digest',
      1
    );
    expect(dbMock.dbWrite.userEmailNotificationOptOut.createMany).not.toHaveBeenCalled();
  });

  it('turning the weekly digest on drops its opt-out row and writes its opt-in row', async () => {
    dbMock.dbWrite.$executeRaw.mockClear();
    dbMock.dbWrite.userEmailNotificationOptOut.deleteMany.mockClear();
    await toggleEmailSetting({ userId: 1, type: [MISSED_DIGEST_EMAIL_TYPE], enabled: true });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledWith(
      expect.anything(),
      1,
      'missed-notification-digest',
      1,
      'missed-notification-digest-opt-in',
      1
    );
    expect(dbMock.dbWrite.userEmailNotificationOptOut.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses to record an opt-out for a type that never emails', async () => {
    await expect(
      toggleEmailSetting({ userId: 1, type: ['new-mention'], enabled: false })
    ).rejects.toThrow();
  });

  it('turning email on removes the opt-out row', async () => {
    await toggleEmailSetting({ userId: 1, type: [DEAL], enabled: true });
    expect(dbMock.dbWrite.userEmailNotificationOptOut.deleteMany).toHaveBeenCalledWith({
      where: { userId: 1, type: { in: [DEAL] } },
    });
  });
});
