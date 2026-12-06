import { describe, expect, it } from 'vitest';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { bountyRouter } from '~/server/routers/bounty.router';
import { bountyEntryRouter } from '~/server/routers/bountyEntry.router';
import { buzzRouter } from '~/server/routers/buzz.router';
import { buzzWithdrawalRequestRouter } from '~/server/routers/buzz-withdrawal-request.router';
import { creatorProgramRouter } from '~/server/routers/creator-program.router';
import { donationGoalRouter } from '~/server/routers/donation-goal.router';
import { userPaymentConfigurationRouter } from '~/server/routers/user-payment-configuration.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// A support session acting as creator 42. Moving the creator's money out of their account (payout
// setup, withdrawals, tips, donations, bounty awards and contributions) is never support work, so each is refused.
const ctx = (impersonatedBy: number | null) =>
  ({
    acceptableOrigin: true,
    user: {
      id: 42,
      isModerator: false,
      onboarding: 0xffff,
      muted: false,
      emailVerified: new Date(),
    },
    impersonatedBy,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { buzz: true, bounties: true, creatorsProgram: true },
    track: undefined,
  } as never);

type Call = (c: never) => Promise<unknown>;
// `takesInput`: a direct call stops at input validation, after the refusal would have run.
const sites: [string, Call, boolean][] = [
  [
    'userPaymentConfiguration.getOnboardinLink',
    (c) => userPaymentConfigurationRouter.createCaller(c).getOnboardinLink(),
    false,
  ],
  [
    'userPaymentConfiguration.getTipaltiDashboardUrl',
    (c) =>
      userPaymentConfigurationRouter.createCaller(c).getTipaltiDashboardUrl({ type: 1 } as never),
    true,
  ],
  [
    'creatorProgram.joinCreatorsProgram',
    (c) => creatorProgramRouter.createCaller(c).joinCreatorsProgram(),
    false,
  ],
  [
    'creatorProgram.bankBuzz',
    (c) => creatorProgramRouter.createCaller(c).bankBuzz({} as never),
    true,
  ],
  ['creatorProgram.extractBuzz', (c) => creatorProgramRouter.createCaller(c).extractBuzz(), false],
  [
    'creatorProgram.withdrawCash',
    (c) => creatorProgramRouter.createCaller(c).withdrawCash({} as never),
    true,
  ],
  [
    'buzzWithdrawalRequest.create',
    (c) => buzzWithdrawalRequestRouter.createCaller(c).create({ amount: 'x' } as never),
    true,
  ],
  [
    'buzzWithdrawalRequest.cancel',
    (c) => buzzWithdrawalRequestRouter.createCaller(c).cancel({} as never),
    true,
  ],
  ['buzz.tipUser', (c) => buzzRouter.createCaller(c).tipUser({} as never), true],
  ['donationGoal.donate', (c) => donationGoalRouter.createCaller(c).donate({} as never), true],
  ['bountyEntry.award', (c) => bountyEntryRouter.createCaller(c).award({} as never), true],
  [
    'bounty.addBenefactorUnitAmount',
    (c) => bountyRouter.createCaller(c).addBenefactorUnitAmount({} as never),
    true,
  ],
];

describe('creator money writes refuse an impersonated session', () => {
  it.each(sites)('%s refuses before it runs', async (_name, call) => {
    await expect(call(ctx(5))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
  });

  it.each(sites.filter(([, , takesInput]) => takesInput))(
    'control: %s signed in directly passes the refusal and stops at its input',
    async (_name, call) => {
      await expect(call(ctx(null))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  );
});
