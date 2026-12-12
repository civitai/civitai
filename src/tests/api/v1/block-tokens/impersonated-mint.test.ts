import { describe, it, expect, vi, beforeEach } from 'vitest';
import '~/__tests__/setup';
import type { NextApiRequest, NextApiResponse } from 'next';
import { decodeJwt } from 'jose';
import { dbMock, redisMock } from '~/__tests__/mocks';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { staffActAsGrantKey } from '~/server/services/blocks/staff-act-as.service';
const mockDbWrite = dbMock.dbWrite;

const { mockBrake, fliptOn } = vi.hoisted(() => {
  const off = new Set([
    'app-blocks-author',
    'app-blocks-dev-tunnel',
    'app-blocks-private-run-enabled',
  ]);
  return {
    mockBrake: vi.fn<(...args: any[]) => Promise<boolean | null>>(async () => true),
    fliptOn: {
      value: (flag: string) =>
        (flag.startsWith('app-blocks') || flag === 'app-listings') && !off.has(flag),
    },
  };
});
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (h: unknown) => h }));
vi.mock('~/server/flipt/client', async (orig) => ({
  ...(await orig<object>()),
  isFlipt: vi.fn(async (flag: string) => fliptOn.value(flag)),
  isFliptSync: vi.fn((flag: string) => fliptOn.value(flag)),
  readFliptBoolean: mockBrake,
}));

const MODERATOR = 5;
const USER = 4242;
const FIRST_PARTY_OWNER = 900;
const IMPERSONATED = () => ({
  user: { id: USER, isModerator: false, bannedAt: null },
  impersonatedBy: MODERATOR,
  impExp: Date.now() + 30 * 60_000,
  impId: 'imp-1',
});

const SCOPES = ['user:read:self', 'apps:storage', 'apps:storage:write', 'social:tip:self'];

let session: unknown;
let pageRow: Record<string, unknown> | null;
let appOwner: number;

const PAGE_ROW = (scopes: string[], manifestExtra: Record<string, unknown> = {}) => ({
  id: 'apb_page',
  blockId: 'hello-page',
  appId: 'appblk-hello-page',
  status: 'approved',
  currentVersionDeployedAt: new Date('2026-01-01T00:00:00Z'),
  manifest: { scopes, page: { path: '/', title: 'Hello' }, ...manifestExtra },
  approvedScopes: scopes,
  app: { allowedScopes: (1n << 40n) - 1n },
});
const pageBody = (extra: Record<string, unknown> = {}) => ({
  blockInstanceId: 'page_apb_page',
  slotContext: { entityType: 'none', slotId: 'app.page' },
  ...extra,
});

function makeReq(body: unknown): NextApiRequest {
  return {
    method: 'POST',
    url: '/api/v1/block-tokens',
    headers: { origin: 'https://civitai.com', host: 'civitai.com' },
    cookies: {},
    body,
    socket: { remoteAddress: '127.0.0.1' },
    query: {},
    // The resolved session rides on the request, as the auth layer leaves it.
    context: { session },
  } as unknown as NextApiRequest;
}

function makeRes() {
  const res = {
    _status: 0,
    _body: null as unknown,
    setHeader: vi.fn(function (this: any) {
      return this;
    }),
    getHeader: vi.fn(() => undefined),
    status: vi.fn(function (this: any, n: number) {
      this._status = n;
      return this;
    }),
    json: vi.fn(function (this: any, body: unknown) {
      this._body = body;
      return this;
    }),
    end: vi.fn(function (this: any) {
      return this;
    }),
    send: vi.fn(function (this: any) {
      return this;
    }),
  };
  return res as unknown as NextApiResponse & { _status: number; _body: any };
}

async function post(body: unknown) {
  const { default: handler } = await import('~/pages/api/v1/block-tokens/index');
  const res = makeRes();
  await handler(makeReq(body), res);
  return res;
}

const claimsOf = (res: { _body: any }) => decodeJwt(res._body.token) as Record<string, any>;

