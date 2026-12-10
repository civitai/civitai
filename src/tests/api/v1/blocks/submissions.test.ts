import { describe, it, expect, vi, beforeEach } from 'vitest';
import '~/__tests__/mocks/logging.mock';

/**
 * Handler-level coverage for GET /api/v1/blocks/submissions — the token-auth,
 * SELF-SCOPED submission-status read that unblocks `civitai app status`.
 *
 * Asserts the security-sensitive invariants:
 *   - auth: missing/invalid key → 401; un-scoped OAuth → 403; scoped OAuth
 *     (AppBlocksSubmit) → allowed.
 *   - gate: non-mod → 403; banned → 403; flag off → 503 (dark).
 *   - SELF-SCOPING (the crux): the DB query is ALWAYS filtered to the caller's
 *     `submittedByUserId`; user A cannot read user B's rows by listing OR by id.
 *   - happy path: returns the caller's rows newest-first with the safe shape
 *     (+ liveUrl only when serving), no-store header.
 *   - single-item: `?id=` not-owned → 404 (no ownership oracle).
 *   - rate-limit exceeded → 429; malformed limiter / redis incident → 503.
 *   - 405 for non-GET.
 */

function createMocks({
  method = 'GET',
  headers = {},
  query = {},
}: {
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}) {
  const req = {
    method,
    headers,
    query,
    socket: { remoteAddress: '203.0.113.7' },
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Record<string, unknown>;
  let statusCode = 200;
  let payload: unknown = undefined;
  const responseHeaders: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(b: unknown) {
      payload = b;
      return res;
    },
    setHeader(key: string, value: string) {
      responseHeaders[key] = value;
    },
    end() {
      return res;
    },
    _getStatusCode: () => statusCode,
    _getJSONData: () => payload,
    _getHeaders: () => responseHeaders,
  };
  return { req, res };
}

const {
  mockGetSession,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockFindMany,
  mockFindFirst,
  mockQueryRaw,
  mockSysRedis,
  mockMultiIncr,
} = vi.hoisted(() => {
  const mockMultiIncr = {
    value: 1,
    malformedExec: false as unknown[] | null | false,
    throwExec: false,
  };
  const multiFactory = () => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockImplementation(async () => {
      if (mockMultiIncr.throwExec) throw new Error('redis down');
      return mockMultiIncr.malformedExec !== false
        ? mockMultiIncr.malformedExec
        : ['OK', mockMultiIncr.value];
    }),
  });
  return {
    mockGetSession: vi.fn(),
    mockIsAppBlocksEnabled: vi.fn(),
    mockIsAppBlocksAuthorEnabled: vi.fn(),
    mockFindMany: vi.fn(),
    mockFindFirst: vi.fn(),
    mockQueryRaw: vi.fn(),
    mockSysRedis: {
      multi: vi.fn(multiFactory),
      ttl: vi.fn().mockResolvedValue(60),
      expire: vi.fn().mockResolvedValue(1),
    },
    mockMultiIncr,
  };
});

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: mockGetSession }));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
vi.mock('~/server/db/client', () => ({
  dbRead: {
    appBlockPublishRequest: { findMany: mockFindMany, findFirst: mockFindFirst },
    // The `actions_run_*` columns are no-type, so they are read with raw SQL.
    $queryRaw: mockQueryRaw,
  },
}));
vi.mock('~/server/redis/client', () => ({
  sysRedis: mockSysRedis,
  REDIS_SYS_KEYS: { BLOCKS: { SUBMISSIONS_RATE_LIMIT: 'system:blocks:submissions-rate-limit' } },
}));
vi.mock('~/env/server', () => ({ env: { APPS_DOMAIN: 'civit.ai' } }));

const { mockFliptVariant } = vi.hoisted(() => ({
  mockFliptVariant: vi.fn(),
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { BEARER_SCOPE_TIGHTEN: 'bearer-scope-tighten' },
  getFliptVariant: mockFliptVariant,
}));

import handler from '~/pages/api/v1/blocks/submissions';
import { Prisma } from '@prisma/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const OWNER_ID = 7;

