import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('../axiom', () => ({ logAxiomError: vi.fn() }));

const { defineCaseDetailEndpoint } = await import('../api-endpoint');

const handler = vi.fn(() => ({ read: true }));
const POST = defineCaseDetailEndpoint({ summary: 'test', handler });

const event = (tokenClient: string | undefined, method = 'POST') =>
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
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    }),
    url: new URL('https://mod.test/api/cases/detail'),
    params: {},
  } as never);

describe('defineCaseDetailEndpoint', () => {
  it('runs for the case-detail credential on POST', async () => {
    const res = await POST(event('case-detail'));
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each([['cases'], [undefined]])(
    'refuses tokenClient %s before the handler runs',
    async (client) => {
      handler.mockClear();
      await expect(POST(event(client))).rejects.toMatchObject({ status: 401 });
      expect(handler).not.toHaveBeenCalled();
    }
  );

  it('refuses GET', async () => {
    handler.mockClear();
    await expect(POST(event('case-detail', 'GET'))).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });
});
