import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';

vi.mock('@civitai/next-axiom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withAxiom: (handler: unknown) => handler,
}));
vi.mock('~/server/prom/http-errors', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  instrumentApiResponse: () => undefined,
}));

const { ProbeEndpoint, WebhookEndpoint } = await import('~/server/utils/endpoint-helpers');
const { webhookTokenMatchCounter } = await import('~/server/prom/webhook-token.metrics');
const { WEBHOOK_TOKEN_SCOPES, matchScopedWebhookToken } = await import(
  '~/server/utils/webhook-token'
);
const { distinctAdminToken, configuredTokenValues } = await import('~/server/utils/admin-token');
// Real route modules: a refused call answers before the handler, so none of them touches the db.
const { default: cancelSubscription } = await import(
  '~/server/api-routes/admin/cancel-subscription'
);
const { default: updateFreshdeskCustomer } = await import(
  '~/server/api-routes/admin/update-freshdesk-customer'
);
const { default: resetSubscriptionCaches } = await import(
  '~/server/api-routes/mod/reset-user-subscription-caches'
);
const { default: userFromToken } = await import('~/pages/api/auth/user-from-token');

const CURRENT = 'c'.repeat(40);
const PREVIOUS = 'p'.repeat(40);
const PROBE = 'r'.repeat(40);
const JOB = 'j'.repeat(40);
const LOOKUP = 'l'.repeat(40);
const DESK = 'd'.repeat(40);

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<void>;
type Auth = { query?: string; bearer?: string; header?: string };

