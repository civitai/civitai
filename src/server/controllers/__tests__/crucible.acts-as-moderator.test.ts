import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import { constants } from '~/server/common/constants';
import { CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE } from '~/shared/constants/crucible.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const {
  cancelCrucibleHandler,
  dismissJudgingPairHandler,
  getJudgeEligibilityHandler,
  getJudgingPairHandler,
  setCrucibleStartingImagesHandler,
  submitVoteHandler,
  updateCrucibleHandler,
} = await import('~/server/controllers/crucible.controller');

// The system account's scoped key keeps isModerator on ctx.user (withModeratorRightsFor), but a
// moderator's rights come only with a session or a full-scope key (civitai/civitai#9410, #11664).
const user = { id: constants.system.user.id, isModerator: true };
const scopedKey = {
  apiKeyId: 7,
  apiKeyType: 'User' as const,
  subject: { type: 'apiKey' as const, id: 7 },
  tokenScope: TokenScope.AIServicesRead,
};
const ctx = (credential: object) =>
  ({ user, features: { crucibleStartingImages: true }, ...credential } as never);

const hour = 60 * 60 * 1000;
const someoneElsesCrucible = {
  id: 7,
  userId: 5,
  status: 'Pending',
  startAt: new Date(Date.now() + hour),
  endAt: new Date(Date.now() + 2 * hour),
  nsfwLevel: 1,
  contentType: 'image',
  startingImageMode: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.$transaction.mockResolvedValue([]);
  dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([]);
  dbMock.dbWrite.crucible.findUnique.mockResolvedValue(someoneElsesCrucible);
  dbMock.dbRead.crucible.findUnique.mockResolvedValue(someoneElsesCrucible);
});

describe("crucible handlers on the system account's scoped key", () => {
  it("refuses setting another creator's starting images; a session may", async () => {
    const set = (credential: object) =>
      setCrucibleStartingImagesHandler({
        input: { id: 7, images: [], mode: 'flag' },
        ctx: ctx(credential),
      });
    await expect(set(scopedKey)).rejects.toThrow('your own crucible');
    await expect(set({})).resolves.toEqual({ imageIds: [], mode: null });
  });

  it("refuses editing another creator's crucible; a session may", async () => {
    const update = (credential: object) =>
      updateCrucibleHandler({ input: { id: 7, name: 'Renamed' }, ctx: ctx(credential) } as never);
    await expect(update(scopedKey)).rejects.toThrow('your own crucible');
    dbMock.dbWrite.crucible.update.mockResolvedValue({ ...someoneElsesCrucible, name: 'Renamed' });
    await expect(update({})).resolves.toMatchObject({ name: 'Renamed' });
  });

  it("refuses cancelling another creator's crucible; a session may", async () => {
    // The claim is the owner check: scoped to the owner, it matches no row of someone else's.
    dbMock.dbWrite.crucible.updateMany.mockImplementation((({
      where,
    }: {
      where: { userId?: number };
    }) => Promise.resolve({ count: where.userId === undefined ? 1 : 0 })) as never);
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({
      ...someoneElsesCrucible,
      entries: [],
      buzzTransactionId: null,
      seedTransactionId: null,
    });
    const cancel = (credential: object) =>
      cancelCrucibleHandler({ input: { id: 7 }, ctx: ctx(credential) } as never);
    await expect(cancel(scopedKey)).rejects.toThrow('Only moderators can cancel');
    await expect(cancel({})).resolves.toMatchObject({ failedRefunds: [] });
  });
});

describe("crucible judging on the system account's scoped key, with no creator score", () => {
  beforeEach(() => dbMock.dbRead.user.findUnique.mockResolvedValue({ meta: {} }));

  it('is not told it can judge; a session is', async () => {
    const eligibility = (credential: object) =>
      getJudgeEligibilityHandler({ ctx: ctx(credential) });
    await expect(eligibility(scopedKey)).resolves.toMatchObject({ canJudge: false });
    await expect(eligibility({})).resolves.toMatchObject({ canJudge: true });
  });

  it.each([
    [
      'serving a pair',
      () => getJudgingPairHandler({ input: { crucibleId: 7 }, ctx: ctx(scopedKey) } as never),
    ],
    [
      'a vote',
      () =>
        submitVoteHandler({
          input: { crucibleId: 7, winnerEntryId: 1, loserEntryId: 2 },
          ctx: ctx(scopedKey),
        } as never),
    ],
    [
      "Don't show again",
      () =>
        dismissJudgingPairHandler({
          input: { crucibleId: 7, entryIds: [1, 2] },
          ctx: ctx(scopedKey),
        } as never),
    ],
  ])('refuses %s', async (_, judge) => {
    await expect(judge()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
    });
  });
});
