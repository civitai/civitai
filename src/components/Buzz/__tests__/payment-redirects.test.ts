import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, test } from 'vitest';
import { sourceFiles } from '../../../../test/source-scan';
import { stripComments } from '../../../../test/strip-comments';

/**
 * SOURCE GATE: every way the browser leaves for a payment provider clears the stored Buzz balance.
 *
 * With `buzzBalanceReuse` on, a load reuses the balance stored in the last 2 minutes. A credit from
 * a provider's page (Stripe Checkout, a hosted invoice, the billing portal, a bank step, Coinbase,
 * emerchantpay, Paddle) can land while no tab listens to signals, so the stored copy is cleared
 * before the browser goes there. The behavioural cases are `Stripe/payment-redirect.browser.test.tsx`
 * and `payment-redirect.test.ts`; this file keeps the population complete. It pins:
 *
 * 1. every `redirectToPayment(` call (a server-returned payment URL), per file;
 * 2. in files that handle payments, every navigation to a computed URL that does NOT go through
 *    `redirectToPayment`, each with the reason it is not a payment page;
 * 3. every payment SDK call that can leave the page, each preceded by `clearBuzzBalance()` in the
 *    same function;
 * 4. every link whose href is a payment URL field, each clearing on click.
 *
 * It fails when a site is added, removed or stops clearing.
 */

const ROOT = path.resolve(__dirname, '../../../..');
const DEFINITION = 'components/Buzz/payment-redirect.ts';

