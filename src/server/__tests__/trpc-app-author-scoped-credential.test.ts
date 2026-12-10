import { EventEmitter } from 'events';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A moderator on a scoped API key or an app token has no moderator rights on tRPC (#9627), and
 * keeps the App Blocks AUTHOR capability, as on the REST author routes: a moderator is always an
 * author. Driven through the real `createContext`, the real flag evaluation, the real
 * `appDeveloperProcedure` and the real `enforceAppBlocksAuthorFlag`. Only Flipt is stubbed; the
 * session is the one `getServerAuthSession` finds already resolved on `req.context`.
 */

// `app-blocks-author` as Flipt has it: on for the moderators segment, which keys on the evaluated
// user's `isModerator`. The users below are in none of its other segments.
// `trpc-flag-guard-per-request` picks where the flag guard reads the flag: the context's own flags
// (on), or a fresh evaluation against the context's `user` (off). Every other key is unknown.
const guard = vi.hoisted(() => ({ perRequest: true }));
// `app-blocks-enabled` and `app-blocks-dev-tunnel` the same way, for the blocks router's gates.
// AUTHOR is in the author cohort with Apps off; APPS_AUTHOR also has Apps on, but no dev tunnels.
const evaluate = (key: string, context?: Record<string, string>, entity?: string) => {
  const mod = context?.isModerator === 'true';
  if (key === 'app-blocks-author') return mod || entity === '53' || entity === '54';
  if (key === 'app-blocks-enabled') return mod || entity === '54';
  if (key === 'app-blocks-dev-tunnel') return mod;
  if (key === 'trpc-flag-guard-per-request') return guard.perRequest;
  return null;
};
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(
    async (key: string, entity?: string, context?: Record<string, string>) =>
      evaluate(key, context, entity) === true
  ),
  isFliptSync: vi.fn((key: string, entity?: string, context?: Record<string, string>) =>
    evaluate(key, context, entity)
  ),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));

const { createContext } = await import('~/server/createContext');
const { appDeveloperProcedure, createCallerFactory, protectedProcedure, publicProcedure, router } =
  await import('~/server/trpc');
const { getFeatureFlagsAsync } = await import('~/server/services/feature-flags.service');

const appRouter = router({
  // Annotated like the CLI's author procedures (`appListings.getMyListingForApp`).
  author: appDeveloperProcedure
    .meta({ requiredScope: TokenScope.AppBlocksSubmit })
    .query(({ ctx }) => ({ isModerator: ctx.user.isModerator })),
  // Unannotated like most author procedures (`blocks.getMyRevenue`): only the author gate asks for
  // AppBlocksSubmit.
  authorUnannotated: appDeveloperProcedure.query(() => 'ok'),
});
const call = createCallerFactory(appRouter as never) as unknown as (ctx: unknown) => {
  author: () => Promise<{ isModerator?: boolean }>;
  authorUnannotated: () => Promise<string>;
};

const USER = {
  id: 51,
  onboarding: OnboardingSteps.Buzz,
  emailVerified: new Date('2026-01-01'),
  bannedAt: null,
  deletedAt: null,
  muted: false,
};
const MOD = { ...USER, id: 52, isModerator: true };
const AUTHOR = { ...USER, id: 53 };
const APPS_AUTHOR = { ...USER, id: 54 };

const CLI_SCOPE = TokenScope.UserRead | TokenScope.AppBlocksSubmit;
const scopedKey = {
  tokenScope: CLI_SCOPE,
  apiKeyId: 7,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 7 },
};
// The `civitai login` token: an `Access` key issued to the first-party `civitai-cli` client.
const appToken = {
  ...scopedKey,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
};
// Another app's token carrying the same scope.
const otherAppToken = { ...appToken, subject: { type: 'oauth', id: 'third-party-app' } };
const fullKey = { ...scopedKey, tokenScope: TokenScope.Full };
const fullAppToken = { ...appToken, tokenScope: TokenScope.Full };
const fullSubmitAppToken = {
  ...appToken,
  tokenScope: TokenScope.Full | TokenScope.AppBlocksSubmit,
};
const cliAppToken = { ...appToken, tokenScope: 100777985n };
const fullSystemKey = { ...fullKey, apiKeyType: 'System' };

// The session as `getServerAuthSession` records it on `req.context`: for a bearer credential, beside
// the credential fields; for a cookie session, alone.
function request(session: { user: Record<string, unknown> }, credential?: Record<string, unknown>) {
  const req = {
    headers: { host: 'civitai.com' },
    url: '/api/trpc/author',
    query: {},
    cookies: {},
    context: { session, ...credential },
  } as unknown as NextApiRequest;
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    setHeader: vi.fn(),
    getHeader: vi.fn(),
  }) as unknown as NextApiResponse;
  return { req, res };
}