// The `civitai login` token, as `getSessionFromBearerToken` resolves it: an `Access` key issued to
// the first-party `civitai-cli` OAuth client, carrying AppBlocksSubmit. The only bearer credential
// this route accepts.
const CLI_TOKEN = {
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};
const MOD_SESSION = { user: { id: OWNER_ID, isModerator: true }, apiKeyId: 42, ...CLI_TOKEN };
const NONMOD_SESSION = { user: { id: 8, isModerator: false }, apiKeyId: 43, ...CLI_TOKEN };
// A personal-access (user-type) key: refused here at any scope, Full included.
const MOD_PERSONAL_KEY_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 52,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 52 },
  tokenScope: TokenScope.Full,
};
const PERSONAL_KEY_REFUSAL =
  "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again.";
const OTHER_CREDENTIAL_REFUSAL =
  'App Blocks author actions need a signed-in session or a `civitai login` token. Run `civitai login` (or use the website) and try again.';
// An OAuth-client token WITHOUT the AppBlocksSubmit bit (TokenScope.Full excludes it).
const OAUTH_UNSCOPED_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 99,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'client_abc' },
  tokenScope: TokenScope.Full,
};
// An OAuth-client token that carries the dedicated AppBlocksSubmit bit (the
// first-party civitai-cli client).
const OAUTH_SCOPED_SESSION = {
  user: { id: OWNER_ID, isModerator: true },
  apiKeyId: 100,
  apiKeyType: 'Access',
  subject: { type: 'oauth', id: 'civitai-cli' },
  tokenScope: TokenScope.UserRead | TokenScope.AppBlocksSubmit,
};

function dbRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'pubreq_01',
    appBlockId: 'apb_abc',
    slug: 'my-page-app',
    version: '0.1.0',
    status: 'approved',
    rejectionReason: null,
    approvalNotes: null,
    deployState: 'live',
    deployDetail: null,
    deployUpdatedAt: new Date('2026-06-22T00:00:00Z'),
    // #4059: the DEFAULT fixture is a LEGACY row — submitted before provenance
    // existed, so both columns are NULL (unknown). The happy-path `toEqual`
    // below therefore doubles as the legacy-shape assertion: a legacy row must
    // shape to `null`, not be dropped from the payload and not be coerced.
    sourceCommit: null,
    sourceDirty: null,
    submittedAt: new Date('2026-06-20T00:00:00Z'),
    reviewedAt: new Date('2026-06-21T00:00:00Z'),
    updatedAt: new Date('2026-06-22T00:00:00Z'),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockMultiIncr.value = 1;
  mockMultiIncr.malformedExec = false;
  mockMultiIncr.throwExec = false;
  mockSysRedis.ttl.mockResolvedValue(60);
  mockSysRedis.expire.mockResolvedValue(1);
  mockIsAppBlocksEnabled.mockResolvedValue(true);
  // Author capability defaults to the mod-floor (mirrors isAppBlocksAuthorEnabled
  // when the app-blocks-author Flipt flag is absent): mods pass, non-mods don't.
  mockIsAppBlocksAuthorEnabled.mockImplementation(
    async (opts?: { user?: { isModerator?: boolean } }) => !!opts?.user?.isModerator
  );
  mockFindMany.mockResolvedValue([dbRow()]);
  mockFindFirst.mockResolvedValue(dbRow());
  // No Actions run recorded for any row unless a test says otherwise.
  mockQueryRaw.mockResolvedValue([]);
});

function authGet(query: Record<string, string> = {}) {
  return createMocks({ headers: { authorization: 'Bearer cli-or-personal-token' }, query });
}

