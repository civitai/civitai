/**
 * Buzz is sold at a fixed ratio of 10 Buzz per USD cent ($1.00 = 1,000 Buzz).
 */
export const BUZZ_PER_USD_CENT = 10;

/**
 * Derive the USD charge, in whole cents, for a Buzz amount.
 *
 * Every payment provider we hand this value to expects an amount in the
 * currency's *minor unit*, which must be a whole number. The division is the
 * only place a fraction can be introduced: the Buzz amount is free-typed, so
 * anything that is not a multiple of 10 (e.g. 10,004) divides to a fractional
 * number of cents.
 *
 * 🔴 THIS HELPER IS NOT THE ONLY DEFENCE, AND THE SCHEMAS ARE NOT INTERCHANGEABLE
 * WITH IT. The provider ROUTE-INPUT schemas that accept a `unitAmount` now
 * carry `.int()` — stripe's `paymentIntentCreationSchema`, coinbase's and
 * emerchantpay's `createBuzzChargeSchema` — so
 * a fraction handed to one of THOSE routes is refused at our own trust boundary
 * rather than on Stripe alone. Per SCHEMA, not per file: stripe's
 * nested METADATA schema carries a second, still-unbounded `unitAmount`.
 * That was NOT true until it was measured: with this helper bypassed, a fractional
 * amount reached `coinbase.service.ts` and left as a sub-cent `local_price.amount`
 * of "10.004".
 *
 * 🔴 "Those routes" is not "every route". `coinbase.createCodeOrder` takes a
 * `buzzAmount` and no `unitAmount` at all, then divides by 10 inside
 * `coinbase.service.ts` — downstream of every schema bound above, so it can still
 * produce a sub-cent `local_price.amount`. It is unreached from the UI and
 * deliberately out of scope here. It is NOT covered.
 *
 * 🔴 Do NOT assume a provider's own tamper check covers this. Coinbase's
 * (`unitAmount !== buzzAmount / 10`) compares two values derived from the SAME
 * division, so a fractional pair is perfectly self-consistent and it passes. The
 * schema bound is the defence; the tamper check is blind to this class.
 *
 * Ceil, never round or floor: the buyer must never be granted more Buzz than
 * they are charged for. The submitted Buzz amount is re-derived from the value
 * returned here, so the pair stays consistent with the server-side
 * `unitAmount === buzzAmount / 10` tamper check.
 */
export function buzzAmountToUnitAmount(buzzAmount: number): number {
  return Math.ceil(buzzAmount / BUZZ_PER_USD_CENT);
}

/**
 * Read a Buzz amount from a URL parameter (`/purchase/buzz?amount=15000`).
 * Only a plain run of digits counts; anything else (decimals, signs, exponents,
 * text, zero) is ignored. A valid amount is clamped into `[min, max]` (Buzz).
 */
export function parseBuzzAmountParam(
  raw: unknown,
  { min = 0, max = Number.MAX_SAFE_INTEGER }: { min?: number; max?: number } = {}
): number | undefined {
  const value = typeof raw === 'number' ? String(raw) : raw;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return undefined;
  const amount = Number(value);
  if (amount <= 0) return undefined;
  return Math.min(Math.max(amount, min), max);
}

type PackageLike = { id: string; unitAmount: number | null; buzzAmount?: number | null };

/**
 * Decide what `?amount=` preselects: the package that sells exactly that Buzz,
 * else a custom amount (Buzz plus its ceiled USD cents). `undefined` for junk.
 * `minCharge` and `maxCharge` are in USD cents.
 */
export function resolveInitialBuzzSelection<T extends PackageLike>(
  packages: T[],
  raw: unknown,
  { minCharge, maxCharge }: { minCharge: number; maxCharge: number }
):
  | { kind: 'package'; pkg: T }
  | { kind: 'custom'; buzzAmount: number; unitAmount: number }
  | undefined {
  const buzzAmount = parseBuzzAmountParam(raw, {
    min: minCharge * BUZZ_PER_USD_CENT,
    max: maxCharge * BUZZ_PER_USD_CENT,
  });
  if (!buzzAmount) return undefined;
  const pkg = packages.find(
    (p) => p.unitAmount && (p.buzzAmount ?? p.unitAmount * BUZZ_PER_USD_CENT) === buzzAmount
  );
  if (pkg) return { kind: 'package', pkg };
  // Buzz is sold in whole cents (10 Buzz): show what is charged, not an amount that rounds up.
  const unitAmount = buzzAmountToUnitAmount(buzzAmount);
  return { kind: 'custom', buzzAmount: unitAmount * BUZZ_PER_USD_CENT, unitAmount };
}
