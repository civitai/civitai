import * as z from 'zod';
import { hubFetch } from '@civitai/auth';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';

const HUB_TOKEN_TIMEOUT_MS = 8_000;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

export type HubServiceToken = { accessToken: string; expiresInSeconds: number };

/** A `client_credentials` token from the auth hub for one of its service clients, scoped to `resource`. */
export async function mintHubServiceToken({
  clientId,
  clientSecret,
  resource,
}: {
  clientId: string;
  clientSecret: string;
  resource: string;
}): Promise<HubServiceToken> {
  const basic = Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64');
  const res = await hubFetch('/api/auth/oauth/token', {
    signal: fetchTimeoutSignal(HUB_TOKEN_TIMEOUT_MS),
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', resource }),
  });
  if (!res.ok) throw new Error(`hub service token refused: ${res.status}`);
  const body = tokenResponseSchema.parse(await res.json());
  return { accessToken: body.access_token, expiresInSeconds: body.expires_in };
}
