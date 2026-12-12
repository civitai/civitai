import { createHash } from 'crypto';
import {
  AppDeveloperTermsNotAcceptedError,
  appDeveloperTermsRefusalMessage,
} from '~/shared/constants/app-developer-terms.constants';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as SubmitRateLimit from '~/server/services/blocks/submit-rate-limit';
import { APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED } from '~/server/auth/full-user-credential';

/**
 * Handler-level coverage for POST /api/blocks/submit-version — the dedicated
 * 72mb session upload route (App Assistant's Submit for review button posts here)
 * that replaced the `blocks.submitVersion` tRPC mutation. The route is a thin
 * auth/flag/validation shell over the well-tested `submitVersion` service
 * (publish-request.orchestration.test.ts), so this exercises only the shell.
 *
 * Following the repo's `moderator-endpoint.test.ts` convention, we mock
 * `~/server/utils/endpoint-helpers` rather than drive the real `withAxiom`
 * wrapper (heavy, and its closure is captured at module-load so a per-file
 * vi.mock of withAxiom is unreliable in the full-suite run). The `AuthedEndpoint`
 * stub below reproduces the REAL wrapper's gate (method allowlist → 405; no
 * session → 401); the full-scope, author, flag, storage, rate-limit, validation,
 * decode and service branches run the real handler body.
 */

const {
  mockSession,
  mockEnv,
  mockOther,
  mockIsAllowedOrigin,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockTakeSubmitSlot,
  mockSubmitVersion,
  mockBrake,
} = vi.hoisted(() => ({
  mockSession: {
    value: null as {
      user: { id: number; isModerator?: boolean; bannedAt: Date | null };
      impersonatedBy?: number;
      impExp?: number;
      impId?: string;
    } | null,
  },
  mockEnv: {
    BUNDLE_S3_ENDPOINT: 'https://s3.example',
    BUNDLE_S3_BUCKET: 'bundles',
    STAFF_ACT_AS_MODERATORS: [],
    STAFF_ACT_AS_ACCOUNTS: [],
  } as {
    BUNDLE_S3_ENDPOINT?: string;
    BUNDLE_S3_BUCKET?: string;
    STAFF_ACT_AS_MODERATORS: number[];
    STAFF_ACT_AS_ACCOUNTS: number[];
  },
  mockBrake: vi.fn(async (): Promise<boolean | null> => true),
  // Toggle the isProd branch of the CSRF guard per-test.
  mockOther: { isProd: false },
  mockIsAllowedOrigin: vi.fn<(req: unknown) => boolean>(() => true),
  mockIsAppBlocksEnabled: vi.fn<() => Promise<boolean>>(async () => true),
  mockIsAppBlocksAuthorEnabled: vi.fn<(opts: { user: unknown }) => Promise<boolean>>(
    async () => true
  ),
  mockTakeSubmitSlot: vi.fn<(subject: string, user: unknown) => Promise<unknown>>(async () => ({
    ok: true,
  })),
  mockSubmitVersion: vi.fn<(...args: any[]) => Promise<any>>(),
}));

vi.mock('~/env/server', () => ({ env: mockEnv }));
vi.mock('~/server/flipt/client', async (orig) => ({
  ...(await orig<object>()),
  readFliptBoolean: mockBrake,
}));
vi.mock('~/env/other', () => ({
  get isProd() {
    return mockOther.isProd;
  },
}));
vi.mock('~/server/utils/origin-helpers', () => ({
  isAllowedOriginRequest: mockIsAllowedOrigin,
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
}));
vi.mock('~/server/services/blocks/submit-rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof SubmitRateLimit>();
  return {
    SUBMIT_RATE_LIMIT: actual.SUBMIT_RATE_LIMIT,
    takeSubmitSlot: mockTakeSubmitSlot,
    // The real 429 writer: what this file pins is the body it sends.
    sendSubmitRateLimited: actual.sendSubmitRateLimited,
  };
});
vi.mock('~/server/services/blocks/publish-request.service', () => ({
  submitVersion: mockSubmitVersion,
}));
// Faithful AuthedEndpoint reproduction (mirrors endpoint-helpers.ts, minus CORS headers) —
// avoids the real withAxiom + db/orchestrator import chain while keeping the auth gate's
// behaviour identical. Reads mockSession.value the same way the real wrapper reads
// getServerAuthSession().
vi.mock('~/server/utils/endpoint-helpers', () => ({
  AuthedEndpoint:
    (
      handler: (
        req: NextApiRequest,
        res: NextApiResponse,
        user: { id: number },
        session: unknown
      ) => Promise<void>,
      allowedMethods: string[] = ['GET']
    ) =>
    async (req: NextApiRequest, res: NextApiResponse) => {
      if (!req.method || !allowedMethods.includes(req.method)) {
        res.status(405).json({ error: 'Method not allowed' });
        return;
      }
      const session = mockSession.value;
      if (!session?.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      await handler(req, res, session.user, session);
    },
}));

function makeReq(
  opts: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    context?: unknown;
  } = {}
): NextApiRequest {
  return {
    method: opts.method ?? 'POST',
    headers: opts.headers ?? {},
    body: opts.body,
    query: {},
    ...(opts.context ? { context: opts.context } : {}),
  } as unknown as NextApiRequest;
}

