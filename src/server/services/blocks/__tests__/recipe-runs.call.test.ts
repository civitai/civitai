import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import type * as RecipeRunsClient from '~/server/services/blocks/recipe-runs.client';

const env = vi.hoisted(() => ({
  RECIPE_RUNS_URL: 'http://recipe-runs.test/call' as string | undefined,
  RECIPE_RUNNER_DATA_CLIENT_ID: 'runner-client' as string | undefined,
  RECIPE_RUNNER_DATA_CLIENT_SECRET: 'runner-secret' as string | undefined,
  // hub-service-token -> cache-helpers -> createLogger reads env.LOGGING at load.
  LOGGING: [] as string[],
}));
vi.mock('~/env/server', () => ({ env }));

let callRecipeRuns: typeof RecipeRunsClient.callRecipeRuns;

const call = {
  fn: 'run-update' as const,
  input: { run: 'urn:data.civitai.com:recipe-runs/runs/abc', status: 'submitted' as const },
};
const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
  throw new TypeError('fetch failed');
});

beforeEach(async () => {
  vi.stubEnv('AUTH_JWT_ISSUER', 'https://hub.test');
  installFakeCacheRedis();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
  ({ callRecipeRuns } = await import('~/server/services/blocks/recipe-runs.client'));
  env.RECIPE_RUNS_URL = 'http://recipe-runs.test/call';
  env.RECIPE_RUNNER_DATA_CLIENT_ID = 'runner-client';
  env.RECIPE_RUNNER_DATA_CLIENT_SECRET = 'runner-secret';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// The runner loop relies on both: a network failure must not crash it, and with the runner's own
// data client unset it must not reach the platform at all.
describe('callRecipeRuns', () => {
  it('answers retry with status 0 instead of throwing when the network fails', async () => {
    await expect(callRecipeRuns(call)).resolves.toEqual({
      kind: 'retry',
      status: 0,
      code: null,
    });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('calls nothing and answers skipped when the runner data client is not set', async () => {
    env.RECIPE_RUNNER_DATA_CLIENT_SECRET = undefined;
    await expect(callRecipeRuns(call)).resolves.toEqual({ kind: 'skipped' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
