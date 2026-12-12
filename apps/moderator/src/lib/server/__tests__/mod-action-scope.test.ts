import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ACTOR_SIGNATURE_HEADERS } from '@civitai/moderation';
import { signRequest } from '@civitai/shared/request-signing';
import type { AcceptedCredential } from '$lib/server/webhook-endpoint';

// /api/mod/[action] as the main app reaches it: each credential only inside its CREDENTIAL_SCOPE, and an
// ACTOR_ACTION only as the main app signed it.
const handled = vi.fn(async (input: unknown) => input);
vi.mock('$lib/server/mod-actions/registry', () => ({
  modActions: {
    'image-moderate': { schema: z.any(), handler: handled },
    'blocklist-add': { schema: z.any(), handler: handled },
    'abuse-report': { schema: z.any(), handler: handled },
    'case-intake': { schema: z.any(), handler: handled },
  },
}));
const { logAxiomError } = vi.hoisted(() => ({ logAxiomError: vi.fn() }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError, logToAxiom: vi.fn() }));

const { POST } = await import('../../../routes/api/mod/[action]/+server');
const { WebhookEndpoint } = await import('$lib/server/webhook-endpoint');

const KEY = 'actor-signing-key-for-tests';
const BODY = JSON.stringify({ ids: [5], reviewAction: 'block', userId: 2 });
const nowSeconds = () => Math.floor(Date.now() / 1000);

function signed(action: string, body = BODY, timestamp = nowSeconds()) {
  const ts = String(timestamp);
  return {
    [ACTOR_SIGNATURE_HEADERS.timestamp]: ts,
    [ACTOR_SIGNATURE_HEADERS.signature]: signRequest(KEY, {
      method: 'POST',
      path: `/api/mod/${action}`,
      timestamp: ts,
      body,
    }),
  };
}

function call(
  action: string,
  credential?: AcceptedCredential,
  { body = BODY, headers = {} }: { body?: string; headers?: Record<string, string> } = {}
) {
  const url = new URL(`https://moderator.civitai.com/api/mod/${action}`);
  const request = new Request(url, { method: 'POST', body, headers });
  const tokenClient =
    credential === 'MOD_CASES_TOKEN' ? 'cases' : credential ? 'webhook' : undefined;
  // The wrapper refuses synchronously, as SvelteKit allows; a promise either way here.
  return Promise.resolve().then(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (POST as any)({
      params: { action },
      request,
      url,
      locals: { tokenClient, tokenCredential: credential },
    })
  );
}

async function statusOf(p: Promise<Response>) {
  try {
    return (await p).status;
  } catch (e) {
    return (e as { status: number }).status;
  }
}

const savedEnv = {
  MOD_ACTOR_SIGNING_KEY: process.env.MOD_ACTOR_SIGNING_KEY,
  MOD_INBOUND_TOKEN: process.env.MOD_INBOUND_TOKEN,
};
beforeEach(() => {
  process.env.MOD_ACTOR_SIGNING_KEY = KEY;
  process.env.MOD_INBOUND_TOKEN = 'inbound-token-for-tests';
  handled.mockClear();
  logAxiomError.mockClear();
});
afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('/api/mod/[action] credential scope', () => {
  it('the general credential reaches an action in its scope', async () => {
    expect(await statusOf(call('abuse-report', 'MOD_INBOUND_TOKEN'))).toBe(200);
  });

  it('the scoped intake credential reaches a case action', async () => {
    expect(await statusOf(call('case-intake', 'MOD_CASES_TOKEN'))).toBe(200);
  });

  it('the scoped intake credential is refused on a moderation action', async () => {
    expect(await statusOf(call('abuse-report', 'MOD_CASES_TOKEN'))).toBe(401);
  });

  it('the general credential is refused on a case action', async () => {
    expect(await statusOf(call('case-intake', 'MOD_INBOUND_TOKEN'))).toBe(401);
  });

  it('the tag write-back credential is refused on a moderation action', async () => {
    expect(
      await statusOf(
        call('image-moderate', 'KNIGHTS_TAG_REVIEW_TOKEN', { headers: signed('image-moderate') })
      )
    ).toBe(401);
  });

  it('no credential is refused', async () => {
    expect(await statusOf(call('case-intake'))).toBe(401);
  });
});

