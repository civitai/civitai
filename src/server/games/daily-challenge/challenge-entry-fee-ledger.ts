// The Buzz ledger keys of a user challenge's entry-fee legs, shared by the charge and the reconcile
// that reads them back by prefix.
export const entryFeeLegPrefix = (kind: 'house' | 'fee', challengeId: number) =>
  `challenge-entry-${kind}-${challengeId}-`;
export const houseFeeExternalId = (challengeId: number, imageId: number) =>
  `${entryFeeLegPrefix('house', challengeId)}${imageId}`;
export const poolFeeExternalId = (challengeId: number, imageId: number) =>
  `${entryFeeLegPrefix('fee', challengeId)}${imageId}`;

/** Set in the details of every pool leg charged by code that records the leg in ChallengeEntryFee. */
export const POOL_CREDIT_MARKER = 'recordsPaid';
export const hasPoolCreditMarker = (leg: { details?: unknown } | null | undefined) =>
  (leg?.details as Record<string, unknown> | null | undefined)?.[POOL_CREDIT_MARKER] === true;
