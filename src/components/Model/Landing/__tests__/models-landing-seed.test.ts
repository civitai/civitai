import { describe, expect, it } from 'vitest';
import {
  resolveModelsLandingSeed,
  seedLandingBrowsingLevel,
} from '~/components/Model/Landing/models-landing-seed';
import { NsfwLevel } from '~/server/common/enums';
import {
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';

// Which /models requests the server seeds (docs/features/models-landing.md, Server seed). The flag
// is the kill switch: off, `_app` never even loads the seed's server code.

const on = { modelsLanding: true, modelsLandingSeed: true };

describe('resolveModelsLandingSeed', () => {
  const SEEDED = { trpcState: 'state', landingSeed: { compact: false } };

  async function resolve(
    pathname: string,
    features: Parameters<typeof resolveModelsLandingSeed>[0]['features'],
    query = {}
  ) {
    let seedCalls = 0;
    const result = await resolveModelsLandingSeed({
      pathname,
      query,
      features,
      seed: async () => {
        seedCalls++;
        return SEEDED;
      },
    });
    return { result, seedCalls };
  }

  it('seeds a bare /models with the flag on', async () => {
    expect(await resolve('/models', on)).toEqual({ result: SEEDED, seedCalls: 1 });
  });

  it.each([
    ['the flag off', '/models', { modelsLanding: true, modelsLandingSeed: false }, {}],
    ['the flag absent', '/models', { modelsLanding: true }, {}],
    ['the landing off', '/models', { modelsLanding: false, modelsLandingSeed: true }, {}],
    ['no flags', '/models', undefined, {}],
    ['a creator listing', '/models', on, { username: 'someone' }],
    ['a search', '/models', on, { query: 'pony' }],
    ['a filter', '/models', on, { sort: 'Newest' }],
    ['any other parameter', '/models', on, { utm_source: 'x' }],
    ['another route', '/images', on, {}],
    ['a model page', '/models/[id]/[[...slug]]', on, {}],
  ])('loads and prefetches nothing with %s', async (_, pathname, features, query) => {
    expect(await resolve(pathname, features, query)).toEqual({ result: null, seedCalls: 0 });
  });
});

// The level the landing's client queries carry, from `_app`'s inputs. The real providers are
// compared with it in `models-landing-seed.level.browser.test.tsx`; these name the rules.
describe('seedLandingBrowsingLevel', () => {
  const PG_R = Flags.arrayToInstance([NsfwLevel.PG, NsfwLevel.R]);
  const base = {
    settingsShowNsfw: undefined,
    allowMatureContent: true,
    isRestricted: false,
    verifiedBot: false,
    canViewNsfw: true,
  };
  const user = (browsingLevel: number, showNsfw = true) => ({ browsingLevel, showNsfw });

  it.each([
    ['signed out', { ...base, user: null }, publicBrowsingLevelsFlag],
    ['a saved level with mature content on', { ...base, user: user(PG_R) }, PG_R],
    [
      // C2: as saved, Blocked included: the client never drops it.
      "a non-moderator's saved Blocked bit",
      { ...base, user: user(Flags.addFlag(PG_R, NsfwLevel.Blocked)) },
      Flags.addFlag(PG_R, NsfwLevel.Blocked),
    ],
    ['mature content off', { ...base, user: user(PG_R, false) }, publicBrowsingLevelsFlag],
    [
      'mature content turned off in settings the session has not caught up with',
      { ...base, settingsShowNsfw: false, user: user(PG_R) },
      publicBrowsingLevelsFlag,
    ],
    [
      'a restricted region',
      { ...base, isRestricted: true, user: user(PG_R) },
      sfwBrowsingLevelsFlag,
    ],
    [
      'the green domain',
      { ...base, allowMatureContent: false, canViewNsfw: false, user: user(PG_R) },
      sfwBrowsingLevelsFlag,
    ],
    [
      'a signed-in viewer on a domain that caps them',
      { ...base, canViewNsfw: false, user: user(PG_R) },
      sfwBrowsingLevelsFlag,
    ],
  ])('%s', (_, input, expected) => {
    expect(seedLandingBrowsingLevel(input)).toBe(expected);
  });
});
