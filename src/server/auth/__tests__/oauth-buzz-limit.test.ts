import { describe, expect, it } from 'vitest';
import {
  effectiveOauthBuzzLimit,
  servedOauthBuzzLimit,
  type OauthBuzzLimitReads,
} from '~/server/auth/oauth-buzz-limit';
import { resolveOwnKeyToken, type OwnKeyReads } from '~/server/orchestrator/offline-spend-cap';
import {
  oauthDefaultBuzzPerDay,
  oauthStoredBuzzPerDay,
} from '~/server/services/blocks/user-app-caps.service';
import { defaultUsageLimitConfig } from '~/shared/constants/usage-limits';
import { ApiKeyType } from '~/shared/utils/prisma/enums';

const USER = 77;
const BEARER = 'civitai_app-token';
const SET = [{ type: 'sliding' as const, limit: 300, window: 'day' as const, unit: 1 }];
const dayBudget = (limit: number) => [{ type: 'sliding', limit, window: 'day', unit: 1 }];

describe('effectiveOauthBuzzLimit', () => {
  it('keeps the consent limit when it sets one', () => {
    expect(effectiveOauthBuzzLimit(SET, 50_000)).toEqual({ limit: SET, source: 'consent' });
  });

  it.each([
    ['null', null],
    ['[]', []],
  ])('a %s consent gets one sliding day budget of the plan cap', (_, consent) => {
    expect(effectiveOauthBuzzLimit(consent, 75_000)).toEqual({
      limit: dayBudget(75_000),
      source: 'default',
    });
  });
});

describe('oauthDefaultBuzzPerDay', () => {
  const getConfig = async () => defaultUsageLimitConfig;

  it("reads the given user's tier cap, not the strictest", async () => {
    await expect(oauthDefaultBuzzPerDay(USER, { getConfig, user: { tier: 'gold' } })).resolves.toBe(
      200_000
    );
  });

  it('reads the tier of a looked-up user', async () => {
    const getSessionUser = async () => ({ id: USER, tier: 'silver' } as never);
    await expect(oauthDefaultBuzzPerDay(USER, { getConfig, getSessionUser })).resolves.toBe(
      100_000
    );
  });

  it('serves the strictest tier when the user read fails', async () => {
    const getSessionUser = async () => {
      throw new Error('down');
    };
    await expect(oauthDefaultBuzzPerDay(USER, { getConfig, getSessionUser })).resolves.toBe(50_000);
  });

  it('a tier configured at 0 gets the code default for that tier, never a 0 (no cap) rule', async () => {
    const id = 'apps.buzz-daily';
    const zero = new Map(defaultUsageLimitConfig).set(id, {
      ...defaultUsageLimitConfig.get(id)!,
      base: 0,
      byTier: {},
    });
    await expect(
      oauthDefaultBuzzPerDay(USER, { getConfig: async () => zero, user: { tier: 'silver' } })
    ).resolves.toBe(100_000);
    const getSessionUser = async () => null;
    await expect(
      oauthDefaultBuzzPerDay(USER, { getConfig: async () => zero, getSessionUser })
    ).resolves.toBe(50_000);
  });

  it('serves the code defaults when the config read fails, never no limit', async () => {
    const failing = async () => {
      throw new Error('down');
    };
    await expect(
      oauthDefaultBuzzPerDay(USER, { getConfig: failing, user: { tier: 'bronze' } })
    ).resolves.toBe(75_000);
  });
});

describe('oauthStoredBuzzPerDay', () => {
  const id = 'apps.buzz-daily';
  const lowFree = new Map(defaultUsageLimitConfig).set(id, {
    ...defaultUsageLimitConfig.get(id)!,
    base: 10_000,
  });
  const getConfig = async () => lowFree;

  it('a failed user read gives the consent budget ceiling, not the strictest tier', async () => {
    const getSessionUser = async () => {
      throw new Error('down');
    };
    await expect(oauthStoredBuzzPerDay(USER, { getConfig, getSessionUser })).resolves.toBe(50_000);
    // The served value on the same read is the strictest tier; that one is never stored.
    await expect(oauthDefaultBuzzPerDay(USER, { getConfig, getSessionUser })).resolves.toBe(10_000);
  });

  it("a read user gets their tier's cap", async () => {
    const getSessionUser = async () => ({ id: USER, tier: 'free' } as never);
    await expect(oauthStoredBuzzPerDay(USER, { getConfig, getSessionUser })).resolves.toBe(10_000);
  });
});

// The two OAuth flags: `oauth-default-cap` (default limit served and forwarded) and
// `oauth-offline-grant` (consent-set limit forwarded). Each request goes through the same two steps
// as production: the bearer lookup's served limit, then the orchestrator-token rule.
describe.each([
  { defaultCap: false, offlineGrant: false },
  { defaultCap: false, offlineGrant: true },
  { defaultCap: true, offlineGrant: false },
  { defaultCap: true, offlineGrant: true },
])('oauth-default-cap $defaultCap, oauth-offline-grant $offlineGrant', (flags) => {
  const limitReads: OauthBuzzLimitReads = {
    defaultCapOn: async () => flags.defaultCap,
    planBuzzPerDay: async () => 50_000,
  };
  const tokenReads: OwnKeyReads = {
    offlineGrantFlagOn: async () => flags.offlineGrant,
    defaultCapFlagOn: async () => flags.defaultCap,
    userKeyFlagOn: async () => true,
  };
  const forwarded = async (consent: typeof SET | null) => {
    const served = await servedOauthBuzzLimit(consent, limitReads);
    const token = await resolveOwnKeyToken(
      {
        userId: USER,
        sessionUserId: USER,
        credential: {
          subject: { type: 'oauth', id: 'app' },
          apiKeyId: 1,
          apiKeyType: ApiKeyType.Access,
        },
        buzzLimit: served.limit,
        buzzLimitSource: served.source,
        bearerToken: () => BEARER,
      },
      tokenReads
    );
    return { served, token };
  };

  it('a consent with a limit serves it, forwarded under either flag', async () => {
    const { served, token } = await forwarded(SET);
    expect(served).toEqual({ limit: SET, source: 'consent' });
    expect(token).toBe(flags.offlineGrant || flags.defaultCap ? BEARER : null);
  });

  it('a consent with no limit serves the default only with oauth-default-cap', async () => {
    const { served, token } = await forwarded(null);
    if (flags.defaultCap) {
      expect(served).toEqual({ limit: dayBudget(50_000), source: 'default' });
      expect(token).toBe(BEARER);
    } else {
      expect(served).toEqual({ limit: null, source: null });
      expect(token).toBeNull();
    }
  });
});

describe('servedOauthBuzzLimit', () => {
  it('serves no limit when the flag read fails', async () => {
    const served = await servedOauthBuzzLimit(null, {
      defaultCapOn: async () => {
        throw new Error('flipt down');
      },
      planBuzzPerDay: async () => 50_000,
    });
    expect(served).toEqual({ limit: null, source: null });
  });

  it('reads neither the flag nor the tier for a consent with a limit', async () => {
    const fail = async (): Promise<never> => {
      throw new Error('must not be read');
    };
    const served = await servedOauthBuzzLimit(SET, { defaultCapOn: fail, planBuzzPerDay: fail });
    expect(served.source).toBe('consent');
  });
});
