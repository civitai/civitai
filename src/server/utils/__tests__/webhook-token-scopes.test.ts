import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import type * as CivitaiAuth from '@civitai/auth';

// AUTH_INTERNAL_TOKEN comes from the auth package's env, which memoizes: answered from here.
const authEnv = vi.hoisted(() => ({ internalToken: undefined as string | undefined }));
vi.mock('@civitai/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof CivitaiAuth>();
  return {
    ...actual,
    loadAuthEnv: () => ({ ...actual.loadAuthEnv(), AUTH_INTERNAL_TOKEN: authEnv.internalToken }),
  };
});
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
// The helpdesk client is built when its module loads, and refuses to without these.
setEnv({ FRESHDESK_DOMAIN: 'http://localhost', FRESHDESK_TOKEN: 'test-helpdesk-token' });
const { default: helpdeskWebhook } = await import('~/pages/api/webhooks/freshdesk');
// Moderator tooling, in no scope: kept here to show neither scoped token opens them.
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
const { default: sendModNotification } = await import(
  '~/server/api-routes/mod/send-mod-notification'
);

const CURRENT = 'c'.repeat(40);
const PREVIOUS = 'p'.repeat(40);
const PROBE = 'r'.repeat(40);
const JOB = 'j'.repeat(40);
const LOOKUP = 'l'.repeat(40);
const DESK = 'd'.repeat(40);
const NOTICE = 'n'.repeat(40);
const INTERNAL = 'i'.repeat(40);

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

const MODERATOR_MODULES = [cancelSubscription, updateFreshdeskCustomer, resetSubscriptionCaches];

