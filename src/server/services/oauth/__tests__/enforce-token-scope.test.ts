import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

/**
 * Middleware-level wiring for `enforceTokenScope` (the single OAuth
 * scope-verification choke point). These lock the properties a refactor could
 * silently break — that the audit emit is gated behind the deny throws, fires
 * exactly once AFTER next() settles, and never fires for session / API-key auth.
 *
 * We exercise the extracted `runEnforceTokenScope` directly with a synthetic
 * { ctx, meta, path, next } (mirroring middleware.trpc.test.ts), mocking the
 * audit emit so we assert the wiring, not the sink.
 */

const { mockEmit } = vi.hoisted(() => ({ mockEmit: vi.fn() }));

vi.mock('~/server/services/oauth/oauth-scope-audit', () => ({
  maybeRecordOauthScopeUsage: mockEmit,
}));

import { TokenScope } from '~/shared/constants/token-scope.constants';
import { runEnforceTokenScope } from '~/server/services/oauth/enforce-token-scope';

const OAUTH_CTX = {
  tokenScope: TokenScope.Full,
  apiKeyId: 5,
  subject: { type: 'oauth' as const, id: 'appblk-my-app' },
  user: { id: 42 },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runEnforceTokenScope — deny paths emit nothing', () => {
  it('blockApiKeys denies a token request BEFORE any emit (and never calls next)', async () => {
    const next = vi.fn(async () => ({ ok: true }));
    expect(() =>
      runEnforceTokenScope({
        ctx: OAUTH_CTX,
        meta: { blockApiKeys: true },
        path: 'buzz.tip',
        next,
      })
    ).toThrow(TRPCError);
    // If the emit were moved above the deny throw, this would fire → test fails.
    expect(mockEmit).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('a scoped OAuth token missing the required bit is denied with no emit', async () => {
    const next = vi.fn(async () => ({ ok: true }));
    expect(() =>
      runEnforceTokenScope({
        ctx: { ...OAUTH_CTX, tokenScope: TokenScope.ModelsRead },
        meta: { requiredScope: TokenScope.MediaWrite },
        path: 'image.upload',
        next,
      })
    ).toThrow(/required scope/i);
    expect(mockEmit).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});

describe('runEnforceTokenScope — authorized external OAuth emits exactly one row', () => {
  it('records once (200) AFTER next() settles, with the right subject/scope/endpoint', async () => {
    const order: string[] = [];
    const next = vi.fn(async () => {
      order.push('next');
      return { ok: true };
    });
    mockEmit.mockImplementation(() => order.push('emit'));

    await runEnforceTokenScope({
      ctx: { ...OAUTH_CTX, tokenScope: TokenScope.ModelsRead },
      meta: { requiredScope: TokenScope.ModelsRead },
      path: 'model.getById',
      next,
    });

    expect(next).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    // Emitted AFTER the resolver ran.
    expect(order).toEqual(['next', 'emit']);
    expect(mockEmit).toHaveBeenCalledWith({
      subject: { type: 'oauth', id: 'appblk-my-app' },
      userId: 42,
      scopeBit: TokenScope.ModelsRead,
      endpoint: 'model.getById',
      statusCode: 200,
    });
  });

  it('a Full-scope OAuth token on an unannotated endpoint records scope=Full', async () => {
    const next = vi.fn(async () => ({ ok: true }));
    await runEnforceTokenScope({
      ctx: OAUTH_CTX, // tokenScope Full, no requiredScope meta
      meta: undefined,
      path: 'account.getSettings',
      next,
    });
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ scopeBit: TokenScope.Full, statusCode: 200 });
  });

  it('a resolver ERROR (v11 { ok:false, error }) still emits exactly one row, mapped to the real status', async () => {
    const next = vi.fn(async () => ({ ok: false, error: new TRPCError({ code: 'NOT_FOUND' }) }));
    await runEnforceTokenScope({
      ctx: { ...OAUTH_CTX, tokenScope: TokenScope.ModelsRead },
      meta: { requiredScope: TokenScope.ModelsRead },
      path: 'model.getById',
      next,
    });
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0].statusCode).toBe(404);
  });

  it('a genuine next() REJECTION still emits one row, then re-throws', async () => {
    const boom = new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
    const next = vi.fn(async () => {
      throw boom;
    });
    await expect(
      runEnforceTokenScope({
        ctx: { ...OAUTH_CTX, tokenScope: TokenScope.ModelsRead },
        meta: { requiredScope: TokenScope.ModelsRead },
        path: 'model.getById',
        next,
      })
    ).rejects.toBe(boom);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0].statusCode).toBe(500);
  });
});

