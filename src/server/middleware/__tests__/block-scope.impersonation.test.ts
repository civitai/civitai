import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/setup';
import type { NextApiRequest, NextApiResponse } from 'next';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as FliptClient from '~/server/flipt/client';

const { isFliptMock, brakeMock } = vi.hoisted(() => ({
  isFliptMock: vi.fn(async (flag: string) => flag === 'app-blocks-runtime-enabled'),
  brakeMock: vi.fn(async (): Promise<boolean | null> => true),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  FLIPT_FEATURE_FLAGS: (await importOriginal<typeof FliptClient>()).FLIPT_FEATURE_FLAGS,
  isFlipt: isFliptMock,
  readFliptBoolean: brakeMock,
}));

import { blockPerCallBudget, verifyBlockToken, withBlockScope } from '../block-scope.middleware';
import { BlockTokenService } from '~/server/services/block-token.service';
import { storageDocOp } from '~/server/services/apps/doc-store-api';

const MOD = 5;
const USER = 4242;
const SESSION_CUT = 'session:user-cut';

let markers: Record<string, string> = {};

async function mint(opts: {
  scopes: string[];
  impersonation?: { impersonatedBy: number; impExp: number; impId: string } | null;
  buzzBudget?: number;
}) {
  return BlockTokenService.sign({
    userId: USER,
    blockId: 'blk_imp',
    appId: 'app_imp',
    appBlockId: 'apb_imp',
    blockInstanceId: 'page_apb_imp',
    scopes: opts.scopes,
    ctx: {},
    maxBrowsingLevel: 1,
    domain: 'green',
    buzzBudget: opts.buzzBudget,
    impersonation:
      opts.impersonation === null
        ? undefined
        : opts.impersonation ?? {
            impersonatedBy: MOD,
            impExp: Date.now() + 60 * 60_000,
            impId: 'imp-1',
          },
  });
}

async function handSign(extra: Record<string, unknown>, ttl = 120): Promise<string> {
  const { decodeProtectedHeader, importPKCS8, SignJWT } = await import('jose');
  const { env } = await import('~/env/server');
  const kid = decodeProtectedHeader((await mint({ scopes: [], impersonation: null })).token).kid;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    blockId: 'blk_imp',
    appId: 'app_imp',
    appBlockId: 'apb_imp',
    blockInstanceId: 'page_apb_imp',
    scopes: ['user:read:self'],
    ctx: {},
    maxBrowsingLevel: 1,
    ...extra,
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: kid as string })
    .setIssuer('civitai')
    .setAudience('civitai-app-block')
    .setSubject(`user:${USER}`)
    .setJti('jti-imp')
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(await importPKCS8(env.BLOCK_TOKEN_PRIVATE_KEY as string, 'RS256'));
}

const imp = (over: Record<string, unknown> = {}) => ({
  impersonatedBy: MOD,
  impExp: Date.now() + 60 * 60_000,
  impId: 'imp-1',
  ...over,
});

function makeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, unknown>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    send() {
      return this;
    },
    end() {
      return this;
    },
    setHeader(k: string, v: unknown) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    removeHeader() {
      return this;
    },
    writeHead() {
      return this;
    },
    getHeader(k: string) {
      return this.headers[k.toLowerCase()];
    },
    on() {
      return this;
    },
  };
  return res as unknown as NextApiResponse & { statusCode: number; body: unknown };
}

