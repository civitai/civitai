import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { auctionRouter } from '../auction.router';
import { bountyRouter } from '../bounty.router';
import { buzzWithdrawalRequestRouter } from '../buzz-withdrawal-request.router';
import { buzzRouter } from '../buzz.router';
import { coinbaseRouter } from '../coinbase.router';
import { cosmeticShopRouter } from '../cosmetic-shop.router';
import { creatorProgramRouter } from '../creator-program.router';
import { creatorServiceDealRouter } from '../creator-service-deal.router';
import { donationGoalRouter } from '../donation-goal.router';
import { emerchantpayRouter } from '../emerchantpay.router';
import { nowPaymentsRouter } from '../nowpayments.router';
import { paddleRouter } from '../paddle.router';
import { paypalRouter } from '../paypal.router';
import { redeemableCodeRouter } from '../redeemableCode.router';
import { stripeRouter } from '../stripe.router';
import { subscriptionsRouter } from '../subscriptions.router';
import { userPaymentConfigurationRouter } from '../user-payment-configuration.router';

/**
 * Spending, moving, paying out or charging a user's money is never support work, so every such
 * procedure refuses an impersonated session through `refuseImpersonatedMoney`.
 *
 * MONEY_ROUTERS: every mutation is classified (refused, moderator-only, or exempt with its reason),
 * so a new mutation on one of these routers fails this file until someone decides which it is.
 * MIXED_ROUTERS hold a few money procedures among many others: only the listed ones are checked,
 * so a new money procedure there must be added by hand. Queries are not enumerated anywhere: a
 * query that charges, mints a checkout or a deposit address must be listed by hand too.
 *
 * The refusal must be the first middleware after the base procedure, so it runs before any rate
 * limit, input parse or handler. Callers drive a sample in money-writes-impersonation.test.ts.
 *
 * EXCLUDED: generation is outside this guard. The orchestrator router and the comics generation
 * procedures are generator code, owned and changed by the generator's owner. They are named below,
 * so adding the refusal to one fails this file until it moves to a refused list.
 */

type Spec = {
  file: string;
  router: unknown;
  refused: string[];
  modOnly: string[];
  exempt: Record<string, string>;
};