async function callerAs(user: Record<string, unknown>, credential?: Record<string, unknown>) {
  const ctx = await createContext(request({ user }, credential));
  return { ctx, caller: call(ctx) };
}

const AUTHOR_REFUSAL = { code: 'FORBIDDEN', message: 'You do not have access to Apps authoring' };
const PERSONAL_KEY_REFUSAL = {
  code: 'FORBIDDEN',
  message:
    "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again.",
};
const CREDENTIAL_REFUSAL = {
  code: 'FORBIDDEN',
  message:
    'App Blocks author actions need a signed-in session or a `civitai login` token. Run `civitai login` (or use the website) and try again.',
};

beforeAll(async () => {
  // Loads the (stubbed) Flipt module the flag evaluator reads synchronously.
  await getFeatureFlagsAsync({});
});

beforeEach(() => {
  guard.perRequest = true;
});

describe.each([
  ['from the context', true],
  ['evaluated per call', false],
])('appDeveloperProcedure, flags read %s', (_, perRequest) => {
  beforeEach(() => {
    guard.perRequest = perRequest;
  });

  // The stub, not the static fallback, answers: without it this flag reads off in both modes.
  it('reads the flag-guard mode from the stubbed Flipt client', async () => {
    const { ctx } = await callerAs(USER);
    expect(!!ctx.features?.trpcFlagGuardPerRequest).toBe(perRequest);
  });

  it('lets a moderator on the civitai-cli token author, without moderator rights', async () => {
    const { ctx, caller } = await callerAs(MOD, appToken);
    expect(ctx.user?.isModerator).toBe(false);
    await expect(caller.author()).resolves.toEqual({ isModerator: false });
  });

  it('refuses a non-moderator outside the author cohort on the civitai-cli token', async () => {
    const { caller } = await callerAs(USER, appToken);
    await expect(caller.author()).rejects.toMatchObject(AUTHOR_REFUSAL);
  });

  // Personal API keys can't act as an App Blocks author, whatever their scope and whoever holds
  // them: a moderator and an author-cohort member alike are told to run `civitai login`.
  // The unannotated procedure asks a scoped key for every Full bit first, so it is tried on the
  // full-scope keys only.
  it.each([
    ['a moderator on a scoped personal key', MOD, scopedKey, false],
    ['a moderator on a full-scope personal key', MOD, fullKey, true],
    ['an author on a full-scope personal key', AUTHOR, fullKey, true],
  ] as const)('refuses %s', async (_, user, credential, unannotatedToo) => {
    const { caller } = await callerAs(user, credential);
    await expect(caller.author()).rejects.toMatchObject(PERSONAL_KEY_REFUSAL);
    if (unannotatedToo)
      await expect(caller.authorUnannotated()).rejects.toMatchObject(PERSONAL_KEY_REFUSAL);
  });

  it("refuses a moderator on another app's token carrying AppBlocksSubmit", async () => {
    const { caller } = await callerAs(MOD, otherAppToken);
    await expect(caller.author()).rejects.toMatchObject(CREDENTIAL_REFUSAL);
  });

  it('keeps a moderator on a session an author with moderator rights', async () => {
    const { ctx, caller } = await callerAs(MOD);
    expect(ctx.user?.isModerator).toBe(true);
    await expect(caller.author()).resolves.toEqual({ isModerator: true });
  });

  it('refuses a non-moderator outside the author cohort on a session', async () => {
    const { caller } = await callerAs(USER);
    await expect(caller.author()).rejects.toMatchObject(AUTHOR_REFUSAL);
  });
});

