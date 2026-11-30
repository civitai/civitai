import { env } from '~/env/server';
import { mintHubServiceToken } from '~/server/auth/hub-service-token';
import { createTtlMemo } from '~/server/utils/ttl-memoize';

const ORCHESTRATION_RESOURCE = 'https://orchestration.civitai.com';
// Hub service tokens live 15 minutes; a token handed out at the end of this window still has 5 left.
const SERVICE_TOKEN_TTL_MS = 10 * 60_000;

const serviceToken = createTtlMemo(async () => {
  const token = await mintHubServiceToken({
    clientId: env.ORCHESTRATOR_CLIENT_ID!,
    clientSecret: env.ORCHESTRATOR_CLIENT_SECRET!,
    resource: ORCHESTRATION_RESOURCE,
  });
  return token.accessToken;
}, SERVICE_TOKEN_TTL_MS);

const hasServiceClient = () => !!(env.ORCHESTRATOR_CLIENT_ID && env.ORCHESTRATOR_CLIENT_SECRET);

export const isSystemOrchestratorConfigured = () =>
  hasServiceClient() || !!env.ORCHESTRATOR_ACCESS_TOKEN;

/**
 * The site's own orchestrator credential: a hub service token when the service client is configured,
 * else the classical `ORCHESTRATOR_ACCESS_TOKEN`.
 */
export async function getSystemOrchestratorToken(): Promise<string> {
  if (hasServiceClient()) return serviceToken();
  if (!env.ORCHESTRATOR_ACCESS_TOKEN)
    throw new Error('ORCHESTRATOR_ACCESS_TOKEN is not configured');
  return env.ORCHESTRATOR_ACCESS_TOKEN;
}
