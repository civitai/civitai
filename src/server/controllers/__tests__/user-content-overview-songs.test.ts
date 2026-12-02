import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';
import type { Context } from '~/server/createContext';
import { getUserContentOverviewHandler } from '~/server/controllers/user-profile.controller';
import { userImageVideoCountCache } from '~/server/redis/caches';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

const { FAN, OWNER, STRANGER } = vi.hoisted(() => ({ FAN: 41, OWNER: 42, STRANGER: 43 }));

// Flipt answers the `music` flag: on for FAN only.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (key: string, entityId?: string) =>
    key === 'music' ? entityId === String(FAN) : null,
  // The overview also counts the profile's store apps for the viewer (`storeAppCount`, driven
  // in `user-content-overview-apps.test.ts`); every store flag is off here.
  isFlipt: async () => false,
}));

beforeEach(() => {
  dbMock.dbRead.user.findUnique.mockResolvedValue({ id: OWNER } as never);
  vi.spyOn(userImageVideoCountCache, 'fetch').mockResolvedValue({
    [OWNER]: { id: OWNER, imageCount: 3, videoCount: 2, audioCount: 5 },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const viewer = (id: number, extra: Partial<Context> = {}) =>
  ({
    user: { id, isModerator: false },
    domain: 'blue',
    ...extra,
  } as unknown as Context);
const songCount = async (ctx: Context) =>
  (await getUserContentOverviewHandler({ input: { username: 'owner' } as never, ctx }))?.audioCount;

describe("a profile's song count", () => {
  it('is 0 for a viewer without the music flag, signed in or out', async () => {
    expect(await songCount(viewer(STRANGER))).toBe(0);
    expect(await songCount({ domain: 'blue' } as unknown as Context)).toBe(0);
  });

  it('is shown to a flagged viewer, a moderator and the owner', async () => {
    expect(await songCount(viewer(FAN))).toBe(5);
    expect(
      await songCount({ user: { id: STRANGER, isModerator: true }, domain: 'blue' } as never)
    ).toBe(5);
    expect(await songCount(viewer(OWNER))).toBe(5);
  });

  it("is 0 for the owner's scoped key, which reads as no one", async () => {
    const scopedKey = {
      apiKeyId: 1,
      apiKeyType: ApiKeyType.User,
      subject: { type: 'apiKey', id: 1 },
      tokenScope: TokenScope.MediaRead,
    } as Partial<Context>;
    expect(await songCount(viewer(OWNER, scopedKey))).toBe(0);
  });

  it('keeps the other counts for everyone', async () => {
    const overview = await getUserContentOverviewHandler({
      input: { username: 'owner' } as never,
      ctx: viewer(STRANGER),
    });
    expect(overview).toMatchObject({ imageCount: 3, videoCount: 2 });
  });
});