beforeEach(() => {
  session = IMPERSONATED();
  pageRow = PAGE_ROW(SCOPES);
  appOwner = FIRST_PARTY_OWNER;
  mockBrake.mockReset();
  mockBrake.mockResolvedValue(true);
  setEnv({
    NEXTAUTH_URL: 'https://civitai.com',
    STAFF_ACT_AS_ACCOUNTS: [FIRST_PARTY_OWNER],
    APP_BLOCK_OAUTH_TOKENS_ENABLED: true,
  });
  redisMock.redis.incrBy.mockResolvedValue(1);
  // One table answers both the page lookup and the first-party owner lookup.
  mockDbWrite.appBlock.findUnique.mockImplementation((async (args: any) =>
    args?.select?.app?.select?.userId ? { app: { userId: appOwner } } : pageRow) as never);
  mockDbWrite.user.findUnique.mockResolvedValue({
    deletedAt: null,
    bannedAt: null,
    muted: false,
  } as never);
  mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue(null as never);
  mockDbWrite.blockUserSubscription.findFirst.mockResolvedValue(null as never);
  mockDbWrite.$executeRaw.mockReset();
  mockDbWrite.$executeRaw.mockResolvedValue(1 as never);
});

describe('an impersonated page mint', () => {
  it('mints a read-only, marked token on a first-party app and writes one audit row', async () => {
    const res = await post(pageBody());
    expect(res._status).toBe(200);
    const claims = claimsOf(res);
    // No consent row: the consent-gated read is withheld too, never prompted for.
    expect(claims.scopes).toEqual(['apps:storage']);
    expect(claims).toMatchObject({ impersonatedBy: MODERATOR, impId: 'imp-1' });
    expect(claims.buzzBudget).toBeUndefined();
    expect(res._body.needsConsent).toBe(false);
    expect(mockDbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockBrake).toHaveBeenCalledWith('app-blocks-impersonation', String(MODERATOR), {
      userId: String(MODERATOR),
    });
  });

  it.each([
    ['during the mint', 403, () => Date.now()],
    ['before the request began', 200, () => Date.now() - 5_000],
  ])('an exit landing %s answers %i', async (_n, status, cutAt) => {
    // Only the cut marker; the session here was resolved before it, as a racing exit leaves it.
    redisMock.sysRedis.get.mockImplementation((async (k: string) =>
      k.endsWith(`:impersonator:${MODERATOR}`) ? String(cutAt()) : null) as never);
    const res = await post(pageBody());
    expect(res._status).toBe(status);
    expect(mockDbWrite.$executeRaw).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it('the same request without the impersonation keeps the write scopes and writes no audit row (control)', async () => {
    session = { user: { id: USER, isModerator: false, bannedAt: null } };
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: SCOPES,
      revokedAt: null,
    } as never);
    const res = await post(pageBody());
    expect(res._status).toBe(200);
    const claims = claimsOf(res);
    expect(claims.scopes).toContain('apps:storage:write');
    expect(claims.impersonatedBy).toBeUndefined();
    expect(mockDbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['brake off', () => mockBrake.mockResolvedValue(false)],
    ['brake unreadable', () => mockBrake.mockResolvedValue(null)],
    ['session without impId', () => (session = { ...IMPERSONATED(), impId: undefined })],
    ['impersonation already over', () => (session = { ...IMPERSONATED(), impExp: 1 })],
  ])('is refused with 403 when %s', async (_n, arrange) => {
    arrange();
    const res = await post(pageBody());
    expect(res._status).toBe(403);
    expect(res._body.error).toBe('impersonation_refused');
    expect(res._body.token).toBeUndefined();
  });

  it('a third-party app is refused unless the user holds a current grant or install', async () => {
    appOwner = 777;
    expect((await post(pageBody()))._status).toBe(403);

    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['user:read:self'],
      revokedAt: new Date(),
    } as never);
    expect((await post(pageBody()))._status).toBe(403);

    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: ['user:read:self'],
      revokedAt: null,
    } as never);
    expect((await post(pageBody()))._status).toBe(200);

    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue(null as never);
    mockDbWrite.blockUserSubscription.findFirst.mockResolvedValue({ id: 'sub_1' } as never);
    expect((await post(pageBody()))._status).toBe(200);
    expect(mockDbWrite.blockUserSubscription.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { userId: USER, appBlockId: 'apb_page', enabled: true },
      })
    );
  });

  it('an audit write that lands no row returns no token', async () => {
    mockDbWrite.$executeRaw.mockResolvedValue(0 as never);
    const res = await post(pageBody());
    expect(res._status).toBe(503);
    expect(res._body.token).toBeUndefined();
  });

  it('an audit write that throws returns no token', async () => {
    mockDbWrite.$executeRaw.mockRejectedValue(new Error('db down'));
    const res = await post(pageBody());
    expect(res._status).toBe(503);
    expect(res._body.token).toBeUndefined();
  });

  it('an app that would mint a hub OAuth token is refused before any consent write', async () => {
    pageRow = PAGE_ROW(['user:read:self'], { auth: 'oauth' });
    const res = await post(pageBody());
    expect(res._status).toBe(403);
    expect(res._body.error).toBe('impersonation_refused');
    expect(mockDbWrite.oauthConsent.upsert).not.toHaveBeenCalled();
    expect(res._body.token).toBeUndefined();
  });

  it('a dev-tunnel request and a model-page install are refused', async () => {
    expect((await post(pageBody({ devTunnel: true })))._status).toBe(403);
    const res = await post({
      blockInstanceId: 'bki_x',
      slotContext: { modelId: 12345, slotId: 'model.sidebar_top' },
    });
    expect(res._status).toBe(403);
    expect(res._body.token).toBeUndefined();
    expect(mockDbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('a staff act-as page mint', () => {
  const STAFF = FIRST_PARTY_OWNER;
  const S_SCOPES = [...SCOPES, 'ai:write:budgeted'];
  let sess: ReturnType<typeof IMPERSONATED> & { user: { id: number } };
  const grants = new Map<string, string>();
  function grant(scopes: string[], budget = 1200) {
    grants.set(
      staffActAsGrantKey(
        { impersonatedBy: MODERATOR, userId: STAFF, impExp: sess.impExp, impId: sess.impId },
        'apb_page'
      ),
      JSON.stringify({ scopes, budget })
    );
  }

  beforeEach(() => {
    sess = { ...IMPERSONATED(), user: { id: STAFF, isModerator: false, bannedAt: null } };
    session = sess;
    pageRow = PAGE_ROW(S_SCOPES);
    grants.clear();
    setEnv({ STAFF_ACT_AS_MODERATORS: [MODERATOR], STAFF_ACT_AS_ACCOUNTS: [STAFF] });
    redisMock.redis.get.mockImplementation((async (k: string) => grants.get(k) ?? null) as never);
    // The account's own consent row, tip scope included: none of it carries into the token.
    mockDbWrite.appUserScopeGrant.findUnique.mockResolvedValue({
      grantedScopes: S_SCOPES,
      revokedAt: null,
    } as never);
  });

  it('an allowlisted pair on a staff-owned app with this session’s grant mints the granted writes', async () => {
    grant(['ai:write:budgeted', 'apps:storage:write']);
    const res = await post(pageBody());
    expect(res._status).toBe(200);
    const claims = claimsOf(res);
    expect(claims).toMatchObject({ impersonatedBy: MODERATOR, staffActAs: true, buzzBudget: 1200 });
    expect([...claims.scopes].sort()).toEqual(
      ['ai:write:budgeted', 'apps:storage', 'apps:storage:write', 'user:read:self'].sort()
    );
    expect(claims.scopes).not.toContain('social:tip:self');
  });

  it('a scope off the staff list in the grant is still stripped', async () => {
    grant(['ai:write:budgeted', 'social:tip:self']);
    const claims = claimsOf(await post(pageBody()));
    expect(claims.staffActAs).toBe(true);
    expect(claims.scopes).not.toContain('social:tip:self');
  });

  it.each([
    ['no grant in this session', () => grants.clear()],
    ['the moderator is not on the list', () => setEnv({ STAFF_ACT_AS_MODERATORS: [] })],
    [
      'the account is not a staff account',
      () => {
        sess.user.id = USER;
        setEnv({ STAFF_ACT_AS_ACCOUNTS: [FIRST_PARTY_OWNER] });
      },
    ],
    ['a third-party owner', () => (appOwner = 777)],
    ['a grant from another session', () => (sess.impId = 'imp-2')],
  ])('%s: read-only, no staff marker, no budget', async (_n, arrange) => {
    grant(['ai:write:budgeted', 'apps:storage:write']);
    arrange();
    const res = await post(pageBody());
    expect(res._status).toBe(200);
    const claims = claimsOf(res);
    expect(claims.staffActAs).toBeUndefined();
    expect(claims.buzzBudget).toBeUndefined();
    expect(claims.scopes).not.toContain('ai:write:budgeted');
    expect(claims.scopes).not.toContain('apps:storage:write');
  });
});
