import { afterEach, describe, expect, it, vi } from 'vitest';
import { landingSeedInputs } from '~/components/Model/Landing/models-landing-seed';
import { NsfwLevel } from '~/server/common/enums';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ModelsLandingSeedDeps } from '~/server/utils/ssr-models-landing-seed';
import {
  MODELS_LANDING_SEED_TIMEOUT_MS,
  seedModelsLandingForRender,
} from '~/server/utils/ssr-models-landing-seed';
import { Flags } from '~/shared/utils/flags';
import type { Session } from '~/types/session';

// `seedModelsLandingForRender` with its calls replaced by recorders (the real ones build the tRPC
// server helpers over the app router): what it prefetches, when it declines, and that it never throws.

const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36';
const PG_R = Flags.arrayToInstance([NsfwLevel.PG, NsfwLevel.R]);

function harness(overrides: Partial<ModelsLandingSeedDeps> = {}) {
  const calls = { helpers: 0, landing: [] as unknown[], spotlight: [] as unknown[], hidden: 0 };
  const deps: ModelsLandingSeedDeps = {
    createHelpers: async () => {
      calls.helpers++;
      return {
        model: { getLanding: { prefetch: async (input) => void calls.landing.push(input) } },
        landingSpotlight: {
          getCards: { prefetch: async (input) => void calls.spotlight.push(input) },
        },
      };
    },
    prefetchHiddenPreferences: async () => {
      calls.hidden++;
    },
    dehydrate: () => 'dehydrated',
    timeoutMs: MODELS_LANDING_SEED_TIMEOUT_MS,
    ...overrides,
  };
  return { calls, deps };
}

const signedIn = (user: Partial<Session['user'] & object>): Session =>
  ({ user: { id: 9, username: 'viewer', showNsfw: true, ...user } } as unknown as Session);

function request({
  session = null,
  headers = {},
  domain = 'red' as const,
  canViewNsfw = true,
}: {
  session?: Session | null;
  headers?: Record<string, string>;
  domain?: 'red' | 'blue' | 'green';
  canViewNsfw?: boolean;
} = {}) {
  return {
    req: { headers: { host: 'civitai.red', 'user-agent': PHONE_UA, ...headers }, url: '/models' },
    res: {},
    session,
    settings: undefined,
    features: { canViewNsfw } as FeatureAccess,
    domain,
    region: undefined,
    verifiedBot: false,
  } as unknown as Parameters<typeof seedModelsLandingForRender>[0];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('seedModelsLandingForRender', () => {
  it('prefetches Featured, Hot at the level the client will ask with, and the hidden preferences', async () => {
    const { calls, deps } = harness();
    const seeded = await seedModelsLandingForRender(
      request({ session: signedIn({ browsingLevel: PG_R }) }),
      deps
    );

    expect(seeded).toEqual({ trpcState: 'dehydrated', landingSeed: { compact: true } });
    expect(calls.landing).toEqual([landingSeedInputs(PG_R).landing]);
    expect(calls.spotlight).toEqual([{ surface: 'Models' }]);
    expect(calls.hidden).toBe(1);
  });

  // C1: `_app`'s session comes from its settings bootstrap, which never records a key's credential
  // on this request, so the helpers would serve the key with full scope.
  it('declines a request carrying an Authorization header, building nothing', async () => {
    const { calls, deps } = harness();
    const seeded = await seedModelsLandingForRender(
      request({
        session: signedIn({ browsingLevel: PG_R }),
        headers: { authorization: 'Bearer k' },
      }),
      deps
    );

    expect(seeded).toBeNull();
    expect(calls.helpers).toBe(0);
  });

  // C2: the client asks with the saved level as is; the procedure drops Blocked for a
  // non-moderator in place, so a prefetched key would never be the client's.
  it('declines a non-moderator whose saved level carries Blocked', async () => {
    const { calls, deps } = harness();
    const saved = Flags.addFlag(PG_R, NsfwLevel.Blocked);
    const seeded = await seedModelsLandingForRender(
      request({ session: signedIn({ browsingLevel: saved }) }),
      deps
    );

    expect(seeded).toBeNull();
    expect(calls.helpers).toBe(0);
  });

  it('seeds a moderator with Blocked at that very level', async () => {
    const { calls, deps } = harness();
    const saved = Flags.addFlag(PG_R, NsfwLevel.Blocked);
    await seedModelsLandingForRender(
      request({ session: signedIn({ browsingLevel: saved, isModerator: true }) }),
      deps
    );

    expect(calls.landing).toEqual([landingSeedInputs(saved).landing]);
  });

  it.each([
    [
      'the helpers fail to build',
      { createHelpers: async () => Promise.reject(new Error('helpers')) },
    ],
    [
      'a prefetch rejects',
      { prefetchHiddenPreferences: async () => Promise.reject(new Error('x')) },
    ],
    [
      'the dehydrate throws',
      {
        dehydrate: () => {
          throw new Error('devalue');
        },
      },
    ],
  ])('renders unseeded, without throwing, when %s', async (_, override) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { deps } = harness(override as Partial<ModelsLandingSeedDeps>);

    await expect(seedModelsLandingForRender(request(), deps)).resolves.toBeNull();
  });

  // C5: the default deadline, read through the default `timeoutMs`.
  it.each([
    ['answers inside the deadline', MODELS_LANDING_SEED_TIMEOUT_MS - 10, true],
    ['misses the deadline', MODELS_LANDING_SEED_TIMEOUT_MS + 10, false],
  ])('a seed that %s', async (_, delayMs, seeds) => {
    vi.useFakeTimers();
    const { deps } = harness();
    const slow = deps.createHelpers;
    const { timeoutMs: _default, ...withoutTimeout } = {
      ...deps,
      createHelpers: (async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return slow(...args);
      }) as ModelsLandingSeedDeps['createHelpers'],
    };

    const pending = seedModelsLandingForRender(request(), withoutTimeout);
    await vi.advanceTimersByTimeAsync(MODELS_LANDING_SEED_TIMEOUT_MS + 50);
    expect((await pending) !== null).toBe(seeds);
  });

  it('gives up after 300 ms', () => {
    // The budget set by #12553's audit (C5). The pair above follows any value; a retune is a
    // decision, so it shows up here as a changed expectation rather than passing silently.
    expect(MODELS_LANDING_SEED_TIMEOUT_MS).toBe(300);
  });
});
