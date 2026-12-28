import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTOR_SIGNATURE_HEADERS } from '@civitai/moderation';
import { signRequest } from '@civitai/shared/request-signing';

const KEY = 'actor-signing-key-for-tests';
const env = vi.hoisted(() => ({} as Record<string, string | undefined>));
vi.mock('$env/dynamic/private', () => ({ env }));
vi.mock('../axiom', () => ({ logAxiomError: vi.fn() }));

const { defineCaseDetailEndpoint } = await import('../api-endpoint');

const handler = vi.fn(() => ({ read: true }));
const POST = defineCaseDetailEndpoint({ summary: 'test', handler });

function signed(path = '/api/cases/detail', key = KEY, body = '{}') {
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
  signature: Record<string, string> = signed(),
  search = ''
) =>
  ({
    locals: {
      tokenClient,
      tokenCredential:
        tokenClient === 'case-detail'
          ? 'MOD_CASE_DETAIL_TOKEN'
          : tokenClient
          ? 'MOD_INBOUND_TOKEN'
          : undefined,
      user: tokenClient ? undefined : { id: 7 },
    },
    request: new Request('https://mod.test/api/cases/detail', {
      method,
      headers: { 'content-type': 'application/json', ...signature },
      body: method === 'POST' ? '{}' : undefined,
    }),
    url: new URL(`https://mod.test/api/cases/detail${search}`),
    params: {},
  } as never);

beforeEach(() => {
  env.MOD_ACTOR_SIGNING_KEY = KEY;
  handler.mockClear();
});

describe('defineCaseDetailEndpoint', () => {
  it('runs for the case-detail credential on POST', async () => {
    const res = await POST(event('case-detail'));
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

  it('refuses GET', async () => {
    await expect(POST(event('case-detail', 'GET'))).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });

  // The bearer alone must not let its holder name the acting moderator.
  it.each([
    ['unsigned', {}],
    ['signed with another key', signed('/api/cases/detail', 'not-the-key')],
    ['signed for another path', signed('/api/cases/act')],
    ['signed over another body', signed('/api/cases/detail', KEY, '{"userId":1}')],
  ])('refuses a request %s before the handler runs', async (_, signature) => {
    await expect(POST(event('case-detail', 'POST', signature))).rejects.toMatchObject({
      status: 401,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a signed request carrying a query string, which would override the signed body', async () => {
    await expect(
      POST(event('case-detail', 'POST', signed(), '?ref=another'))
    ).rejects.toMatchObject({ status: 400 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses every request while MOD_ACTOR_SIGNING_KEY is unset', async () => {
    delete env.MOD_ACTOR_SIGNING_KEY;
    await expect(POST(event('case-detail'))).rejects.toMatchObject({ status: 503 });
    expect(handler).not.toHaveBeenCalled();
  });
});