function makeRes(): NextApiResponse & { _status: number; _body: any } {
  const res = {
    _status: 0,
    _body: null as any,
    setHeader: vi.fn(function (this: any) {
      return this;
    }),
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
  };
  return res as unknown as NextApiResponse & { _status: number; _body: any };
}

async function invoke(req: NextApiRequest, res: NextApiResponse) {
  const handler = (await import('~/pages/api/blocks/submit-version')).default;
  await handler(req, res);
}

const MOD = { user: { id: 42, isModerator: true, bannedAt: null } };
/** A tester in the author cohort: not a moderator. */
const AUTHOR = { user: { id: 7, isModerator: false, bannedAt: null } };
const bundleBase64 = Buffer.from('fake-zip-bytes').toString('base64');
const SERVICE_RESULT = {
  publishRequestId: 'pr_1',
  slug: 'my-app',
  version: '1.0.0',
  bundleSha256: 'a'.repeat(64),
  fileSummary: { added: ['src/secret-diff.ts'], removed: [], changed: [] },
  manifestDiffSummary: { changed: ['scopes'] },
};

describe('POST /api/blocks/submit-version', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockEnv.BUNDLE_S3_ENDPOINT = 'https://s3.example';
    mockEnv.BUNDLE_S3_BUCKET = 'bundles';
    mockOther.isProd = false;
    mockIsAllowedOrigin.mockReturnValue(true);
    mockIsAppBlocksEnabled.mockResolvedValue(true);
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(true);
    mockTakeSubmitSlot.mockResolvedValue({ ok: true });
    mockSubmitVersion.mockReset();
    mockSubmitVersion.mockResolvedValue(SERVICE_RESULT);
  });

  it('405s a non-POST method', async () => {
    const res = makeRes();
    await invoke(makeReq({ method: 'GET' }), res);
    expect(res._status).toBe(405);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('401s when there is no session', async () => {
    mockSession.value = null;
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(401);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  // The authoring capability, as the CLI's token route judges it: App Assistant's testers are
  // authors, not moderators.
  it('submits for a non-moderator author, as that user', async () => {
    mockSession.value = AUTHOR;
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    expect(mockIsAppBlocksAuthorEnabled).toHaveBeenCalledWith({ user: AUTHOR.user });
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    expect(mockSubmitVersion.mock.calls[0][0].submittedByUserId).toBe(7);
    // Not a moderator: the service's owner gate applies to them.
    expect(mockSubmitVersion.mock.calls[0][0].submitterIsModerator).toBe(false);
    // An accepted editor may ship too: only a staff-account session is held to owner-only.
    expect(mockSubmitVersion.mock.calls[0][0].ownerOnly).toBe(false);
  });

  it('403s a signed-in user without the authoring capability, and submits nothing', async () => {
    mockSession.value = AUTHOR;
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(false);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(403);
    // The CLI route's refusal, word for word.
    expect(res._body).toEqual({ message: 'Apps are restricted to the Civitai team' });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
    expect(mockTakeSubmitSlot).not.toHaveBeenCalled();
  });

  it('403s an impersonated session before the author check, and submits nothing', async () => {
    mockSession.value = { ...AUTHOR, impersonatedBy: 5 };
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(403);
    expect(res._body).toEqual({
      error: 'impersonation_refused',
      message: "App versions can't be submitted while impersonating",
    });
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  describe('a moderator acting as a staff account', () => {
    const STAFF = {
      ...AUTHOR,
      impersonatedBy: 5,
      impExp: Date.now() + 30 * 60_000,
      impId: 'imp-1',
    };
    const audited = () =>
      dbMock.dbWrite.$executeRaw.mock.calls.flatMap((c) => c.slice(1).map(String));
    beforeEach(() => {
      mockEnv.STAFF_ACT_AS_MODERATORS = [5];
      mockEnv.STAFF_ACT_AS_ACCOUNTS = [7];
      mockBrake.mockResolvedValue(true);
      dbMock.dbWrite.$executeRaw.mockReset();
      dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
      mockSession.value = STAFF;
    });
    afterEach(() => {
      mockEnv.STAFF_ACT_AS_MODERATORS = [];
      mockEnv.STAFF_ACT_AS_ACCOUNTS = [];
    });

    it('submits for the account, audited first, with no moderator override', async () => {
      const res = makeRes();
      await invoke(makeReq({ body: { bundleBase64 } }), res);
      expect(res._status).toBe(200);
      expect(audited()).toContain('impersonated-owner-action:submit-version');
      // The hash joins the row to the PublishRequest, and so to the app and version.
      const sha = createHash('sha256').update(Buffer.from(bundleBase64, 'base64')).digest('hex');
      expect(audited().join(' ')).toContain(`"bundleSha256":"${sha}"`);
      expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
      expect(mockSubmitVersion.mock.calls[0][0]).toMatchObject({
        submittedByUserId: 7,
        submitterIsModerator: false,
        ownerOnly: true,
      });
    });

    it('a staff account that is itself a moderator still submits with no moderator override', async () => {
      mockSession.value = { ...STAFF, user: { ...STAFF.user, isModerator: true } };
      const res = makeRes();
      await invoke(makeReq({ body: { bundleBase64 } }), res);
      expect(res._status).toBe(200);
      expect(mockSubmitVersion.mock.calls[0][0]).toMatchObject({
        submitterIsModerator: false,
        ownerOnly: true,
      });
    });

    it('an audit row that does not land submits nothing', async () => {
      dbMock.dbWrite.$executeRaw.mockResolvedValue(0 as never);
      const res = makeRes();
      await invoke(makeReq({ body: { bundleBase64 } }), res);
      expect(res._status).toBe(503);
      expect(mockSubmitVersion).not.toHaveBeenCalled();
    });

    it.each([
      ['a moderator off the list', () => (mockEnv.STAFF_ACT_AS_MODERATORS = [])],
      ['an account off the list', () => (mockEnv.STAFF_ACT_AS_ACCOUNTS = [])],
      ['the brake off', () => mockBrake.mockResolvedValue(false)],
    ])('%s: refused, nothing audited or submitted', async (_n, arrange) => {
      arrange();
      const res = makeRes();
      await invoke(makeReq({ body: { bundleBase64 } }), res);
      expect(res._status).toBe(403);
      expect(res._body.error).toBe('impersonation_refused');
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
      expect(mockSubmitVersion).not.toHaveBeenCalled();
    });
  });

  it('403s a banned moderator, whatever the capability says', async () => {
    mockSession.value = { user: { id: 42, isModerator: true, bannedAt: new Date() } };
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(403);
    expect(res._body).toEqual({ message: 'Apps are restricted to the Civitai team' });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('403s an OAuth-client token (App Assistant’s own included): only the CLI route takes one', async () => {
    const res = makeRes();
    await invoke(
      makeReq({
        body: { bundleBase64 },
        headers: { authorization: 'Bearer test-oauth-token' },
        context: { subject: { type: 'oauth', id: 'client-1' }, tokenScope: 1n, apiKeyId: 3 },
      }),
      res
    );
    expect(res._status).toBe(403);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  // Personal API keys can't submit apps: any scope, Full included, is refused 403 with a message
  // pointing at `civitai login`, before the author gate and the service.
  it.each([
    ['Full', 33554431n],
    ['Full plus AppBlocksSubmit', 33554431n | (1n << 25n)],
  ])('403s a personal API key holding %s, and submits nothing', async (_, tokenScope) => {
    const res = makeRes();
    await invoke(
      makeReq({
        body: { bundleBase64 },
        headers: { authorization: 'Bearer personal-key' },
        context: {
          apiKeyType: 'User',
          subject: { type: 'apiKey', id: 3 },
          tokenScope,
          apiKeyId: 3,
        },
      }),
      res
    );
    expect(res._status).toBe(403);
    expect(res._body).toEqual({
      message: APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
    });
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  // A bearer header whose credential left no fields on the request is never read as a session.
  it('403s a bearer request whose credential is not recorded on the request', async () => {
    const res = makeRes();
    await invoke(
      makeReq({ body: { bundleBase64 }, headers: { authorization: 'Bearer some-key' } }),
      res
    );
    expect(res._status).toBe(403);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('lets the `civitai login` token submit', async () => {
    const res = makeRes();
    await invoke(
      makeReq({
        body: { bundleBase64 },
        headers: { authorization: 'Bearer cli-token' },
        context: {
          apiKeyType: 'Access',
          subject: { type: 'oauth', id: 'civitai-cli' },
          tokenScope: 1n | (1n << 25n),
          apiKeyId: 4,
        },
      }),
      res
    );
    expect(res._status).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    // A moderator on the token carries no moderator override, as on the CLI route.
    expect(mockSubmitVersion.mock.calls[0][0].submitterIsModerator).toBe(false);
  });

  it('counts the submit against the user, and 429s past the limit without submitting', async () => {
    mockTakeSubmitSlot.mockResolvedValue({
      ok: false,
      reason: 'limited',
      retryAfterSeconds: 37,
      used: 11,
      limit: 10,
    });
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(mockTakeSubmitSlot).toHaveBeenCalledWith('user:42', expect.objectContaining({ id: 42 }));
    expect(res._status).toBe(429);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '37');
    // A product allowance: the window's count against its 10 a minute.
    expect(res._body.rateLimit).toMatchObject({
      retryAfterSeconds: 37,
      id: 'apps.version-submits',
      kind: 'product',
      limit: 10,
      used: 11,
      remaining: 0,
      windowSeconds: 60,
    });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('503s (fails closed) when the rate limiter cannot be read', async () => {
    mockTakeSubmitSlot.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(503);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('503s when the appBlocks flag is off', async () => {
    mockIsAppBlocksEnabled.mockResolvedValue(false);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(503);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('403s a prod cross-origin POST and does not call the service (CSRF guard)', async () => {
    mockOther.isProd = true;
    mockIsAllowedOrigin.mockReturnValue(false);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(403);
    expect(res._body).toEqual({ message: 'Cross-origin request blocked' });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('lets a prod same-origin POST through to the service (CSRF guard)', async () => {
    mockOther.isProd = true;
    mockIsAllowedOrigin.mockReturnValue(true);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
  });

  it('412s when bundle storage is not configured', async () => {
    mockEnv.BUNDLE_S3_ENDPOINT = undefined;
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(412);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400s an invalid payload (empty bundleBase64)', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64: '' } }), res);
    expect(res._status).toBe(400);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400s a payload missing bundleBase64', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: {} }), res);
    expect(res._status).toBe(400);
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it("🔴 forwards the service's listing readiness (warn at submit) and still nothing of the diff", async () => {
    const listing = {
      approvalBlocked: true,
      missing: ['icon', 'cover'],
      nextStep:
        "Add an icon and a cover on your listing's Media tab before a moderator can approve it.",
      problems: [
        {
          code: 'missing-icon',
          label: 'Missing icon (required before publishing)',
          severity: 'blocking',
        },
        {
          code: 'no-screenshots',
          label: 'No screenshots (recommended, optional)',
          severity: 'advisory',
        },
      ],
    };
    mockSubmitVersion.mockResolvedValueOnce({ ...SERVICE_RESULT, listing });
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    expect(res._body).toEqual({
      publishRequestId: 'pr_1',
      slug: 'my-app',
      version: '1.0.0',
      status: 'pending',
      listing,
      storageMigrationWarnings: [],
      advisories: [],
    });
  });

  it('answers the service’s advisories, which never refuse the submit (the CLI prints advisories[].message)', async () => {
    const advisories = [
      {
        code: 'default-theme',
        message:
          "This app uses Civitai's default theme. A distinct accent helps it stand out in the store: https://developer.civitai.com/apps/guide/theming#give-your-app-its-own-look",
        docsUrl: 'https://developer.civitai.com/apps/guide/theming#give-your-app-its-own-look',
      },
    ];
    mockSubmitVersion.mockResolvedValueOnce({ ...SERVICE_RESULT, advisories });
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    expect(res._body).toMatchObject({ status: 'pending', advisories });
  });

  it('200s on success: decodes the bundle and calls the service with the moderator id', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    // Only the stable subset, as the CLI route answers: no diff against the approved version.
    expect(res._body).toEqual({
      publishRequestId: 'pr_1',
      slug: 'my-app',
      version: '1.0.0',
      status: 'pending',
      // The service answered no listing readiness: the field is still there, as null.
      listing: null,
      // Nor any schema-migration warning: the field is still there, empty.
      storageMigrationWarnings: [],
      advisories: [],
    });
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    const arg = mockSubmitVersion.mock.calls[0][0];
    expect(arg.submittedByUserId).toBe(42);
    // A moderator: may queue a version of any existing app (the service's owner gate).
    expect(arg.submitterIsModerator).toBe(true);
    expect(Buffer.isBuffer(arg.bundleBuffer)).toBe(true);
    expect((arg.bundleBuffer as Buffer).equals(Buffer.from('fake-zip-bytes'))).toBe(true);
  });

  it('403s an App Developer Terms refusal with its message, so the client does not offer a fix', async () => {
    mockSubmitVersion.mockRejectedValue(
      new AppDeveloperTermsNotAcceptedError(appDeveloperTermsRefusalMessage('https://civitai.com'))
    );
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(403);
    expect(res._body).toEqual({
      message: expect.stringContaining('https://civitai.com/apps/submit'),
    });
  });

  it('400s and surfaces the service error message', async () => {
    mockSubmitVersion.mockRejectedValue(new Error('bundle exceeds 50 MiB'));
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ message: 'bundle exceeds 50 MiB' });
  });

  it('🔴 a permission-hook refusal also returns the structured storageHookErrors', async () => {
    const { StorageHookRefusal } = await import('~/server/services/apps/storage-hooks');
    const problems = [
      {
        collection: 'cards',
        kind: 'write' as const,
        file: 'hooks/cards.js',
        reason: 'sha_mismatch' as const,
        expected: 'a'.repeat(64),
        actual: 'b'.repeat(64),
      },
    ];
    const refusal = new StorageHookRefusal(problems);
    mockSubmitVersion.mockRejectedValue(refusal);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ message: refusal.message, storageHookErrors: problems });
  });

  it('🔴 a stored-manifest extension refusal returns the structured storageExtendsErrors', async () => {
    const { StorageExtendsRefusal } = await import('~/server/services/apps/storage-extends');
    const problems = [{ collection: 'notes', reason: 'extends_chain' as const }];
    mockSubmitVersion.mockRejectedValue(new StorageExtendsRefusal(problems, ['notes chains']));
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      message: 'storage extends: notes chains',
      storageExtendsErrors: [{ collection: 'notes', reason: 'extends_chain' }],
    });
  });

  it('🔴 an extension the manifest validator refused returns storageExtendsErrors beside manifestErrors', async () => {
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    mockSubmitVersion.mockRejectedValue(
      new ManifestValidationRefusal(
        ['storage.collections.notes.extends: at most 4 collections may declare extends'],
        [{ collection: 'notes', reason: 'extends_limit' }]
      )
    );
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      message:
        'Invalid manifest: storage.collections.notes.extends: at most 4 collections may declare extends',
      manifestErrors: [
        'storage.collections.notes.extends: at most 4 collections may declare extends',
      ],
      storageExtendsErrors: [{ collection: 'notes', reason: 'extends_limit' }],
    });
  });

  it('a manifest refusal with no extension problem carries no storageExtendsErrors', async () => {
    const { ManifestValidationRefusal } = await import(
      '~/server/services/blocks/manifest-submit-validation'
    );
    mockSubmitVersion.mockRejectedValue(new ManifestValidationRefusal(['name must be a string']));
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._body).toEqual({
      message: 'Invalid manifest: name must be a string',
      manifestErrors: ['name must be a string'],
    });
  });

  it('🔴 a module-graph refusal returns 400 with the structured moduleGraphErrors', async () => {
    const { ModuleGraphRefusal } = await import('~/server/services/blocks/bundle-module-graph');
    const problems = [{ kind: 'bare-specifier' as const, importer: 'main.js', specifier: 'react' }];
    const refusal = new ModuleGraphRefusal(problems);
    mockSubmitVersion.mockRejectedValue(refusal);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ message: refusal.message, moduleGraphErrors: problems });
  });

  // ---------------------------------------------------------------------------
  // #4059 build provenance. The route's job is to pass the client's CLAIM
  // through unchanged and to reject a malformed one with a message that names
  // the field — a provenance rejection reported as "Invalid bundle payload"
  // sends the author hunting the zip.
  // ---------------------------------------------------------------------------
  const SHA = '4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3';

  it('passes sourceCommit + sourceDirty through to the service verbatim', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceCommit: SHA, sourceDirty: true } }), res);
    expect(res._status).toBe(200);
    const arg = mockSubmitVersion.mock.calls[0][0];
    expect(arg.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
    expect(arg.sourceDirty).toBe(true);
  });

  it('passes sdkFloorOverride through to the service verbatim', async () => {
    const sdkFloorOverride = [{ package: '@civitai/sdk', installed: '0.29.4', minimum: '0.40.1' }];
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sdkFloorOverride } }), res);
    expect(res._status).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].sdkFloorOverride).toEqual([
      { package: '@civitai/sdk', installed: '0.29.4', minimum: '0.40.1' },
    ]);
  });

  it('passes sourceDirty:false through as FALSE, not as absent', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceCommit: SHA, sourceDirty: false } }), res);
    expect(res._status).toBe(200);
    const arg = mockSubmitVersion.mock.calls[0][0];
    expect(arg.sourceDirty).toBe(false);
  });

  it('a submit with NO provenance still reaches the service with both undefined', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(200);
    const arg = mockSubmitVersion.mock.calls[0][0];
    expect(arg.sourceCommit).toBeUndefined();
    expect(arg.sourceDirty).toBeUndefined();
  });

  // 🔴 JSON `null` = UNKNOWN and must NOT 400 — pinned at the ROUTE as well as
  // at the schema, so the two surfaces cannot disagree in isolation.
  it('JSON null on both provenance fields is a 200 (UNKNOWN), reaching the service as undefined', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceCommit: null, sourceDirty: null } }), res);
    expect(res._status).toBe(200);
    expect(mockSubmitVersion).toHaveBeenCalledTimes(1);
    const arg = mockSubmitVersion.mock.calls[0][0];
    // undefined, NOT null — undefined is what makes Prisma omit the column.
    expect(arg.sourceCommit).toBeUndefined();
    expect(arg.sourceDirty).toBeUndefined();
    expect(arg.sourceCommit).not.toBeNull();
    expect(arg.sourceDirty).not.toBeNull();
  });

  it('JSON null on ONE field does not take a valid SIBLING down with it', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceCommit: SHA, sourceDirty: null } }), res);
    expect(res._status).toBe(200);
    const arg = mockSubmitVersion.mock.calls[0][0];
    expect(arg.sourceCommit).toBe('4f3a9c2e17b06d85fa1c39e470b28d6ac519e0f3');
    expect(arg.sourceDirty).toBeUndefined();
  });

  it('400s a malformed sourceCommit with a message NAMING the field, and never submits', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceCommit: 'not-a-sha' } }), res);
    expect(res._status).toBe(400);
    expect((res._body as { message: string }).message).toContain('sourceCommit');
    // 🔴 The rejection must NOT be reported as a bundle problem.
    expect((res._body as { message: string }).message).not.toBe('Invalid bundle payload');
    // And it is a rejection, not a silent drop.
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400s an UPPERCASE sourceCommit (lowercase 40-hex only)', async () => {
    const res = makeRes();
    await invoke(
      makeReq({ body: { bundleBase64, sourceCommit: '4F3A9C2E17B06D85FA1C39E470B28D6AC519E0F3' } }),
      res
    );
    expect(res._status).toBe(400);
    expect((res._body as { message: string }).message).toContain('sourceCommit');
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400s a non-boolean sourceDirty with a message NAMING the field', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, sourceDirty: 'true' } }), res);
    expect(res._status).toBe(400);
    expect((res._body as { message: string }).message).toContain('sourceDirty');
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('BUNDLE rejections keep the exact legacy message (unchanged by #4059)', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64: '' } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ message: 'Invalid bundle payload' });

    const res2 = makeRes();
    await invoke(makeReq({ body: {} }), res2);
    expect(res2._status).toBe(400);
    expect(res2._body).toEqual({ message: 'Invalid bundle payload' });
  });
});

