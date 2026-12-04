import { describe, expect, it } from 'vitest';
import { clientCredentials, failedStepDetail, failedWorkflowDetail, redact } from '../minor-embed';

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
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status });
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

  // 1e999 is how JSON carries Infinity: a token that would never be re-minted.
  it.each([
    ['infinite', '{"access_token":"a","expires_in":1e999}'],
    ['negative', { access_token: 'a', expires_in: -5 }],
    ['zero', { access_token: 'a', expires_in: 0 }],
    ['missing', { access_token: 'a' }],
    ['a string', { access_token: 'a', expires_in: '900' }],
  ])('refuses an expires_in that is %s', async (_, body) => {
    const { fetchImpl } = fakeAuth([{ status: 200, body }]);
    await expect(clientCredentials(opts, fetchImpl)()).rejects.toThrow(
      'no finite positive expires_in'
    );
  });

  it('refuses a token that would expire inside the margin', async () => {
    const { fetchImpl } = fakeAuth([{ status: 200, body: { access_token: 'a', expires_in: 60 } }]);
    await expect(clientCredentials(opts, fetchImpl)()).rejects.toThrow(
      'token lives 60s, under the 120s re-mint margin'
    );
  });
});

describe('redact', () => {
  it('hides a bearer or JWT an error body echoes back', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
    const out = redact(`{"error":"unauthorized","auth":"Bearer opaque-tok","echo":"${jwt}"}`);
    expect(out).toBe('{"error":"unauthorized","auth":"Bearer <token>","echo":"<jwt>"}');
  });
});

describe('failedStepDetail', () => {
  it('keeps the error and drops the media url, name and embedding', () => {
    const detail = failedStepDetail({
      name: '458769',
      status: 'failed',
      input: { imageUrl: 'https://edge.example/key/x.jpeg' },
      output: { embedding: [0.5, 0.25] },
      reason: 'download failed for https://edge.example/key/x.jpeg (bucket/abc-123/x.jpeg)',
    } as Parameters<typeof failedStepDetail>[0]);
    expect(detail).toBe(
      '{"status":"failed","reason":"download failed for <url> (<path>)","output":{}}'
    );
  });
});

describe('failedWorkflowDetail', () => {
  // Desk, 2026-12-04: a failure reason may sit on the workflow rather than the step.
  it('keeps workflow-level errors and drops the steps and any path', () => {
    const detail = failedWorkflowDetail({
      id: 'wf-1',
      status: 'failed',
      steps: [{ name: '1', input: { imageUrl: 'https://edge.example/k/x.jpeg' } }],
      errors: ['no currency for bucket/key/x.jpeg'],
    } as Parameters<typeof failedWorkflowDetail>[0]);
    expect(detail).toBe('{"id":"wf-1","status":"failed","errors":["no currency for <path>"]}');
  });
});
