import { env } from '~/env/server';
import { hubServiceToken } from '~/server/auth/hub-service-token';
import { withFetchTimeout } from '~/server/utils/fetch-timeout';

const serviceToken = () => {
  const {
    ORCHESTRATOR_CLIENT_ID: clientId,
    ORCHESTRATOR_CLIENT_SECRET: clientSecret,
    SIGNALS_RESOURCE: resource,
  } = env;
  return clientId && clientSecret && resource
    ? hubServiceToken(resource, { clientId, clientSecret })
    : null;
};

export const isSignalsClientConfigured = () => !!serviceToken();

/**
 * `fetch` for the signals HTTP API. Sends the site's hub service token when `SIGNALS_RESOURCE` and the
 * site's service client are set (see docs/auth/service-clients.md); otherwise the request goes out
 * as it came.
 */
export function signalsFetch(
  input: string,
  { timeoutMs, ...init }: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const send = (token?: string) => {
    const headers = new Headers(init.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(input, {
      ...init,
      headers,
      signal: timeoutMs === undefined ? init.signal : withFetchTimeout(timeoutMs, init.signal),
    });
  };
  const service = serviceToken();
  return service ? service.call(send) : send();
}
