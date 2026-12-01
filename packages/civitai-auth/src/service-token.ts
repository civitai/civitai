import * as z from 'zod';
import { hubFetch } from './hub';

export interface MintServiceTokenInput {
  clientId: string;
  clientSecret: string;
  /** The API the token is for; the hub makes it the token's audience. */
  resource: string;
  signal?: AbortSignal;
}

export class ServiceTokenError extends Error {
  constructor(public readonly status: number) {
    super(`hub service token refused: ${status}`);
    this.name = 'ServiceTokenError';
  }
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/**
 * A service client's own token for one resource (`client_credentials` with `resource`). Callers cache
 * it; in the main app that is `hubServiceToken`. See docs/auth/service-clients.md.
 */
export async function mintServiceToken({
  clientId,
  clientSecret,
  resource,
  signal,
}: MintServiceTokenInput): Promise<{ accessToken: string; expiresIn: number }> {
  const basic = Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64');
  const res = await hubFetch('/api/auth/oauth/token', {
    signal,
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', resource }),
  });
  if (!res.ok) throw new ServiceTokenError(res.status);
  const body = tokenResponseSchema.parse(await res.json());
  return { accessToken: body.access_token, expiresIn: body.expires_in };
}