const files = sourceFiles(ROOT)
  .map((rel) => ({
    rel: rel.replace(/^src\//, ''),
    code: stripComments(readFileSync(path.join(ROOT, rel), 'utf8')),
  }))
  .filter(({ rel }) => rel !== DEFINITION);

const EXPECTED_REDIRECTS: Record<string, number> = {
  'components/Buzz/BuzzPurchase/Buttons/BuzzCoinbaseButton.tsx': 1,
  'components/Buzz/BuzzPurchase/Buttons/BuzzEmerchantPayButton.tsx': 1,
  'components/Coinbase/util.ts': 1,
  'components/Stripe/DonateButton.tsx': 1,
  'components/Stripe/ManageSubscriptionButton.tsx': 1,
  // Upgrade modal (Checkout or hosted invoice) and the cancel fallback (billing portal).
  'components/Stripe/MembershipChangePrevention.tsx': 2,
  // Stripe Checkout or a hosted invoice for a plan change waiting on payment.
  'components/Stripe/SubscribeButton.tsx': 1,
  'pages/pricing/gift.tsx': 1,
  'pages/user/membership.tsx': 1,
};

/** Navigations to a computed URL in payment files that are not payment pages, and why. */
const NOT_PAYMENT_NAVIGATIONS: Record<string, string[]> = {
  // Civitai's own Buzz page on the green or red domain, in a new tab; a purchase there leaves for
  // the provider from that domain, through these same sites.
  'components/Buzz/BuzzPurchase/BuzzPurchaseImproved.tsx': ['window.open(syncAccount'],
  'pages/user/membership.tsx': ['window.open(syncAccount'],
};

const EXPECTED_SDK_CALLS: Record<string, string[]> = {
  'components/Account/PaymentMethodsCard.tsx': ['Checkout.open'],
  'components/Buzz/useStripePaymentMethodSetup.ts': ['confirmSetup'],
  'components/Buzz/useStripeTransaction.ts': ['confirmPayment', 'confirmPayment'],
  'components/Stripe/DonateButton.tsx': ['redirectToCheckout'],
  'components/Stripe/MembershipChangePrevention.tsx': ['redirectToCheckout'],
  'components/Stripe/SubscribeButton.tsx': ['redirectToCheckout', 'Checkout.open'],
};

const EXPECTED_PAYMENT_LINKS: Record<string, number> = {
  'components/Account/PaymentMethodsCard.tsx': 1,
  'components/Stripe/PlanChangeCharge.tsx': 1,
  'pages/user/membership.tsx': 2,
};

/** A file that calls a payment router or SDK, or reads a field that carries a payment URL. */
const PAYMENT_FILE =
  /trpc\.(stripe|paddle|coinbase|emerchantpay|nowPayments|membershipGift)\.|getClientStripe\(|usePaddle\(|useStripe\(|useMutateCoinbase\(|useMutateEmerchantPay\(|\b(hosted_url|redirect_url|portalUrl|invoiceUrl|updatePaymentMethod|checkoutUrl)\b/;
const NAVIGATION =
  /\b((?:Router|router)\.(?:push|replace)|(?:window\.)?location\.(?:assign|replace)|window\.open)\(\s*([^(),\s]*)|(?:\b(?:window|document)\.location(?:\.href)?|\blocation\.href)\s*=(?!=)\s*([^(;\s]*)/g;
const SDK_CALL =
  /\.(redirectToCheckout|confirmPayment|confirmSetup|confirmCardPayment|confirmCardSetup|handleNextAction|handleCardAction|Checkout\.open)\(/g;
const PAYMENT_HREF =
  /href=\{[^}]*\b(hosted_url|redirect_url|portalUrl|invoiceUrl|updatePaymentMethod|checkoutUrl)\b/g;
const CLEAR_ON_CLICK = /onClick=\{\s*\(\)\s*=>\s*clearBuzzBalance\(\)\s*\}/;

/** `primitive(argHead` for each navigation to a computed URL (not a literal path or route object). */
function computedNavigations(code: string) {
  const found: string[] = [];
  for (const m of code.matchAll(NAVIGATION)) {
    const arg = m[2] ?? m[3] ?? '';
    if (/^['"`]\//.test(arg) || arg.startsWith('{')) continue;
    found.push(m[1] ? `${m[1]}(${arg}` : `location.href = ${arg}`);
  }
  return found;
}

/** SDK calls with no `clearBuzzBalance()` earlier in the same function. */
function sdkCalls(code: string) {
  const calls: Array<{ name: string; clears: boolean }> = [];
  for (const m of code.matchAll(SDK_CALL)) {
    const before = code.slice(0, m.index);
    const lastClear = before.lastIndexOf('clearBuzzBalance()');
    const between = lastClear < 0 ? '' : before.slice(lastClear);
    const clears = lastClear >= 0 && !/=>|\bfunction\b/.test(between);
    calls.push({ name: m[1], clears });
  }
  return calls;
}

/** For each link whose href is a payment URL field, whether its opening tag clears on click. */
function paymentLinks(code: string) {
  const links: boolean[] = [];
  for (const m of code.matchAll(PAYMENT_HREF)) {
    const start = code.lastIndexOf('<', m.index);
    let depth = 0;
    let end = m.index;
    for (; end < code.length; end++) {
      const c = code[end];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) break;
    }
    links.push(CLEAR_ON_CLICK.test(code.slice(start, end)));
  }
  return links;
}

describe('payment redirects clear the stored Buzz balance', () => {
  test('the detectors flag a raw payment redirect, an SDK call with no clear, and a bare link', () => {
    const raw = `trpc.stripe.createX.useMutation({ onSuccess: ({ url }) => Router.push(url) });
      const go = () => { window.location.href = data.url; };
      router.push('/user/membership'); Router.push({ pathname: '/x' });`;
    expect(computedNavigations(raw)).toEqual(['Router.push(url', 'location.href = data.url']);
    expect(
      sdkCalls(`clearBuzzBalance(); const f = async () => { await stripe.redirectToCheckout({}) };`)
    ).toEqual([{ name: 'redirectToCheckout', clears: false }]);
    expect(sdkCalls(`clearBuzzBalance();\n await stripe.confirmPayment({})`)).toEqual([
      { name: 'confirmPayment', clears: true },
    ]);
    expect(paymentLinks(`<Anchor href={data.invoiceUrl} target="_blank">`)).toEqual([false]);
    expect(
      paymentLinks(`<Anchor href={data.invoiceUrl} onClick={() => clearBuzzBalance()} x="1">`)
    ).toEqual([true]);
    // A handler would be passed the click event as the storage, and clear nothing.
    expect(paymentLinks(`<Anchor href={data.invoiceUrl} onClick={clearBuzzBalance}>`)).toEqual([
      false,
    ]);
  });

  test('every redirect to a server-returned payment URL goes through redirectToPayment', () => {
    const found: Record<string, number> = {};
    for (const { rel, code } of files) {
      const count = code.match(/\bredirectToPayment\(/g)?.length ?? 0;
      if (count) found[rel] = count;
    }
    expect(found).toEqual(EXPECTED_REDIRECTS);
  });

  test('a payment file navigates to a computed URL only through redirectToPayment', () => {
    const found: Record<string, string[]> = {};
    for (const { rel, code } of files) {
      if (!PAYMENT_FILE.test(code)) continue;
      const navigations = computedNavigations(code);
      if (navigations.length) found[rel] = navigations;
    }
    expect(found).toEqual(NOT_PAYMENT_NAVIGATIONS);
  });

  test('every payment SDK call that can leave the page clears first', () => {
    const found: Record<string, string[]> = {};
    const notClearing: string[] = [];
    for (const { rel, code } of files) {
      const calls = sdkCalls(code);
      if (calls.length) found[rel] = calls.map((call) => call.name);
      for (const call of calls) if (!call.clears) notClearing.push(`${rel}: ${call.name}`);
    }
    expect(found).toEqual(EXPECTED_SDK_CALLS);
    expect(notClearing).toEqual([]);
  });

  test('every link to a payment URL clears on click', () => {
    const found: Record<string, number> = {};
    const notClearing: string[] = [];
    for (const { rel, code } of files) {
      const links = paymentLinks(code);
      if (links.length) found[rel] = links.length;
      if (links.some((clears) => !clears)) notClearing.push(rel);
    }
    expect(found).toEqual(EXPECTED_PAYMENT_LINKS);
    expect(notClearing).toEqual([]);
  });
});
