import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    ORCHESTRATOR_ENDPOINT: 'http://orchestration-api.orchestration-poc.svc.cluster.local:8080/',
    OAUTH_CLIENT_ID: 'mods-studio',
    OAUTH_CLIENT_SECRET: 'secret',
  },
}));
vi.mock('../redis', () => ({ getRedis: () => ({ get: async () => null }) }));

const { requireOrchestratorSignIn, OrchestratorSignInRequired } = await import(
  '../moderator-orchestrator'
);

describe("a moderator's orchestrator sign-in", () => {
  it('is configured when the orchestrator is reached at its in-cluster address', async () => {
    await expect(requireOrchestratorSignIn(7)).rejects.toBeInstanceOf(OrchestratorSignInRequired);
  });
});