// The routers' author gate evaluates `isAppBlocksAuthorEnabled`. The procedures it guards carry no
// scope annotation, so only a full-scope credential reaches them: a full-scope app token still
// withholds moderator rights.
describe('enforceAppBlocksAuthorFlag', () => {
  async function authorFlagAs(user: Record<string, unknown>, credential?: Record<string, unknown>) {
    const { enforceAppBlocksAuthorFlag } = await import(
      '~/server/trpc/app-blocks-author.middleware'
    );
    const gated = router({
      authorFlag: protectedProcedure.use(enforceAppBlocksAuthorFlag).query(() => 'ok'),
      // `isAuthed` refuses a banned session first, so only a public procedure reaches the
      // middleware's own no-account refusal.
      publicAuthorFlag: publicProcedure.use(enforceAppBlocksAuthorFlag).query(() => 'ok'),
    });
    const ctx = await createContext(request({ user }, credential));
    const caller = createCallerFactory(gated as never)(ctx as never) as unknown as {
      authorFlag: () => Promise<string>;
      publicAuthorFlag: () => Promise<string>;
    };
    return { ctx, caller };
  }

  it('lets a moderator on a full-scope app token with AppBlocksSubmit through, without moderator rights', async () => {
    const { ctx, caller } = await authorFlagAs(MOD, fullSubmitAppToken);
    expect(ctx.user?.isModerator).toBe(false);
    await expect(caller.authorFlag()).resolves.toBe('ok');
  });

  it('refuses a non-moderator outside the author cohort on the same token', async () => {
    const { caller } = await authorFlagAs(USER, fullSubmitAppToken);
    await expect(caller.authorFlag()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Apps authoring is not enabled',
    });
  });

  it('lets a moderator on a session through', async () => {
    const { caller } = await authorFlagAs(MOD);
    await expect(caller.authorFlag()).resolves.toBe('ok');
  });

  // A session, so the unannotated public procedure passes the scope check and reaches the gate.
  it('refuses a banned moderator, who has no account to read', async () => {
    const { ctx, caller } = await authorFlagAs({ ...MOD, bannedAt: new Date('2026-10-01') });
    expect(ctx.user).toBeUndefined();
    await expect(caller.publicAuthorFlag()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Apps authoring is not enabled',
    });
  });
});

// The blocks router's App Blocks flags read the account for a first-party credential, as the author
// gate does: a moderator on `civitai login` (which carries the dev-tunnel bit) is not told Apps or
// dev tunnels are off. Any other credential reads as `ctx.user`, without moderator status.
describe('blocks router App Blocks flag gates', () => {
  const cliLogin = { ...appToken, tokenScope: CLI_SCOPE | TokenScope.AppBlocksDevTunnel };
  const BLOCK = { blockId: 'my-app' };
  const START = { ...BLOCK, sshPublicKey: 'ssh-ed25519 AAAA' };
  type Blocks = Record<'startDevTunnel' | 'stopDevTunnel', (input: unknown) => Promise<unknown>> &
    Record<'devTunnelStatus' | 'devTunnelDnsReady', (input: unknown) => Promise<unknown>>;

  async function blocksAs(
    user: Record<string, unknown>,
    credential: Record<string, unknown> = cliLogin
  ) {
    const { blocksRouter } = await import('~/server/routers/blocks.router');
    const ctx = await createContext(request({ user }, credential));
    const caller = createCallerFactory(router({ blocks: blocksRouter }) as never)(
      ctx as never
    ) as unknown as { blocks: Blocks };
    return { ctx, blocks: caller.blocks };
  }

  const APPS_OFF = { code: 'UNAUTHORIZED', message: 'Apps are not enabled' };
  const TUNNELS_OFF = { code: 'FORBIDDEN', message: 'Dev tunnels are not available' };
  const SCOPE_REFUSED = {
    code: 'FORBIDDEN',
    message: 'Your API key does not have the required scope for this action',
  };

  // Past both flags the call reaches the app lookup, which answers however it can here; what it
  // must not answer is either flag's refusal.
  const pastTheFlags = (call: Promise<unknown>) =>
    call.then(
      () => 'passed',
      (error: { code?: string; message?: string }) =>
        [APPS_OFF, TUNNELS_OFF].some((r) => r.code === error.code && r.message === error.message)
          ? error.message
          : 'passed'
    );

  it('starts past both flags for a moderator on `civitai login`', async () => {
    const { ctx, blocks } = await blocksAs(MOD);
    expect(ctx.user?.isModerator).toBe(false);
    await expect(pastTheFlags(blocks.startDevTunnel(START))).resolves.toBe('passed');
  });

  it('refuses a start by an author without dev tunnels, on the same token', async () => {
    const { blocks } = await blocksAs(APPS_AUTHOR);
    await expect(blocks.startDevTunnel(START)).rejects.toMatchObject(TUNNELS_OFF);
  });

  it('refuses an author who does not have Apps on, on the same token', async () => {
    const { blocks } = await blocksAs(AUTHOR);
    await expect(blocks.startDevTunnel(START)).rejects.toMatchObject(APPS_OFF);
  });

  // An `Access` key at `Full` withholds moderator status and lacks the dev-tunnel scope bit, so the
  // scope check refuses it before the flags run; a full-scope personal key keeps moderator status
  // and reads as the account.
  it("refuses a moderator's Full Access key without the dev-tunnel scope, before the Apps flag", async () => {
    const { ctx, blocks } = await blocksAs(MOD, { ...fullKey, apiKeyType: 'Access' });
    expect(ctx.user?.isModerator).toBe(false);
    await expect(blocks.startDevTunnel(START)).rejects.toMatchObject(SCOPE_REFUSED);
  });

  it("refuses a moderator's full-scope personal key before the flags", async () => {
    const { blocks } = await blocksAs(MOD, fullKey);
    await expect(blocks.startDevTunnel(START)).rejects.toMatchObject(PERSONAL_KEY_REFUSAL);
  });

  it("refuses a moderator's full-scope app token without the dev-tunnel scope, before the Apps flag", async () => {
    const { blocks } = await blocksAs(MOD, fullAppToken);
    await expect(blocks.startDevTunnel(START)).rejects.toMatchObject(SCOPE_REFUSED);
  });

  describe.each(['stopDevTunnel', 'devTunnelStatus', 'devTunnelDnsReady'] as const)(
    '%s',
    (procedure) => {
      it('lets a moderator on `civitai login` past the dev-tunnel flag', async () => {
        const { blocks } = await blocksAs(MOD);
        await expect(pastTheFlags(blocks[procedure](BLOCK))).resolves.toBe('passed');
      });

      it('refuses an author without dev tunnels, on the same token', async () => {
        const { blocks } = await blocksAs(APPS_AUTHOR);
        await expect(blocks[procedure](BLOCK)).rejects.toMatchObject(TUNNELS_OFF);
      });
    }
  );
});

