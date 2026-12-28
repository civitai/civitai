import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTOR_SIGNATURE_HEADERS } from '@civitai/moderation';
import { signRequest } from '@civitai/shared/request-signing';

const KEY = 'actor-signing-key-for-tests';
const env = vi.hoisted(() => ({} as Record<string, string | undefined>));
vi.mock('$env/dynamic/private', () => ({ env }));
vi.mock('../axiom', () => ({ logAxiomError: vi.fn() }));

const { defineCaseActEndpoint } = await import('../api-endpoint');

const handler = vi.fn(() => ({ acted: true }));
const POST = defineCaseActEndpoint({ summary: 'test', handler });

function signed(path = '/api/cases/act', key = KEY, body = '{}') {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    [ACTOR_SIGNATURE_HEADERS.timestamp]: timestamp,
    [ACTOR_SIGNATURE_HEADERS.signature]: signRequest(key, {
      method: 'POST',
      path,
      timestamp,
      body,
    }),
  };
}

const event = (
  tokenClient: string | undefined,
  method = 'POST',
  credential?: string,
  signature: Record<string, string> = signed(),
  search = ''
) =>
  ({
    locals: {
      tokenClient,
      tokenCredential:
        credential ??
        (tokenClient === 'case-act'
          ? 'MOD_CASE_ACT_TOKEN'
          : tokenClient
          ? 'MOD_INBOUND_TOKEN'
          : undefined),
      user: tokenClient ? undefined : { id: 7 },
    },
    request: new Request('https://mod.test/api/cases/act', {
      method,
      headers: { 'content-type': 'application/json', ...signature },
      body: method === 'POST' ? '{}' : undefined,
    }),
    url: new URL(`https://mod.test/api/cases/act${search}`),
    params: {},
  } as never);

beforeEach(() => {
  env.MOD_ACTOR_SIGNING_KEY = KEY;
  handler.mockClear();
});

describe('defineCaseActEndpoint', () => {
  it('runs for the case-act credential on POST', async () => {
    const res = await POST(event('case-act'));
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each([['cases'], [undefined]])(
    'refuses tokenClient %s before the handler runs',
    async (client) => {
      await expect(POST(event(client))).rejects.toMatchObject({ status: 401 });
      expect(handler).not.toHaveBeenCalled();
    }
  );

  it('refuses another client even with this path in its credential scope', async () => {
    await expect(POST(event('case-detail', 'POST', 'MOD_CASE_ACT_TOKEN'))).rejects.toMatchObject({
      status: 401,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses GET', async () => {
    await expect(POST(event('case-act', 'GET'))).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });

  // The bearer alone must not let its holder name the acting moderator.
  it.each([
    ['unsigned', {}],
    ['signed with another key', signed('/api/cases/act', 'not-the-key')],
    ['signed for another path', signed('/api/cases/detail')],
    ['signed over another body', signed('/api/cases/act', KEY, '{"userId":1}')],
  ])('refuses a request %s before the handler runs', async (_, signature) => {
    await expect(POST(event('case-act', 'POST', undefined, signature))).rejects.toMatchObject({
      status: 401,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a signed request carrying a query string, which would override the signed body', async () => {
    await expect(
      POST(event('case-act', 'POST', undefined, signed(), '?ref=another'))
    ).rejects.toMatchObject({ status: 400 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses every request while MOD_ACTOR_SIGNING_KEY is unset', async () => {
    delete env.MOD_ACTOR_SIGNING_KEY;
    await expect(POST(event('case-act'))).rejects.toMatchObject({ status: 503 });
    expect(handler).not.toHaveBeenCalled();
  });
});