describe('POST /api/blocks/submit-version — staff platform updates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.value = MOD;
    mockEnv.BUNDLE_S3_ENDPOINT = 'https://s3.example';
    mockEnv.BUNDLE_S3_BUCKET = 'bundles';
    mockOther.isProd = false;
    mockIsAllowedOrigin.mockReturnValue(true);
    mockIsAppBlocksEnabled.mockResolvedValue(true);
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(true);
    mockTakeSubmitSlot.mockResolvedValue({ ok: true });
    mockSubmitVersion.mockReset();
    mockSubmitVersion.mockResolvedValue(SERVICE_RESULT);
  });

  it('🔴 a bundle missing an unshipped update answers 409 platform_update_missing with the updates', async () => {
    const { PlatformUpdateMissingRefusal } = await import(
      '~/server/services/blocks/platform-update-bundle-check'
    );
    const missing = [
      {
        id: 'apu_1',
        reason: 'Fix the deprecated SDK call',
        by: 'mod-jane',
        paths: ['src/a.ts'],
        commitSha: 'c'.repeat(40),
        baseCommitSha: 'a'.repeat(40),
      },
    ];
    const refusal = new PlatformUpdateMissingRefusal(missing);
    mockSubmitVersion.mockRejectedValue(refusal);
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), res);
    expect(res._status).toBe(409);
    expect(res._body).toEqual({
      message: refusal.message,
      code: 'platform_update_missing',
      // The owner reads the official sender, never the staff member's username.
      details: { updates: [{ ...missing[0], by: 'CivitaiOfficial (App Assistant)' }] },
    });
  });

  it('passes allowUnmergedPlatformUpdate through to the service; absent stays absent', async () => {
    await invoke(makeReq({ body: { bundleBase64, allowUnmergedPlatformUpdate: true } }), makeRes());
    expect(mockSubmitVersion.mock.calls[0][0].allowUnmergedPlatformUpdate).toBe(true);
    await invoke(makeReq({ body: { bundleBase64 } }), makeRes());
    expect(mockSubmitVersion.mock.calls[1][0].allowUnmergedPlatformUpdate).toBeUndefined();
  });

  // Release notes: an optional `changelog` reaches the service, which screens and stores it.
  it("passes the developer's changelog through to the service; absent stays absent", async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, changelog: 'Adds a gallery view.' } }), res);
    expect(res._status).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].changelog).toBe('Adds a gallery view.');
    const second = makeRes();
    await invoke(makeReq({ body: { bundleBase64 } }), second);
    expect(second._status).toBe(200);
    expect(mockSubmitVersion.mock.calls[1][0].changelog).toBeUndefined();
  });

  // A notes file saved as UTF-16 sends NULs, which a Postgres text column refuses (a 500).
  it('strips NUL characters from the changelog before it reaches the service', async () => {
    const res = makeRes();
    await invoke(
      makeReq({ body: { bundleBase64, changelog: 'F\u0000i\u0000x\u0000e\u0000s' } }),
      res
    );
    expect(res._status).toBe(200);
    expect(mockSubmitVersion.mock.calls[0][0].changelog).toBe('Fixes');
  });

  it('400s a changelog over 2000 characters with a message naming the field, and never submits', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, changelog: 'y'.repeat(2001) } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      message: 'Invalid submit payload: changelog must be a string of at most 2000 characters',
    });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });

  it('400s a non-boolean allowUnmergedPlatformUpdate with a message naming the field', async () => {
    const res = makeRes();
    await invoke(makeReq({ body: { bundleBase64, allowUnmergedPlatformUpdate: 'yes' } }), res);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      message: 'Invalid submit payload: allowUnmergedPlatformUpdate must be a boolean',
    });
    expect(mockSubmitVersion).not.toHaveBeenCalled();
  });
});
