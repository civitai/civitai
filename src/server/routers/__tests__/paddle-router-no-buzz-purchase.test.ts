import { describe, expect, it } from 'vitest';
import { paddleRouter } from '~/server/routers/paddle.router';

/**
 * The site has not offered Paddle checkout for Buzz since `usePaymentProvider` stopped returning
 * `Paddle`, so the paddle router keeps only what existing Paddle subscribers use (plan changes,
 * cancellation, management URLs, customer lookup, refresh). Paddle Buzz payments are credited by
 * the `transaction.completed` webhook alone; no client-callable procedure creates a Paddle Buzz
 * transaction or credits one.
 *
 * The ledger pins the router's whole procedure set, so a Buzz purchase procedure added back under
 * any name fails it, as does dropping a subscriber procedure.
 */

type AnyRouter = { _def: { procedures: Record<string, unknown> } };
const procedureNames = () => Object.keys((paddleRouter as unknown as AnyRouter)._def.procedures);

describe('paddle router', () => {
  it.each([
    'createBuzzPurchaseTransaction',
    'processCompleteBuzzTransaction',
    'purchaseBuzzWithSubscription',
  ])('has no %s procedure', (name) => {
    expect(procedureNames()).not.toContain(name);
  });

  it('exposes exactly the subscriber-management procedures', () => {
    expect(procedureNames().sort()).toEqual(
      [
        'cancelSubscription',
        'getManagementUrls',
        'getOrCreateCustomer',
        'hasSubscription',
        'refreshSubscription',
        'updateSubscription',
      ].sort()
    );
  });
});
