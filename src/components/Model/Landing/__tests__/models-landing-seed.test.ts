import { describe, expect, it } from 'vitest';
import {
  planModelsLandingSeed,
  resolveModelsLandingSeed,
} from '~/components/Model/Landing/models-landing-seed';

// Which /models requests the server seeds (docs/features/models-landing.md, Server seed). The flag
// is the kill switch: off, nothing is prefetched and the level is not even computed.

const on = { modelsLanding: true, modelsLandingSeed: true };

function plan(features: Parameters<typeof planModelsLandingSeed>[0]['features'], query = {}) {
  let levelReads = 0;
  const result = planModelsLandingSeed({
    features,
    query,
    browsingLevel: () => {
      levelReads++;
      return 7;
    },
  });
  return { result, levelReads };
}

describe('planModelsLandingSeed', () => {
  it('seeds a bare /models with the flag on: Hot at the viewer level, the Models hero, hidden preferences', () => {
    expect(plan(on)).toEqual({
      result: {
        landing: { browsingLevel: 7 },
        spotlight: { surface: 'Models' },
        hiddenPreferences: true,
      },
      levelReads: 1,
    });
  });

  it.each([
    ['the seed flag off', { modelsLanding: true, modelsLandingSeed: false }],
    ['the seed flag absent', { modelsLanding: true }],
    ['the landing itself off', { modelsLanding: false, modelsLandingSeed: true }],
    ['no flags', undefined],
  ])('prefetches nothing with %s', (_, features) => {
    expect(plan(features)).toEqual({ result: null, levelReads: 0 });
  });

  it.each([
    ['a creator listing', { username: 'someone' }],
    ['a search', { query: 'pony' }],
    ['a filter', { sort: 'Newest' }],
    ['any other parameter', { utm_source: 'x' }],
  ])('prefetches nothing for %s', (_, query) => {
    expect(plan(on, query)).toEqual({ result: null, levelReads: 0 });
  });
});

// `_app`'s branch: `seed` is what loads the server code and prefetches, so a request it does not
// seed must never call it, and `_app` then adds nothing to the page props.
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
    ['the landing off', '/models', { modelsLanding: false, modelsLandingSeed: true }, {}],
    ['a query parameter', '/models', on, { sort: 'Newest' }],
    ['another route', '/images', on, {}],
    ['a model page', '/models/[id]/[[...slug]]', on, {}],
  ])('loads and prefetches nothing with %s', async (_, pathname, features, query) => {
    expect(await resolve(pathname, features, query)).toEqual({ result: null, seedCalls: 0 });
  });
});
