import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setImageLevelAsModerator } from './main-app';
import { OverrideWriteError } from './override-error';

process.env.AUTH_JWT_ISSUER = 'https://auth.example';
const TOKEN_URL = 'https://auth.example/api/auth/oauth/token';
const RATING_URL = 'https://main.example/api/mod/image/set-nsfw-level';
const MOD_ID = 7;
const IMAGE_ID = 12;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwtOf = (claims: Record<string, unknown>) =>
  `${b64({ alg: 'ES256', typ: 'at+jwt' })}.${b64(claims)}.c2lnbmF0dXJlLW5vdC1jaGVja2Vk`;
// Shaped like real ones, so the leak scan below would see either.
const SESSION = jwtOf({ sub: String(MOD_ID), purpose: 'session', jti: 'sess' });
const MINTED_CLAIMS = {
  sub: String(MOD_ID),
  aud: RATING_URL,
  client_id: 'knights',
  image_id: IMAGE_ID,
  jti: 'x-1',
};
const MINTED = jwtOf(MINTED_CLAIMS);
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}/;

const fetchMock = vi.fn<typeof fetch>();
type Reply = () => Promise<Response>;
let hubReply: Reply;
let mainReply: Reply;
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  process.env.CIVITAI_APP_URL = 'https://main.example/';
  process.env.AUTH_CLIENT_ID = 'knights';
  process.env.AUTH_CLIENT_SECRET = 'client-secret';
  hubReply = () => json({ access_token: MINTED, token_type: 'Bearer', expires_in: 60 });
  mainReply = () => json({ count: 1 });
  fetchMock.mockImplementation((url) => (String(url) === TOKEN_URL ? hubReply() : mainReply()));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete process.env.CIVITAI_APP_URL;
  delete process.env.AUTH_CLIENT_ID;
  delete process.env.AUTH_CLIENT_SECRET;
});

const write = () =>
  setImageLevelAsModerator({
    sessionToken: SESSION,
    moderatorId: MOD_ID,
    imageId: IMAGE_ID,
    level: 8,
  });
const callsTo = (url: string) => fetchMock.mock.calls.filter(([u]) => String(u) === url);
/** The error a write threw; a write that succeeds fails the test. */
const failure = () =>
  write().then(
    () => {
      throw new Error('expected the write to fail');
    },
    (e: unknown) => e as OverrideWriteError
  );

