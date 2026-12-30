import { beforeEach, describe, expect, it, vi } from 'vitest';

// Load-time mocks: dev mode would bypass the gate, and the flag check would call Flipt.
const { guardCheck } = vi.hoisted(() => ({
  guardCheck: vi.fn(async (..._args: unknown[]) => ({} as unknown)),
}));
vi.mock('$app/environment', () => ({ building: false, dev: false }));
vi.mock('$lib/server/auth', () => ({ guard: { check: guardCheck }, isRevoked: {} }));
vi.mock('$lib/server/flipt', () => ({ isQuantStudioAllowed: async () => true }));

const { handle } = await import('../hooks.server');

async function run(path: string) {
  const url = new URL(`https://quant.civitai.com${path}`);
  const resolve = vi.fn(async () => new Response(null, { status: 204 }));
  const response = await (handle as unknown as (arg: unknown) => Promise<Response>)({
    event: { url, request: new Request(url), locals: {} },
    resolve,
  });
  return { response, resolve };
}

beforeEach(() => {
  guardCheck.mockReset();
  guardCheck.mockResolvedValue({ status: 'ok', user: { id: 7 }, setCookies: [] });
});

describe('quant-studio hooks', () => {
  it.each(['/', '/new?modelVersionId=20'])(
    'sends the closed page %s to civitai.com',
    async (path) => {
      const { response, resolve } = await run(path);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('https://civitai.com');
      expect(resolve).not.toHaveBeenCalled();
    }
  );

  it.each(['/api/quote?modelVersionId=20', '/api/quants'])('still serves %s', async (path) => {
    const { response, resolve } = await run(path);
    expect(response.status).toBe(204);
    expect(resolve).toHaveBeenCalled();
  });

  it.each(['/logout', '/api/auth/callback'])('reaches %s without a session', async (path) => {
    const { response } = await run(path);
    expect(response.status).toBe(204);
    expect(guardCheck).not.toHaveBeenCalled();
  });
});