describe('an action naming its acting moderator needs the caller signature', () => {
  it('CONTROL: a request signed for this action, path and body reaches the handler', async () => {
    const res = await call('image-moderate', 'MOD_INBOUND_TOKEN', {
      headers: signed('image-moderate'),
    });
    expect(res.status).toBe(200);
    expect(handled).toHaveBeenCalledWith(JSON.parse(BODY));
  });

  it('the signature covers the bytes sent, not a re-serialisation of them', async () => {
    const spaced = JSON.stringify(JSON.parse(BODY), null, 2);
    const res = await call('image-moderate', 'MOD_INBOUND_TOKEN', {
      body: spaced,
      headers: signed('image-moderate', spaced),
    });
    expect(res.status).toBe(200);
  });

  it('an unsigned request is refused', async () => {
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN'))).toBe(401);
    expect(handled).not.toHaveBeenCalled();
  });

  it('a body changed after signing (another acting moderator) is refused', async () => {
    const swapped = JSON.stringify({ ids: [5], reviewAction: 'block', userId: 9 });
    const res = call('image-moderate', 'MOD_INBOUND_TOKEN', {
      body: swapped,
      headers: signed('image-moderate'),
    });
    expect(await statusOf(res)).toBe(401);
    expect(handled).not.toHaveBeenCalled();
  });

  it('a signature for image-moderate replayed to blocklist-add is refused', async () => {
    const res = call('blocklist-add', 'MOD_INBOUND_TOKEN', { headers: signed('image-moderate') });
    expect(await statusOf(res)).toBe(401);
    expect(handled).not.toHaveBeenCalled();
  });

  it('a signature older than the 300 s window is refused', async () => {
    const stale = signed('image-moderate', BODY, nowSeconds() - 301);
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN', { headers: stale }))).toBe(
      401
    );
    expect(handled).not.toHaveBeenCalled();
  });

  it('CONTROL: a signature inside the window is accepted', async () => {
    const recent = signed('image-moderate', BODY, nowSeconds() - 200);
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN', { headers: recent }))).toBe(
      200
    );
  });

  it('a signature made with another key is refused', async () => {
    const ts = String(nowSeconds());
    const forged = {
      [ACTOR_SIGNATURE_HEADERS.timestamp]: ts,
      [ACTOR_SIGNATURE_HEADERS.signature]: signRequest('some-other-key', {
        method: 'POST',
        path: '/api/mod/image-moderate',
        timestamp: ts,
        body: BODY,
      }),
    };
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN', { headers: forged }))).toBe(
      401
    );
  });

  it('an action with no acting moderator needs no signature', async () => {
    expect(await statusOf(call('abuse-report', 'MOD_INBOUND_TOKEN'))).toBe(200);
    expect(logAxiomError).not.toHaveBeenCalled();
  });

  it('a refused signature is logged with the action and reason only', async () => {
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN'))).toBe(401);
    expect(logAxiomError).toHaveBeenCalledTimes(1);
    expect(logAxiomError.mock.calls[0][1]).toEqual({
      event: 'mod action actor signature refused',
      action: 'image-moderate',
      reason: 'unsigned',
    });
  });

  it('with no key configured, an actor action is refused as a deployment fault (503)', async () => {
    delete process.env.MOD_ACTOR_SIGNING_KEY;
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN'))).toBe(503);
    expect(handled).not.toHaveBeenCalled();
    expect(logAxiomError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ event: 'mod action actor key unconfigured' })
    );
  });

  // Every holder of that bearer credential could otherwise sign as any moderator.
  it('a key that is also an inbound credential refuses even a correctly signed request', async () => {
    process.env.MOD_INBOUND_TOKEN = KEY;
    const headers = signed('image-moderate');
    expect(await statusOf(call('image-moderate', 'MOD_INBOUND_TOKEN', { headers }))).toBe(503);
    expect(handled).not.toHaveBeenCalled();
  });
});

describe('every other service endpoint', () => {
  it('refuses a credential whose scope does not cover it', async () => {
    const wrapped = WebhookEndpoint(() => new Response('reached'));
    const url = new URL('https://moderator.civitai.com/api/whoami');
    const event = {
      url,
      request: new Request(url),
      locals: { tokenClient: 'webhook', tokenCredential: 'MOD_INBOUND_TOKEN' },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await statusOf(Promise.resolve().then(() => wrapped(event as any)))).toBe(401);
  });
});
