import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const db = {} as Kysely<DB>;
const configLines = () =>
  vi
    .mocked(loggingMock.logToAxiom)
    .mock.calls.map(([entry]) => entry as { message?: string; payload?: unknown })
    .filter((entry) => entry.message === 'recipe runner configured');

async function freshLoop() {
  vi.resetModules();
  return import('~/server/services/blocks/recipe-runner-loop.service');
}

describe('recipe runner config log', () => {
  beforeEach(() => {
    vi.mocked(loggingMock.logToAxiom).mockClear();
    envMock.set({
      RECIPE_RUNS_INDEX_URL: undefined,
      RECIPE_RUNS_REGISTRY_URL: undefined,
      RECIPE_RUNNER_PIPE_AUTHORIZATIONS: undefined,
    });
  });

  it('logs presence and allow-list size once per process, never a value', async () => {
    envMock.set({
      RECIPE_RUNS_INDEX_URL: 'http://index.secret-host:7465',
      RECIPE_RUNS_REGISTRY_URL: 'http://registry.secret-host:8080',
      RECIPE_RUNNER_PIPE_AUTHORIZATIONS: '{}',
    });
    const { liveRecipeRunnerLoopDeps } = await freshLoop();

    expect(liveRecipeRunnerLoopDeps(db)).not.toBeNull();
    liveRecipeRunnerLoopDeps(db);

    const lines = configLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.payload).toEqual({ index: 'set', registry: 'set', allowList: 0 });
    expect(JSON.stringify(lines[0])).not.toContain('secret-host');
  });

  it('logs unset settings too, so a deploy that adds them changes the line', async () => {
    envMock.set({ RECIPE_RUNNER_PIPE_AUTHORIZATIONS: '{"spam":"auth_1"}' });
    const { liveRecipeRunnerLoopDeps } = await freshLoop();

    expect(liveRecipeRunnerLoopDeps(db)).toBeNull();

    expect(configLines().map((l) => l.payload)).toEqual([
      { index: 'unset', registry: 'unset', allowList: 1 },
    ]);
  });
});
