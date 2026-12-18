/** What the embedder sends as its bearer, and hears a 401 through. */
export type EmbedCredential = {
  token(): Promise<string>;
  invalidate(): void;
};

export const staticCredential = (token: string): EmbedCredential => ({
  token: async () => token,
  invalidate: () => undefined,
});

const MINT_TIMEOUT_MS = 8_000;

/**
 * A hub service client's `client_credentials` token for `resource`, cached in this process until two
 * thirds of its lifetime have passed. The same request as @civitai/auth's `mintServiceToken`, which this
 * CommonJS build can't import (MIGRATION.md).
 */
export function serviceTokenCredential({
  hubUrl,
  clientId,
  clientSecret,
  resource,
  fetch = globalThis.fetch,
  now = Date.now,
}: {
  hubUrl: string;
  clientId: string;
  clientSecret: string;
  resource: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}): EmbedCredential {
  const authorization = `Basic ${Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64')}`;
  let current: { token: string; renewAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  const mint = async () => {
    const mintedAt = now();
    const res = await fetch(`${hubUrl.replace(/\/+$/, '')}/api/auth/oauth/token`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource }),
      signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`hub service token refused: ${res.status}`);
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number')
      throw new Error('hub service token: unreadable response');
    current = { token: body.access_token, renewAt: mintedAt + (body.expires_in * 1000 * 2) / 3 };
    return body.access_token;
  };

  return {
    token() {
      if (current && now() < current.renewAt) return Promise.resolve(current.token);
      inflight ??= mint().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate() {
      current = null;
    },
  };
}
