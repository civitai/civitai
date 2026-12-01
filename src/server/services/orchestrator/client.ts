import { createCivitaiClient } from '@civitai/orchestration-client';
import { env } from '~/env/server';
import {
  getSystemOrchestratorToken,
  systemOrchestratorTokenRejected,
} from '~/server/services/orchestrator/system-token';

export function createOrchestratorClient(token: string) {
  return createCivitaiClient({
    baseUrl: env.ORCHESTRATOR_ENDPOINT,
    env: env.ORCHESTRATOR_MODE === 'dev' ? 'dev' : 'prod',
    auth: token,
  });
}

export type OrchestratorClient = ReturnType<typeof createOrchestratorClient>;

/** A user's token, or a client that already carries its credential, such as `internalOrchestratorClient`. */
export type OrchestratorCredential = { token: string } | { client: OrchestratorClient };

export const orchestratorClientFor = (credential: OrchestratorCredential) =>
  'client' in credential ? credential.client : createOrchestratorClient(credential.token);

let systemClient: OrchestratorClient | undefined;
function getSystemClient() {
  if (systemClient) return systemClient;
  systemClient = createOrchestratorClient('');
  systemClient.interceptors.request.use(async (request) => {
    request.headers.set('Authorization', `Bearer ${await getSystemOrchestratorToken()}`);
    return request;
  });
  systemClient.interceptors.response.use(async (response) => {
    if (response.status === 401) await systemOrchestratorTokenRejected();
    return response;
  });
  return systemClient;
}

/** The orchestrator client authenticated as the site itself. */
export const internalOrchestratorClient = new Proxy({} as OrchestratorClient, {
  get: (_, key) => Reflect.get(getSystemClient(), key),
});