async function call(endpoint: unknown, url: string, auth: Auth, method = 'POST') {
  const sent: { status: number; body: unknown } = { status: 200, body: undefined };
  const res: Record<string, unknown> = {
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(body: unknown) {
      sent.body = body;
      return res;
    },
    send(body: unknown) {
      sent.body = body;
      return res;
    },
    setHeader: () => res,
    on: () => res,
  };
  const req = {
    method,
    url:
      auth.query === undefined ? url : `${url}${url.includes('?') ? '&' : '?'}token=${auth.query}`,
    query: auth.query === undefined ? {} : { token: auth.query },
    headers: {
      ...(auth.bearer === undefined ? {} : { authorization: `Bearer ${auth.bearer}` }),
      ...(auth.header === undefined ? {} : { 'x-webhook-token': auth.header }),
    },
    body: {},
  };
  await (endpoint as Handler)(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return sent;
}

async function matches(slot: string, route: string) {
  const { values } = await webhookTokenMatchCounter.get();
  return values.find((v) => v.labels.slot === slot && v.labels.route === route)?.value ?? 0;
}

const UNAUTHORIZED = { status: 401, body: { error: 'Unauthorized' } };

const ok = vi.fn(async (_req: NextApiRequest, res: NextApiResponse) => {
  res.status(200).json({ ok: true });
});
const lookupRoute = WebhookEndpoint(ok, { scopes: ['user-lookup'] });
const deskRoute = WebhookEndpoint(ok, { scopes: ['support-desk'] });
const unscopedRoute = WebhookEndpoint(ok);
const probeRoute = ProbeEndpoint(ok);

const SUPPORT_DESK_MODULES = [cancelSubscription, updateFreshdeskCustomer, resetSubscriptionCaches];

beforeEach(() => {
  resetEnv();
  setEnv({
    WEBHOOK_TOKEN: CURRENT,
    PROBE_TOKEN: PROBE,
    JOB_TOKEN: JOB,
    WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: LOOKUP,
    WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK: DESK,
  });
  ok.mockClear();
});

describe('a scoped token', () => {
  it('opens a route that accepts its scope, by x-webhook-token or Bearer', async () => {
    expect(await call(lookupRoute, '/api/scoped/accept', { header: LOOKUP })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await call(lookupRoute, '/api/scoped/accept', { bearer: LOOKUP })).status).toBe(200);
    expect((await call(deskRoute, '/api/scoped/accept', { header: DESK })).status).toBe(200);
    expect(ok).toHaveBeenCalledTimes(3);
  });

  it('is counted under its own slot, scoped:<scope>, by route', async () => {
    const before = await matches('scoped:user-lookup', 'POST /api/scoped/count');
    await call(lookupRoute, '/api/scoped/count', { header: LOOKUP });
    await call(lookupRoute, '/api/scoped/count', { bearer: LOOKUP });
    await call(lookupRoute, '/api/scoped/count?x=1', { header: CURRENT });
    await call(deskRoute, '/api/scoped/count', { header: DESK });
    expect(await matches('scoped:user-lookup', 'POST /api/scoped/count')).toBe(before + 2);
    expect(await matches('scoped:support-desk', 'POST /api/scoped/count')).toBe(1);
  });

  it('is refused like a wrong token by a webhook route that does not accept its scope', async () => {
    const wrong = await call(unscopedRoute, '/api/scoped/other', { header: 'w'.repeat(40) });
    expect(wrong).toEqual(UNAUTHORIZED);
    for (const auth of [{ header: LOOKUP }, { bearer: LOOKUP }, { header: DESK }]) {
      expect(await call(unscopedRoute, '/api/scoped/other', auth)).toEqual(wrong);
    }
    // Each scope's token opens only its own scope's routes.
    expect(await call(lookupRoute, '/api/scoped/other', { header: DESK })).toEqual(wrong);
    expect(await call(deskRoute, '/api/scoped/other', { header: LOOKUP })).toEqual(wrong);
    expect(ok).not.toHaveBeenCalled();
  });

  it('is refused by a probe route', async () => {
    for (const auth of [
      { header: LOOKUP },
      { bearer: LOOKUP },
      { query: LOOKUP },
      { bearer: DESK },
    ]) {
      expect(await call(probeRoute, '/api/health', auth, 'GET')).toEqual(UNAUTHORIZED);
    }
    expect(ok).not.toHaveBeenCalled();
  });

  it('is never read from ?token=, even on its own route', async () => {
    expect(await call(lookupRoute, '/api/scoped/query', { query: LOOKUP })).toEqual(UNAUTHORIZED);
    expect(await call(deskRoute, '/api/scoped/query', { query: DESK })).toEqual(UNAUTHORIZED);
    expect(ok).not.toHaveBeenCalled();
  });

  it('must be presented exactly: no padding, prefix or extension', async () => {
    for (const near of [` ${LOOKUP}`, `${LOOKUP} `, LOOKUP.slice(0, -1), `${LOOKUP}x`]) {
      expect(await call(lookupRoute, '/api/scoped/exact', { header: near })).toEqual(UNAUTHORIZED);
      expect(await call(lookupRoute, '/api/scoped/exact', { bearer: near })).toEqual(UNAUTHORIZED);
    }
    expect(ok).not.toHaveBeenCalled();
  });

  it('is not read from Bearer while x-webhook-token is present', async () => {
    expect(
      await call(lookupRoute, '/api/scoped/header', { header: 'wrong', bearer: LOOKUP })
    ).toEqual(UNAUTHORIZED);
    expect(ok).not.toHaveBeenCalled();
  });

  it('matches nothing while its env is unset or blank', async () => {
    for (const blank of ['', '   ', undefined]) {
      setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: blank });
      expect(await call(lookupRoute, '/api/scoped/blank', { header: LOOKUP })).toEqual(
        UNAUTHORIZED
      );
      expect(await call(lookupRoute, '/api/scoped/blank', { bearer: blank ?? '' })).toEqual(
        UNAUTHORIZED
      );
      expect(await call(lookupRoute, '/api/scoped/blank', { header: '   ' })).toEqual(UNAUTHORIZED);
    }
    expect(ok).not.toHaveBeenCalled();
  });

  it('is ignored while it equals a broader or sibling token', async () => {
    // PROBE_TOKEN and JOB_TOKEN open nothing on a webhook route, so here an ignored scoped value
    // shows as a 401 where an accepted one would be a 200. Compared trimmed.
    // The padded value is sent as itself by Bearer, so only the trimmed comparison refuses it.
    for (const other of [PROBE, `  ${PROBE}`, JOB]) {
      setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: other });
      expect(await call(lookupRoute, '/api/scoped/equal', { header: other.trim() })).toEqual(
        UNAUTHORIZED
      );
      expect(await call(lookupRoute, '/api/scoped/equal', { bearer: other })).toEqual(UNAUTHORIZED);
    }
    // Two scopes with one value: neither is accepted, on either scope's route.
    setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: DESK });
    expect(await call(lookupRoute, '/api/scoped/equal', { header: DESK })).toEqual(UNAUTHORIZED);
    expect(await call(deskRoute, '/api/scoped/equal', { header: DESK })).toEqual(UNAUTHORIZED);
    expect(ok).not.toHaveBeenCalled();
  });

  it('equal to WEBHOOK_TOKEN or WEBHOOK_TOKEN_PREVIOUS, never matches as a scoped slot', () => {
    setEnv({ WEBHOOK_TOKEN_PREVIOUS: PREVIOUS });
    for (const broad of [CURRENT, PREVIOUS]) {
      setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: broad });
      expect(matchScopedWebhookToken(broad, ['user-lookup'])).toBeUndefined();
    }
    // Positive control: the same call names the slot for a distinct value.
    setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: LOOKUP });
    expect(matchScopedWebhookToken(LOOKUP, ['user-lookup'])).toBe('scoped:user-lookup');
    expect(matchScopedWebhookToken(LOOKUP, ['support-desk'])).toBeUndefined();
    expect(matchScopedWebhookToken(LOOKUP, [])).toBeUndefined();
  });
});

