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
const fetchMock = vi.fn(
  async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    throw new TypeError('fetch failed');
  }
);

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

describe('callRecipeRuns send path', () => {
  it('sends the fn@1 envelope with the hub-minted Bearer token to RECIPE_RUNS_URL', async () => {
    const hubToken = 'hub-minted-token';
    fetchMock.mockImplementation(async (url: string | URL | Request) => {
      if (String(url).startsWith('https://hub.test'))
        return Response.json({ access_token: hubToken, token_type: 'Bearer', expires_in: 900 });
      throw new TypeError('fetch failed');
    });

    // Only the recipe-runs call fails: the token mint itself succeeded.
    await expect(callRecipeRuns(call)).resolves.toEqual({ kind: 'retry', status: 0, code: null });

    const sent = fetchMock.mock.calls.find(
      ([url]) => String(url) === 'http://recipe-runs.test/call'
    );
    expect(sent).toBeDefined();
    const init = sent![1]!;
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${hubToken}`);
    expect(JSON.parse(String(init.body))).toEqual({
      fn: 'urn:data.civitai.com:recipe-runs/functions/run-update@1',
      input: call.input,
    });
  });
});