const MONEY_ROUTERS: Spec[] = [
  {
    file: 'user-payment-configuration.router.ts',
    router: userPaymentConfigurationRouter,
    refused: ['getOnboardinLink', 'getTipaltiDashboardUrl'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'creator-program.router.ts',
    router: creatorProgramRouter,
    refused: ['joinCreatorsProgram', 'bankBuzz', 'extractBuzz', 'withdrawCash'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'buzz-withdrawal-request.router.ts',
    router: buzzWithdrawalRequestRouter,
    refused: ['create', 'cancel'],
    modOnly: ['update'],
    exempt: {},
  },
  {
    file: 'buzz.router.ts',
    router: buzzRouter,
    refused: [
      'tipUser',
      'completeStripeBuzzPurchase',
      'claim',
      'claimDailyBoostReward',
      'claimWatchedAdReward',
    ],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'donation-goal.router.ts',
    router: donationGoalRouter,
    refused: ['donate'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'bounty.router.ts',
    router: bountyRouter,
    refused: ['upsert', 'delete', 'addBenefactorUnitAmount'],
    modOnly: ['refund'],
    exempt: {},
  },
  {
    file: 'auction.router.ts',
    router: auctionRouter,
    refused: [
      'createBid',
      'deleteBid',
      'deleteRecurringBid',
      'moveRecurringBidToLatest',
      'togglePauseRecurringBid',
    ],
    modOnly: ['modUpdateAuctionBase'],
    exempt: {},
  },
  {
    file: 'cosmetic-shop.router.ts',
    router: cosmeticShopRouter,
    refused: ['purchaseShopItem'],
    modOnly: [
      'upsertCosmetic',
      'upsertShopItem',
      'deleteShopItem',
      'upsertShopSection',
      'deleteShopSection',
      'updateSectionsOrder',
      'addShopItemToSection',
      'removeShopItemFromSection',
      'setShopItemEventTags',
    ],
    exempt: {
      toggleWishlistShopItem: "moves no money: the user's own wishlist",
    },
  },
  {
    file: 'creator-service-deal.router.ts',
    router: creatorServiceDealRouter,
    refused: [
      'request',
      'review',
      'editReview',
      'replyToReview',
      'attachReviewImage',
      'accept',
      'withdraw',
      'decline',
      'requestRevision',
      'acceptDelivery',
      'cancelLate',
      'cancelAndRefund',
      'requestCancellation',
      'respondCancellation',
      'openDispute',
    ],
    modOnly: ['hideReview'],
    exempt: {},
  },
  {
    file: 'redeemableCode.router.ts',
    router: redeemableCodeRouter,
    refused: ['consume'],
    modOnly: ['create', 'delete', 'upsertGiftNotice', 'deleteGiftNotice'],
    exempt: {},
  },
  {
    file: 'subscriptions.router.ts',
    router: subscriptionsRouter,
    refused: ['claimPrepaidToken', 'purchaseWithBuzz', 'claimAllPrepaidTokens'],
    modOnly: ['unlockTokens'],
    exempt: {},
  },
  {
    file: 'stripe.router.ts',
    router: stripeRouter,
    refused: [
      'createCustomer',
      'createSubscriptionSession',
      'previewSubscriptionChange',
      'createManageSubscriptionSession',
      'createCancelSubscriptionSession',
      'cancelSubscriptionWithFallback',
      'createDonateSession',
      'getPaymentIntent',
      'getSetupIntent',
    ],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'paddle.router.ts',
    router: paddleRouter,
    refused: [
      'createBuzzPurchaseTransaction',
      'processCompleteBuzzTransaction',
      'updateSubscription',
      'cancelSubscription',
      'purchaseBuzzWithSubscription',
      'getOrCreateCustomer',
      'getManagementUrls',
    ],
    modOnly: [],
    exempt: {
      refreshSubscription: 'moves no money: the service returns true without calling Paddle',
    },
  },
  {
    file: 'paypal.router.ts',
    router: paypalRouter,
    refused: ['createBuzzOrder', 'processBuzzOrder'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'coinbase.router.ts',
    router: coinbaseRouter,
    refused: ['createBuzzOrder', 'createCodeOrder'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'emerchantpay.router.ts',
    router: emerchantpayRouter,
    refused: ['createBuzzOrder'],
    modOnly: [],
    exempt: {},
  },
  {
    file: 'nowpayments.router.ts',
    router: nowPaymentsRouter,
    refused: ['reconcileMyDeposits', 'getDepositAddress'],
    modOnly: ['reconcileUserDeposits', 'flushCurrencyCache'],
    exempt: {},
  },
];

const MIXED_ROUTERS: { file: string; refused: string[] }[] = [
  { file: 'bountyEntry.router.ts', refused: ['award'] },
  { file: 'model-version.router.ts', refused: ['earlyAccessPurchase'] },
  { file: 'comics.router.ts', refused: ['purchaseChapterAccess', 'unlockPanelGeneration'] },
  { file: 'cosmetic.router.ts', refused: ['purchaseStickerUses'] },
  { file: 'games.router.ts', refused: ['start'] },
  { file: 'purchasable-reward.router.ts', refused: ['purchase'] },
  {
    file: 'crucible.router.ts',
    refused: ['create', 'update', 'submitEntry', 'cancel', 'withdrawEntry'],
  },
  {
    file: 'challenge.router.ts',
    refused: ['requestReview', 'upsertUserChallenge', 'deleteUserChallenge'],
  },
  {
    file: 'placement.router.ts',
    refused: [
      'createSticker',
      'submitToRemixGallery',
      'actOnStickers',
      'actOnRemixGallerySubmission',
      'retractRemixGallerySubmission',
      'declineOutOfBandRemixGallerySubmissions',
      'submitStorylineContinuation',
      'actOnStorylineContinuation',
      'retractStorylineContinuation',
    ],
  },
  { file: 'event.router.ts', refused: ['donate'] },
  { file: 'creator-shop.router.ts', refused: ['submitItem', 'submitPack', 'submitMysteryPack'] },
  { file: 'membership-gift.router.ts', refused: ['createCheckout', 'accept', 'keepMembership'] },
  {
    file: 'promotion.router.ts',
    refused: ['createGalleryPromotion', 'createModelPromotion', 'act'],
  },
  { file: 'merch.router.ts', refused: ['claimByKey'] },
  { file: 'prize.router.ts', refused: ['claim'] },
  { file: 'referral.router.ts', refused: ['redeem'] },
  { file: 'user.router.ts', refused: ['deletePaymentMethod', 'enableTipalti'] },
  { file: 'resource-load.router.ts', refused: ['submit'] },
];

const EXCLUDED: { file: string; procedures: string[] }[] = [
  {
    file: 'orchestrator.router.ts',
    procedures: [
      'enhancePrompt',
      'expandServiceDealPrompt',
      'updateWorkflow',
      'boostWorkflow',
      'generateFromGraph',
      'createTraining',
      'iterateGenerate',
    ],
  },
  {
    file: 'comics.router.ts',
    procedures: [
      'enhancePromptText',
      'createPanel',
      'iterateGenerate',
      'generateComicImage',
      'planChapterPanels',
      'smartCreateChapter',
      'enhancePanel',
      'bulkCreatePanels',
    ],
  },
];

function proceduresOf(router: unknown) {
  return (router as { _def: { procedures: Record<string, { _def: { type: string } }> } })._def
    .procedures;
}

// Comments go first, so a refusal named in a comment does not count.
function sourceOf(file: string) {
  return readFileSync(path.join(__dirname, '..', file), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const refusesFirst = (source: string, name: string) =>
  new RegExp(String.raw`\n +${name}: \w+\s*\.use\(refuseImpersonatedMoney\)`).test(source);
const definesOnce = (source: string, name: string) =>
  (source.match(new RegExp(String.raw`\n +${name}: `, 'g')) ?? []).length === 1;

describe.each(MONEY_ROUTERS)('$file', ({ file, router, refused, modOnly, exempt }) => {
  const source = sourceOf(file);
  const procedures = proceduresOf(router);

  it('classifies every mutation exactly once', () => {
    const classified = [...refused, ...modOnly, ...Object.keys(exempt)];
    expect(
      classified.filter((n, i) => classified.indexOf(n) !== i),
      'listed in more than one class'
    ).toEqual([]);
    const mutations = Object.keys(procedures).filter((n) => procedures[n]._def.type === 'mutation');
    expect(
      mutations.filter((n) => !classified.includes(n)).sort(),
      'mutations that are neither refused, moderator-only nor exempt'
    ).toEqual([]);
    expect(
      classified.filter((n) => !(n in procedures)),
      'listed names that are not procedures on this router'
    ).toEqual([]);
  });

  it('every refused procedure refuses first', () => {
    expect(
      refused.filter((n) => !definesOnce(source, n) || !refusesFirst(source, n)),
      'listed refused, but refuseImpersonatedMoney is not the first middleware'
    ).toEqual([]);
  });

  it('every moderator-only mutation is built on moderatorProcedure', () => {
    expect(
      modOnly.filter((n) => !new RegExp(String.raw`\n  ${n}: moderatorProcedure\b`).test(source)),
      'listed moderator-only, not'
    ).toEqual([]);
  });

  it('no exempt mutation refuses', () => {
    expect(
      Object.keys(exempt).filter((n) => refusesFirst(source, n)),
      'refuses now; move it to refused'
    ).toEqual([]);
  });
});

describe.each(EXCLUDED)('$file (excluded generation procedures)', ({ file, procedures }) => {
  it('every excluded procedure exists and does not refuse', () => {
    const source = sourceOf(file);
    expect(
      procedures.filter((n) => !definesOnce(source, n)),
      'named excluded, but not defined exactly once in this file'
    ).toEqual([]);
    expect(
      procedures.filter((n) => refusesFirst(source, n)),
      'refuses now; move it to a refused list'
    ).toEqual([]);
  });
});

describe.each(MIXED_ROUTERS)('$file (listed money procedures only)', ({ file, refused }) => {
  it('every listed money procedure refuses first', () => {
    const source = sourceOf(file);
    expect(
      refused.filter((n) => !definesOnce(source, n) || !refusesFirst(source, n)),
      'listed refused, but refuseImpersonatedMoney is not the first middleware'
    ).toEqual([]);
  });
});
