import { describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { constants } from '~/server/common/constants';
import { readApiKeyScope, TokenScope } from '~/shared/constants/token-scope.constants';

const session = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  impersonatedBy: undefined as number | undefined,
}));

// Module-scope allowlists and the router tree; none of them derive the credential fields.
vi.mock('~/server/utils/origin-helpers', () => ({
  isAllowedOriginRequest: () => true,
  hostFromUrl: (v: string) => v,
  allowedOriginHosts: new Set<string>(),
}));
vi.mock('~/server/utils/server-domain', () => ({
  getRequestDomainColor: () => 'blue',
  getAllServerHosts: () => ['civitai.com'],
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () =>
    session.user ? { user: session.user, impersonatedBy: session.impersonatedBy } : null
  ),
}));
vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlagsLazy: vi.fn(() => ({})),
}));
vi.mock('~/server/routers', () => ({ appRouter: {} }));
vi.mock('~/server/trpc', () => ({
  createCallerFactory: () => (ctx: unknown) => ctx,
}));

const { createContext } = await import('~/server/createContext');

function req(context?: Record<string, unknown>) {
  return {
    headers: {},
    socket: {},
    cookies: {},
    query: {},
    ...(context ? { context } : {}),
  } as unknown as NextApiRequest;
}
const res = () => ({ once: vi.fn(), writableEnded: false } as unknown as NextApiResponse);

describe('createContext credential fields', () => {
  it.each(['User', 'System'])('carries the recorded %s key type', async (apiKeyType) => {
    const ctx = await createContext({
      req: req({ apiKeyId: 5, apiKeyType, subject: { type: 'apiKey', id: 5 } }),
      res: res(),
    });
    expect(ctx.apiKeyType).toBe(apiKeyType);
  });

  it('carries the recorded scope, key id and subject', async () => {
    const credential = {
      tokenScope: TokenScope.UserRead,
      apiKeyId: 5,
      apiKeyType: 'User',
      subject: { type: 'oauth', id: 'client-abc' },
    };
    const ctx = await createContext({ req: req(credential), res: res() });
    expect(ctx).toMatchObject(credential);
  });

  it("carries the session's impersonation", async () => {
    session.user = { id: 42 };
    session.impersonatedBy = 7;
    try {
      expect((await createContext({ req: req(), res: res() })).impersonatedBy).toBe(7);
    } finally {
      session.user = null;
      session.impersonatedBy = undefined;
    }
  });

  it('gives a session the full scope and no key fields', async () => {
    const ctx = await createContext({ req: req(), res: res() });
    expect(ctx.tokenScope).toBe(TokenScope.Full);
    expect(ctx.apiKeyId).toBeUndefined();
    expect(ctx.apiKeyType).toBeUndefined();
    expect(ctx.subject).toBeUndefined();
  });
});

const userKey = (tokenScope: bigint, id = 5) => ({
  tokenScope,
  apiKeyId: id,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id },
});

async function moderatorFlag(user: Record<string, unknown>, credential?: Record<string, unknown>) {
  session.user = user;
  try {
    return (await createContext({ req: req(credential), res: res() })).user?.isModerator;
  } finally {
    session.user = null;
  }
}

const moderator = { id: 42, isModerator: true };

describe('createContext moderator rights by credential', () => {
  it('keeps them on a browser session', async () => {
    expect(await moderatorFlag(moderator)).toBe(true);
  });

  it('keeps them on a full-scope personal key', async () => {
    expect(await moderatorFlag(moderator, userKey(TokenScope.Full))).toBe(true);
  });

  it('withholds them on a scoped personal key', async () => {
    expect(await moderatorFlag(moderator, userKey(TokenScope.MediaRead))).toBe(false);
  });

  it('withholds them on an app token, even a full-scope one', async () => {
    const oauth = { ...userKey(TokenScope.Full), subject: { type: 'oauth', id: 'client-abc' } };
    expect(await moderatorFlag(moderator, oauth)).toBe(false);
  });

  it("keeps the system account's on its read-scoped keys", async () => {
    const system = { id: constants.system.user.id, isModerator: true };
    expect(await moderatorFlag(system, userKey(TokenScope.UserRead, 9))).toBe(true);
  });

  it("keeps the system account's on a read-only key row whose legacy scope column says Write", async () => {
    const system = { id: constants.system.user.id, isModerator: true };
    const row = { tokenScope: 4, tokenScopeWide: null, scope: ['Read', 'Write'] };
    const tokenScope = readApiKeyScope(row);
    expect(tokenScope).toBe(TokenScope.ModelsRead);
    expect(await moderatorFlag(system, userKey(tokenScope, 9))).toBe(true);
  });

  it("withholds the system account's on its key that holds a write scope", async () => {
    const system = { id: constants.system.user.id, isModerator: true };
    const readWrite = TokenScope.ModelsRead | TokenScope.ModelsWrite;
    expect(await moderatorFlag(system, userKey(readWrite, 9))).toBe(false);
  });

  it.each([
    ['no scope bit', TokenScope.None],
    ['a scope outside every known bit', 1n << 62n],
  ])("withholds the system account's on its key with %s", async (_, tokenScope) => {
    const system = { id: constants.system.user.id, isModerator: true };
    const key = { ...userKey(TokenScope.ModelsRead, 9), tokenScope };
    expect(await moderatorFlag(system, key)).toBe(false);
  });

  it("withholds the system account's on an app token", async () => {
    const system = { id: constants.system.user.id, isModerator: true };
    const oauth = {
      ...userKey(TokenScope.UserRead, 9),
      subject: { type: 'oauth', id: 'client-abc' },
    };
    expect(await moderatorFlag(system, oauth)).toBe(false);
  });

  it('leaves the rest of the viewer as the session has it', async () => {
    session.user = { ...moderator, username: 'mod' };
    const ctx = await createContext({
      req: req(userKey(TokenScope.MediaRead)),
      res: res(),
    }).finally(() => (session.user = null));
    expect(ctx.user).toMatchObject({ id: 42, username: 'mod', isModerator: false });
  });
});
