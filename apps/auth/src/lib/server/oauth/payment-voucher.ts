import { BUZZ_PAYMENT_AUTHORIZATION_TYPE, type BuzzPaymentAuthorization } from '@civitai/auth';
import { TokenScope } from '@civitai/auth/token-scope';

/** The one scope a payment voucher holds; the subject token must hold it too. */
export const PAYMENT_VOUCHER_SCOPE = TokenScope.AIServicesWrite;

/** A voucher is redeemed as soon as it is issued, so a leaked one is short-lived. */
export const PAYMENT_VOUCHER_TTL = 5 * 60;

const ASSETS = new Set(['buzz:yellow', 'buzz:blue', 'buzz:green']);
// Buzz stores amounts as 32-bit integers.
const AMOUNT = /^[1-9][0-9]{0,8}$/;
const PAY_TO = /^[A-Za-z0-9:._-]{1,128}$/;
const FIELDS = new Set(['type', 'asset', 'max_amount', 'pay_to']);

type Parsed = { ok: true; payment: BuzzPaymentAuthorization } | { ok: false; reason: string };

/** The one Buzz payment an RFC 9396 `authorization_details` parameter asks for. */
export function parsePaymentAuthorization(raw: string): Parsed {
  const refuse = (reason: string): Parsed => ({ ok: false, reason });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse('authorization_details is not JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    return refuse('exactly one authorization detail is required');
  }
  const detail = parsed[0] as Record<string, unknown> | null;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return refuse('authorization detail is not an object');
  }
  // The hub signs these terms, so it signs nothing it has not checked.
  if (Object.keys(detail).some((key) => !FIELDS.has(key))) {
    return refuse('authorization detail has an unknown field');
  }
  if (detail.type !== BUZZ_PAYMENT_AUTHORIZATION_TYPE) return refuse('unsupported type');
  if (typeof detail.asset !== 'string' || !ASSETS.has(detail.asset)) {
    return refuse('unsupported asset');
  }
  if (typeof detail.max_amount !== 'string' || !AMOUNT.test(detail.max_amount)) {
    return refuse('invalid max_amount');
  }
  if (typeof detail.pay_to !== 'string' || !PAY_TO.test(detail.pay_to)) {
    return refuse('invalid pay_to');
  }
  return {
    ok: true,
    payment: {
      type: BUZZ_PAYMENT_AUTHORIZATION_TYPE,
      asset: detail.asset,
      max_amount: detail.max_amount,
      pay_to: detail.pay_to,
    },
  };
}
