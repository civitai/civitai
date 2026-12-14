import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { GET } from '../../../routes/api/cases/feed/+server';

/**
 * `GET /api/cases/feed`: who the builder lets through and what the input schema refuses, both before any
 * read. The read itself is `serveCaseFeed`, covered against a real database in `case-feed.pglite.test.ts`.
 * The guard cases send an invalid `limit`, so a caller that gets past the guard sees 400, not 401.
 */

const ORIGIN = 'https://moderator.example.test';

function event(
  query: string,
  locals: Partial<App.Locals>,
  method = 'GET'
): RequestEvent & { locals: App.Locals } {
  const url = new URL(`/api/cases/feed${query}`, ORIGIN);
  return {
    url,
    request: new Request(url, { method }),
    params: {},
    locals: { grants: new Set(), ...locals } as unknown as App.Locals,
  } as unknown as RequestEvent & { locals: App.Locals };
}

const READ = { tokenClient: 'cases-read', tokenCredential: 'MOD_CASES_READ_TOKEN' } as const;

async function statusOf(e: RequestEvent) {
  try {
    return (await GET(e as never)).status;
  } catch (err) {
    return (err as { status: number }).status;
  }
}

describe('GET /api/cases/feed guard', () => {
  it('lets the read credential through to the schema', async () => {
    expect(await statusOf(event('?limit=0', READ))).toBe(400);
  });

  it.each([
    ['a moderator session', { user: { id: 7 } as App.Locals['user'] }],
    [
      'a webhook token',
      { tokenClient: 'webhook' as const, tokenCredential: 'MOD_INBOUND_TOKEN' as const },
    ],
    [
      'a case-actions token',
      { tokenClient: 'cases' as const, tokenCredential: 'MOD_CASES_TOKEN' as const },
    ],
  ])('refuses %s', async (_, locals) => {
    expect(await statusOf(event('?limit=0', locals))).toBe(401);
  });

  it('refuses the read credential on a non-GET', async () => {
    expect(await statusOf(event('?limit=0', READ, 'POST'))).toBe(401);
  });
});

describe('GET /api/cases/feed input', () => {
  const parse = (input: Record<string, string>) => GET.spec.input!.safeParse(input);

  it.each([
    ['a millisecond cursor', { since: '2026-11-20T10:00:00.123Z' }],
    [
      'a microsecond cursor with after',
      { since: '2026-11-20T10:00:00.123456Z', after: 'TD-26-000001' },
    ],
  ])('accepts %s', (_, input) => {
    expect(parse(input).success).toBe(true);
  });

  it.each([
    ['a cursor with an offset', { since: '2026-11-20T10:00:00+00:00' }],
    ['a cursor with seven fraction digits', { since: '2026-11-20T10:00:00.1234567Z' }],
    ['after without since', { after: 'TD-26-000001' }],
    ['a malformed after', { since: '2026-11-20T10:00:00Z', after: "x' OR 1=1" }],
    ['limit 0', { limit: '0' }],
    ['limit 501', { limit: '501' }],
    ['undecided=yes', { undecided: 'yes' }],
  ])('refuses %s', (_, input) => {
    expect(parse(input).success).toBe(false);
  });

  it('defaults limit to 100 and reads undecided as a boolean', () => {
    expect(parse({ undecided: 'false' })).toMatchObject({
      success: true,
      data: { limit: 100, undecided: false },
    });
    expect(parse({ limit: '500', undecided: 'true' })).toMatchObject({
      data: { limit: 500, undecided: true },
    });
  });

  it('answers a refused input with 400 and the issues', async () => {
    const res = await GET(event('?after=TD-26-000001', READ) as never);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('`after` needs `since`.');
  });
});