describe('GET /api/v1/blocks/submissions', () => {
  it('405 for non-GET', async () => {
    const { req, res } = createMocks({ method: 'POST' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(405);
  });

  it('401 when Authorization header is missing', async () => {
    const { req, res } = createMocks({});
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('401 when the bearer key does not resolve to a session', async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(401);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('403 when the OAuth token lacks the AppBlocksSubmit scope', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_UNSCOPED_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    // Rejected before flag / db — no leak.
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('allows a scoped OAuth token (AppBlocksSubmit) — same token that submitted can read', async () => {
    mockGetSession.mockResolvedValueOnce(OAUTH_SCOPED_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { submittedByUserId: OWNER_ID } })
    );
  });

  // Personal API keys can't perform App Blocks author actions: any scope, Full included, is
  // refused 403 pointing at `civitai login`, before the flag, the author gate and the service.
  it.each([
    ['Full', TokenScope.Full],
    ['Full plus AppBlocksSubmit', TokenScope.Full | TokenScope.AppBlocksSubmit],
    ['UserRead plus AppBlocksSubmit', TokenScope.UserRead | TokenScope.AppBlocksSubmit],
  ])("403s a moderator's personal API key holding %s", async (_, tokenScope) => {
    mockGetSession.mockResolvedValueOnce({ ...MOD_PERSONAL_KEY_SESSION, tokenScope });
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(PERSONAL_KEY_REFUSAL);
    expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("403s another OAuth client's token even when it carries AppBlocksSubmit", async () => {
    mockGetSession.mockResolvedValueOnce({
      ...OAUTH_SCOPED_SESSION,
      subject: { type: 'oauth', id: 'some-other-app' },
    });
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect((res._getJSONData() as { message: string }).message).toBe(OTHER_CREDENTIAL_REFUSAL);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('403 when the resolved user is NOT a moderator (and not a cohort author)', async () => {
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('accepts an author-capable NON-MOD (cohort widening): passes the authz line to the query', async () => {
    mockGetSession.mockResolvedValueOnce(NONMOD_SESSION);
    mockIsAppBlocksAuthorEnabled.mockResolvedValueOnce(true);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).not.toBe(403);
    expect(mockFindMany).toHaveBeenCalledTimes(1);
  });

  it('403 when the mod is banned', async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: OWNER_ID, isModerator: true, bannedAt: new Date() },
      apiKeyId: 44,
      ...CLI_TOKEN,
    });
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(403);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('503 (dark) when the App Blocks flag is OFF for the user', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockIsAppBlocksEnabled.mockResolvedValueOnce(false);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('SELF-SCOPING: list query is ALWAYS filtered to the caller submittedByUserId', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    const arg = mockFindMany.mock.calls[0][0];
    // The ownership-deciding clause is present and equal to the caller.
    expect(arg.where.submittedByUserId).toBe(OWNER_ID);
    // Newest-first, bounded.
    expect(arg.orderBy).toEqual({ submittedAt: 'desc' });
    expect(arg.take).toBe(100);
  });

  it('CROSS-USER ISOLATION: user A cannot read user B by listing — query filters on A only', async () => {
    // User A authenticates. Even though the DB mock would happily return any
    // rows, the handler must scope the WHERE to A's id, so B's rows are
    // unreachable. We assert on the query the handler issues (the real DB
    // enforces the filter).
    const USER_A = { ...MOD_SESSION, user: { id: 101, isModerator: true } };
    mockGetSession.mockResolvedValueOnce(USER_A);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { submittedByUserId: 101 } })
    );
    // No way for A to pass a userId that widens the scope (no such param exists).
  });

  it('CROSS-USER ISOLATION: ?id= for a not-owned submission → 404 (no ownership oracle)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    // Self-scoped findFirst finds nothing because the id belongs to user B.
    mockFindFirst.mockResolvedValueOnce(null);
    const { req, res } = authGet({ id: 'pubreq_owned_by_B' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(404);
    // The findFirst query must still carry the self-scope clause.
    expect(mockFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { submittedByUserId: OWNER_ID, id: 'pubreq_owned_by_B' },
      })
    );
  });

  it('happy path: lists the caller rows with the safe shape + no-store header', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getHeaders()['Cache-Control']).toBe('no-store');
    const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
    expect(Array.isArray(out.submissions)).toBe(true);
    const s = out.submissions[0];
    expect(s).toEqual({
      id: 'pubreq_01',
      blockId: 'my-page-app',
      appBlockId: 'apb_abc',
      version: '0.1.0',
      status: 'approved',
      rejectionReason: null,
      approvalNotes: null,
      deployState: 'live',
      deployDetail: null,
      deployUpdatedAt: '2026-06-22T00:00:00.000Z',
      // #4059 — a legacy (pre-provenance) row: both NULL, both PRESENT.
      sourceCommit: null,
      sourceDirty: null,
      submittedAt: '2026-06-20T00:00:00.000Z',
      reviewedAt: '2026-06-21T00:00:00.000Z',
      updatedAt: '2026-06-22T00:00:00.000Z',
      createdAt: '2026-06-20T00:00:00.000Z',
      liveUrl: 'https://my-page-app.civit.ai/',
      // No Actions run recorded: present as a key, and null.
      actionsRunSource: null,
      // Not pending: no build check to report.
      reviewBuild: null,
      // Not a version its author replaced.
      replacedBy: null,
    });
    // No internal-only columns leaked.
    expect(s).not.toHaveProperty('bundleKey');
    expect(s).not.toHaveProperty('forgejoCommitSha');
    expect(s).not.toHaveProperty('submittedByUserId');
    expect(s).not.toHaveProperty('manifest');
  });

  // A version its author replaced with a newer submission while it waited for review
  // (civitai/civitai#11502): withdrawn, naming the replacement; never the file summary itself.
  it('a replaced version names the submission that replaced it, and nothing else of its file summary', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'withdrawn',
        deployState: null,
        fileSummary: {
          added: ['index.html'],
          replacedBy: { publishRequestId: 'pubreq_02', version: '0.1.1' },
        },
      }),
      // A pending row carrying the key (never written there) does not read as replaced.
      dbRow({
        id: 'pubreq_03',
        status: 'pending',
        deployState: null,
        fileSummary: { replacedBy: { publishRequestId: 'pubreq_04', version: '0.1.2' } },
      }),
    ]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
    expect(out.submissions[0].replacedBy).toEqual({
      publishRequestId: 'pubreq_02',
      version: '0.1.1',
    });
    expect(out.submissions[0]).not.toHaveProperty('fileSummary');
    expect(out.submissions[1].replacedBy).toBeNull();
  });

  it('liveUrl is null when the row is approved but not yet serving (deployState building)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([dbRow({ status: 'approved', deployState: 'building' })]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBeNull();
  });

  /**
   * 🔴 `liveUrl` and the TWO opposite meanings of a null deployState.
   *
   * This is the surface `civitai app status` reads. Handing it a working-looking
   * URL for a STRANDED approval (the build never fired, so deploy_state stayed
   * null) re-creates on the CLI exactly the invisible failure this feature exists
   * to remove. But a LEGACY row — approved before deploy-state tracking existed —
   * has the same null and genuinely IS serving, so it must keep its URL.
   */
  it('liveUrl is null for a STRANDED approval (tracked era, build never fired)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'approved',
        deployState: null,
        // Approved AFTER deploy-state tracking began, and nothing ever transitioned.
        reviewedAt: new Date('2026-06-21T00:00:00Z'),
        deployUpdatedAt: null,
      }),
    ]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBeNull();
  });

  it('liveUrl is PRESERVED for a LEGACY approval predating deploy-state tracking', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'approved',
        deployState: null,
        // Approved before the deploy_state column existed: null is expected here
        // and says nothing about whether the app deployed. It did.
        reviewedAt: new Date('2026-05-01T00:00:00Z'),
        deployUpdatedAt: null,
      }),
    ]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBe('https://my-page-app.civit.ai/');
  });

  it('liveUrl is PRESERVED for a null-state row that DID record a transition', async () => {
    // A recorded deployUpdatedAt proves the lifecycle ran at some point, so this
    // is not the stranded signature whatever the approval date.
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'approved',
        deployState: null,
        reviewedAt: new Date('2026-06-21T00:00:00Z'),
        deployUpdatedAt: new Date('2026-06-22T00:00:00Z'),
      }),
    ]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBe('https://my-page-app.civit.ai/');
  });

  it('liveUrl is null for a FAILED build', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([dbRow({ status: 'approved', deployState: 'failed' })]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBeNull();
  });

  it('liveUrl is null for a pending (not-approved) submission', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockFindMany.mockResolvedValueOnce([
      dbRow({ status: 'pending', deployState: null, reviewedAt: null }),
    ]);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const out = res._getJSONData() as { submissions: Array<{ liveUrl: string | null }> };
    expect(out.submissions[0].liveUrl).toBeNull();
  });

  it('single-item by ?id= returns { submission } with the safe shape', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet({ id: 'pubreq_01' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    const out = res._getJSONData() as { submission: { id: string; blockId: string } };
    expect(out.submission.id).toBe('pubreq_01');
    expect(out.submission.blockId).toBe('my-page-app');
  });

  it('?blockId= narrows the self-scoped list to one app (slug filter)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet({ blockId: 'my-page-app' });
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { submittedByUserId: OWNER_ID, slug: 'my-page-app' },
      })
    );
  });

  // ---------------------------------------------------------------------------
  // #4059 build provenance on the READ path. This is the projection
  // `civitai app status` reads, so a value that is stored but not returned is
  // the same inert feature as a value that was never stored.
  // ---------------------------------------------------------------------------
  describe('#4059 source provenance', () => {
    const SHA = '4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3';

    it('SURFACES a populated sourceCommit + sourceDirty:true', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindMany.mockResolvedValueOnce([dbRow({ sourceCommit: SHA, sourceDirty: true })]);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(200);
      const out = res._getJSONData() as {
        submissions: Array<{ sourceCommit: string | null; sourceDirty: boolean | null }>;
      };
      expect(out.submissions[0].sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
      expect(out.submissions[0].sourceDirty).toBe(true);
    });

    /**
     * 🔴 `null` (UNKNOWN) and `false` (the client asserted CLEAN) are DIFFERENT
     * answers and must stay distinguishable end to end. A `?? false` anywhere on
     * this path collapses them and turns "nobody looked" into "someone looked and
     * it was clean" for every pre-#4059 row — a fabricated fact, and precisely
     * the opposite of what this feature exists to establish. These two tests are
     * a pair: neither alone can see the collapse.
     */
    it('a legacy row keeps sourceDirty:NULL — not dropped, not coerced to false', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindMany.mockResolvedValueOnce([dbRow({ sourceCommit: null, sourceDirty: null })]);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      const s = (res._getJSONData() as { submissions: Array<Record<string, unknown>> })
        .submissions[0];
      // Present as a key (not dropped) AND null (not coerced).
      expect('sourceDirty' in s).toBe(true);
      expect('sourceCommit' in s).toBe(true);
      expect(s.sourceDirty).toBeNull();
      expect(s.sourceCommit).toBeNull();
      expect(s.sourceDirty).not.toBe(false);
    });

    it('a KNOWN-CLEAN row reads sourceDirty:false — and false is not null', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindMany.mockResolvedValueOnce([dbRow({ sourceCommit: SHA, sourceDirty: false })]);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      const s = (res._getJSONData() as { submissions: Array<Record<string, unknown>> })
        .submissions[0];
      expect(s.sourceDirty).toBe(false);
      expect(s.sourceDirty).not.toBeNull();
    });

    it('the ?id= single-item read surfaces provenance too', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindFirst.mockResolvedValueOnce(dbRow({ sourceCommit: SHA, sourceDirty: false }));
      const { req, res } = authGet({ id: 'pubreq_01' });
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(200);
      const out = res._getJSONData() as {
        submission: { sourceCommit: string | null; sourceDirty: boolean | null };
      };
      expect(out.submission.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
      expect(out.submission.sourceDirty).toBe(false);
    });

    it('the SELECT projection asks the DB for both columns', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      // Without this the columns are never fetched, so shapeRow reads
      // `undefined` and the keys vanish from the JSON — stored but invisible.
      const call = mockFindMany.mock.calls[0][0] as { select: Record<string, unknown> };
      expect(call.select.sourceCommit).toBe(true);
      expect(call.select.sourceDirty).toBe(true);
      // The SERVER-side forgejo sha stays OFF this projection: different thing,
      // internal-only, and never the author's commit.
      expect(call.select.forgejoCommitSha).toBeUndefined();
    });

    it('does NOT leak forgejoCommitSha alongside the client claim', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindMany.mockResolvedValueOnce([
        dbRow({ sourceCommit: SHA, sourceDirty: true, forgejoCommitSha: 'server-side-sha' }),
      ]);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      const s = (res._getJSONData() as { submissions: Array<Record<string, unknown>> })
        .submissions[0];
      expect(s).not.toHaveProperty('forgejoCommitSha');
      expect(s.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
    });
  });

  // ---------------------------------------------------------------------------
  // The GitHub Actions run that sent the submit (`actions_run_*`), for
  // `civitai app status`. Shown under the SAME rule as the public store page:
  // public repositories and tag refs only.
  // ---------------------------------------------------------------------------
  describe('actionsRunSource', () => {
    const RUN_SHA = '177445b0c9d2e8f1a3b5c7d9e1f2a4b6c8d0e2f4';
    const CLAIMED_SHA = '4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3';
    function runRow(over: Record<string, unknown> = {}) {
      return {
        id: 'pubreq_01',
        repository: 'harbor-tools/knot-tier',
        repositoryId: '880011',
        repositoryOwnerId: '770022',
        sha: RUN_SHA,
        ref: 'refs/tags/v0.9.1',
        workflowRef: 'harbor-tools/knot-tier/.github/workflows/release.yml@refs/tags/v0.9.1',
        repositoryVisibility: 'public',
        runId: '9900112233',
        ...over,
      };
    }

    it('returns a recorded public run as { repository, tag, sha }, only on its own row', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockFindMany.mockResolvedValueOnce([
        dbRow({ id: 'pubreq_01', sourceCommit: CLAIMED_SHA, sourceDirty: false }),
        dbRow({ id: 'pubreq_02', version: '0.0.9' }),
      ]);
      mockQueryRaw.mockResolvedValueOnce([runRow()]);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(200);
      const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
      expect(out.submissions[0].actionsRunSource).toEqual({
        repository: 'harbor-tools/knot-tier',
        tag: 'v0.9.1',
        sha: '177445b0c9d2e8f1a3b5c7d9e1f2a4b6c8d0e2f4',
      });
      // A different trust level from the client claim: neither replaces the other.
      expect(out.submissions[0].sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
      // The row with no recorded run gets null, not its neighbour's run.
      expect(out.submissions[1].actionsRunSource).toBeNull();
      // The read is scoped to the rows this response returns.
      const [strings, ...values] = mockQueryRaw.mock.calls[0] as [
        TemplateStringsArray,
        ...unknown[]
      ];
      expect(Prisma.sql(strings, ...(values as Prisma.Sql[])).values).toEqual([
        'pubreq_01',
        'pubreq_02',
      ]);
    });

    it('the ?id= single-item read returns the recorded public run too', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockQueryRaw.mockResolvedValueOnce([runRow()]);
      const { req, res } = authGet({ id: 'pubreq_01' });
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(200);
      const out = res._getJSONData() as { submission: Record<string, unknown> };
      expect(out.submission.actionsRunSource).toEqual({
        repository: 'harbor-tools/knot-tier',
        tag: 'v0.9.1',
        sha: '177445b0c9d2e8f1a3b5c7d9e1f2a4b6c8d0e2f4',
      });
    });

    it('a private or internal repository run is null, as on the public store page', async () => {
      for (const repositoryVisibility of ['private', 'internal']) {
        mockGetSession.mockResolvedValueOnce(MOD_SESSION);
        mockQueryRaw.mockResolvedValueOnce([runRow({ repositoryVisibility })]);
        const { req, res } = authGet();
        await handler(req as never, res as never);
        expect(res._getStatusCode()).toBe(200);
        const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
        expect(out.submissions[0].actionsRunSource).toBeNull();
      }
    });

    it('a run whose stored ref is not a tag, or whose sha is malformed, is null', async () => {
      for (const over of [{ ref: 'refs/heads/main' }, { sha: 'not-a-sha' }]) {
        mockGetSession.mockResolvedValueOnce(MOD_SESSION);
        mockQueryRaw.mockResolvedValueOnce([runRow(over)]);
        const { req, res } = authGet();
        await handler(req as never, res as never);
        expect(res._getStatusCode()).toBe(200);
        const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
        expect(out.submissions[0].actionsRunSource).toBeNull();
      }
    });

    it('a failed run read (columns not applied yet) still answers 200 with null', async () => {
      mockGetSession.mockResolvedValueOnce(MOD_SESSION);
      mockQueryRaw.mockRejectedValueOnce(
        Object.assign(new Error('column "actions_run_sha" does not exist'), {
          code: 'P2010',
          meta: { code: '42703' },
        })
      );
      const { req, res } = authGet();
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(200);
      const out = res._getJSONData() as { submissions: Array<Record<string, unknown>> };
      expect(out.submissions[0].actionsRunSource).toBeNull();
    });
  });

  it('429 when the per-user rate limit is exceeded', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 61; // > RATE_LIMIT.max (60)
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getHeaders()['Retry-After']).toBeDefined();
    // An abuse limit: the house meta names it and the wait, and carries no counts. The body
    // keeps only the envelope, the route's own top-level `retryAfterSeconds` and the meta:
    // the old top-level `limit` / `windowSeconds` are gone (`rateLimit` is what clients read).
    expect(res._getJSONData()).toMatchObject({
      message: 'Rate limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      rateLimit: { retryAfterSeconds: 60, id: 'apps.listing-submissions', kind: 'abuse' },
    });
    expect(Object.keys((res._getJSONData() as { rateLimit: object }).rateLimit).sort()).toEqual([
      'id',
      'kind',
      'retryAfterSeconds',
      'retryAt',
    ]);
    expect(Object.keys(res._getJSONData() as object).sort()).toEqual([
      'code',
      'error',
      'message',
      'rateLimit',
      'retryAfterSeconds',
    ]);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('503 (fail closed) when the rate-limit exec() is malformed', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.malformedExec = null;
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('503 (fail closed) when the rate-limit exec() THROWS (redis incident)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.throwExec = true;
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(503);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('self-heals a TTL-less rate-limit key (re-arms expiry when ttl < 0)', async () => {
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    mockMultiIncr.value = 2; // not first hit → self-heal branch runs
    mockSysRedis.ttl.mockResolvedValueOnce(-1); // key exists but lost its TTL
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
    expect(mockSysRedis.expire).toHaveBeenCalledWith(
      'system:blocks:submissions-rate-limit:u:7',
      60
    );
  });
});