// The subject is read for the author capability only: a banned session is no one, and a subject
// for another user is ignored.
describe('appBlocksAuthorAccount', () => {
  it('reads as no one for a banned session', async () => {
    const { appBlocksAuthorAccount } = await import('~/server/auth/full-user-credential');
    const { ctx } = await callerAs({ ...MOD, bannedAt: new Date('2026-10-01') }, scopedKey);
    expect(ctx.user).toBeUndefined();
    expect(appBlocksAuthorAccount(ctx)).toBeUndefined();
  });

  // Invariant guard, not coverage of a reachable path: `createContext` sets the subject and
  // `ctx.user` from the same session, so no caller can produce a mismatch today. It pins the
  // defensive same-user check for a context rebuilt with another `user`.
  it('invariant: ignores a subject for another user', async () => {
    const { appBlocksAuthorAccount } = await import('~/server/auth/full-user-credential');
    const user = { id: 1, isModerator: false };
    expect(
      appBlocksAuthorAccount({ user, appBlocksAuthorSubject: { id: 2, isModerator: true } })
    ).toBe(user);
  });
});

describe('App Blocks authoring needs a session or the civitai-cli token with AppBlocksSubmit', () => {
  // Unannotated, a procedure asks a token for every Full bit too; the CLI token holds few of them,
  // so it is tried on procedures annotated like the CLI's.
  async function both(credential: Record<string, unknown> | undefined, annotated = false) {
    const { enforceAppBlocksAuthorFlag } = await import(
      '~/server/trpc/app-blocks-author.middleware'
    );
    const flag = protectedProcedure.use(enforceAppBlocksAuthorFlag);
    const gated = router({
      authorFlag: (annotated
        ? flag.meta({ requiredScope: TokenScope.AppBlocksSubmit })
        : flag
      ).query(() => 'ok'),
    });
    const ctx = await createContext(request({ user: MOD }, credential));
    const flagCaller = createCallerFactory(gated as never)(ctx as never) as unknown as {
      authorFlag: () => Promise<string>;
    };
    const caller = call(ctx);
    const author = annotated
      ? async () => (await caller.author()) && 'ok'
      : caller.authorUnannotated;
    return [author, flagCaller.authorFlag] as const;
  }

  it.each([
    ['a full-scope civitai-cli token without AppBlocksSubmit', fullAppToken, CREDENTIAL_REFUSAL],
    ['a full-scope system key', fullSystemKey, CREDENTIAL_REFUSAL],
    [
      "another app's full-scope token with AppBlocksSubmit",
      { ...fullSubmitAppToken, subject: { type: 'oauth', id: 'third-party-app' } },
      CREDENTIAL_REFUSAL,
    ],
    ['a full-scope personal key', fullKey, PERSONAL_KEY_REFUSAL],
  ])("refuses a moderator's %s on both author gates", async (_, credential, refusal) => {
    for (const run of await both(credential)) {
      await expect(run()).rejects.toMatchObject(refusal);
    }
  });

  it.each([
    ['a session', undefined],
    ['a full-scope civitai-cli token with AppBlocksSubmit', fullSubmitAppToken],
  ])("passes a moderator's %s on both author gates", async (_, credential) => {
    for (const run of await both(credential)) {
      await expect(run()).resolves.toBe('ok');
    }
  });

  it("passes a moderator's civitai-cli app token on both author gates, annotated", async () => {
    for (const run of await both(cliAppToken, true)) {
      await expect(run()).resolves.toBe('ok');
    }
  });
});
