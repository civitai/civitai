import Router from 'next/router';
import { clearBuzzBalance } from '~/components/Buzz/buzz-balance-reuse';

/**
 * Leaves the site for a payment or billing page whose URL the server returned: Stripe Checkout, a
 * Stripe hosted invoice, the Stripe billing portal, Coinbase Commerce, emerchantpay.
 *
 * It clears the Buzz balance stored for `buzzBalanceReuse` first. A credit from that page can land
 * while no tab listens to signals, and a load within 2 minutes of the return would otherwise show
 * the balance from before the purchase. Every such redirect goes through here; the ledger in
 * `__tests__/payment-redirects.test.ts` fails when one navigates on its own.
 *
 * `how` keeps each caller's navigation as it was: `push` is `Router.push` (an external URL is a full
 * page load), `replace` leaves no history entry for the page that started the payment.
 */
export function redirectToPayment(url: string, how: 'push' | 'replace' | 'assign' = 'push') {
  clearBuzzBalance();
  if (how === 'replace') window.location.replace(url);
  else if (how === 'assign') window.location.assign(url);
  else void Router.push(url);
}