describe('setImageLevelAsModerator', () => {
  it("exchanges the moderator's session for this image, then posts the level with only that token", async () => {
    expect(await write()).toEqual({ ok: true });

    const [[, exchange]] = callsTo(TOKEN_URL);
    expect(exchange?.method).toBe('POST');
    expect(new Headers(exchange?.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('knights:client-secret').toString('base64')}`
    );
    expect(Object.fromEntries(new URLSearchParams(String(exchange?.body)))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: SESSION,
      subject_token_type: 'urn:civitai:token-type:session',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: RATING_URL,
      image_id: String(IMAGE_ID),
    });

    const [[, post]] = callsTo(RATING_URL);
    const headers = new Headers(post?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${MINTED}`);
    expect(headers.has('cookie')).toBe(false);
    expect(post?.redirect).toBe('error');
    expect(JSON.parse(String(post?.body))).toEqual({
      items: [{ imageId: IMAGE_ID, nsfwLevel: 8 }],
      status: 'Actioned',
    });
    expect(post?.signal).toBeInstanceOf(AbortSignal);
  });

  it('mints a new token for every write', async () => {
    await write();
    await write();
    expect(callsTo(TOKEN_URL)).toHaveLength(2);
  });

  it('sends nothing without a session', async () => {
    expect(
      await setImageLevelAsModerator({
        sessionToken: undefined,
        moderatorId: MOD_ID,
        imageId: IMAGE_ID,
        level: 8,
      })
    ).toEqual({ ok: false, reason: 'no-session' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([['AUTH_CLIENT_ID'], ['AUTH_CLIENT_SECRET']])(
    'refuses without %s, sending nothing',
    async (name) => {
      delete process.env[name];
      expect(await failure()).toMatchObject({ ambiguous: false });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('refuses a main app that is not https, except on a local host', async () => {
    process.env.CIVITAI_APP_URL = 'http://main.example';
    expect(await failure()).toMatchObject({ ambiguous: false });
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.CIVITAI_APP_URL = 'http://localhost:3000';
    const aud = 'http://localhost:3000/api/mod/image/set-nsfw-level';
    hubReply = () => json({ access_token: jwtOf({ ...MINTED_CLAIMS, aud }) });
    expect(await write()).toEqual({ ok: true });
  });

  it.each([
    ['another moderator', { sub: '8' }],
    ['another client', { client_id: 'other-app' }],
    ['another audience', { aud: 'https://main.example/api/mod/image/kono-set-nsfw-level' }],
    ['another image', { image_id: 13 }],
    ['no image', { image_id: undefined }],
  ])('posts nothing when the minted token names %s', async (_label, over) => {
    hubReply = () => json({ access_token: jwtOf({ ...MINTED_CLAIMS, ...over }) });
    const error = await failure();
    expect(error).toBeInstanceOf(OverrideWriteError);
    expect(error.ambiguous).toBe(false);
    expect(callsTo(RATING_URL)).toHaveLength(0);
  });

  it.each([
    ['a refusal', () => json({ error: 'invalid_grant' }, 400), 'invalid_grant'],
    [
      'an unavailable hub',
      () => json({ error: 'temporarily_unavailable' }, 503),
      'temporarily_unavailable',
    ],
    ['no answer', () => Promise.reject(new TypeError('fetch failed')), 'no answer'],
    [
      'a body that is not JSON',
      () => Promise.resolve(new Response('<html>', { status: 200 })),
      'no answer',
    ],
    ['no access token', () => json({ token_type: 'Bearer' }), 'no answer'],
    ['an error code that is not one', () => json({ error: `leak ${SESSION}` }, 400), 'no answer'],
  ])(
    'on %s from the hub, posts nothing and says the level was not written',
    async (_label, reply, named) => {
      hubReply = reply;
      const error = await failure();
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect(error.ambiguous).toBe(false);
      expect(error.status).toBeNull();
      expect(error.message).toBe(`hub did not exchange the session (${named})`);
      expect(callsTo(RATING_URL)).toHaveLength(0);
    }
  );

  it.each([
    ['a refusal', () => json({ error: 'nope' }, 403), false, 403],
    ['a server error', () => json({ error: 'boom' }, 502), true, 502],
    ['a plain 503', () => json({ error: 'busy' }, 503), true, 503],
    ['a 503 that recorded nothing', () => json({ error: 'exchange-unavailable' }, 503), false, 503],
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), true, null],
    ['a redirect', () => Promise.reject(new TypeError('redirect')), true, null],
  ])(
    'throws on %s from the main app, saying whether the level may have landed',
    async (_label, reply, ambiguous, status) => {
      mainReply = reply;
      const error = await failure();
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect(error.ambiguous).toBe(ambiguous);
      expect(error.status).toBe(status);
    }
  );
});

describe('setImageLevelAsModerator never puts a token where it is logged', () => {
  const failures: [string, () => void][] = [
    [
      'a hub refusal',
      () => (hubReply = () => json({ error: 'invalid_grant', detail: SESSION }, 400)),
    ],
    ['a hub 5xx', () => (hubReply = () => json({ error: 'server_error', detail: SESSION }, 500))],
    [
      'a hub timeout',
      () => (hubReply = () => Promise.reject(new DOMException(SESSION, 'TimeoutError'))),
    ],
    [
      'a hub body that is not JSON',
      () => (hubReply = () => Promise.resolve(new Response(SESSION))),
    ],
    ['a main app refusal', () => (mainReply = () => json({ error: MINTED }, 401))],
    ['a main app 5xx', () => (mainReply = () => json({ error: MINTED }, 500))],
    [
      'a main app timeout',
      () => (mainReply = () => Promise.reject(new DOMException(MINTED, 'TimeoutError'))),
    ],
    [
      'a main app body that is not JSON',
      () => (mainReply = () => Promise.resolve(new Response(MINTED, { status: 500 }))),
    ],
  ];

  /** Everything a log line could be built from: the console calls, and the error with its whole cause chain. */
  function logged(error: unknown, spies: ReturnType<typeof vi.spyOn>[]): string {
    const parts: string[] = spies.flatMap((spy) =>
      spy.mock.calls.flat().map((arg: unknown) => String(arg))
    );
    for (let e = error as { cause?: unknown } | undefined; e; e = e.cause as typeof e) {
      parts.push(
        String(e),
        (e as Error).stack ?? '',
        JSON.stringify(e, Object.getOwnPropertyNames(e))
      );
    }
    return parts.join('\n');
  }

  it('sees a planted token, so the scan below can fail', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined)
    );
    try {
      console.error('planted', MINTED);
      expect(logged(new OverrideWriteError(`planted ${SESSION}`, false), spies)).toMatch(JWT_RE);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it.each(failures)('on %s', async (_label, arrange) => {
    arrange();
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined)
    );
    try {
      const error = await failure();
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect(logged(error, spies)).not.toMatch(JWT_RE);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe('setImageLevelAsModerator through the in-cluster address', () => {
  type Seen = {
    method?: string;
    url?: string;
    host?: string;
    cookie?: string;
    authorization?: string;
    body: string;
  };
  let server: Server;
  let seen: Seen[];
  let reply: (res: ServerResponse) => void;
  const CLUSTER_MINTED = jwtOf({
    ...MINTED_CLAIMS,
    aud: 'https://civitai.com/api/mod/image/set-nsfw-level',
  });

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
          authorization: req.headers.authorization,
          body,
        });
        reply(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    process.env.CIVITAI_INTERNAL_URL = `http://127.0.0.1:${port}`;
    process.env.CIVITAI_APP_URL = 'https://civitai.com';
    hubReply = () => json({ access_token: CLUSTER_MINTED });
  });
  afterEach(async () => {
    delete process.env.CIVITAI_INTERNAL_URL;
    await new Promise((resolve) => server.close(resolve));
  });

  it('exchanges for the public URL, then posts there with the public Host and only the token', async () => {
    expect(await write()).toEqual({ ok: true });
    const [[, exchange]] = callsTo(TOKEN_URL);
    expect(new URLSearchParams(String(exchange?.body)).get('resource')).toBe(
      'https://civitai.com/api/mod/image/set-nsfw-level'
    );
    expect(seen).toEqual([
      {
        method: 'POST',
        url: '/api/mod/image/set-nsfw-level',
        host: 'civitai.com',
        cookie: undefined,
        authorization: `Bearer ${CLUSTER_MINTED}`,
        body: JSON.stringify({ items: [{ imageId: IMAGE_ID, nsfwLevel: 8 }], status: 'Actioned' }),
      },
    ]);
  });

  it.each([
    ['a refusal', 403, '{"error":"nope"}', false, 403],
    ['a server error', 502, '{"error":"boom"}', true, 502],
    ['a plain 503', 503, '{"error":"busy"}', true, 503],
    ['a 503 that recorded nothing', 503, '{"error":"exchange-unavailable"}', false, 503],
    ['a redirect', 302, '', true, null],
  ])(
    'throws on %s, saying whether the level may have landed',
    async (_label, status, body, ambiguous, recorded) => {
      reply = (res) => res.writeHead(status, { location: 'https://civitai.com/login' }).end(body);
      const error = await failure();
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect(error.ambiguous).toBe(ambiguous);
      expect(error.status).toBe(recorded);
      expect(seen).toHaveLength(1);
    }
  );

  it('takes a plain-http in-cluster address on a non-local name, which a public CIVITAI_APP_URL may not be', async () => {
    // `.invalid` never resolves: the call is attempted (no answer) rather than refused as not https.
    process.env.CIVITAI_INTERNAL_URL = 'http://main-app.invalid';
    const error = await failure();
    expect(error).toBeInstanceOf(OverrideWriteError);
    expect(error.ambiguous).toBe(true);
    expect(error.message).not.toContain('https');
  });

  it('throws an ambiguous error when the main app gives no answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    reply = () => undefined;
    try {
      const pending = failure();
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 2000, interval: 5 });
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await pending;
      expect(error).toBeInstanceOf(OverrideWriteError);
      expect(error.ambiguous).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
