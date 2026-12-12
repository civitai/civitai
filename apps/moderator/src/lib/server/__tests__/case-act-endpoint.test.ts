import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('../axiom', () => ({ logAxiomError: vi.fn() }));

const { defineCaseActEndpoint } = await import('../api-endpoint');

const handler = vi.fn(() => ({ acted: true }));
const POST = defineCaseActEndpoint({ summary: 'test', handler });

const event = (tokenClient: string | undefined, method = 'POST', credential?: string) =>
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
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    }),
    url: new URL('https://mod.test/api/cases/act'),
    params: {},
  } as never);

describe('defineCaseActEndpoint', () => {
  it('runs for the case-act credential on POST', async () => {
    const res = await POST(event('case-act'));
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

  it('refuses another client even with this path in its credential scope', async () => {
    handler.mockClear();
    await expect(POST(event('case-detail', 'POST', 'MOD_CASE_ACT_TOKEN'))).rejects.toMatchObject({
      status: 401,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses GET', async () => {
    handler.mockClear();
    await expect(POST(event('case-act', 'GET'))).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });
});