beforeEach(() => {
  resetEnv();
  setEnv({
    WEBHOOK_TOKEN: CURRENT,
    PROBE_TOKEN: PROBE,
    JOB_TOKEN: JOB,
    WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: LOOKUP,
    WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK: DESK,
    WEBHOOK_TOKEN_SCOPE_MOD_NOTIFICATION: NOTICE,
  });
  authEnv.internalToken = undefined;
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

  it('when ignored for equality, warns once naming the env var, never the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const shared = 'q'.repeat(40);
      setEnv({ JOB_TOKEN: shared, WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK: shared });
      expect(matchScopedWebhookToken(shared, ['support-desk'])).toBeUndefined();
      expect(matchScopedWebhookToken(shared, ['support-desk'])).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK');
      expect(line).not.toContain(shared);
      // A distinct value is accepted and warns nothing.
      setEnv({ WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK: DESK });
      expect(matchScopedWebhookToken(DESK, ['support-desk'])).toBe('scoped:support-desk');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('equal to AUTH_INTERNAL_TOKEN, is ignored: never matches as a scoped slot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      setEnv({ WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: INTERNAL });
      authEnv.internalToken = INTERNAL;
      expect(matchScopedWebhookToken(INTERNAL, ['user-lookup'])).toBeUndefined();
      expect(await call(lookupRoute, '/api/scoped/equal', { header: INTERNAL })).toEqual(
        UNAUTHORIZED
      );
      expect(ok).not.toHaveBeenCalled();
      // Positive control: the same value is the scoped token while AUTH_INTERNAL_TOKEN is unset,
      // blank, or different.
      for (const internal of [undefined, '', '   ', NOTICE]) {
        authEnv.internalToken = internal;
        expect(matchScopedWebhookToken(INTERNAL, ['user-lookup']), String(internal)).toBe(
          'scoped:user-lookup'
        );
      }
    } finally {
      warn.mockRestore();
    }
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
  // The scope is bound to the handler Next routed to, so no spelling of the URL moves it.
  const spoofs = (route: string) => [
    route,
    `${route}?x=1`,
    `${route}/`,
    route.toUpperCase(),
    `${route}%2F`,
    route.replace('/api/', '/api/%2e/'),
    route.replace(/^\/api/, ''),
  ];

  it('refuse the user-lookup token on the helpdesk webhook, whatever URL is claimed', async () => {
    for (const url of spoofs('/api/auth/user-from-token')) {
      expect(await call(helpdeskWebhook, url, { header: LOOKUP })).toEqual(UNAUTHORIZED);
      expect(await call(helpdeskWebhook, url, { bearer: LOOKUP })).toEqual(UNAUTHORIZED);
    }
  });

  it('refuse the support-desk token on user-from-token, whatever URL is claimed', async () => {
    for (const url of spoofs('/api/webhooks/freshdesk')) {
      expect(await call(userFromToken, url, { header: DESK })).toEqual(UNAUTHORIZED);
      expect(await call(userFromToken, url, { bearer: DESK })).toEqual(UNAUTHORIZED);
    }
  });

  it('refuse every scoped token on the moderator routes, whatever URL is claimed', async () => {
    for (const route of MODERATOR_MODULES) {
      for (const url of [
        ...spoofs('/api/webhooks/freshdesk'),
        ...spoofs('/api/auth/user-from-token'),
        ...spoofs('/api/mod/send-mod-notification'),
      ]) {
        expect(await call(route, url, { header: DESK })).toEqual(UNAUTHORIZED);
        expect(await call(route, url, { header: LOOKUP })).toEqual(UNAUTHORIZED);
        expect(await call(route, url, { header: NOTICE })).toEqual(UNAUTHORIZED);
        expect(await call(route, url, { bearer: NOTICE })).toEqual(UNAUTHORIZED);
      }
    }
    // Positive control: WEBHOOK_TOKEN gets past auth on the same route (its handler then rejects the
    // empty query before any cache call), so the 401s above are the scoped tokens being refused.
    await expect(
      call(resetSubscriptionCaches, '/x', { header: CURRENT }, 'GET')
    ).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('refuse the mod-notification token on the other scoped routes', async () => {
    expect(await call(userFromToken, '/api/auth/user-from-token', { header: NOTICE })).toEqual(
      UNAUTHORIZED
    );
    expect(await call(helpdeskWebhook, '/api/webhooks/freshdesk', { header: NOTICE })).toEqual(
      UNAUTHORIZED
    );
  });

  it('let the mod-notification token, and WEBHOOK_TOKEN, past auth on send-mod-notification', async () => {
    // GET: the route answers 405 to anything but POST, after auth and without the db.
    const notAllowed = { status: 405, body: 'Method Not Allowed' };
    const url = '/api/mod/send-mod-notification';
    expect(await call(sendModNotification, url, { header: NOTICE }, 'GET')).toEqual(notAllowed);
    expect(await call(sendModNotification, url, { bearer: NOTICE }, 'GET')).toEqual(notAllowed);
    expect(await call(sendModNotification, url, { header: CURRENT }, 'GET')).toEqual(notAllowed);
    expect(await call(sendModNotification, url, { query: CURRENT }, 'GET')).toEqual(notAllowed);
    // Never from ?token=, and never another scope's token.
    expect(await call(sendModNotification, url, { query: NOTICE }, 'GET')).toEqual(UNAUTHORIZED);
    expect(await call(sendModNotification, url, { header: DESK }, 'GET')).toEqual(UNAUTHORIZED);
    expect(await call(sendModNotification, url, { header: LOOKUP }, 'GET')).toEqual(UNAUTHORIZED);
  });

  it('refuse everything but WEBHOOK_TOKEN on send-mod-notification while the mod-notification token is unset or blank', async () => {
    const url = '/api/mod/send-mod-notification';
    for (const blank of ['', '   ', undefined]) {
      setEnv({ WEBHOOK_TOKEN_SCOPE_MOD_NOTIFICATION: blank });
      for (const auth of [
        { header: NOTICE },
        { bearer: NOTICE },
        { header: '' },
        { header: '   ' },
        { bearer: '' },
        { bearer: '   ' },
      ]) {
        expect(await call(sendModNotification, url, auth, 'GET'), JSON.stringify(auth)).toEqual(
          UNAUTHORIZED
        );
      }
      expect((await call(sendModNotification, url, { header: CURRENT }, 'GET')).status).toBe(405);
    }
  });

  it('refuse the support-desk token in the helpdesk webhook query string', async () => {
    expect(await call(helpdeskWebhook, '/api/webhooks/freshdesk', { query: DESK })).toEqual(
      UNAUTHORIZED
    );
  });

  it('let their own scope token past auth (positive control)', async () => {
    // GET: both routes answer 405 to anything but POST, after auth and without the db.
    expect(
      await call(userFromToken, '/api/auth/user-from-token', { header: LOOKUP }, 'GET')
    ).toEqual({ status: 405, body: 'Method Not Allowed' });
    expect((await call(userFromToken, '/whatever', { header: LOOKUP }, 'GET')).status).toBe(405);
    expect(await call(helpdeskWebhook, '/api/webhooks/freshdesk', { header: DESK }, 'GET')).toEqual(
      { status: 405, body: { error: 'Method not allowed' } }
    );
    expect((await call(helpdeskWebhook, '/x', { bearer: DESK }, 'GET')).status).toBe(405);
  });
});

describe('admin tokens', () => {
  it('a scoped token value disables an admin endpoint token equal to it, and is in the redaction set', () => {
    setEnv({ SESSION_RESET_TOKEN: DESK });
    expect(distinctAdminToken('SESSION_RESET_TOKEN')).toBeUndefined();
    setEnv({ SESSION_RESET_TOKEN: 's'.repeat(40) });
    expect(distinctAdminToken('SESSION_RESET_TOKEN')).toBe('s'.repeat(40));
    expect(configuredTokenValues()).toEqual(expect.arrayContaining([LOOKUP, DESK, NOTICE]));
  });
});

// The routes each scope may open are declared once, in WEBHOOK_TOKEN_SCOPES; the routes that accept a
// scope are the `WebhookEndpoint(handler, { scopes })` calls. This pins the two to each other, both
// ways: a route opting into a scope it is not declared for fails, and so does a declared route that
// no longer opts in. Every use of `WebhookEndpoint` in src is inspected, not only the ones that spell
// `scopes:`: its options must be absent or an inline object whose `scopes`, if present, is an inline
// array of string literals. Anything the ledger cannot read statically (a variable, a shorthand
// property, a spread, a call, an alias or a re-export) fails as unreadable.
type LedgerReading = { scopes: string[]; unreadable: string[] };

function readWebhookEndpointUses(file: string, source: string): LedgerReading {
  const reading: LedgerReading = { scopes: [], unreadable: [] };
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const unreadable = (node: ts.Node) =>
    reading.unreadable.push(`${file}: ${node.getText(sf).replace(/\s+/g, ' ').slice(0, 120)}`);

  const readOptions = (options: ts.Expression) => {
    if (!ts.isObjectLiteralExpression(options)) return unreadable(options);
    for (const property of options.properties) {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name))
        return unreadable(options);
      if (property.name.getText(sf).replace(/['"]/g, '') !== 'scopes') continue;
      const value = property.initializer;
      if (!ts.isArrayLiteralExpression(value) || !value.elements.every(ts.isStringLiteral))
        return unreadable(options);
      for (const element of value.elements) reading.scopes.push((element as ts.StringLiteral).text);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === 'WebhookEndpoint') {
      const parent = node.parent;
      const isDeclaration = ts.isFunctionDeclaration(parent) && parent.name === node;
      const isPlainImport =
        ts.isImportSpecifier(parent) && !parent.propertyName && parent.name === node;
      const call = ts.isCallExpression(parent) && parent.expression === node ? parent : undefined;
      if (call) {
        if (call.arguments.length > 2) unreadable(call);
        else if (call.arguments.length === 2) readOptions(call.arguments[1]);
      } else if (!isDeclaration && !isPlainImport) unreadable(parent);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return reading;
}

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

  it('the routes that accept each scope are exactly the routes it declares', () => {
    const accepted: Record<string, string[]> = {};
    const unreadable: string[] = [];
    let files = 0;
    for (const file of sourceFiles()) {
      const source = fs.readFileSync(path.join(SRC, file), 'utf8');
      if (!/\bWebhookEndpoint\b/.test(source)) continue;
      const reading = readWebhookEndpointUses(file, source);
      files += 1;
      unreadable.push(...reading.unreadable);
      for (const scope of reading.scopes) (accepted[scope] ??= []).push(routeOf(file));
    }
    // Positive control on the scan itself: it reaches the routes, not an empty set.
    expect(files).toBeGreaterThan(50);
    expect(unreadable, 'WebhookEndpoint options the scope ledger cannot read').toEqual([]);
    for (const routes of Object.values(accepted)) routes.sort();

    const declared = Object.fromEntries(
      Object.entries(WEBHOOK_TOKEN_SCOPES).map(([scope, { routes }]) => [scope, [...routes].sort()])
    );
    expect(accepted).toEqual(declared);
    // Literal, so a change to the registry is a visible change to this test too.
    expect(declared).toEqual({
      'user-lookup': ['/api/auth/user-from-token'],
      'support-desk': ['/api/webhooks/freshdesk'],
      'mod-notification': ['/api/mod/send-mod-notification'],
    });
    expect(
      Object.fromEntries(Object.entries(WEBHOOK_TOKEN_SCOPES).map(([s, v]) => [s, v.env]))
    ).toEqual({
      'user-lookup': 'WEBHOOK_TOKEN_SCOPE_USER_LOOKUP',
      'support-desk': 'WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK',
      'mod-notification': 'WEBHOOK_TOKEN_SCOPE_MOD_NOTIFICATION',
    });
  });

  it('reads inline options and refuses every shape it cannot read', () => {
    const read = (source: string) => readWebhookEndpointUses('x.ts', source);
    expect(read(`export default WebhookEndpoint(h);`)).toEqual({ scopes: [], unreadable: [] });
    expect(read(`export default WebhookEndpoint(h, { audit: 'a' });`).unreadable).toEqual([]);
    expect(read(`export default WebhookEndpoint(h, { scopes: ['a', "b"] });`).scopes).toEqual([
      'a',
      'b',
    ]);
    for (const bypass of [
      `const scopes = ['a'] as const; export default WebhookEndpoint(h, { scopes });`,
      `const s = ['a'] as const; export default WebhookEndpoint(h, { scopes: s });`,
      `import { OPTS } from './o'; export default WebhookEndpoint(h, OPTS);`,
      `export default WebhookEndpoint(h, { ...OPTS });`,
      `export default WebhookEndpoint(h, opts());`,
      `export default WebhookEndpoint(h, { scopes: [...S] });`,
      `export default WebhookEndpoint(h, { ['scopes']: ['a'] });`,
      `export default WebhookEndpoint(h, {}, extra);`,
      `import { WebhookEndpoint as W } from 'e'; export default W(h, { scopes: ['a'] });`,
      `const W = WebhookEndpoint; export default W(h, OPTS);`,
      `export { WebhookEndpoint } from 'e';`,
    ]) {
      expect(read(bypass).unreadable, bypass).toHaveLength(1);
    }
  });

  it('only endpoint-helpers matches a scoped token', () => {
    const users = sourceFiles()
      .filter((f) => /\bmatchScopedWebhookToken\b/.test(fs.readFileSync(path.join(SRC, f), 'utf8')))
      .sort();
    expect(users).toEqual(['server/utils/endpoint-helpers.ts', 'server/utils/webhook-token.ts']);
  });
});
