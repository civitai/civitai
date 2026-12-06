import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock, redisMock } from '~/__tests__/mocks';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { constants } from '~/server/common/constants';
import { TokenScope, TokenScopePresets } from '~/shared/constants/token-scope.constants';

const {
  getInfiniteCruciblesHandler,
  getCrucibleEntriesHandler,
  getRequiredModelsHandler,
  getMinVotesToPlaceHandler,
  getJudgingPairHandler,
  getCrucibleStartingImagesHandler,
  getJudgingProgressHandler,
  getJudgesCountHandler,
  checkEntryEligibilityHandler,
  getJudgingStatusesHandler,
  getUserActiveCruciblesHandler,
  createEntryPostHandler,
  submitEntryHandler,
  toggleCrucibleFollowHandler,
  getFeaturedCrucibleHandler,
  getJudgingSuggestionsHandler,
} = await import('~/server/controllers/crucible.controller');
const { assertCrucibleCommentsVisible } = await import('~/server/services/commentv3/surfaces');
const { getJudgingCrucibleIdsForImage } = await import('~/server/services/crucible.service');

/**
 * A moderator gets past the crucible visibility gates (taken down, scan-held, blocked, off-site)
 * only on a session or a full-access key (`actsAsModerator`). On any other key they are held to
 * them as anyone is. The request's user is built as createContext builds it
 * (`withModeratorRightsFor`), whose one key that keeps the moderator role is the system account's
 * read-scoped key. civitai/civitai#11589.
 */

const MOD = { id: constants.system.user.id, isModerator: true };

const SESSION = { tokenScope: TokenScope.Full, apiKeyId: null };
const SCOPED_KEY = {
  tokenScope: TokenScopePresets.ReadOnly,
  apiKeyId: 7,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 7 },
};
type Credential = typeof SESSION | typeof SCOPED_KEY;

const ctx = (credential: Credential, features = {}) =>
  ({ user: withModeratorRightsFor(MOD, credential as never), features, ...credential } as never);

it('keeps the moderator role on the scoped key, so each case below tests the credential', () => {
  expect(withModeratorRightsFor(MOD, SCOPED_KEY as never)?.isModerator).toBe(true);
});

const takenDown = {
  id: 1,
  status: 'Active',
  userId: 990_811_002,
  textNsfw: false,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  takenDownAt: new Date('2026-01-01'),
  prizePositions: [],
  allowedResources: [],
  image: null,
};

/** Past the crucible gate, whatever the read does after it (its later reads are not mocked). */
const gate = (p: Promise<unknown>) =>
  p.then(
    () => 'read',
    (e: { message?: string }) =>
      e?.message === 'Crucible not found' ? 'not found' : 'past the gate'
  );