describe('WEBHOOK_TOKEN on a scoped route', () => {
  it('is still accepted everywhere it was, counted as slot current', async () => {
    const before = await matches('current', 'POST /api/scoped/current');
    for (const auth of [{ header: CURRENT }, { bearer: CURRENT }, { query: CURRENT }]) {
      expect((await call(lookupRoute, '/api/scoped/current', auth)).status).toBe(200);
      expect((await call(deskRoute, '/api/scoped/current', auth)).status).toBe(200);
    }
    expect(await matches('current', 'POST /api/scoped/current')).toBe(before + 6);
  });

  it('WEBHOOK_TOKEN_PREVIOUS too', async () => {
    setEnv({ WEBHOOK_TOKEN_PREVIOUS: PREVIOUS });
    expect((await call(lookupRoute, '/api/scoped/previous', { header: PREVIOUS })).status).toBe(
      200
    );
  });
});

describe('the real routes', () => {
  it('refuse the user-lookup token on every support-desk route, whatever URL is claimed', async () => {
    // The scope is bound to the handler Next routed to, so no spelling of the URL moves it.
    const spoofs = [
      '/api/auth/user-from-token',
      '/api/auth/user-from-token?x=1',
      '/api/auth/user-from-token/',
      '/API/AUTH/USER-FROM-TOKEN',
      '/api/auth/user-from-token%2F',
      '/api/auth/%75ser-from-token',
      '/auth/user-from-token',
    ];
    for (const route of SUPPORT_DESK_MODULES) {
      for (const url of spoofs) {
        expect(await call(route, url, { header: LOOKUP })).toEqual(UNAUTHORIZED);
        expect(await call(route, url, { bearer: LOOKUP })).toEqual(UNAUTHORIZED);
      }
    }
  });

  it('refuse the support-desk token on user-from-token, whatever URL is claimed', async () => {
    for (const url of [
      '/api/admin/cancel-subscription',
      '/api/admin/cancel-subscription/',
      '/API/ADMIN/CANCEL-SUBSCRIPTION',
      '/admin/cancel-subscription?token=x',
    ]) {
      expect(await call(userFromToken, url, { header: DESK })).toEqual(UNAUTHORIZED);
    }
  });

  it('let their own scope token past auth (positive control)', async () => {
    // GET: user-from-token and cancel-subscription answer 405 to anything but POST, after auth and
    // without the db. The other two support-desk routes reach the db at once, so their opting in is
    // pinned by the ledger below instead.
    expect(
      await call(userFromToken, '/api/auth/user-from-token', { header: LOOKUP }, 'GET')
    ).toEqual({ status: 405, body: 'Method Not Allowed' });
    expect((await call(userFromToken, '/whatever', { header: LOOKUP }, 'GET')).status).toBe(405);
    expect((await call(cancelSubscription, '/x', { header: DESK }, 'GET')).status).toBe(405);
  });
});

describe('admin tokens', () => {
  it('a scoped token value disables an admin endpoint token equal to it, and is in the redaction set', () => {
    setEnv({ SESSION_RESET_TOKEN: DESK });
    expect(distinctAdminToken('SESSION_RESET_TOKEN')).toBeUndefined();
    setEnv({ SESSION_RESET_TOKEN: 's'.repeat(40) });
    expect(distinctAdminToken('SESSION_RESET_TOKEN')).toBe('s'.repeat(40));
    expect(configuredTokenValues()).toEqual(expect.arrayContaining([LOOKUP, DESK]));
  });
});

