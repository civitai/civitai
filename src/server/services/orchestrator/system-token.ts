import { env } from '~/env/server';
import { hubServiceToken } from '~/server/auth/hub-service-token';
import { outboundFetch } from '~/server/utils/fetch-timeout';

const ORCHESTRATION_RESOURCE = 'https://orchestration.civitai.com';

const serviceToken = () => {
  const { ORCHESTRATOR_CLIENT_ID: clientId, ORCHESTRATOR_CLIENT_SECRET: clientSecret } = env;
  return clientId && clientSecret
    ? hubServiceToken(ORCHESTRATION_RESOURCE, { clientId, clientSecret })
    : null;
};

export const isSystemOrchestratorConfigured = () =>
  !!serviceToken() || !!env.ORCHESTRATOR_ACCESS_TOKEN;

/**
 * The site's own orchestrator credential: a hub service token when the service client is configured,
 * else the classical `ORCHESTRATOR_ACCESS_TOKEN`.
 */
export async function getSystemOrchestratorToken(): Promise<string> {
  const service = serviceToken();
  if (service) return service.token();
  if (!env.ORCHESTRATOR_ACCESS_TOKEN)
    throw new Error('ORCHESTRATOR_ACCESS_TOKEN is not configured');
  return env.ORCHESTRATOR_ACCESS_TOKEN;
}

/** The orchestrator answered 401 to the system credential: the next call gets a fresh token. */
export async function systemOrchestratorTokenRejected() {
  await serviceToken()?.invalidate();
}

/** A request to the orchestrator as the site itself. `path` is relative to `ORCHESTRATOR_ENDPOINT`. */
export async function systemOrchestratorFetch(
  path: string,
  {
    timeoutMs = 30_000,
    headers,
    ...init
  }: Omit<RequestInit, 'headers'> & { timeoutMs?: number; headers?: Record<string, string> } = {}
) {
  const response = await outboundFetch(`${env.ORCHESTRATOR_ENDPOINT?.replace(/\/+$/, '')}${path}`, {
    ...init,
    timeoutMs,
    headers: { Authorization: `Bearer ${await getSystemOrchestratorToken()}`, ...headers },
  });
  if (response.status === 401) await systemOrchestratorTokenRejected();
  return response;
}