beforeEach(() => {
  dbMock.dbRead.crucible.findMany.mockResolvedValue([] as never);
  dbMock.dbRead.crucible.findUnique.mockResolvedValue(takenDown as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

describe('crucible.getInfinite for a moderator', () => {
  const whereFor = async (credential: Credential) => {
    await getInfiniteCruciblesHandler({ input: { limit: 10 } as never, ctx: ctx(credential) });
    return JSON.stringify(dbMock.dbRead.crucible.findMany.mock.calls.at(-1)![0].where);
  };

  it('lists taken-down crucibles on a session', async () => {
    expect(await whereFor(SESSION)).not.toContain('"takenDownAt":null');
  });

  it('leaves them out on a scoped key', async () => {
    expect(await whereFor(SCOPED_KEY)).toContain('"takenDownAt":null');
  });
});

describe.each([
  [
    'crucible.getEntries',
    (credential: Credential) =>
      getCrucibleEntriesHandler({
        input: { crucibleId: 1, limit: 10, cursor: 1 } as never,
        ctx: ctx(credential),
      }),
  ],
  [
    'crucible.getRequiredModels',
    (credential: Credential) =>
      getRequiredModelsHandler({ input: { id: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.getStartingImages',
    (credential: Credential) =>
      getCrucibleStartingImagesHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.getJudgingProgress',
    (credential: Credential) =>
      getJudgingProgressHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.getJudgesCount',
    (credential: Credential) =>
      getJudgesCountHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.checkEntryEligibility',
    (credential: Credential) =>
      checkEntryEligibilityHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.createEntryPost',
    (credential: Credential) =>
      createEntryPostHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.submitEntry',
    (credential: Credential) =>
      submitEntryHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }),
  ],
  [
    'crucible.toggleFollow',
    (credential: Credential) =>
      toggleCrucibleFollowHandler({
        input: { crucibleId: 1, setTo: true } as never,
        ctx: ctx(credential),
      }),
  ],
  [
    'crucible.getMinVotesToPlace',
    (credential: Credential) =>
      getMinVotesToPlaceHandler({ input: { id: 1 } as never, ctx: ctx(credential) }),
  ],
])('%s on a taken-down crucible, for a moderator', (_, read) => {
  it('passes the crucible gate on a session', async () => {
    expect(await gate(read(SESSION))).not.toBe('not found');
  });

  it('is not found on a scoped key', async () => {
    expect(await gate(read(SCOPED_KEY))).toBe('not found');
  });
});

describe('crucible.getJudgingPair on a taken-down crucible, for a moderator', () => {
  // A judge score, so the scoped key gets past the judge gate to the crucible's.
  beforeEach(() => {
    dbMock.dbRead.user.findUnique.mockResolvedValue({
      meta: { scores: { total: 10_000 } },
    } as never);
  });
  const read = (credential: Credential) =>
    gate(getJudgingPairHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }));

  it('passes the crucible gate on a session', async () => {
    expect(await read(SESSION)).not.toBe('not found');
  });

  it('is not found on a scoped key', async () => {
    expect(await read(SCOPED_KEY)).toBe('not found');
  });
});

/** Mature, so the green site hides it from anyone but its host and a moderator. */
const offGreen = {
  ...takenDown,
  takenDownAt: null,
  nsfwLevel: 32,
  image: {
    url: 'cover',
    userId: takenDown.userId,
    modelRestricted: false,
    ingestion: 'Scanned',
    nsfwLevel: 1,
    needsReview: null,
    tosViolation: false,
  },
};
const GREEN = { isGreen: true };

describe('crucible.getJudgingStatuses on green, for a moderator', () => {
  const counted = async (credential: Credential) => {
    dbMock.dbRead.crucible.findMany.mockResolvedValue([offGreen] as never);
    redisMock.sysRedis.hGetAll.mockClear();
    await getJudgingStatusesHandler({
      input: { crucibleIds: [1] } as never,
      ctx: ctx(credential, GREEN),
    });
    return redisMock.sysRedis.hGetAll.mock.calls.length;
  };

  it('counts a mature crucible on a session', async () => {
    expect(await counted(SESSION)).toBe(1);
  });

  it('leaves it out on a scoped key', async () => {
    expect(await counted(SCOPED_KEY)).toBe(0);
  });
});

describe('crucible.getUserActiveCrucibles on green, for a moderator', () => {
  const ids = async (credential: Credential) => {
    dbMock.dbRead.crucibleEntry.findMany.mockResolvedValue([
      {
        id: 5,
        position: null,
        crucibleId: 1,
        crucible: {
          ...offGreen,
          name: 'c',
          entryFee: 0,
          seededPrizePool: 0,
          endAt: null,
          _count: { entries: 1 },
        },
      },
    ] as never);
    dbMock.dbRead.crucibleEntry.groupBy.mockResolvedValue([] as never);
    const active = await getUserActiveCruciblesHandler({ ctx: ctx(credential, GREEN) });
    return active.map(({ id }) => id);
  };

  it('lists a mature crucible on a session', async () => {
    expect(await ids(SESSION)).toEqual([1]);
  });

  it('leaves it out on a scoped key', async () => {
    expect(await ids(SCOPED_KEY)).toEqual([]);
  });
});

describe('the crucible comment thread on a taken-down crucible, for a moderator', () => {
  const read = (credential: Credential) => gate(assertCrucibleCommentsVisible(1, ctx(credential)));

  it('is readable on a session', async () => {
    expect(await read(SESSION)).toBe('read');
  });

  it('is not found on a scoped key', async () => {
    expect(await read(SCOPED_KEY)).toBe('not found');
  });
});

describe('a crucible whose host blocked the moderator', () => {
  const read = (credential: Credential) => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(offGreen as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      { id: offGreen.userId, username: 'host' },
    ] as never);
    return gate(getJudgesCountHandler({ input: { crucibleId: 1 } as never, ctx: ctx(credential) }));
  };

  it('is past the block on a session', async () => {
    expect(await read(SESSION)).not.toBe('not found');
  });

  it('is not found on a scoped key', async () => {
    expect(await read(SCOPED_KEY)).toBe('not found');
  });
});

describe('getJudgingCrucibleIdsForImage for a moderator account', () => {
  const judging = (crucible: object, isModerator: boolean, meta: object = {}) => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ crucibleId: 1 }] as never);
    dbMock.dbRead.user.findUnique.mockResolvedValue({ meta } as never);
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(crucible as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
    return getJudgingCrucibleIdsForImage({ imageId: 9, viewerId: MOD.id, isModerator });
  };

  it('judges with no creator score only with the moderator view', async () => {
    expect(await judging(offGreen, true)).toEqual([1]);
    expect(await judging(offGreen, false)).toEqual([]);
  });

  it('sees a taken-down crucible only with the moderator view, whatever their score', async () => {
    const judgeScore = { scores: { total: 10_000 } };
    expect(await judging(takenDown, true, judgeScore)).toEqual([1]);
    expect(await judging(offGreen, false, judgeScore)).toEqual([1]); // control
    expect(await judging(takenDown, false, judgeScore)).toEqual([]);
  });
});

describe.each([
  [
    'crucible.getInfinite',
    async (credential: Credential) => {
      await getInfiniteCruciblesHandler({ input: { limit: 10 } as never, ctx: ctx(credential) });
      return dbMock.dbRead.crucible.findMany.mock.calls.at(-1)![0];
    },
  ],
  [
    'crucible.getFeatured',
    async (credential: Credential) => {
      await getFeaturedCrucibleHandler({ input: {} as never, ctx: ctx(credential) }).catch(
        () => undefined
      );
      return dbMock.dbRead.$queryRaw.mock.calls.at(-1);
    },
  ],
  [
    'crucible.getJudgingSuggestions',
    async (credential: Credential) => {
      await getJudgingSuggestionsHandler({ input: {} as never, ctx: ctx(credential) }).catch(
        () => undefined
      );
      return dbMock.dbRead.$queryRaw.mock.calls.at(-1);
    },
  ],
])('%s when a host blocked the moderator', (_, query) => {
  const excludesHost = async (credential: Credential) => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      { id: takenDown.userId, username: 'host' },
    ] as never);
    dbMock.dbRead.$queryRaw.mockClear();
    return JSON.stringify(await query(credential)).includes(String(takenDown.userId));
  };

  it('lists their crucibles on a session', async () => {
    expect(await excludesHost(SESSION)).toBe(false);
  });

  it('leaves them out on a scoped key', async () => {
    expect(await excludesHost(SCOPED_KEY)).toBe(true);
  });
});