/**
 * 🔴 Authors should not see raw boot-check output. A review boot check stores text the app itself
 * produced (`messagesSeen`, `firstError`, and `firstError` quoted in the failed preview's
 * `error`); this exit must return only the fixed author reason. The marker is a value no constant
 * in the code can equal, so a hardcoded reason cannot hide it and its absence is meaningful.
 */
describe('GET /api/v1/blocks/submissions — boot-check author redaction', () => {
  const MARKER = 'zq-bootcheck-marker-5e1d0a7c93';
  const failedPreviewDetail = (firstError: string | null) =>
    JSON.stringify({
      sha: 'a'.repeat(40),
      host: 'review-x.civit.ai',
      url: 'https://review-x.civit.ai/my-page-app',
      bootCheck: {
        result: 'failed',
        ms: 6123,
        messagesSeen: ['BLOCK_HELLO', `${MARKER}-msg`],
        firstError,
        checkedAt: '2026-06-22T00:00:00.000Z',
        mode: 'enforce',
      },
      error: `Boot check: the app loaded but never sent BLOCK_READY within 10s. First error: ${
        firstError ?? ''
      }. Fix and resubmit.`,
    });
  const pendingRow = (deployDetail: string) =>
    dbRow({ status: 'pending', deployState: 'preview-failed', deployDetail });

  it('the list exit: no marker anywhere in the response, the fixed reason present', async () => {
    mockFindMany.mockResolvedValueOnce([pendingRow(failedPreviewDetail(`${MARKER}-err`))]);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);

    expect(res._getStatusCode()).toBe(200);
    const body = JSON.stringify(res._getJSONData());
    expect(body).not.toContain(MARKER);
    const s = (res._getJSONData() as { submissions: Array<{ deployDetail: string }> })
      .submissions[0];
    const detail = JSON.parse(s.deployDetail);
    expect(detail.bootCheck).toEqual({
      result: 'failed',
      mode: 'enforce',
      reason: 'page-error',
    });
    expect(detail.error).toBe(
      'Boot check: the app loaded but never sent BLOCK_READY within 10s. An error was reported while it loaded (a console error, or a script served with a non-JavaScript type): open the app and check the browser console. Fix and resubmit.'
    );
    // The rest of the preview detail is untouched.
    expect(detail.sha).toBe('a'.repeat(40));
  });

  it('the single-item exit (?id=): no marker, the fixed reason present', async () => {
    mockFindFirst.mockResolvedValueOnce(pendingRow(failedPreviewDetail(null)));
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet({ id: 'pubreq_01' });
    await handler(req as never, res as never);

    expect(res._getStatusCode()).toBe(200);
    expect(JSON.stringify(res._getJSONData())).not.toContain(MARKER);
    const s = (res._getJSONData() as { submission: { deployDetail: string } }).submission;
    expect(JSON.parse(s.deployDetail).bootCheck.reason).toBe('no-ready-signal');
  });

  it('a plain-text build failure detail is passed through unchanged', async () => {
    const plain = 'Build Failed\n\nnpm ERR! missing script: build';
    mockFindMany.mockResolvedValueOnce([dbRow({ deployState: 'failed', deployDetail: plain })]);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const s = (res._getJSONData() as { submissions: Array<{ deployDetail: string }> })
      .submissions[0];
    expect(s.deployDetail).toBe(plain);
  });
});

