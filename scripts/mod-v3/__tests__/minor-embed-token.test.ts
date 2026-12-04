import { describe, expect, it } from 'vitest';
import {
  clientCredentials,
  failedStepDetail,
  failedWorkflowDetail,
  jobEventDetail,
  redact,
} from '../minor-embed';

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

// SEC, 2026-12-04: an allow-list, not a deny-list, so a field nobody thought of cannot reach the log.
describe('failedStepDetail (allow-list)', () => {
  const step = (fields: Record<string, unknown>) =>
    failedStepDetail({ name: '458769', status: 'failed', ...fields } as Parameters<
      typeof failedStepDetail
    >[0]);

  it('prints only status and the error strings, dropping input, name, output and jobs', () => {
    expect(
      step({
        input: { imageUrl: 'https://edge.example/key/x.jpeg' },
        output: { embedding: [0.5], error: 'nested output error' },
        jobs: [{ reason: 'nested job reason' }],
        error: 'timed out',
        startedAt: 'anything',
      })
    ).toBe('{"status":"failed","error":"timed out"}');
  });

  it('drops an allowed key whose value is not a string', () => {
    expect(step({ error: { url: 'https://edge.example/k' }, reason: ['a/b'] })).toBe(
      '{"status":"failed"}'
    );
  });

  it('masks a percent-encoded url', () => {
    expect(step({ reason: 'fetch failed: https%3A%2F%2Fedge.example%2Fkey%2Fx.jpeg (404)' })).toBe(
      '{"status":"failed","reason":"fetch failed: <enc> (404)"}'
    );
  });

  it('masks a bare uuid file name', () => {
    expect(step({ message: 'cannot decode 0f8fad5b-d9cb-469f-a165-70867728950e.jpeg' })).toBe(
      '{"status":"failed","message":"cannot decode <id>.jpeg"}'
    );
  });

  it('masks a bare host', () => {
    expect(step({ error: 'getaddrinfo ENOTFOUND image.civitai.com' })).toBe(
      '{"status":"failed","error":"getaddrinfo ENOTFOUND <name>"}'
    );
  });

  it('masks a backslash path and a long token', () => {
    expect(step({ error: 'open C:\\cache\\abc failed, key AbCdEfGhIjKlMnOpQrSt' })).toBe(
      '{"status":"failed","error":"open <path> failed, key <id>"}'
    );
  });
});

describe('failedWorkflowDetail (allow-list)', () => {
  // Desk, 2026-12-04: a failure reason may sit on the workflow rather than the step.
  it('prints the workflow status and reason, and nothing of its id, steps or other fields', () => {
    const detail = failedWorkflowDetail({
      id: 'wf-1',
      status: 'failed',
      steps: [{ name: '1', input: { imageUrl: 'https://edge.example/k/x.jpeg' } }],
      reason: 'no currency for bucket/key/x.jpeg',
      errors: ['image.civitai.com'],
    } as Parameters<typeof failedWorkflowDetail>[0]);
    expect(detail).toBe('{"status":"failed","reason":"no currency for <path>"}');
  });
});

// SEC LOW-1/LOW-2, 2026-12-04: an internal address or a numeric id must not reach the desk log.
describe('masked via failedStepDetail', () => {
  it('masks an IPv4 address and a long digit run', () => {
    expect(
      failedStepDetail({
        status: 'failed',
        error: 'connect ECONNREFUSED 10.12.3.4:443 for image 12345678',
      } as Parameters<typeof failedStepDetail>[0])
    ).toBe('{"status":"failed","error":"connect ECONNREFUSED <ip>:443 for image <n>"}');
  });
});

describe('jobEventDetail (allow-list)', () => {
  // SEC LOW-2, 2026-12-04: a count only, since a scan-flag key name alone would label the image.
  it('prints the event type and reason keys, and only the count of every other context key', () => {
    expect(
      jobEventDetail({
        type: 'Failed',
        context: {
          reason: 'download failed for https://edge.example/k/x.jpeg',
          prompt: 'a prompt',
          is_csam: false,
          error: { nested: 'x' },
          'weird key/with path': 'v',
        },
      })
    ).toBe('{"type":"Failed","reason":"download failed for <url>"} (4 other context keys dropped)');
  });

  it('says so when the job has no last event', () => {
    expect(jobEventDetail(undefined)).toBe('no last event');
  });
});
