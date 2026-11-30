import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CrucibleService from '~/server/services/crucible.service';
import type { ProtectedContext } from '~/server/createContext';
import { dbMock } from '~/__tests__/mocks';
import {
  CRUCIBLE_JUDGE_MIN_CREATOR_SCORE,
  CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
} from '~/shared/constants/crucible.constants';

const submitVote = vi.fn();
const getJudgingPair = vi.fn();
const dismissJudgingPair = vi.fn();

vi.mock('~/server/services/crucible.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CrucibleService>()),
  submitVote,
  getJudgingPair,
  dismissJudgingPair,
}));

const {
  dismissJudgingPairHandler,
  getJudgeEligibilityHandler,
  getJudgingPairHandler,
  submitVoteHandler,
} = await import('~/server/controllers/crucible.controller');

const ctxFor = (isModerator = false) =>
  ({ user: { id: 7, isModerator }, features: {} } as unknown as ProtectedContext);

const withScore = (total: number | undefined) =>
  dbMock.dbRead.user.findUnique.mockResolvedValue({
    meta: total === undefined ? {} : { scores: { total } },
  });

const voteInput = {
  crucibleId: 1,
  winnerEntryId: 2,
  loserEntryId: 3,
  judgingSessionId: 'session',
} as Parameters<typeof submitVoteHandler>[0]['input'];
const pairInput = { crucibleId: 1, browsingLevel: 1 } as Parameters<
  typeof getJudgingPairHandler
>[0]['input'];

beforeEach(() => {
  vi.clearAllMocks();
  submitVote.mockResolvedValue({ winnerElo: 1, loserElo: 1, winnerEntryId: 2, loserEntryId: 3 });
  getJudgingPair.mockResolvedValue(null);
});

describe('crucible judging requires a creator score', () => {
  it('is 500, about the median for a week-old account that both posts and comments', () => {
    expect(CRUCIBLE_JUDGE_MIN_CREATOR_SCORE).toBe(500);
  });

  it.each([
    ['one below the threshold', CRUCIBLE_JUDGE_MIN_CREATOR_SCORE - 1],
    ['zero', 0],
    ['negative, from TOS deletions', -1880],
    ['absent, before the nightly score job first runs', undefined],
  ])('refuses a vote when the score is %s, without reaching the vote', async (_, total) => {
    withScore(total);

    await expect(submitVoteHandler({ input: voteInput, ctx: ctxFor() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
    });
    expect(submitVote).not.toHaveBeenCalled();
  });

  it('refuses to serve a pair below the threshold', async () => {
    withScore(CRUCIBLE_JUDGE_MIN_CREATOR_SCORE - 1);

    await expect(getJudgingPairHandler({ input: pairInput, ctx: ctxFor() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
    });
    expect(getJudgingPair).not.toHaveBeenCalled();
  });

  it("refuses Don't show again below the threshold; at it the dismissal goes through", async () => {
    const input = { crucibleId: 1, entryIds: [2, 3] } as Parameters<
      typeof dismissJudgingPairHandler
    >[0]['input'];
    withScore(CRUCIBLE_JUDGE_MIN_CREATOR_SCORE - 1);
    await expect(dismissJudgingPairHandler({ input, ctx: ctxFor() })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
    });
    expect(dismissJudgingPair).not.toHaveBeenCalled();

    withScore(CRUCIBLE_JUDGE_MIN_CREATOR_SCORE);
    await dismissJudgingPairHandler({ input, ctx: ctxFor() });
    expect(dismissJudgingPair).toHaveBeenCalledWith({ ...input, userId: 7 });
  });

  it.each([
    ['exactly at the threshold', CRUCIBLE_JUDGE_MIN_CREATOR_SCORE],
    ['above it', 94_837],
  ])('accepts a vote and serves a pair when the score is %s', async (_, total) => {
    withScore(total);

    await submitVoteHandler({ input: voteInput, ctx: ctxFor() });
    await getJudgingPairHandler({ input: pairInput, ctx: ctxFor() });

    expect(submitVote).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }));
    expect(getJudgingPair).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }));
  });

  it('lets a moderator judge whatever their score, as crucible creation does', async () => {
    withScore(0);

    await submitVoteHandler({ input: voteInput, ctx: ctxFor(true) });

    expect(submitVote).toHaveBeenCalledTimes(1);
  });

  it('tells the judge page a moderator can judge, so it does not show them the refusal', async () => {
    withScore(0);

    await expect(getJudgeEligibilityHandler({ ctx: ctxFor(true) })).resolves.toMatchObject({
      canJudge: true,
    });
  });

  it('reports the score so the judge page can explain a refusal', async () => {
    withScore(120);

    await expect(getJudgeEligibilityHandler({ ctx: ctxFor() })).resolves.toEqual({
      canJudge: false,
      score: 120,
      participationBanned: false,
    });
    expect(dbMock.dbRead.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 } })
    );
  });
});

describe('the judging pair a judge is served', () => {
  const entry = (id: number, userId: number) => ({
    id,
    imageId: id * 10,
    userId,
    score: 1500 + id,
    image: { id: id * 10, url: `img-${id}`, type: 'image', width: 512, height: 512, nsfwLevel: 1 },
    user: { id: userId, username: `creator-${userId}`, deletedAt: null, image: `avatar-${userId}` },
  });

  it('carries each entry and its image, and nothing that names or ranks its creator', async () => {
    withScore(CRUCIBLE_JUDGE_MIN_CREATOR_SCORE);
    const watchSeconds = { left: null, right: 3 };
    getJudgingPair.mockResolvedValue({ left: entry(2, 41), right: entry(3, 42), watchSeconds });

    const served = await getJudgingPairHandler({ input: pairInput, ctx: ctxFor() });

    expect(served).toEqual({
      left: { id: 2, imageId: 20, image: entry(2, 41).image },
      right: { id: 3, imageId: 30, image: entry(3, 42).image },
      watchSeconds,
    });
    expect(JSON.stringify(served)).not.toMatch(/creator-|avatar-|"userId"|"score"/);
  });
});
