import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** ensurePushWebhook against a mocked Forgejo API (global.fetch), like forgejo.service.previewOrgs.test.ts. */

vi.mock('~/env/server', () => ({
  env: {
    FORGEJO_BASE_URL: 'https://forgejo.example',
    FORGEJO_ADMIN_TOKEN: 'tok',
    FORGEJO_API_TIMEOUT_MS: 15000,
    FORGEJO_COMMIT_TIMEOUT_MS: 120000,
  },
}));

const HOOKS = 'https://forgejo.example/api/v1/repos/civitai-apps/my-app/hooks';
const PUBLIC_HOOK = 'https://public.example/api/internal/blocks/git-push';
const INTERNAL_HOOK = 'http://web.internal.example:3000/api/internal/blocks/git-push';
const OTHER_DEPLOYMENT_HOOK = 'https://pr-1.preview.example/api/internal/blocks/git-push';

type Call = { method: string; url: string; body?: unknown };
let calls: Call[];
let responses: Response[];

beforeEach(() => {
  calls = [];
  responses = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const r = responses.shift();
      if (!r) throw new Error(`fetch mock: no queued response for ${String(url)}`);
      return r;
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ensurePushWebhook', () => {
  it('moves this deployment’s hook to the new URL and leaves every other hook alone', async () => {
    const { ensurePushWebhook } = await import('../forgejo.service');
    responses.push(
      new Response(
        JSON.stringify([
          { id: 1, config: { url: PUBLIC_HOOK } },
          { id: 2, config: { url: OTHER_DEPLOYMENT_HOOK } },
          { id: 3, config: { url: 'https://ci.example/hook' } },
        ]),
        { status: 200 }
      ),
      new Response(null, { status: 204 }),
      new Response(JSON.stringify({ id: 4 }), { status: 201 })
    );

    await ensurePushWebhook({
      slug: 'my-app',
      callbackUrl: INTERNAL_HOOK,
      replaceUrls: [INTERNAL_HOOK, PUBLIC_HOOK],
      secret: 'sec',
    });

    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${HOOKS}`,
      `DELETE ${HOOKS}/1`,
      `POST ${HOOKS}`,
    ]);
    expect(calls[2].body).toMatchObject({ config: { url: INTERNAL_HOOK } });
  });
});
