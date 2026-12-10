import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Lifting a reaction-abuse exclusion: by an `fp` verdict on the run page, by the card's "Undo
 * exclusion", and by User Lookup's panel. The main app is faked at `fetch`, so the request this app
 * actually sends — path, action, actor — is what gets asserted.
 */

const { getAbuseRun, getAbuseFindings, recordAbuseVerdict, isUserInRun, canAccess } = vi.hoisted(
  () => ({
    getAbuseRun: vi.fn(),
    getAbuseFindings: vi.fn(),
    recordAbuseVerdict: vi.fn(),
    isUserInRun: vi.fn(),
    canAccess: vi.fn(() => true),
  })
);

vi.mock('$env/dynamic/private', () => ({
  env: { WEBHOOK_TOKEN: 'test-token', CIVITAI_APP_URL: 'https://main.test' },
}));
vi.mock('$lib/server/abuse-detection.service', () => ({
  getAbuseRun,
  getAbuseFindings,
  getAbuseVerdictSummary: vi.fn(async () => null),
  getAbuseFindingsForUser: vi.fn(),
  isUserInRun,
  recordAbuseVerdict,
}));
vi.mock('$lib/server/access', () => ({ canAccess }));
vi.mock('$app/server', () => ({ getRequestEvent: () => ({ locals: {} }) }));
// The route's import graph reaches `$lib/server/db`, which demands a connection string at import.
vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));

const { actions, load } = await import('../[runId]/+page.server');
const { POST: panelUndo } = await import(
  '../../api/user-abuse-findings/[userId]/undo-exclusion/+server'
);

/** The main app's `/api/admin/reaction-abuse`, holding the set of excluded accounts. */
const mainApp = {
  excluded: new Set<number>(),
  listFails: false,
  /** Account → the status the main app answers its `unexclude` with: 403 refuses, 500 is a lost
   *  response that may have written. */
  unexcludeFails: new Map<number, number>(),
  /** Account → when the main app says it was excluded; `OLD_EXCLUSION` when unset. */
  excludedAt: new Map<number, string>(),
  /** What the main app reports back: rows written, and whether its audit row was confirmed. */
  unexcludeReply: { unexcluded: 1, auditRecorded: true },
  unexcludeBodies: [] as Record<string, unknown>[],
};

const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
  expect(url).toMatch(/^https:\/\/main\.test\/api\/admin\/reaction-abuse\?token=test-token$/);
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  if (body.action === 'list') {
    if (mainApp.listFails) return Response.json({ error: 'Request failed' }, { status: 500 });
    return Response.json({
      count: mainApp.excluded.size,
      excluded: [...mainApp.excluded].map((userId) => ({
        userId,
        reason: 'r',
        updatedAt: mainApp.excludedAt.get(userId) ?? OLD_EXCLUSION,
      })),
    });
  }
  if (body.action === 'unexclude') {
    mainApp.unexcludeBodies.push(body);
    const [userId] = body.userIds as number[];
    const failStatus = mainApp.unexcludeFails.get(userId);
    if (failStatus) return Response.json({ error: 'Request failed' }, { status: failStatus });
    mainApp.excluded.delete(userId);
    return Response.json({ ...mainApp.unexcludeReply, userIds: [userId] });
  }
  throw new Error(`unexpected action ${String(body.action)}`);
});

const MOD = { id: 77, username: 'mod-a' };
/** The run under review was reported at RUN_RECEIVED; exclusions default to before it. */
const RUN_RECEIVED = new Date('2026-06-01T00:00:00Z');
const OLD_EXCLUSION = '2026-05-31 23:00:00';

type Out = { status?: number; data?: Record<string, unknown> } & Record<string, unknown>;
const runAction = (name: 'verdict' | 'undoExclusion', fields: Record<string, string>) =>
  (actions as unknown as Record<string, (e: unknown) => Promise<Out>>)[name]({
    request: new Request('https://moderator.example/abuse/4', {
      method: 'POST',
      body: new URLSearchParams(fields),
    }),
    params: { runId: '4' },
    locals: { user: MOD },
  });

const unexcludeCalls = () => mainApp.unexcludeBodies;

