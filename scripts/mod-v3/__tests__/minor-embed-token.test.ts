import { describe, expect, it } from 'vitest';
import { clientCredentials } from '../minor-embed';

// Desk, 2026-12-04: the run uses a service client whose tokens live 15 minutes, so it must re-mint itself.
const opts = {
  tokenUrl: 'https://auth.example/token',
  clientId: 'client',
  clientSecret: 's3cret-value',
  resource: 'https://orchestrator.example',
  marginS: 120,
};

function fakeAuth(responses: { status: number; body: unknown }[]) {
  const calls: RequestInit[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    calls.push(init);
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('clientCredentials', () => {
  it('re-mints once the token is inside the margin, and reuses it before that', async () => {
    let t = 0;
    const { calls, fetchImpl } = fakeAuth([
      { status: 200, body: { access_token: 'a', expires_in: 900 } },
      { status: 200, body: { access_token: 'b', expires_in: 900 } },
    ]);
    const bearer = clientCredentials(opts, fetchImpl, () => t);
    expect(await bearer()).toBe('a');
    t = (900 - 121) * 1000;
    expect(await bearer()).toBe('a');
    t = (900 - 120) * 1000;
    expect(await bearer()).toBe('b');
    expect(calls).toHaveLength(2);
    expect(String(calls[0].body)).toBe(
      'grant_type=client_credentials&resource=https%3A%2F%2Forchestrator.example'
    );
  });

  it('stops on a failed mint without echoing the response or the secret', async () => {
    const { fetchImpl } = fakeAuth([
      { status: 401, body: { error: 'invalid_client', echo: opts.clientSecret } },
    ]);
    const err = await clientCredentials(opts, fetchImpl)().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('token mint failed: HTTP 401');
  });

  it('refuses a token that would expire inside the margin', async () => {
    const { fetchImpl } = fakeAuth([{ status: 200, body: { access_token: 'a', expires_in: 60 } }]);
    await expect(clientCredentials(opts, fetchImpl)()).rejects.toThrow(
      'token lives 60s, under the 120s re-mint margin'
    );
  });
});