function makeReq(
  token: string,
  method: string,
  path: string[],
  query: Record<string, string> = {}
) {
  return {
    method,
    headers: { authorization: `Bearer ${token}` },
    query: { path, ...query },
    body: {},
    url: `/api/v1/blocks/storage/${path.join('/')}`,
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as NextApiRequest;
}

function route(
  requiredScope: string,
  docOp?: (req: NextApiRequest, claims: { blockId: string }) => string | undefined
) {
  const handler = vi.fn(async (_req: NextApiRequest, res: NextApiResponse) => {
    res.status(200).json({ reached: true });
  });
  return {
    handler,
    wrapped: withBlockScope(handler as never, {
      endpoint: 'storage_read' as never,
      requiredScope,
      allowOpaqueOrigin: true,
      extraCorsMethods: ['PUT', 'DELETE'],
      docOp,
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  markers = {};
  isFliptMock.mockImplementation(async (flag: string) => flag === 'app-blocks-runtime-enabled');
  redisMock.sysRedis.get.mockImplementation(async (k: string) => markers[k] ?? null);
});

describe('an impersonated block token', () => {
  it('verifies with its marker, read scopes only, and ends no later than the impersonation', async () => {
    const impExp = Date.now() + 5 * 60_000;
    const { token } = await mint({ scopes: ['user:read:self'], impersonation: imp({ impExp }) });
    const claims = await verifyBlockToken(token);
    expect(claims).toMatchObject({ impersonatedBy: MOD, impExp, impId: 'imp-1' });
    expect(claims!.exp * 1000).toBeLessThanOrEqual(impExp);
  });

  it('the same token without the marker verifies too (control)', async () => {
    const { token } = await mint({ scopes: ['user:read:self'], impersonation: null });
    expect(await verifyBlockToken(token)).not.toBeNull();
  });

  it.each([
    ['impId missing', { impersonatedBy: MOD, impExp: Date.now() + 3_600_000 }],
    ['impExp missing', { impersonatedBy: MOD, impId: 'x' }],
    ['impersonatedBy missing', { impExp: Date.now() + 3_600_000, impId: 'x' }],
    ['impersonatedBy not a positive integer', imp({ impersonatedBy: 0 })],
    ['impersonatedBy a string', imp({ impersonatedBy: '5' })],
    ['impId empty', imp({ impId: '' })],
    ['staffActAs not true', imp({ staffActAs: 'yes' })],
    ['staffActAs alone', { staffActAs: true }],
    ['outlives the impersonation', imp({ impExp: Date.now() + 30_000 })],
    ['with dev', imp({ dev: true })],
    ['on an editor private run', imp({ privateRun: true, privateRunAudience: 'editor' })],
    ['carrying a write scope', imp({ scopes: ['user:read:self', 'apps:storage:write'] })],
    ['carrying spend', imp({ scopes: ['ai:write:budgeted'], buzzBudget: 50 })],
  ])('is refused when %s', async (_name, extra) => {
    expect(await verifyBlockToken(await handSign(extra))).toBeNull();
  });

  it('an owner private run under impersonation verifies (control for the editor case)', async () => {
    const t = await handSign(imp({ privateRun: true, privateRunAudience: 'owner' }));
    expect(await verifyBlockToken(t)).not.toBeNull();
  });

  it('a hand-signed write scope verifies without the marker (control)', async () => {
    const t = await handSign({ scopes: ['user:read:self', 'apps:storage:write'] });
    expect(await verifyBlockToken(t)).not.toBeNull();
  });
});

describe('the cut check', () => {
  it('a cut by the moderator at or after the mint refuses the token', async () => {
    const { token } = await mint({ scopes: ['user:read:self'] });
    markers[`${SESSION_CUT}:impersonator:${MOD}`] = String(Date.now());
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('a cut of the user refuses it, as does the global cutoff', async () => {
    const { token } = await mint({ scopes: ['user:read:self'] });
    markers[`${SESSION_CUT}:${USER}`] = String(Date.now());
    expect(await verifyBlockToken(token)).toBeNull();
    markers = { 'session:all': new Date(Date.now() + 1000).toISOString() };
    expect(await verifyBlockToken(token)).toBeNull();
  });

  it('a token minted a second after a cut is accepted (iat in s, marker in ms)', async () => {
    markers[`${SESSION_CUT}:impersonator:${MOD}`] = String(Date.now() - 1500);
    const { token } = await mint({ scopes: ['user:read:self'] });
    expect(await verifyBlockToken(token)).not.toBeNull();
  });

  it('an unreadable cut store refuses an impersonated token and only that', async () => {
    redisMock.sysRedis.get.mockRejectedValue(new Error('down'));
    const imp1 = await mint({ scopes: ['user:read:self'] });
    const own = await mint({ scopes: ['user:read:self'], impersonation: null });
    expect(await verifyBlockToken(imp1.token)).toBeNull();
    expect(await verifyBlockToken(own.token)).not.toBeNull();
  });
});

describe('the runtime belts', () => {
  it('the per-call Buzz ceiling is 0 for an impersonated token', () => {
    expect(
      blockPerCallBudget({ buzzBudget: 5000, impersonatedBy: MOD }, { pricesAuthorFee: false })
    ).toBe(0);
    expect(blockPerCallBudget({ buzzBudget: 5000 }, { pricesAuthorFee: false })).toBe(5000);
  });

  it('a route requiring a write scope refuses an impersonated token at the binding', async () => {
    const { token } = await mint({ scopes: ['user:read:self'] });
    const claims = (await verifyBlockToken(token))!;
    const { enforceContextBinding } = await import('../block-scope.middleware');
    expect(() =>
      enforceContextBinding(
        { ...claims, scopes: ['apps:storage:write'] },
        makeReq(token, 'POST', []),
        'apps:storage:write'
      )
    ).toThrow('impersonation_refused');
    const { impersonatedBy: _drop, ...own } = claims;
    expect(() =>
      enforceContextBinding(
        { ...own, scopes: ['apps:storage:write'] },
        makeReq(token, 'POST', []),
        'apps:storage:write'
      )
    ).not.toThrow();
  });
});

describe('the document store under impersonation', () => {
  const storage = () => route('apps:storage', storageDocOp);

  it.each([
    ['info', 'GET', []],
    ['list', 'GET', ['notes']],
    ['get', 'GET', ['notes', 'k1']],
    ['getMine', 'GET', ['notes', '@me']],
  ] as const)('a %s read is served', async (_op, method, path) => {
    const { token } = await mint({ scopes: ['apps:storage'] });
    const { handler, wrapped } = storage();
    const res = makeRes();
    await wrapped(makeReq(token, method, [...path]), res);
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalled();
  });

  it.each([
    ['create', 'POST', ['notes']],
    ['put', 'PUT', ['notes', 'k1']],
    ['delete', 'DELETE', ['notes', 'k1']],
    ['putMine', 'PUT', ['notes', '@me']],
    ['report mark', 'PUT', ['notes', 'k1', 'marks', 'report']],
  ] as const)('a %s is refused with 403', async (_op, method, path) => {
    const { token } = await mint({ scopes: ['apps:storage'] });
    const { handler, wrapped } = storage();
    const res = makeRes();
    await wrapped(makeReq(token, method, [...path]), res);
    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('the same write without the marker reaches the handler (control)', async () => {
    const { token } = await mint({ scopes: ['apps:storage'], impersonation: null });
    const { handler, wrapped } = storage();
    const res = makeRes();
    await wrapped(makeReq(token, 'PUT', ['notes', 'k1']), res);
    expect(handler).toHaveBeenCalled();
  });

  it('a read naming another app (`from`) is refused', async () => {
    const { token } = await mint({ scopes: ['apps:storage'] });
    const { handler, wrapped } = storage();
    const res = makeRes();
    await wrapped(makeReq(token, 'GET', ['notes'], { from: 'other-app' }), res);
    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a doc-store route that names no operation refuses every request (the report route)', async () => {
    const { token } = await mint({ scopes: ['apps:storage'] });
    const { handler, wrapped } = route('apps:storage');
    const res = makeRes();
    await wrapped(makeReq(token, 'GET', []), res);
    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('a staff act-as token', () => {
  const staff = (over: Record<string, unknown> = {}) => imp({ staffActAs: true, ...over });

  it('verifies with the staff scopes and a spend budget', async () => {
    const t = await handSign(
      staff({
        scopes: ['user:read:self', 'apps:storage:write', 'ai:write:budgeted'],
        buzzBudget: 50,
      })
    );
    expect(await verifyBlockToken(t)).not.toBeNull();
  });

  it.each(['social:tip:self', 'apps:storage:shared:write', 'goods:purchase:self'])(
    'is refused carrying %s',
    async (scope) => {
      expect(await verifyBlockToken(await handSign(staff({ scopes: [scope] })))).toBeNull();
    }
  );

  it('keeps its per-call Buzz ceiling', () => {
    expect(
      blockPerCallBudget(
        { buzzBudget: 500, impersonatedBy: MOD, staffActAs: true },
        { pricesAuthorFee: false }
      )
    ).toBe(500);
  });

  it('passes the binding for a staff scope and not for another write scope', async () => {
    const { token } = await mint({ scopes: ['user:read:self'] });
    const claims = { ...(await verifyBlockToken(token))!, staffActAs: true as const };
    const { enforceContextBinding } = await import('../block-scope.middleware');
    expect(() =>
      enforceContextBinding(
        { ...claims, scopes: ['apps:storage:write'] },
        makeReq(token, 'POST', []),
        'apps:storage:write'
      )
    ).not.toThrow();
    expect(() =>
      enforceContextBinding(
        { ...claims, scopes: ['apps:storage:shared:write'] },
        makeReq(token, 'POST', []),
        'apps:storage:shared:write'
      )
    ).toThrow('impersonation_refused');
  });

  const staffWrite = async () => {
    const { token } = await mint({
      scopes: ['apps:storage'],
      impersonation: { ...imp(), staffActAs: true } as never,
    });
    const { handler, wrapped } = route('apps:storage', storageDocOp);
    const res = makeRes();
    await wrapped(makeReq(token, 'PUT', ['notes', 'k1']), res);
    return { status: res.statusCode, ran: handler.mock.calls.length > 0 };
  };

  it.each([
    ['the brake is off', () => brakeMock.mockResolvedValueOnce(false)],
    ['the brake is unreadable', () => brakeMock.mockResolvedValueOnce(null)],
    ['the moderator is off the list', () => setEnv({ STAFF_ACT_AS_MODERATORS: [] })],
    ['the account is off the list', () => setEnv({ STAFF_ACT_AS_ACCOUNTS: [] })],
  ])('a document write is refused at use when %s', async (_n, arrange) => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    arrange();
    expect(await staffWrite()).toEqual({ status: 403, ran: false });
  });

  it.each([
    ['create', 'POST', ['notes']],
    ['put', 'PUT', ['notes', 'k1']],
    ['delete', 'DELETE', ['notes', 'k1']],
    ['putMine', 'PUT', ['notes', '@me']],
  ] as const)('runs a %s on the document store', async (_op, method, path) => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    const { token } = await mint({
      scopes: ['apps:storage'],
      impersonation: { ...imp(), staffActAs: true } as never,
    });
    const { handler, wrapped } = route('apps:storage', storageDocOp);
    const res = makeRes();
    await wrapped(makeReq(token, method, [...path]), res);
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalled();
  });

  // app-data-go forwards every call with `from=<the app's blockId>`.
  it.each([
    ['its own app', { from: 'blk_imp' }, 200],
    ['no app', {}, 200],
    ['another app', { from: 'blk_other' }, 403],
  ] as const)('a document write that names %s as `from`: %s', async (_n, query, status) => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    const { token } = await mint({
      scopes: ['apps:storage'],
      impersonation: { ...imp(), staffActAs: true } as never,
    });
    const { handler, wrapped } = route('apps:storage', storageDocOp);
    const res = makeRes();
    await wrapped(makeReq(token, 'PUT', ['notes', 'k1'], { ...query }), res);
    expect(res.statusCode).toBe(status);
    expect(handler.mock.calls.length > 0).toBe(status === 200);
  });

  it('a `from` given twice is an import, even when it names its own app', async () => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    const { token } = await mint({
      scopes: ['apps:storage'],
      impersonation: { ...imp(), staffActAs: true } as never,
    });
    const { handler, wrapped } = route('apps:storage', storageDocOp);
    const res = makeRes();
    const req = makeReq(token, 'PUT', ['notes', 'k1']);
    (req.query as Record<string, unknown>).from = ['blk_imp', 'blk_imp'];
    await wrapped(req, res);
    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('is refused a report mark on the document store', async () => {
    const { token } = await mint({
      scopes: ['apps:storage'],
      impersonation: { ...imp(), staffActAs: true } as never,
    });
    const { handler, wrapped } = route('apps:storage', storageDocOp);
    const res = makeRes();
    await wrapped(makeReq(token, 'PUT', ['notes', 'k1', 'marks', 'report']), res);
    expect(res.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  // The legacy app-storage routes (REST app-storage/set and delete) declare apps:storage:write.
  const legacyWrite = async (impersonation: unknown, method: 'POST' | 'DELETE' = 'POST') => {
    const { token } = await mint({
      scopes: ['apps:storage:write'],
      impersonation: impersonation as never,
    });
    const { handler, wrapped } = route('apps:storage:write');
    const res = makeRes();
    await wrapped(makeReq(token, method, []), res);
    return { status: res.statusCode, ran: handler.mock.calls.length > 0 };
  };

  it.each([
    ['the brake is off', () => brakeMock.mockResolvedValue(false)],
    ['the brake is unreadable', () => brakeMock.mockResolvedValue(null)],
    ['the brake read throws', () => brakeMock.mockRejectedValue(new Error('flipt down'))],
    ['the moderator is off the list', () => setEnv({ STAFF_ACT_AS_MODERATORS: [] })],
    ['the account is off the list', () => setEnv({ STAFF_ACT_AS_ACCOUNTS: [] })],
  ])('a legacy storage set and delete are refused at use when %s', async (_n, arrange) => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    arrange();
    const staffImp = { ...imp(), staffActAs: true };
    expect(await legacyWrite(staffImp, 'POST')).toEqual({ status: 403, ran: false });
    expect(await legacyWrite(staffImp, 'DELETE')).toEqual({ status: 403, ran: false });
    brakeMock.mockReset();
    brakeMock.mockResolvedValue(true);
  });

  it('a legacy storage write runs while the pair holds and the brake is on', async () => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [MOD], STAFF_ACT_AS_ACCOUNTS: [USER] });
    expect(await legacyWrite({ ...imp(), staffActAs: true })).toEqual({ status: 200, ran: true });
  });

  it('a legacy storage write without impersonation never reads the brake', async () => {
    setEnv({ STAFF_ACT_AS_MODERATORS: [], STAFF_ACT_AS_ACCOUNTS: [] });
    brakeMock.mockResolvedValue(false);
    expect(await legacyWrite(null)).toEqual({ status: 200, ran: true });
    brakeMock.mockResolvedValue(true);
  });
});