beforeEach(() => {
  mainApp.excluded = new Set([501, 502]);
  mainApp.listFails = false;
  mainApp.unexcludeFails = new Map();
  mainApp.excludedAt = new Map();
  mainApp.unexcludeReply = { unexcluded: 1, auditRecorded: true };
  mainApp.unexcludeBodies = [];
  fakeFetch.mockClear();
  getAbuseRun.mockReset();
  recordAbuseVerdict.mockReset();
  canAccess.mockClear();
  isUserInRun.mockReset();
  isUserInRun.mockResolvedValue(true);
  vi.stubGlobal('fetch', fakeFetch);
  canAccess.mockReturnValue(true);
  getAbuseRun.mockResolvedValue({ id: 4, detector: 'reaction-abuse', receivedAt: RUN_RECEIVED });
  recordAbuseVerdict.mockResolvedValue({ updated: 1, groupKey: null, userIds: [501] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe('an fp verdict on a reaction-abuse finding', () => {
  it('lifts the exclusion, naming the acting moderator', async () => {
    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls()).toEqual([
      { action: 'unexclude', userIds: [501], actorUserId: MOD.id },
    ]);
    expect(mainApp.excluded.has(501)).toBe(false);
    expect(out.exclusion).toEqual({
      state: 'done',
      cleared: [501],
      failed: [],
      uncertain: [],
      unchecked: [],
      laterExclusion: [],
      warning: undefined,
    });
  });

  it('lifts every excluded member of a ruled cluster, and only those', async () => {
    recordAbuseVerdict.mockResolvedValue({ updated: 3, groupKey: 'g', userIds: [501, 502, 503] });

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls().map((b) => b.userIds)).toEqual([[501], [502]]);
    expect(out.exclusion).toMatchObject({ state: 'done', cleared: [501, 502] });
  });

  it.each(['tp', 'skip'])('%s never lifts it', async (verdict) => {
    const out = await runAction('verdict', { findingId: '9', verdict });

    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'none' });
  });

  it('tp says when a ruled account is not excluded, and never lifts or re-excludes', async () => {
    mainApp.excluded = new Set([502]);
    recordAbuseVerdict.mockResolvedValue({ updated: 2, groupKey: 'g', userIds: [501, 502] });

    const out = await runAction('verdict', { findingId: '9', verdict: 'tp' });

    expect(out.notExcluded).toEqual([501]);
    expect(unexcludeCalls()).toEqual([]);
  });

  it('tp says the state is unknown (null) when the exclusion list cannot be read', async () => {
    mainApp.listFails = true;

    const out = await runAction('verdict', { findingId: '9', verdict: 'tp' });

    expect(out.notExcluded).toBeNull();
    expect(unexcludeCalls()).toEqual([]);
  });

  it('refuses the card undo with a message when run membership cannot be read', async () => {
    isUserInRun.mockRejectedValue(new Error('db down'));

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.status).toBe(503);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('lifts a same-run exclusion but leaves one a later run applied', async () => {
    recordAbuseVerdict.mockResolvedValue({ updated: 2, groupKey: 'g', userIds: [501, 502] });
    // Within the margin after the run was reported: this run's own exclusion.
    mainApp.excludedAt.set(501, '2026-06-01 00:30:00');
    // A day later: later evidence.
    mainApp.excludedAt.set(502, '2026-06-02 00:00:00');

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls().map((b) => b.userIds)).toEqual([[501]]);
    expect(out.exclusion).toMatchObject({ cleared: [501], laterExclusion: [502] });
  });

  it('lifts an exclusion written exactly at the margin, not one a second after', async () => {
    // FP_EVIDENCE_MARGIN_MS in [runId]/+page.server.ts. Moderation lead ruling (civitai/civitai#12174):
    // an fp lifts exclusions written at or before run.receivedAt + 1h.
    recordAbuseVerdict.mockResolvedValue({ updated: 2, groupKey: 'g', userIds: [501, 502] });
    mainApp.excludedAt.set(501, '2026-06-01 01:00:00');
    mainApp.excludedAt.set(502, '2026-06-01 01:00:01');

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.exclusion).toMatchObject({ cleared: [501], laterExclusion: [502] });
  });

  it('reports an fp lift unknown, not "none", when the step after the verdict throws', async () => {
    getAbuseRun.mockRejectedValue(new Error('db down'));

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.exclusion).toEqual({ state: 'unknown' });
    expect(out.notExcluded).toEqual([]);
    expect(unexcludeCalls()).toEqual([]);
  });

  it('reports a tp exclusion state unknown when the step after the verdict throws', async () => {
    getAbuseRun.mockRejectedValue(new Error('db down'));

    const out = await runAction('verdict', { findingId: '9', verdict: 'tp' });

    expect(out.notExcluded).toBeNull();
    expect(out.exclusion).toEqual({ state: 'none' });
  });

  it('leaves an exclusion of unknown time for the explicit undo', async () => {
    mainApp.excludedAt.set(501, 'not a time');

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toMatchObject({ cleared: [], laterExclusion: [501] });
  });

  it('the explicit undo lifts a later-run exclusion', async () => {
    mainApp.excludedAt.set(502, '2026-06-02 00:00:00');

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.exclusion).toMatchObject({ cleared: [502], laterExclusion: [] });
  });

  it("fp on another detector's finding never lifts it", async () => {
    getAbuseRun.mockResolvedValue({
      id: 4,
      detector: 'bot-account-detection',
      receivedAt: RUN_RECEIVED,
    });

    await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('sends nothing for an account that is not excluded', async () => {
    recordAbuseVerdict.mockResolvedValue({ updated: 1, groupKey: null, userIds: [999] });

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'none' });
  });

  it('keeps the verdict and reports the exclusion still active when the lift is refused', async () => {
    mainApp.unexcludeFails.set(501, 403);

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.success).toBe(true);
    expect(recordAbuseVerdict).toHaveBeenCalledOnce();
    expect(mainApp.excluded.has(501)).toBe(true);
    expect(out.exclusion).toMatchObject({
      state: 'done',
      cleared: [],
      failed: [{ userId: 501 }],
      uncertain: [],
    });
  });

  it('reports the outcome unknown, not "still active", when the response was lost', async () => {
    mainApp.unexcludeFails.set(501, 500);

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.success).toBe(true);
    expect(out.exclusion).toMatchObject({
      state: 'done',
      cleared: [],
      failed: [],
      uncertain: [501],
    });
  });

  it('sends no unexclude and reports unknown when the exclusion list cannot be read', async () => {
    mainApp.listFails = true;

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.success).toBe(true);
    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'unknown' });
  });

  it('on a capped list, lifts the accounts it names and reports the rest unchecked', async () => {
    const { REACTION_EXCLUSION_LIST_LIMIT } = await import('$lib/server/reaction-exclusion');
    mainApp.excluded = new Set([
      501,
      ...Array.from({ length: REACTION_EXCLUSION_LIST_LIMIT - 1 }, (_, i) => 10_000 + i),
    ]);
    recordAbuseVerdict.mockResolvedValue({ updated: 2, groupKey: 'g', userIds: [501, 503] });

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls().map((b) => b.userIds)).toEqual([[501]]);
    expect(out.exclusion).toMatchObject({ state: 'done', cleared: [501], unchecked: [503] });
  });
});

