import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  assertCanCreateUserChallenge,
  assertUserAccountInGoodStanding,
} from '~/server/services/challenge-eligibility.service';
import {
  assertCanCreateCrucible,
  assertCanJudgeCrucible,
  getCrucibleCreateEligibility,
  getCrucibleJudgeEligibility,
} from '~/server/services/crucible-eligibility.service';
import { PARTICIPATION_BANNED_MESSAGE } from '~/server/services/participation-ban';
import { CRUCIBLE_JUDGE_MIN_CREATOR_SCORE } from '~/shared/constants/crucible.constants';

// Who the participation ban refuses (civitai/civitai#10774), the moderator exemption included.
const HIGH_SCORE = { scores: { total: CRUCIBLE_JUDGE_MIN_CREATOR_SCORE * 100 } };
const BANNED = {
  ...HIGH_SCORE,
  contestBanDetails: { bannedAt: '2026-11-28T00:00:00.000Z', detailsInternal: 'x' },
};

const asUser = (meta: object) =>
  dbMock.dbRead.user.findUnique.mockResolvedValue({
    meta,
    bannedAt: null,
    muted: false,
    deletedAt: null,
  } as never);

beforeEach(() => {
  dbMock.dbRead.userStrike.aggregate.mockResolvedValue({ _sum: { points: 0 } } as never);
  dbMock.dbRead.crucible.count.mockResolvedValue(0 as never);
});

describe('crucible judging', () => {
  it('refuses a participation-banned judge with the neutral message, whatever their score', async () => {
    asUser(BANNED);
    expect(await getCrucibleJudgeEligibility({ userId: 1 })).toMatchObject({
      canJudge: false,
      participationBanned: true,
    });
    await expect(assertCanJudgeCrucible({ userId: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: PARTICIPATION_BANNED_MESSAGE,
    });
  });

  it('refuses a participation-banned moderator too', async () => {
    asUser(BANNED);
    expect((await getCrucibleJudgeEligibility({ userId: 1, isModerator: true })).canJudge).toBe(
      false
    );
  });

  it('control: the same account without the ban may judge', async () => {
    asUser(HIGH_SCORE);
    expect((await getCrucibleJudgeEligibility({ userId: 1 })).canJudge).toBe(true);
  });
});

describe('creating challenges and crucibles', () => {
  it('refuses a participation-banned account', async () => {
    asUser(BANNED);
    await expect(assertUserAccountInGoodStanding(1)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const { canCreate, requirements } = await getCrucibleCreateEligibility(1);
    expect(canCreate).toBe(false);
    expect(requirements.find((r) => r.key === 'standing')).toMatchObject({
      met: false,
      banned: true,
    });
  });

  it('control: the same account without the ban is in good standing', async () => {
    asUser(HIGH_SCORE);
    await expect(assertUserAccountInGoodStanding(1)).resolves.toMatchObject({
      participationBanned: false,
    });
    const { requirements } = await getCrucibleCreateEligibility(1);
    expect(requirements.find((r) => r.key === 'standing')?.met).toBe(true);
  });
});

describe('creating, when only the primary has the ban yet', () => {
  it.each([
    ['a crucible', () => assertCanCreateCrucible(1)],
    ['a user challenge', () => assertCanCreateUserChallenge(1)],
  ])('refuses %s although the replica still reads the account as clean', async (_label, create) => {
    asUser(HIGH_SCORE);
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ meta: BANNED } as never);
    await expect(create()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: PARTICIPATION_BANNED_MESSAGE,
    });
  });
});
