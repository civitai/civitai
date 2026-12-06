import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ChatMemberStatus } from '~/shared/utils/prisma/enums';

/** The hourly message limits a sender hits in `createMessage`. Ids are invented. */

const h = vi.hoisted(() => ({ count: 1 }));
vi.mock('~/server/signals/wrapper', () => ({
  withSignals: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(async () => undefined),
  throwOnBlockedMessagePattern: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/cosmetic.service', () => ({
  getOwnedStickerCosmetics: vi.fn(async () => []),
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  BlockedUsers: { getCached: vi.fn(async () => []) },
  BlockedByUsers: { getCached: vi.fn(async () => []) },
}));
// The counter is the process boundary here: each send counts as `h.count`.
vi.mock('~/server/utils/rate-limiting', () => ({
  createLimiter: () => ({ increment: async () => h.count }),
}));

const { createMessage } = await import('~/server/services/chat.service');
const { resetUsageLimitConfigCache } = await import('~/server/services/usage-limit-config.service');
const { rateLimitMetaOf } = await import('~/server/utils/rate-limit-error');

const CHAT = 77;
const SENDER = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

function signedUp(msAgo: number) {
  dbMock.dbRead.user.findUnique.mockResolvedValue({
    createdAt: new Date(Date.now() - msAgo),
  } as never);
}

const send = () =>
  createMessage({
    chatId: CHAT,
    userId: SENDER,
    content: 'hello',
    contentType: 'Markdown',
  } as never).catch((e: unknown) => e);

/** A send the limit admits reaches the write, which stops it here. */
const PAST_THE_LIMIT = 'past the limit';

beforeEach(() => {
  vi.clearAllMocks();
  resetUsageLimitConfigCache();
  dbMock.dbWrite.chatMessage.create.mockRejectedValue(new Error(PAST_THE_LIMIT));
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  dbMock.dbWrite.chat.findFirst.mockResolvedValue({
    chatMembers: [
      {
        id: 1,
        userId: SENDER,
        status: ChatMemberStatus.Joined,
        isOwner: true,
        clearedAt: null,
        filteredAt: null,
        user: { isModerator: false, username: 'sender' },
      },
      {
        id: 2,
        userId: SENDER + 1,
        status: ChatMemberStatus.Joined,
        isOwner: false,
        clearedAt: null,
        filteredAt: null,
        user: { isModerator: false, username: 'recipient' },
      },
    ],
  } as never);
});

describe('createMessage hourly limit', () => {
  it('refuses an established account past 100 an hour with a 429 naming the limit', async () => {
    signedUp(30 * DAY_MS);
    h.count = 101;
    const error = await send();
    expect(error).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(rateLimitMetaOf(error)).toMatchObject({
      id: 'chat.messages-hourly',
      limit: 100,
      used: 100,
      windowSeconds: 3600,
      retryAfterSeconds: 3600,
    });
  });

  it('refuses an account in its first week past 20 an hour', async () => {
    signedUp(6 * DAY_MS);
    h.count = 21;
    expect(rateLimitMetaOf(await send())).toMatchObject({
      id: 'chat.messages-hourly-new-account',
      limit: 20,
    });
    // Control: a week and a day old, the same count is under the established limit.
    signedUp(8 * DAY_MS);
    expect(await send()).toMatchObject({ message: PAST_THE_LIMIT });
  });

  it('refuses at the limit the usage-limits row sets', async () => {
    signedUp(30 * DAY_MS);
    h.count = 51;
    expect(await send()).toMatchObject({ message: PAST_THE_LIMIT });

    resetUsageLimitConfigCache();
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'chat.messages-hourly': { base: 50 } } },
    } as never);
    expect(rateLimitMetaOf(await send())).toMatchObject({
      id: 'chat.messages-hourly',
      limit: 50,
      used: 50,
    });
  });
});
