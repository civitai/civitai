import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import type * as Service from '~/server/services/feature-pages.service';

const HUB = 'https://hub.test';
const SIGNER = 'http://signer.internal';
const REQUEST = 'urn:data.civitai.com:feature-pages/requests/dark-mode';

let service: typeof Service;
let fetchMock: ReturnType<typeof vi.fn>;
let minted: number;
let cache: ReturnType<typeof installFakeCacheRedis>;
let signerReplies: Array<(token: string) => Response>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(async () => {
  vi.stubEnv('AUTH_JWT_ISSUER', HUB);
  envMock.set({
    FEATURE_PAGES_SIGNER_URL: SIGNER,
    FEATURE_PAGES_CLIENT_ID: 'client-id',
    FEATURE_PAGES_CLIENT_SECRET: 'client-secret',
  });
  cache = installFakeCacheRedis();
  minted = 0;
  signerReplies = [];
  fetchMock = vi.fn(async (input: string, init: RequestInit) => {
    if (input === `${HUB}/api/auth/oauth/token`) {
      minted += 1;
      return json(200, { access_token: `token-${minted}`, expires_in: 900 });
    }
    if (input.startsWith(SIGNER)) {
      const token = String(new Headers(init.headers).get('authorization')).replace('Bearer ', '');
      const reply = signerReplies.shift();
      if (!reply) throw new Error('unexpected signer call');
      return reply(token);
    }
    throw new Error(`unexpected fetch ${input}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
  service = await import('~/server/services/feature-pages.service');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  envMock.reset();
});

const signerCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).startsWith(SIGNER)) as Array<
    [string, RequestInit]
  >;

describe('resolveFeaturePageEmbed', () => {
  const feature = 'urn:data.civitai.com:feature-pages/features/dark-mode';

  it.each([
    'https://features.civitai.com/feature.html',
    'https://civitai.com/feature.html',
    'https://x.civitai.red/feature.html',
    'https://pr-1.civitaic.com/feature.html',
    'https://features.civitai.com./feature.html',
    'http://features.example.com/feature.html',
    'not a url',
  ])('refuses %s', (url) => {
    expect(service.resolveFeaturePageEmbed(url, feature, 'civitai.com')).toBeNull();
  });

  it('frames a page on another registrable domain, naming the feature and the serving host', () => {
    expect(
      service.resolveFeaturePageEmbed(
        'https://features.example.com/feature.html',
        feature,
        'civitai.com'
      )
    ).toEqual({
      src: `https://features.example.com/feature.html?feature=${encodeURIComponent(
        feature
      )}&host=${encodeURIComponent('https://civitai.com')}`,
      origin: 'https://features.example.com',
    });
    expect(
      service.resolveFeaturePageEmbed('http://127.0.0.1:7560/feature.html', feature, 'civitai.com')
        ?.origin
    ).toBe('http://127.0.0.1:7560');
  });

  it('outside production a local dev origin is the host; in production it is refused', () => {
    const url = 'https://features.example.com/feature.html';
    envMock.set({ NODE_ENV: 'test' });
    expect(
      new URL(
        service.resolveFeaturePageEmbed(url, feature, 'localhost:3000')!.src
      ).searchParams.get('host')
    ).toBe('http://localhost:3000');
    envMock.set({ NODE_ENV: 'production' });
    expect(service.resolveFeaturePageEmbed(url, feature, 'localhost:3000')).toBeNull();
    expect(service.resolveFeaturePageEmbed(url, feature, 'civitai.com')).not.toBeNull();
  });

  it.each([
    ['civitai.com', 'https://civitai.com'],
    ['civitai.red', 'https://civitai.red'],
    ['CIVITAI.RED', 'https://civitai.red'],
  ])('on %s, the host is that origin, whatever the configured URL names', (served, host) => {
    const embed = service.resolveFeaturePageEmbed(
      'https://features.example.com/feature.html?host=https://evil.example',
      feature,
      served
    );
    expect(new URL(embed!.src).searchParams.getAll('host')).toEqual([host]);
  });

  it.each([['civitai.green'], ['www.civitai.com'], ['civitai.com.evil.example'], [undefined]])(
    'on an unlisted origin (%s) no frame is offered',
    (served) => {
      expect(
        service.resolveFeaturePageEmbed(
          'https://features.example.com/feature.html',
          feature,
          served
        )
      ).toBeNull();
    }
  );
});

describe('castFeaturePageVote', () => {
  it('signs the vote as the signed-in user with the service token, and returns the tally', async () => {
    signerReplies.push(() => json(200, { votes: 7 }));

    await expect(service.castFeaturePageVote(42, { request: REQUEST, value: 1 })).resolves.toEqual({
      votes: 7,
    });

    const [[url, init]] = signerCalls();
    expect(url).toBe(`${SIGNER}/internal/vote`);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer token-1');
    expect(JSON.parse(String(init.body))).toMatchObject({ uid: 42, request: REQUEST, value: 1 });
  });

  it('answers try-again, not refused, when the fresh token is rejected too', async () => {
    signerReplies.push(
      () => json(401, {}),
      () => json(401, {})
    );
    await expect(
      service.castFeaturePageVote(42, { request: REQUEST, value: 1 })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it.each([
    [
      'unreachable',
      'INTERNAL_SERVER_ERROR',
      () => Promise.reject(new DOMException('', 'TimeoutError')),
    ],
    ['500', 'INTERNAL_SERVER_ERROR', () => json(500, {})],
    ['a reply without a tally', 'INTERNAL_SERVER_ERROR', () => json(200, { votes: 'x' })],
    ['429', 'TOO_MANY_REQUESTS', () => json(429, { code: 'rate_limited' })],
    ['403', 'FORBIDDEN', () => json(403, { code: 'no_grant' })],
    // A route the platform does not have is a deploy gap, retried; a record it does not know is final.
    ['404 for a missing route', 'INTERNAL_SERVER_ERROR', () => json(404, { code: 'not_found' })],
    ['404 with no body', 'INTERNAL_SERVER_ERROR', () => new Response('', { status: 404 })],
    ['404 unknown_subject', 'FORBIDDEN', () => json(404, { code: 'unknown_subject' })],
  ])('maps a signer answering %s to %s', async (_, code, reply) => {
    signerReplies.push(reply as () => Response);
    await expect(
      service.castFeaturePageVote(42, { request: REQUEST, value: 1 })
    ).rejects.toMatchObject({ code });
  });

  it('refuses without calling anything when the signer is not configured', async () => {
    envMock.set({ FEATURE_PAGES_CLIENT_SECRET: undefined });
    await expect(
      service.castFeaturePageVote(42, { request: REQUEST, value: 1 })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getMyFeaturePageVotes', () => {
  it("reads the signed-in user's own votes for the requests asked", async () => {
    signerReplies.push(() => json(200, { votes: { [REQUEST]: 1 } }));

    await expect(service.getMyFeaturePageVotes(42, { requests: [REQUEST] })).resolves.toEqual({
      votes: { [REQUEST]: 1 },
    });

    const [[url, init]] = signerCalls();
    expect(url).toBe(`${SIGNER}/internal/mine`);
    expect(JSON.parse(String(init.body))).toEqual({ uid: 42, requests: [REQUEST] });
  });
});

describe('getFeaturePageViewerHandle', () => {
  const author = `h1:${'b'.repeat(64)}`;

  it('asks the platform for the uid once, then serves the handle from cache', async () => {
    signerReplies.push(() => json(200, { author }));

    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBe(author);
    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBe(author);

    const calls = signerCalls();
    expect(calls.map(([url]) => url)).toEqual([`${SIGNER}/internal/handle?uid=42`]);
  });

  it.each([
    ['a refusal', () => json(400, { code: 'bad_request' })],
    ['a reply that is not a handle', () => json(200, { author: 'u42' })],
  ])('gives no handle on %s, asks nothing for a minute, then asks again', async (_, reply) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      signerReplies.push(reply, () => json(200, { author }));

      await expect(service.getFeaturePageViewerHandle(42)).resolves.toBeNull();
      await expect(service.getFeaturePageViewerHandle(42)).resolves.toBeNull();
      expect(signerCalls()).toHaveLength(1);

      vi.setSystemTime(Date.now() + 61_000);
      await expect(service.getFeaturePageViewerHandle(42)).resolves.toBe(author);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a platform that does not answer well before the signer timeout', async () => {
    fetchMock.mockImplementation(async (input: string, init: RequestInit) => {
      if (input === `${HUB}/api/auth/oauth/token`)
        return json(200, { access_token: 'token-1', expires_in: 900 });
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      );
    });
    const started = Date.now();

    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('gives up on a hub that does not mint a token, without waiting for the token timeout', async () => {
    fetchMock.mockImplementation(
      async (_: string, init: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        )
    );
    const started = Date.now();

    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2_500);
    await vi.waitFor(() =>
      expect(cache.peek(`${REDIS_KEYS.CACHES.FEATURE_PAGES_VIEWER_HANDLE}:42:miss`)).toBe(1)
    );
  });

  it('caches a handle that arrives after the render gave up, for the next render', async () => {
    let tokenAsked!: () => void;
    const asked = new Promise<void>((resolve) => (tokenAsked = resolve));
    fetchMock.mockImplementation(async (input: string) => {
      if (input === `${HUB}/api/auth/oauth/token`) {
        tokenAsked();
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return json(200, { access_token: 'token-1', expires_in: 900 });
      }
      return json(200, { author });
    });

    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBeNull();
    await asked;
    await vi.waitFor(
      () =>
        expect(cache.peek(`${REDIS_KEYS.CACHES.FEATURE_PAGES_VIEWER_HANDLE}:42`)).not.toBeNull(),
      { timeout: 3_000 }
    );
    await vi.waitFor(() =>
      expect(cache.peek(`${REDIS_KEYS.CACHES.FEATURE_PAGES_VIEWER_HANDLE}:42:miss`)).toBeNull()
    );

    await expect(service.getFeaturePageViewerHandle(42)).resolves.toBe(author);
    expect(signerCalls()).toHaveLength(1);
  });
});

describe('getFeaturePageProps', () => {
  it('serves the page private and never stored, so no shared cache can hand it to another viewer', async () => {
    envMock.set({ FEATURE_PAGES_EMBED_URL: 'https://features.example.com/feature.html' });
    const setHeader = vi.fn();

    const result = await service.getFeaturePageProps({
      ctx: {
        query: { slug: 'dark-mode' },
        req: { headers: { host: 'civitai.com' } },
        res: { setHeader },
      },
      features: { featurePages: true },
      session: null,
    });

    expect(result).toMatchObject({ props: { viewerAuthor: null, title: 'Dark Mode' } });
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});

describe('eraseFeaturePageVotes', () => {
  it('sends the id and reads the counts', async () => {
    signerReplies = [() => json(200, { ok: true, removed: 2, records: 3 })];
    expect(await service.eraseFeaturePageVotes(4821)).toEqual({
      outcome: 'done',
      removed: 2,
      records: 3,
    });
    const [[url, init]] = signerCalls();
    expect(url).toBe(`${SIGNER}/internal/votes/erase`);
    expect(JSON.parse(String(init.body))).toEqual({ uid: 4821 });
  });

  it.each([
    ['owed', 503, { code: 'rewrite_owed' }],
    ['unavailable', 503, { code: 'not_enrolled' }],
    ['unavailable', 503, null],
    ['unavailable', 502, { code: 'unavailable' }],
    ['unavailable', 429, {}],
    ['no-route', 404, { code: 'not_found' }],
    ['refused', 400, { code: 'invalid' }],
    ['refused', 500, {}],
    ['refused', 200, { ok: true }],
    ['refused', 200, null],
  ])('answers %s for a %i with %o', async (outcome, status, body) => {
    signerReplies = [() => json(status, body)];
    expect(await service.eraseFeaturePageVotes(4821)).toEqual({ outcome });
  });

  it('answers unavailable for a refused token and for no answer, without throwing', async () => {
    signerReplies = [() => json(401, {}), () => json(401, {})];
    expect(await service.eraseFeaturePageVotes(4821)).toEqual({ outcome: 'unavailable' });
    signerReplies = [];
    expect(await service.eraseFeaturePageVotes(4821)).toEqual({ outcome: 'unavailable' });
  });
});
