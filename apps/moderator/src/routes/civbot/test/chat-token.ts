const TOKEN_ROUTE = '/civbot/test/token';

/** The token route's refusal; `consent_required` until the moderator turns CivBot on. */
export class ChatTokenError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

/** The test chat's token from `token/+server.ts`, kept until shortly before it expires. */
export function createChatTokens() {
  let cached: { value: string; expiresAt: number } | null = null;

  async function request(method: 'GET' | 'POST'): Promise<string> {
    const response = await fetch(TOKEN_ROUTE, {
      method,
      ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
    });
    const body = (await response.json().catch(() => null)) as {
      token?: string;
      expiresAt?: string;
      error?: string;
      code?: string;
    } | null;
    if (!response.ok || !body?.token)
      throw new ChatTokenError(body?.error ?? 'CivBot could not start.', body?.code);
    cached = { value: body.token, expiresAt: Date.parse(body.expiresAt ?? '') || 0 };
    return body.token;
  }

  return {
    get: ({ refresh = false } = {}) =>
      !refresh && cached && cached.expiresAt - 60_000 > Date.now()
        ? Promise.resolve(cached.value)
        : request('GET'),
    /** Turns CivBot on for the moderator (their consent), then mints. */
    enable: () => request('POST'),
  };
}
