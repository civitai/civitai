import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostSessionCookieName, sessionCookieName } from '@civitai/auth';
import { setImageLevelAsModerator } from './main-app';
import { OverrideWriteError } from './override-error';

// An https issuer, as in production, so the shared (`__Secure-`) and host-only (`__Host-`) slots have different names.
process.env.AUTH_JWT_ISSUER = 'https://auth.example';
const fetchMock = vi.fn<typeof fetch>();
const NAME = sessionCookieName();
const HOST_NAME = hostSessionCookieName();
const COOKIE = `other=1; ${NAME}=very-secret-session; theme=dark`;

beforeEach(() => {
  process.env.CIVITAI_APP_URL = 'https://main.example/';
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete process.env.CIVITAI_APP_URL;
});

const write = (cookie: string | null = COOKIE) =>
  setImageLevelAsModerator({ cookie, imageId: 12, level: 8 });

describe('setImageLevelAsModerator', () => {
  it("posts the level to the moderator rating endpoint with only the moderator's session cookie, never following a redirect", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ count: 1 }), { status: 200 }));

    expect(await write()).toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://main.example/api/mod/image/set-nsfw-level');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('cookie')).toBe(`${HOST_NAME}=very-secret-session`);
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual({
      items: [{ imageId: 12, nsfwLevel: 8 }],
      status: 'Actioned',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('forwards the session segment exactly as the browser sent it, never decoded', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    await write(`a=1; ${NAME}=tok%2Ben%3D; b=2`);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('cookie')).toBe(
      `${HOST_NAME}=tok%2Ben%3D`
    );
  });

  it('forwards the session from the slot that signed the moderator in, not a dead cookie in the other slot', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    await setImageLevelAsModerator({
      cookie: `${NAME}=dead-shared; ${HOST_NAME}=host-session`,
      slot: 'host',
      imageId: 12,
      level: 8,
    });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('cookie')).toBe(
      `${HOST_NAME}=host-session`
    );
  });

  it("forwards Knights' own host-only session, which the main app reads in every cookie mode", async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    expect(await write(`other=1; ${HOST_NAME}=host-session; theme=dark`)).toEqual({ ok: true });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('cookie')).toBe(
      `${HOST_NAME}=host-session`
    );
  });

  it.each([
    ['no cookie', null],
    ['no session among the cookies', 'other=1; theme=dark'],
  ])('sends nothing with %s', async (_label, cookie) => {
    expect(await write(cookie)).toEqual({ ok: false, reason: 'no-session' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a main app that is not https, except on a local host', async () => {
    process.env.CIVITAI_APP_URL = 'http://main.example';
    await expect(write()).rejects.toMatchObject({ ambiguous: false });
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.CIVITAI_APP_URL = 'http://localhost:3000';
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    expect(await write()).toEqual({ ok: true });
  });

  it.each([
    ['a refusal', () => Promise.resolve(new Response('no', { status: 403 })), false, 403],
    ['a server error', () => Promise.resolve(new Response('no', { status: 502 })), true, 502],
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), true, null],
    ['a redirect', () => Promise.reject(new TypeError('redirect')), true, null],
  ])(
    'throws on %s, saying whether the level may have landed and the status, without the cookie in the message',
    async (_label, reply, ambiguous, status) => {
      fetchMock.mockImplementation(reply);
      const error = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect((error as OverrideWriteError).ambiguous).toBe(ambiguous);
      expect((error as OverrideWriteError).status).toBe(status);
      expect(String((error as Error).message)).not.toContain('very-secret-session');
    }
  );
});

describe('setImageLevelAsModerator through the in-cluster address', () => {
  type Seen = { method?: string; url?: string; host?: string; cookie?: string; body: string };
  let server: Server;
  let seen: Seen[];
  let reply: (res: ServerResponse) => void;

  beforeEach(async () => {
    seen = [];
    reply = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"count":1}');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          cookie: req.headers.cookie,
          body,
        });
        reply(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    process.env.CIVITAI_INTERNAL_URL = `http://127.0.0.1:${port}`;
    process.env.CIVITAI_APP_URL = 'https://civitai.com';
  });
  afterEach(async () => {
    delete process.env.CIVITAI_INTERNAL_URL;
    await new Promise((resolve) => server.close(resolve));
  });

  it("posts there with the public Host, so the main app reads the moderator's session, and only that cookie", async () => {
    expect(await write()).toEqual({ ok: true });
    expect(seen).toEqual([
      {
        method: 'POST',
        url: '/api/mod/image/set-nsfw-level',
        host: 'civitai.com',
        cookie: `${HOST_NAME}=very-secret-session`,
        body: JSON.stringify({ items: [{ imageId: 12, nsfwLevel: 8 }], status: 'Actioned' }),
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a refusal', 403, false, 403],
    ['a server error', 502, true, 502],
    ['a redirect', 302, true, null],
  ])(
    'throws on %s, saying whether the level may have landed and the status, without the cookie in the message',
    async (_label, status, ambiguous, recorded) => {
      reply = (res) => res.writeHead(status, { location: 'https://civitai.com/login' }).end();
      const error = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect((error as OverrideWriteError).ambiguous).toBe(ambiguous);
      expect((error as OverrideWriteError).status).toBe(recorded);
      expect(String((error as Error).message)).not.toContain('very-secret-session');
      expect(seen).toHaveLength(1);
    }
  );

  it('takes a plain-http in-cluster address on a non-local name, which a public CIVITAI_APP_URL may not be', async () => {
    // `.invalid` never resolves: the call is attempted (no answer) rather than refused as not https.
    process.env.CIVITAI_INTERNAL_URL = 'http://main-app.invalid';
    const error = await write().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OverrideWriteError);
    expect((error as OverrideWriteError).ambiguous).toBe(true);
    expect((error as Error).message).not.toContain('https');
  });

  it('throws an ambiguous error when the main app gives no answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    reply = () => undefined;
    try {
      const pending = write().catch((e: unknown) => e);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 2000, interval: 5 });
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await pending;
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect((error as OverrideWriteError).ambiguous).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
