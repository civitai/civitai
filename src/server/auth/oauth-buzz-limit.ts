import type { BuzzLimit } from '~/server/schema/api-key.schema';
import { simpleBuzzLimitToBudgets } from '~/server/schema/api-key.schema';

/** Where an OAuth app's Buzz limit comes from: the user's consent, or the default daily cap. */
export type OauthBuzzLimitSource = 'consent' | 'default';

export type EffectiveOauthBuzzLimit = { limit: BuzzLimit; source: OauthBuzzLimitSource };

/** What a request carries: the limit and its source, or no limit at all. */
export type ServedOauthBuzzLimit = EffectiveOauthBuzzLimit | { limit: null; source: null };

/** Whether `limit` sets any budget. Null and `[]` both mean none. */
export function hasBuzzLimit(limit: BuzzLimit | null | undefined): limit is BuzzLimit {
  return !!limit && limit.length > 0;
}

/** The default cap as stored budgets: one sliding one-day budget of `planBuzzPerDay`. */
export function defaultOauthBuzzLimit(planBuzzPerDay: number): BuzzLimit {
  return simpleBuzzLimitToBudgets({ limit: planBuzzPerDay, period: 'day' }) ?? [];
}

/**
 * The limit an OAuth app is held to: the consent's when it sets one, else the default daily cap of
 * `planBuzzPerDay`. Pure.
 */
export function effectiveOauthBuzzLimit(
  consentLimit: BuzzLimit | null | undefined,
  planBuzzPerDay: number
): EffectiveOauthBuzzLimit {
  if (hasBuzzLimit(consentLimit)) return { limit: consentLimit, source: 'consent' };
  return { limit: defaultOauthBuzzLimit(planBuzzPerDay), source: 'default' };
}

export type OauthBuzzLimitReads = {
  /** Flag `oauth-default-cap`. */
  defaultCapOn: () => Promise<boolean>;
  /** The user's default daily cap (`oauthDefaultBuzzPerDay`). */
  planBuzzPerDay: () => Promise<number>;
};

/**
 * The limit an OAuth request carries (`req.context.buzzLimit`, /api/v1/me). With the flag off a
 * consent that sets no limit serves none, as before the default existed. The flag and the tier are
 * read only for such a consent. A failed flag read serves none; the tier read never throws.
 */
export async function servedOauthBuzzLimit(
  consentLimit: BuzzLimit | null | undefined,
  reads: OauthBuzzLimitReads
): Promise<ServedOauthBuzzLimit> {
  if (hasBuzzLimit(consentLimit)) return { limit: consentLimit, source: 'consent' };
  const on = await reads.defaultCapOn().catch(() => false);
  if (!on) return { limit: null, source: null };
  return effectiveOauthBuzzLimit(consentLimit, await reads.planBuzzPerDay());
}

/** The reads `servedOauthBuzzLimit` uses in production, for one user. */
export function oauthBuzzLimitReads(
  userId: number,
  user: { tier?: string | null } | null
): OauthBuzzLimitReads {
  return {
    defaultCapOn: async () => {
      const { FLIPT_FEATURE_FLAGS, isFlipt } = await import('~/server/flipt/client');
      return isFlipt(FLIPT_FEATURE_FLAGS.OAUTH_DEFAULT_CAP);
    },
    planBuzzPerDay: async () => {
      const { oauthDefaultBuzzPerDay } = await import(
        '~/server/services/blocks/user-app-caps.service'
      );
      return oauthDefaultBuzzPerDay(userId, { user });
    },
  };
}