describe('the run page load', () => {
  const runLoad = async () =>
    (await (load as unknown as (e: unknown) => Promise<Record<string, unknown>>)({
      params: { runId: '4' },
    })) as { excludedUserIds: number[] | null; exclusionUncheckedIds: number[] };

  beforeEach(() => {
    getAbuseFindings.mockResolvedValue({
      findings: [{ userId: 501 }, { userId: 503 }],
      truncated: false,
    });
  });

  it('names the reported accounts that are excluded now', async () => {
    const out = await runLoad();
    expect(out.excludedUserIds).toEqual([501]);
    expect(out.exclusionUncheckedIds).toEqual([]);
  });

  it('says the state is unknown (null, not empty) when the list cannot be read', async () => {
    mainApp.listFails = true;
    expect((await runLoad()).excludedUserIds).toBeNull();
  });

  it("asks nothing of the main app for another detector's run", async () => {
    getAbuseRun.mockResolvedValue({ id: 4, detector: 'other', receivedAt: RUN_RECEIVED });
    expect((await runLoad()).excludedUserIds).toEqual([]);
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});

describe('the run page "Undo exclusion"', () => {
  it('lifts it, naming the acting moderator', async () => {
    const out = await runAction('undoExclusion', { userId: '502' });

    expect(unexcludeCalls()).toEqual([
      { action: 'unexclude', userIds: [502], actorUserId: MOD.id },
    ]);
    expect(out.exclusion).toMatchObject({ state: 'done', cleared: [502] });
  });

  it('refuses a moderator without the /abuse grant before calling the main app', async () => {
    canAccess.mockReturnValue(false);

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(canAccess).toHaveBeenCalledWith(MOD, '/abuse');
    expect(out.status).toBe(403);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('treats an unconfirmed write as a failure', async () => {
    mainApp.unexcludeReply = { unexcluded: 0, auditRecorded: true };

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.exclusion).toMatchObject({ cleared: [], failed: [{ userId: 502 }] });
  });

  it('lifts it but warns when the audit row is not confirmed', async () => {
    mainApp.unexcludeReply = { unexcluded: 1, auditRecorded: false };

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.exclusion).toMatchObject({
      cleared: [502],
      failed: [],
      warning: expect.stringMatching(/log entry/),
    });
  });

  it('refuses an account this run did not report, before calling the main app', async () => {
    isUserInRun.mockResolvedValue(false);

    const out = await runAction('undoExclusion', { userId: '999' });

    expect(isUserInRun).toHaveBeenCalledWith(4, 999);
    expect(out.status).toBe(400);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('refuses with 409 when the account is no longer excluded, sending nothing', async () => {
    mainApp.excluded.clear();

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.status).toBe(409);
    expect(unexcludeCalls()).toEqual([]);
  });

  it('ignores an actorUserId in the form and names the session moderator', async () => {
    await runAction('undoExclusion', { userId: '502', actorUserId: '1' });

    expect(unexcludeCalls()).toEqual([
      { action: 'unexclude', userIds: [502], actorUserId: MOD.id },
    ]);
  });

  it('surfaces a failed call instead of claiming success', async () => {
    mainApp.unexcludeFails.set(502, 403);

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.exclusion).toMatchObject({ cleared: [], failed: [{ userId: 502 }] });
  });
});

describe("User Lookup's undo endpoint", () => {
  const post = (opts: { user?: typeof MOD | null; contentType?: string; body?: string } = {}) =>
    panelUndo({
      params: { userId: '501' },
      locals: { user: opts.user === undefined ? MOD : opts.user },
      request: new Request('https://moderator.example/api/user-abuse-findings/501/undo-exclusion', {
        method: 'POST',
        headers: { 'content-type': opts.contentType ?? 'application/json' },
        body: opts.body ?? '{}',
      }),
    } as never);

  const statusOf = async (p: unknown) => {
    try {
      await p;
      return 200;
    } catch (e) {
      return (e as { status: number }).status;
    }
  };

  it('lifts it, naming the acting moderator', async () => {
    const res = (await post()) as Response;

    expect(unexcludeCalls()).toEqual([
      { action: 'unexclude', userIds: [501], actorUserId: MOD.id },
    ]);
    expect(await res.json()).toMatchObject({ exclusion: { state: 'done', cleared: [501] } });
  });

  it('ignores an actorUserId in the body and names the session moderator', async () => {
    await post({ body: JSON.stringify({ actorUserId: 1 }) });

    expect(unexcludeCalls()).toEqual([
      { action: 'unexclude', userIds: [501], actorUserId: MOD.id },
    ]);
  });

  it('answers "none" rather than a refusal when the account is no longer excluded', async () => {
    mainApp.excluded.clear();
    const res = (await post()) as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exclusion: { state: 'none' } });
    expect(unexcludeCalls()).toEqual([]);
  });

  it('refuses a caller without the /abuse grant', async () => {
    canAccess.mockImplementation(((_user: unknown, path: string) => path !== '/abuse') as never);

    expect(await statusOf(post())).toBe(403);
    expect(canAccess).toHaveBeenCalledWith(MOD, '/abuse');
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('refuses a caller with no session', async () => {
    expect(await statusOf(post({ user: null }))).toBe(403);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('refuses a form-encoded post', async () => {
    expect(
      await statusOf(post({ contentType: 'application/x-www-form-urlencoded', body: 'a=1' }))
    ).toBe(415);
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});

describe('what the moderator is told', () => {
  it('never says "still active" for a lost response, and never claims success for one', async () => {
    const { exclusionMessage } = await import('$lib/reaction-exclusion');
    const note = exclusionMessage({
      state: 'done',
      cleared: [],
      failed: [],
      uncertain: [501],
      unchecked: [],
      laterExclusion: [],
    });
    expect(note?.tone).toBe('warn');
    expect(note?.text).toMatch(/Outcome unknown for account 501.*Reload/);
    expect(note?.text).not.toMatch(/still active|lifted/);
  });

  it('says "still active" for a refusal', async () => {
    const { exclusionMessage } = await import('$lib/reaction-exclusion');
    const note = exclusionMessage({
      state: 'done',
      cleared: [502],
      failed: [{ userId: 501, error: 'no' }],
      uncertain: [],
      unchecked: [],
      laterExclusion: [],
    });
    expect(note?.tone).toBe('warn');
    expect(note?.text).toMatch(
      /Exclusion lifted for 1 user\..*Exclusion still active for account 501/
    );
  });
});
