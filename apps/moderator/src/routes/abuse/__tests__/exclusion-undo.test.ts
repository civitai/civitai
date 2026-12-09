import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Lifting a reaction-abuse exclusion: by an `fp` verdict on the run page, by the card's "Undo
 * exclusion", and by User Lookup's panel. The main app is faked at `fetch`, so the request this app
 * actually sends — path, action, actor — is what gets asserted.
 */

const { getAbuseRun, recordAbuseVerdict, canAccess } = vi.hoisted(() => ({
  getAbuseRun: vi.fn(),
  recordAbuseVerdict: vi.fn(),
  canAccess: vi.fn(() => true),
}));

vi.mock('$env/dynamic/private', () => ({
  env: { WEBHOOK_TOKEN: 'test-token', CIVITAI_APP_URL: 'https://main.test' },
}));
vi.mock('$lib/server/abuse-detection.service', () => ({
  getAbuseRun,
  getAbuseFindings: vi.fn(),
  getAbuseVerdictSummary: vi.fn(),
  getAbuseFindingsForUser: vi.fn(),
  recordAbuseVerdict,
}));
vi.mock('$lib/server/access', () => ({ canAccess }));
vi.mock('$app/server', () => ({ getRequestEvent: () => ({ locals: {} }) }));
// The route's import graph reaches `$lib/server/db`, which demands a connection string at import.
vi.mock('$lib/server/db', () => ({ dbRead: {}, dbWrite: {} }));

const { actions } = await import('../[runId]/+page.server');
const { POST: panelUndo } = await import(
  '../../api/user-abuse-findings/[userId]/undo-exclusion/+server'
);

/** The main app's `/api/admin/reaction-abuse`, holding the set of excluded accounts. */
const mainApp = {
  excluded: new Set<number>(),
  listFails: false,
  unexcludeFails: new Set<number>(),
  unexcludeBodies: [] as Record<string, unknown>[],
};

const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
  expect(url).toMatch(/^https:\/\/main\.test\/api\/admin\/reaction-abuse\?token=test-token$/);
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  if (body.action === 'list') {
    if (mainApp.listFails) return Response.json({ error: 'Request failed' }, { status: 500 });
    return Response.json({
      count: mainApp.excluded.size,
      excluded: [...mainApp.excluded].map((userId) => ({ userId, reason: 'r', updatedAt: 'x' })),
    });
  }
  if (body.action === 'unexclude') {
    mainApp.unexcludeBodies.push(body);
    const [userId] = body.userIds as number[];
    if (mainApp.unexcludeFails.has(userId))
      return Response.json({ error: 'Request failed' }, { status: 500 });
    mainApp.excluded.delete(userId);
    return Response.json({ unexcluded: 1, userIds: [userId], auditRecorded: true });
  }
  throw new Error(`unexpected action ${String(body.action)}`);
});

const MOD = { id: 77, username: 'mod-a' };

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
  mainApp.unexcludeFails = new Set();
  mainApp.unexcludeBodies = [];
  fakeFetch.mockClear();
  getAbuseRun.mockReset();
  recordAbuseVerdict.mockReset();
  canAccess.mockClear();
  vi.stubGlobal('fetch', fakeFetch);
  canAccess.mockReturnValue(true);
  getAbuseRun.mockResolvedValue({ id: 4, detector: 'reaction-abuse' });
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

    expect(fakeFetch).not.toHaveBeenCalled();
    expect(out.exclusion).toEqual({ state: 'none' });
  });

  it("fp on another detector's finding never lifts it", async () => {
    getAbuseRun.mockResolvedValue({ id: 4, detector: 'bot-account-detection' });

    await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('sends nothing for an account that is not excluded', async () => {
    recordAbuseVerdict.mockResolvedValue({ updated: 1, groupKey: null, userIds: [999] });

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'none' });
  });

  it('keeps the verdict and reports the exclusion still active when the lift fails', async () => {
    mainApp.unexcludeFails.add(501);

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.success).toBe(true);
    expect(recordAbuseVerdict).toHaveBeenCalledOnce();
    expect(mainApp.excluded.has(501)).toBe(true);
    expect(out.exclusion).toMatchObject({ state: 'done', cleared: [], failed: [{ userId: 501 }] });
  });

  it('sends no unexclude and reports unknown when the exclusion list cannot be read', async () => {
    mainApp.listFails = true;

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(out.success).toBe(true);
    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'unknown' });
  });

  it('reports unknown, not "not excluded", when the list is capped and the account is not in it', async () => {
    mainApp.excluded = new Set(Array.from({ length: 5000 }, (_, i) => 10_000 + i));

    const out = await runAction('verdict', { findingId: '9', verdict: 'fp' });

    expect(unexcludeCalls()).toEqual([]);
    expect(out.exclusion).toEqual({ state: 'unknown' });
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

  it('surfaces a failed call instead of claiming success', async () => {
    mainApp.unexcludeFails.add(502);

    const out = await runAction('undoExclusion', { userId: '502' });

    expect(out.exclusion).toMatchObject({ cleared: [], failed: [{ userId: 502 }] });
  });
});

describe("User Lookup's undo endpoint", () => {
  const post = (opts: { user?: typeof MOD | null; contentType?: string } = {}) =>
    panelUndo({
      params: { userId: '501' },
      locals: { user: opts.user === undefined ? MOD : opts.user },
      request: new Request('https://moderator.example/api/user-abuse-findings/501/undo-exclusion', {
        method: 'POST',
        headers: { 'content-type': opts.contentType ?? 'application/json' },
        body: '{}',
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

  it('refuses a caller without the /abuse grant', async () => {
    canAccess.mockReturnValue(false);

    expect(await statusOf(post())).toBe(403);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('refuses a caller with no session', async () => {
    expect(await statusOf(post({ user: null }))).toBe(403);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('refuses a form-encoded post', async () => {
    expect(await statusOf(post({ contentType: 'text/plain' }))).toBe(415);
    expect(fakeFetch).not.toHaveBeenCalled();
  });
});
