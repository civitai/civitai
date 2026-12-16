import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock, redisMock } from '~/__tests__/mocks';
import { CrucibleStatus } from '~/shared/utils/prisma/enums';
import { crucibleRouter } from '~/server/routers/crucible.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A held image is served to its owner and to moderators only on a session or a full-access key,
 * as the SQL feeds decide it: an app token reads as anyone else, even at full scope
 * (civitai/civitai#11411).
 */

const CRUCIBLE_ID = 7;
const HOST_ID = 555;
const MODERATOR_ID = 1;

const caller = (id: number, isModerator: boolean, appToken: boolean) =>
  crucibleRouter.createCaller({
    acceptableOrigin: true,
    user: {
      id,
      isModerator,
      tier: 'free',
      muted: false,
      bannedAt: null,
      onboarding: 0x1f,
      emailVerified: new Date('2026-01-01'),
    },
    // A full-scope OAuth token: past the scope check, yet not a full user credential.
    ...(appToken ? { apiKeyId: 9, subject: { type: 'oauth', id: 'client' } } : { apiKeyId: null }),
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { crucible: true, trpcFlagGuardPerRequest: true } as never,
    track: undefined,
  } as never);

const image = (id: number, needsReview: string | null) => ({
  id,
  url: `url-${id}`,
  nsfwLevel: 1,
  modelRestricted: false,
  userId: HOST_ID,
  ingestion: 'Scanned',
  needsReview,
  tosViolation: false,
  blockedFor: null,
  minor: false,
  acceptableMinor: false,
  poi: false,
});

const crucible = (heroReview: string | null, over: Record<string, unknown> = {}) => ({
  id: CRUCIBLE_ID,
  userId: HOST_ID,
  name: 'Crucible',
  buzzType: 'yellow',
  nsfwLevel: 1,
  textNsfw: false,
  ingestion: 'Scanned',
  takenDownAt: null,
  image: image(10, null),
  heroImage: image(11, heroReview),
  status: CrucibleStatus.Active,
  endAt: new Date(Date.now() + 60_000),
  startAt: new Date(Date.now() - 60_000),
  createdAt: new Date(Date.now() - 120_000),
  allowedResources: [],
  allowedBaseModels: [],
  minViewSeconds: null,
  ...over,
});

const heroFor = async (id: number, isModerator: boolean, appToken: boolean) =>
  (await caller(id, isModerator, appToken).getById({ id: CRUCIBLE_ID }))?.heroImage?.id ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.crucibleEntry.groupBy.mockResolvedValue([]);
  dbMock.dbRead.crucibleEntry.aggregate.mockResolvedValue({
    _sum: { voteCount: 0 },
    _count: { _all: 0 },
  });
  dbMock.dbWrite.crucibleEngagement.findUnique.mockResolvedValue(null);
  dbMock.dbRead.$queryRaw.mockResolvedValue([]);
  redisMock.sysRedis.hGetAll.mockResolvedValue({});
  redisMock.sysRedis.sMembers.mockResolvedValue([]);
  redisMock.sysRedis.sCard.mockResolvedValue(0);
});