describe('runEnforceTokenScope — non-OAuth auth emits nothing and takes the bare next()', () => {
  it('a session request (no subject) records nothing and returns next() directly', async () => {
    const sentinel = { ok: true, marker: 'bare' };
    const next = vi.fn(async () => sentinel);
    const result = await runEnforceTokenScope({
      ctx: { tokenScope: TokenScope.Full, subject: undefined, user: { id: 42 } },
      meta: { requiredScope: TokenScope.ModelsRead },
      path: 'model.getById',
      next,
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(mockEmit).not.toHaveBeenCalled();
    // Bare path: the exact next() result propagates unchanged.
    expect(result).toBe(sentinel);
  });

  it('a personal API key (subject.apiKey) records nothing', async () => {
    const next = vi.fn(async () => ({ ok: true }));
    await runEnforceTokenScope({
      ctx: {
        tokenScope: TokenScope.Full,
        apiKeyId: 9,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: 9 },
        user: { id: 42 },
      },
      meta: { requiredScope: TokenScope.ModelsRead },
      path: 'model.getById',
      next,
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(mockEmit).not.toHaveBeenCalled();
  });
});

describe('runEnforceTokenScope — anyOfScopes admits a token with any one listed scope', () => {
  const ANY_OF = [TokenScope.UserRead, TokenScope.MediaWrite];
  const run = (ctx: Parameters<typeof runEnforceTokenScope>[0]['ctx'], meta: object) => {
    const next = vi.fn(async () => ({ ok: true }));
    const call = () =>
      runEnforceTokenScope({ ctx, meta: meta as never, path: 'user.getUsageLimits', next });
    return { next, call };
  };

  it.each([
    ['UserRead only', TokenScope.UserRead, TokenScope.UserRead],
    ['MediaWrite only', TokenScope.MediaWrite, TokenScope.MediaWrite],
    [
      'both (the first listed is recorded)',
      TokenScope.UserRead | TokenScope.MediaWrite,
      TokenScope.UserRead,
    ],
  ])('passes a token with %s and audits the matched bit', async (_label, tokenScope, audited) => {
    const { next, call } = run({ ...OAUTH_CTX, tokenScope }, { anyOfScopes: ANY_OF });
    await call();
    expect(next).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ scopeBit: audited, statusCode: 200 });
  });

  it('refuses a token with neither, with no emit', () => {
    const { next, call } = run(
      { ...OAUTH_CTX, tokenScope: TokenScope.ModelsRead },
      { anyOfScopes: ANY_OF }
    );
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('an empty list refuses every scoped token', () => {
    const { next, call } = run(
      { ...OAUTH_CTX, tokenScope: TokenScope.Full & ~TokenScope.ModelsRead },
      { anyOfScopes: [] }
    );
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a Full OAuth token when the list is empty, with no emit', () => {
    const { next, call } = run(OAUTH_CTX, { anyOfScopes: [] });
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('passes a Full token and a session request', async () => {
    const full = run(OAUTH_CTX, { anyOfScopes: ANY_OF });
    await full.call();
    expect(full.next).toHaveBeenCalledTimes(1);
    const session = run({ tokenScope: TokenScope.Full, user: { id: 42 } }, { anyOfScopes: ANY_OF });
    await session.call();
    expect(session.next).toHaveBeenCalledTimes(1);
  });

  it('refuses a meta that carries both requiredScope and anyOfScopes, even for a session', () => {
    const { next, call } = run(
      { tokenScope: TokenScope.Full, user: { id: 42 } },
      { requiredScope: TokenScope.UserRead, anyOfScopes: ANY_OF }
    );
    expect(call).toThrow(/both requiredScope and anyOfScopes/);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('runEnforceTokenScope — only a session or a Full personal key skips the scope check', () => {
  type Ctx = Parameters<typeof runEnforceTokenScope>[0]['ctx'];
  const CLI_OAUTH_MASK = 100777985n;
  const fullOauth: Ctx = {
    tokenScope: TokenScope.Full,
    apiKeyId: 1,
    apiKeyType: 'Access',
    subject: { type: 'oauth', id: 'third-party-app' },
    user: { id: 42 },
  };
  const session: Ctx = { tokenScope: TokenScope.Full, user: { id: 42 } };
  const personalKey: Ctx = {
    tokenScope: TokenScope.Full,
    apiKeyId: 9,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 9 },
    user: { id: 42 },
  };
  const systemKey: Ctx = {
    tokenScope: TokenScope.Full,
    apiKeyId: 7,
    apiKeyType: 'System',
    subject: { type: 'apiKey', id: 7 },
    user: { id: 42 },
  };
  const run = (ctx: Ctx, meta: Parameters<typeof runEnforceTokenScope>[0]['meta']) => {
    const next = vi.fn(async () => ({ ok: true }));
    const call = () => runEnforceTokenScope({ ctx, meta, path: 'blocks.startDevTunnel', next });
    return { next, call };
  };

  it.each([
    ['AppBlocksSubmit', TokenScope.AppBlocksSubmit],
    ['AppBlocksDevTunnel', TokenScope.AppBlocksDevTunnel],
  ])('refuses a Full OAuth token on %s, with no emit', (_label, requiredScope) => {
    const { next, call } = run(fullOauth, { requiredScope });
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it.each([
    ['the civitai-cli mask', CLI_OAUTH_MASK],
    ['Full | AppBlocksSubmit', TokenScope.Full | TokenScope.AppBlocksSubmit],
  ])('passes an OAuth token carrying %s and records one row', async (_label, tokenScope) => {
    const { next, call } = run(
      { ...fullOauth, tokenScope },
      {
        requiredScope: TokenScope.AppBlocksSubmit,
      }
    );
    await call();
    expect(next).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ scopeBit: TokenScope.AppBlocksSubmit });
  });

  it.each([
    ['a session', session],
    ['a Full personal key', personalKey],
  ])('passes %s on AppBlocksSubmit and AppBlocksDevTunnel, with no emit', async (_label, ctx) => {
    for (const requiredScope of [TokenScope.AppBlocksSubmit, TokenScope.AppBlocksDevTunnel]) {
      const { next, call } = run(ctx, { requiredScope });
      await call();
      expect(next).toHaveBeenCalledTimes(1);
    }
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('checks a scoped token whose request carries no key fields', () => {
    const { next, call } = run(
      { tokenScope: TokenScope.ModelsRead, user: { id: 42 } },
      { requiredScope: TokenScope.MediaWrite }
    );
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a Full system key on AppBlocksSubmit', () => {
    const { next, call } = run(systemKey, { requiredScope: TokenScope.AppBlocksSubmit });
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
  });

  it('passes a Full OAuth token on an unannotated procedure and on a Full-bit anyOf list', async () => {
    const unannotated = run(fullOauth, undefined);
    await unannotated.call();
    expect(unannotated.next).toHaveBeenCalledTimes(1);
    const anyOf = run(fullOauth, { anyOfScopes: [TokenScope.UserRead, TokenScope.MediaWrite] });
    await anyOf.call();
    expect(anyOf.next).toHaveBeenCalledTimes(1);
  });

  it('refuses a Full OAuth token on an anyOf list of opt-in bits only', () => {
    const { next, call } = run(fullOauth, { anyOfScopes: [TokenScope.AppBlocksSubmit] });
    expect(call).toThrow(/required scope/i);
    expect(next).not.toHaveBeenCalled();
  });
});
