import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CivitaiAuth from '@civitai/auth';
import { dbMock } from '~/__tests__/mocks/db.mock';

const h = vi.hoisted(() => ({ resolveSessionUser: vi.fn() }));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  createSessionClient: () => ({ resolveSessionUser: h.resolveSessionUser }),
  readSessionToken: (cookies: Record<string, string>) =>
    cookies.t ? { value: cookies.t, slot: 'shared' } : null,
}));

import { getHubSession } from '~/server/auth/session-client';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (claims: object) => `${b64({ alg: 'EdDSA' })}.${b64({ sub: '42', ...claims })}.sig`;
const read = (claims: object) =>
  getHubSession({ cookies: { t: token(claims) }, headers: { host: 'civitai.com' } });

// A moderator who also holds staff grants and two ordinary feature grants.
const MOD = {
  id: 42,
  username: 'mod-b',
  isModerator: true,
  permissions: ['csamReports', 'retoolToggleModerator', 'impersonation', 'crucible', 'storylines'],
};
const MEMBER = { ...MOD, isModerator: false, permissions: ['crucible', 'creatorsProgram'] };

beforeEach(() => h.resolveSessionUser.mockReset());

describe('getHubSession: an impersonation never carries moderator powers', () => {
  it('reads a moderator target as a non-moderator with only its ordinary feature grants', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const session = await read({ impersonatedBy: 5 });
    expect(session?.impersonatedBy).toBe(5);
    expect(session?.user?.isModerator).toBe(false);
    expect(session?.user?.permissions).toEqual(['crucible', 'storylines']);
  });

  it('keeps an ordinary target’s feature grants', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MEMBER });
    const session = await read({ impersonatedBy: 5 });
    expect(session?.user?.permissions).toEqual(['crucible', 'creatorsProgram']);
    expect(session?.user?.isModerator).toBe(false);
  });

  // A route that reads the session's moderator flag itself (pages/api/v1/model-versions/bust-cache.ts):
  // impersonating a moderator, it is scoped to the user's own versions, as the user would be.
  it('a route reading the moderator flag itself behaves as the user', async () => {
    const { default: bustCache } = await import('~/pages/api/v1/model-versions/bust-cache');
    const findMany = dbMock.dbRead.modelVersion.findMany as unknown as ReturnType<typeof vi.fn>;
    const call = async (claims: object) => {
      findMany.mockClear();
      findMany.mockResolvedValue([]);
      const req = {
        method: 'POST',
        url: '/api/v1/model-versions/bust-cache',
        body: { versionIds: [1] },
        query: {},
        cookies: { t: token(claims) },
        headers: { host: 'civitai.com' },
      };
      let status = 200;
      const res = {
        status: (code: number) => ((status = code), res),
        json: () => res,
        send: () => res,
        setHeader: () => res,
        getHeader: () => undefined,
        end: () => res,
        on: () => res,
        once: () => res,
      };
      await bustCache(req as never, res as never);
      return { status, where: findMany.mock.calls[0]?.[0]?.where };
    };
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const impersonated = await call({ impersonatedBy: 5 });
    expect(impersonated.status).toBe(200);
    expect(impersonated.where).toEqual({ id: { in: [1] }, model: { userId: 42 } });
    const direct = await call({});
    expect(direct.where).toEqual({ id: { in: [1] } });
  });

  // An owner-or-moderator middleware (model.router isOwnerOrModerator): impersonating a moderator, the
  // owner check runs and refuses another user's model, as it would for the user.
  it('an owner-or-moderator write is refused on a model the user does not own', async () => {
    const { modelRouter } = await import('~/server/routers/model.router');
    const { TokenScope } = await import('~/shared/constants/token-scope.constants');
    const findUnique = dbMock.dbRead.model.findUnique as unknown as ReturnType<typeof vi.fn>;
    findUnique.mockResolvedValue({ userId: 999 });
    const callAs = async (claims: object) => {
      findUnique.mockClear();
      const session = await read(claims);
      const ctx = {
        acceptableOrigin: true,
        user: session?.user,
        impersonatedBy: session?.impersonatedBy,
        apiKeyId: null,
        tokenScope: TokenScope.Full,
        req: { headers: {} },
        res: { setHeader: () => undefined },
        cache: { edgeTTL: 0 },
        features: {},
        track: undefined,
      };
      const error = await modelRouter
        .createCaller(ctx as never)
        .toggleLock({ id: 7, locked: true })
        .catch((e: unknown) => e);
      return {
        error: error as { code?: string } | undefined,
        ownerRead: findUnique.mock.calls.length,
      };
    };
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const impersonated = await callAs({ impersonatedBy: 5 });
    expect(impersonated.ownerRead).toBe(1);
    expect(impersonated.error?.code).toBe('UNAUTHORIZED');
    // Control: the moderator signed in directly skips the owner check.
    const direct = await callAs({});
    expect(direct.ownerRead).toBe(0);
  });

  // A controller's own moderator branch (model.controller changeModelModifierHandler): impersonating a
  // moderator, a takedown is refused before the model is read, as it would be for the user.
  it('a controller moderator branch behaves as the user', async () => {
    const { changeModelModifierHandler } = await import('~/server/controllers/model.controller');
    const { ModelModifier } = await import('~/shared/utils/prisma/enums');
    const findFirst = dbMock.dbWrite.model.findFirst as unknown as ReturnType<typeof vi.fn>;
    const findFirstRead = dbMock.dbRead.model.findFirst as unknown as ReturnType<typeof vi.fn>;
    findFirst.mockResolvedValue(null);
    findFirstRead.mockResolvedValue(null);
    const takeDownAs = async (claims: object) => {
      findFirst.mockClear();
      findFirstRead.mockClear();
      const session = await read(claims);
      const error = await changeModelModifierHandler({
        input: { id: 7, mode: ModelModifier.TakenDown },
        ctx: { user: session?.user } as never,
      }).then(
        () => undefined,
        (e: unknown) => e as { code?: string }
      );
      return {
        code: error?.code,
        modelReads: findFirst.mock.calls.length + findFirstRead.mock.calls.length,
      };
    };
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const impersonated = await takeDownAs({ impersonatedBy: 5 });
    expect(impersonated).toEqual({ code: 'UNAUTHORIZED', modelReads: 0 });
    // Control: the moderator signed in directly passes the branch and reads the (absent) model.
    const direct = await takeDownAs({});
    expect(direct).toEqual({ code: 'NOT_FOUND', modelReads: 1 });
  });

  it('control: the same moderator signed in directly is unchanged', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const session = await read({});
    expect(session?.impersonatedBy).toBeUndefined();
    expect(session?.user).toEqual(MOD);
  });
});
