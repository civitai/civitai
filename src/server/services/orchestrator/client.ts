import { createCivitaiClient } from '@civitai/orchestration-client';
import { env } from '~/env/server';
import { getSystemOrchestratorToken } from '~/server/services/orchestrator/system-token';

export function createOrchestratorClient(token: string) {
  return createCivitaiClient({
    baseUrl: env.ORCHESTRATOR_ENDPOINT,
    env: env.ORCHESTRATOR_MODE === 'dev' ? 'dev' : 'prod',
    auth: token,
  });
}

type OrchestratorClient = ReturnType<typeof createOrchestratorClient>;

let systemClient: OrchestratorClient | undefined;
function getSystemClient() {
  if (systemClient) return systemClient;
  systemClient = createOrchestratorClient('');
  systemClient.interceptors.request.use(async (request) => {
    request.headers.set('Authorization', `Bearer ${await getSystemOrchestratorToken()}`);
    return request;
  });
  return systemClient;
}

/** Used to perform orchestrator operations with the system user account; built on first use. */
export const internalOrchestratorClient = new Proxy({} as OrchestratorClient, {
  get: (_, key) => Reflect.get(getSystemClient(), key),
});