/**
 * THE BUILD GATE on the CLI's status read: a pending version's build check, as its author is told
 * it everywhere (`reviewBuildAuthorView`). The app's own failure carries the (already redacted)
 * excerpt; any other failure says "checking" and its build log is not in the response at all.
 */
describe('GET /api/v1/blocks/submissions — the build check', () => {
  const MARKER = 'zq-platform-log-marker-71c2';
  const failedDetail = (cause: 'app' | 'platform', excerpt: string) =>
    JSON.stringify({
      sha: 'a'.repeat(40),
      error: 'Review build failed at build',
      buildFailure: { cause, rule: 'r', failedStep: 'build', excerpt, attempt: 1, at: 'x' },
    });

  it("the app's own build failure: state failed, the step and the excerpt", async () => {
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'pending',
        deployState: 'preview-build-failed',
        deployDetail: failedDetail('app', 'npm error Missing: left-pad@1.3.0 from lock file'),
      }),
    ]);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    const s = (res._getJSONData() as { submissions: Array<{ reviewBuild: unknown }> })
      .submissions[0];
    expect(s.reviewBuild).toMatchObject({
      state: 'failed',
      failedStepLabel: 'build',
      excerpt: 'npm error Missing: left-pad@1.3.0 from lock file',
    });
  });

  it('a platform failure being retried: "checking", and its build log appears nowhere', async () => {
    mockFindMany.mockResolvedValueOnce([
      dbRow({
        status: 'pending',
        deployState: 'preview-retrying',
        deployDetail: failedDetail('platform', `ECONNRESET ${MARKER}`),
      }),
    ]);
    mockGetSession.mockResolvedValueOnce(MOD_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(JSON.stringify(res._getJSONData())).not.toContain(MARKER);
    const s = (res._getJSONData() as { submissions: Array<{ reviewBuild: unknown }> })
      .submissions[0];
    expect(s.reviewBuild).toMatchObject({ state: 'checking', excerpt: null });
  });
});

// The personal-key refusal is not the `bearer-scope-tighten` flag's: it holds in every variant, and
// the route no longer reads the flag at all.
describe('/api/v1/blocks/submissions and bearer-scope-tighten', () => {
  beforeEach(() => {
    mockFliptVariant.mockReset();
  });

  it.each(['off', 'log', 'enforce'])(
    '%s: a Full personal key is refused without reading the flag',
    async (variant) => {
      mockFliptVariant.mockResolvedValue(variant);
      mockGetSession.mockResolvedValueOnce(MOD_PERSONAL_KEY_SESSION);
      const { req, res } = authGet();
      await handler(req as never, res as never);
      expect(res._getStatusCode()).toBe(403);
      expect(mockFindMany).not.toHaveBeenCalled();
      expect(mockFliptVariant).not.toHaveBeenCalledWith('bearer-scope-tighten');
    }
  );

  it('enforce: the civitai-cli token passes', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    mockGetSession.mockResolvedValueOnce(OAUTH_SCOPED_SESSION);
    const { req, res } = authGet();
    await handler(req as never, res as never);
    expect(res._getStatusCode()).toBe(200);
  });
});
