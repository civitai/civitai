import { beforeEach, describe, expect, it, vi } from 'vitest';

// Same three load-time mocks as hooks.server.test.ts, for the same reasons (module-scope DB env, network, logs).
const { guardCheck } = vi.hoisted(() => ({
  guardCheck: vi.fn(async (..._args: unknown[]) => ({} as unknown)),
}));
vi.mock('$lib/server/page-access', () => ({ loadPageAccessGrants: async () => ({}) }));
vi.mock('$lib/server/auth', () => ({ guard: { check: guardCheck } }));
vi.mock('$app/environment', () => ({ building: false, dev: false }));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom: async () => undefined,
  logAxiomError: async () => undefined,
  safeError: (e: unknown) => ({ e }),
}));

const { handle } = await import('../hooks.server');

async function run(path: string, init: RequestInit = {}) {
  const url = new URL(`https://moderator.civitai.com${path}`);
  const resolve = vi.fn(async () => new Response(null, { status: 204 }));
  const response = await (handle as unknown as (arg: unknown) => Promise<Response>)({
    event: { url, request: new Request(url, init), locals: {}, route: { id: null } },
    resolve,
  });
  return { response, resolve };
}

beforeEach(() => guardCheck.mockReset());

describe('moderator sign-in wiring', () => {
  it.each(['/api/auth/authorize', '/api/auth/callback'])(
    '%s is reached without a session',
    async (path) => {
      const { response, resolve } = await run(path);
      expect(resolve).toHaveBeenCalled();
      expect(response.status).toBe(204);
      expect(guardCheck).not.toHaveBeenCalled();
    }
  );

  // civitai/civitai#10695: an elevated session whose revocation read failed gets a 503, not a sign-in.
  it('answers 503 to an unconfirmed session, with no redirect and no cookie change', async () => {
    guardCheck.mockResolvedValue({ status: 'unavailable' });
    const { response, resolve } = await run('/reports');
    expect(response.status).toBe(503);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('a fetch whose session is gone gets a 401 carrying the sign-in URL', async () => {
    const authorize = 'https://moderator.civitai.com/api/auth/authorize?returnUrl=%2Freports';
    guardCheck.mockResolvedValue({ status: 'reauth', authorize });
    const { response, resolve } = await run('/reports', { headers: { 'sec-fetch-mode': 'cors' } });
    expect(guardCheck.mock.calls[0][2]).toEqual({ navigation: false, document: false });
    expect(response.status).toBe(401);
    expect(response.headers.get('x-session-reauth')).toBe(authorize);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('a rolled session reaches the browser on the response', async () => {
    guardCheck.mockResolvedValue({
      status: 'ok',
      user: { id: 7, roles: ['moderator:cm-high'] },
      setCookies: ['__Host-civ-token=fresh; Path=/; HttpOnly; SameSite=Lax; Secure'],
    });
    const { response } = await run('/api/anything', { headers: { 'sec-fetch-mode': 'navigate' } });
    expect(guardCheck.mock.calls[0][2]).toEqual({ navigation: true, document: true });
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-civ-token=fresh; Path=/; HttpOnly; SameSite=Lax; Secure',
    ]);
  });
});

describe("a signed-in account that can't use Moderator", () => {
  const forbidden = { status: 'forbidden', user: { id: 9, username: 'alt_account' } };

  it('a page load gets the wrong-account page with a switch-account link back to the page', async () => {
    guardCheck.mockResolvedValue(forbidden);
    const { response, resolve } = await run('/reports?tab=1', {
      headers: { 'sec-fetch-mode': 'navigate' },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
    expect(response.headers.get('location')).toBeNull();
    const html = await response.text();
    expect(html).toContain("alt_account can't use Moderator");
    expect(html).toContain(
      'href="https://moderator.civitai.com/api/auth/authorize?returnUrl=%2Freports%3Ftab%3D1&amp;prompt=select_account"'
    );
    expect(html).toContain('Back to Civitai');
  });

  it.each([
    ['a fetch', { headers: { 'sec-fetch-mode': 'cors' } }],
    ['a form post', { method: 'POST', headers: { 'sec-fetch-mode': 'navigate' } }],
  ])('%s keeps its 303 to civitai.com', async (_name, init) => {
    guardCheck.mockResolvedValue(forbidden);
    const { response } = await run('/reports', init);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toMatch(/^https:\/\/civitai\.com/);
  });
});