describe("a crucible's held background image", () => {
  // Decision (civitai/civitai#12610): a csam hold is never served to its own owner, unlike every
  // other hold.
  it.each([
    ['minor', 11],
    ['csam', null],
  ])(
    'is served to its owner under a %s hold on a session as %s, never on an app token',
    async (hold, onSession) => {
      dbMock.dbRead.crucible.findUnique.mockResolvedValue(crucible(hold));
      expect(await heroFor(HOST_ID, false, false)).toBe(onSession);
      expect(await heroFor(HOST_ID, false, true)).toBeNull();
    }
  );

  it('is served to a moderator on a session, not on an app token (minor)', async () => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(crucible('minor'));
    expect(await heroFor(MODERATOR_ID, true, false)).toBe(11);
    expect(await heroFor(MODERATOR_ID, true, true)).toBeNull();
  });

  it('is never served to a moderator under a csam hold, as background or cover', async () => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(
      crucible('csam', { image: image(10, 'csam') })
    );
    const read = await caller(MODERATOR_ID, true, false).getById({ id: CRUCIBLE_ID });
    expect(read?.heroImage).toBeNull();
    expect(read?.image).toBeNull();
  });

  it('is previewed by a moderator on a session, not on an app token, before its scan', async () => {
    const unscanned = { ...image(11, null), ingestion: 'Pending' };
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(crucible(null, { heroImage: unscanned }));
    expect(await heroFor(MODERATOR_ID, true, false)).toBe(11);
    expect(await heroFor(MODERATOR_ID, true, true)).toBeNull();
  });

  it('is read whole by a moderator on a session, not on an app token, once taken down', async () => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(
      crucible(null, { takenDownAt: new Date(), takenDownReason: 'tos' })
    );
    const read = (appToken: boolean) =>
      caller(MODERATOR_ID, true, appToken).getById({ id: CRUCIBLE_ID });
    expect((await read(false))?.id).toBe(CRUCIBLE_ID);
    expect(await read(true)).toBeNull();
  });

  it('is served to anyone once nothing holds it (control)', async () => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(crucible(null));
    expect(await heroFor(999, false, true)).toBe(11);
  });
});

describe("the host's held cover on their active crucibles", () => {
  const coverFor = async (hold: string, appToken: boolean) => {
    dbMock.dbRead.crucibleEntry.findMany.mockResolvedValue([
      {
        id: 1,
        position: 1,
        crucibleId: CRUCIBLE_ID,
        crucible: { ...crucible(null), image: image(10, hold), _count: { entries: 1 } },
      },
    ] as never);
    const [active] = await caller(HOST_ID, false, appToken).getUserActiveCrucibles({});
    return active?.imageUrl;
  };

  it.each([
    ['minor', 'url-10'],
    ['csam', null],
  ])(
    'is served under a %s hold on a session as %s, never on an app token',
    async (hold, onSession) => {
      expect(await coverFor(hold, false)).toBe(onSession);
      expect(await coverFor(hold, true)).toBeNull();
    }
  );
});

describe('an unlisted cover on the active crucibles of an entrant', () => {
  const ENTRANT_ID = 777;
  const coverFor = async (viewer: number, isModerator: boolean, poi: boolean) => {
    dbMock.dbRead.crucibleEntry.findMany.mockResolvedValue([
      {
        id: 1,
        position: 1,
        crucibleId: CRUCIBLE_ID,
        crucible: {
          ...crucible(null),
          image: { ...image(10, null), poi },
          _count: { entries: 1 },
        },
      },
    ] as never);
    const [active] = await caller(viewer, isModerator, false).getUserActiveCrucibles({});
    return active?.imageUrl;
  };

  // The by-id read withholds this cover from the same viewer (crucibleForViewer).
  it('is withheld from an entrant, as on the crucible page', async () => {
    expect(await coverFor(ENTRANT_ID, false, true)).toBeNull();
    expect(await coverFor(ENTRANT_ID, false, false)).toBe('url-10');
  });

  it('is served to its owner and to moderators', async () => {
    expect(await coverFor(HOST_ID, false, true)).toBe('url-10');
    expect(await coverFor(MODERATOR_ID, true, true)).toBe('url-10');
  });
});

describe("a crucible's starting images, as managed on its page", () => {
  const managed = async (id: number, isModerator: boolean) => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(
      crucible(null, { startingImageMode: 'Required' })
    );
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([
      { entityId: CRUCIBLE_ID, image: { ...image(20, 'csam'), type: 'image' } },
      { entityId: CRUCIBLE_ID, image: { ...image(21, 'minor'), type: 'image' } },
      { entityId: CRUCIBLE_ID, image: { ...image(22, null), type: 'image' } },
    ] as never);
    const read = await caller(id, isModerator, false).getById({ id: CRUCIBLE_ID });
    return read?.managedStartingImages?.map((i) => i.id);
  };

  it('are shown to a moderator past a minor hold, never past a csam one', async () => {
    expect(await managed(MODERATOR_ID, true)).toEqual([21, 22]);
  });

  it('are shown to their owner on a session, held or not, but for a csam hold', async () => {
    expect(await managed(HOST_ID, false)).toEqual([21, 22]);
  });
});