// The routes each scope may open are declared once, in WEBHOOK_TOKEN_SCOPES; the routes that accept a
// scope are the `WebhookEndpoint(handler, { scopes })` calls. This pins the two to each other, both
// ways: a route opting into a scope it is not declared for fails, and so does a declared route that
// no longer opts in.
describe('scope ledger', () => {
  const REPO_ROOT = path.resolve(__dirname, '../../../..');
  const SRC = path.join(REPO_ROOT, 'src');

  function sourceFiles(): string[] {
    return (fs.readdirSync(SRC, { recursive: true }) as string[])
      .map((f) => f.split(path.sep).join('/'))
      .filter((f) => /\.(tsx?|mts|cts)$/.test(f) && !f.endsWith('.d.ts'))
      .filter((f) => !f.includes('__tests__/') && !/\.test\.[a-z]+$/.test(f))
      .filter((f) => fs.statSync(path.join(SRC, f)).isFile());
  }

  /** `src/pages/api/a/b.ts` and `src/server/api-routes/a/b.ts` (served by `pages/api/a/[...path]`). */
  function routeOf(file: string): string {
    const pages = file.match(/^pages(\/api\/.+)\.tsx?$/);
    if (pages) return pages[1].replace(/\/index$/, '');
    const routed = file.match(/^server\/api-routes\/([^/]+)\/(.+)\.ts$/);
    if (routed) {
      const generated = fs.readFileSync(
        path.join(SRC, `server/utils/api-routes/${routed[1]}.generated.ts`),
        'utf8'
      );
      const key = routed[2].replace(/\/index$/, '');
      expect(generated, `${key} is served by api/${routed[1]}`).toContain(`'${key}': () =>`);
      return `/api/${routed[1]}/${key}`;
    }
    return `<not a route: ${file}>`;
  }

  /** Every `scopes` option a file passes, and whether it passes one the ledger cannot read. */
  function scopesIn(file: string, source: string): string[] {
    const found: string[] = [];
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && node.name.getText(sf) === 'scopes') {
        const call = node.parent?.parent;
        const literal =
          ts.isArrayLiteralExpression(node.initializer) &&
          node.initializer.elements.every(ts.isStringLiteral);
        const onWebhookEndpoint =
          !!call &&
          ts.isCallExpression(call) &&
          call.expression.getText(sf) === 'WebhookEndpoint' &&
          call.arguments[1] === node.parent;
        if (!literal || !onWebhookEndpoint) found.push(`<unreadable: ${node.getText(sf)}>`);
        else
          for (const element of (node.initializer as ts.ArrayLiteralExpression).elements)
            found.push((element as ts.StringLiteral).text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  it('the routes that accept each scope are exactly the routes it declares', () => {
    const accepted: Record<string, string[]> = {};
    for (const file of sourceFiles()) {
      const source = fs.readFileSync(path.join(SRC, file), 'utf8');
      if (!/\bscopes\s*:/.test(source) || !/\bWebhookEndpoint\b/.test(source)) continue;
      for (const scope of scopesIn(file, source)) (accepted[scope] ??= []).push(routeOf(file));
    }
    for (const routes of Object.values(accepted)) routes.sort();

    const declared = Object.fromEntries(
      Object.entries(WEBHOOK_TOKEN_SCOPES).map(([scope, { routes }]) => [scope, [...routes].sort()])
    );
    expect(accepted).toEqual(declared);
    // Literal, so a change to the registry is a visible change to this test too.
    expect(declared).toEqual({
      'user-lookup': ['/api/auth/user-from-token'],
      'support-desk': [
        '/api/admin/cancel-subscription',
        '/api/admin/update-freshdesk-customer',
        '/api/mod/reset-user-subscription-caches',
      ],
    });
    expect(
      Object.fromEntries(Object.entries(WEBHOOK_TOKEN_SCOPES).map(([s, v]) => [s, v.env]))
    ).toEqual({
      'user-lookup': 'WEBHOOK_TOKEN_SCOPE_USER_LOOKUP',
      'support-desk': 'WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK',
    });
  });

  it('only endpoint-helpers matches a scoped token', () => {
    const users = sourceFiles()
      .filter((f) => /\bmatchScopedWebhookToken\b/.test(fs.readFileSync(path.join(SRC, f), 'utf8')))
      .sort();
    expect(users).toEqual(['server/utils/endpoint-helpers.ts', 'server/utils/webhook-token.ts']);
  });
});
