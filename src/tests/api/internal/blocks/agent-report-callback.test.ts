import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import type * as ImpersonationCheckService from '~/server/services/blocks/app-impersonation-check.service';
import type * as FliptClient from '~/server/flipt/client';

/**
 * AGENTIC MOD CODE-REVIEW (App Blocks P1) — POST
 * /api/internal/blocks/agent-report-callback:
 *   - per-review BEARER auth (not the shared HMAC) — bad/missing → 401
 *   - pipeline kill-switch → 503 (dark posture)
 *   - checkCallbackTimestamp replay window (enforce-if-present)
 *   - report shape validation + status passthrough (cost-capped persisted verbatim)
 *   - UPDATE guarded to status='running' — a torn-down/decided review is a no-op
 */

const {
  mockFlag,
  mockVerify,
  mockUpdateMany,
  mockFindFirst,
  mockImpersonation,
  mockRequestFindUnique,
  mockReportFindFirst,
  mockReleaseNotes,
} = vi.hoisted(() => ({
  // The on-site request's status, read after the report lands.
  mockRequestFindUnique: vi.fn(
    async (_args: unknown) =>
      ({ status: 'pending' } as {
        status: string;
      } | null)
  ),
  // Every report lookup but the release-notes one: the handler's newer-run check (where status
  // 'running') and the teardown's "did a review run" read. Tests steer it by `where.status`.
  mockReportFindFirst: vi.fn(
    async (_args: unknown) =>
      ({ id: 'arar_TEST' } as {
        id: string;
      } | null)
  ),
  // Connect lane: the running row's seeded sections, read before the update.
  mockFindFirst: vi.fn(async (_args: unknown) => null as Record<string, unknown> | null),
  mockImpersonation: vi.fn(async (_id: string) => 'checked'),
  // The release-notes check: its flag, the report that landed, the notes, and the stored result.
  mockReleaseNotes: {
    flag: false,
    reportFindFirst: vi.fn(async (_a: unknown) => null as { id: string } | null),
    notesFindUnique: vi.fn(async (_a: unknown) => null as Record<string, unknown> | null),
    kvUpsert: vi.fn(async (_a: unknown) => ({})),
  },
  mockFlag: { enabled: true },
  mockVerify: vi.fn((): { ok: boolean; publishRequestId?: string } => ({
    ok: true,
    publishRequestId: 'x',
  })),
  mockUpdateMany: vi.fn(async (_args: { where: unknown; data: any }) => ({ count: 1 })),
}));

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (h: unknown) => h }));
// The first-party auto-approve hook reads its brake first; off here, so a read is the hook running
// and nothing past it does (its rules and order are tested in its own suites).
const { mockAutoship } = vi.hoisted(() => ({ mockAutoship: vi.fn(async () => false) }));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksPipelineEnabled: vi.fn(async () => mockFlag.enabled),
  isFirstPartyAutoshipEnabled: mockAutoship,
}));
vi.mock('~/server/services/blocks/review-session', () => ({
  verifyAgentCallbackToken: mockVerify,
}));
vi.mock('~/server/services/blocks/app-impersonation-check.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImpersonationCheckService>()),
  runImpersonationCheckForRequest: mockImpersonation,
}));
vi.mock('~/server/db/client', () => ({
  dbRead: {
    appBlockPublishRequest: { findUnique: mockRequestFindUnique },
  },
  dbWrite: {
    appReviewAgentReport: {
      updateMany: mockUpdateMany,
      // The release-notes check orders by start (the newest report); the teardown's lookups do not.
      findFirst: (a: { orderBy?: unknown }) =>
        a?.orderBy ? mockReleaseNotes.reportFindFirst(a) : mockReportFindFirst(a),
    },
    // A version WITH a diff (the check is skipped without one): an on-site update, and a
    // listing revision whose name changed.
    appListingPublishRequest: {
      findFirst: mockFindFirst,
      findUnique: async () => ({ appListingId: 'apl_shadow_cb' }),
    },
    appListing: {
      findUnique: async (a: { where: { id: string } }) =>
        a.where.id === 'apl_shadow_cb'
          ? { name: 'Photo Sync 2', revisionOfId: 'apl_parent_cb' }
          : { name: 'Photo Sync', revisionOfId: null },
    },
    // The teardown reads `status` (steered by mockRequestFindUnique); the release-notes check
    // reads the rest.
    appBlockPublishRequest: {
      findUnique: async (a: unknown) => ({
        ...(await mockRequestFindUnique(a)),
        id: 'pubreq_cb_diff',
        slug: 'cb-app',
        bundleKey: '',
        forgejoCommitSha: null,
        fileSummary: { added: ['src/new.ts'], removed: [], changed: [] },
        manifestDiffSummary: { kind: 'update', added: [], removed: [], changed: [] },
      }),
    },
    appReleaseNote: { findUnique: mockReleaseNotes.notesFindUnique },
    keyValue: { upsert: mockReleaseNotes.kvUpsert },
  },
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => mockReleaseNotes.flag),
}));

import handler, {
  buildReportUpdate,
  persistedStatusFor,
} from '~/pages/api/internal/blocks/agent-report-callback';
import { AGENT_REVIEW_SECTIONS } from '~/shared/constants/agent-review-section.constants';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const PUBREQ = 'pubreq_0123456789ABCDEFGHJKMNPQRS';

function makeReqRes(body: string, opts: { method?: string; auth?: string } = {}) {
  const stream = Readable.from([Buffer.from(body)]) as unknown as NextApiRequest;
  stream.method = opts.method ?? 'POST';
  (stream as any).headers = { authorization: opts.auth ?? 'Bearer good.token' };
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    setHeader() {
      /* the handler sets headers the tests do not read */
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return {
    req: stream,
    res: res as unknown as NextApiResponse & { statusCode: number; body: any },
  };
}

const goodBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    publishRequestId: PUBREQ,
    status: 'complete',
    model: 'anthropic/claude',
    codeReview: { findings: [] },
    securityAudit: { high: 0 },
    scopeVerdicts: { 'apps:storage': 'ok' },
    summaryMd: '# Looks fine',
    tokenUsage: { input: 10, output: 20 },
    costUsd: 0.42,
    ...over,
  });

beforeEach(() => {
  mockReleaseNotes.flag = false;
  mockFlag.enabled = true;
  mockVerify.mockReturnValue({ ok: true, publishRequestId: PUBREQ });
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockRequestFindUnique.mockResolvedValue({ status: 'pending' });
  mockReportFindFirst.mockResolvedValue({ id: 'arar_TEST' });
});
afterEach(() => vi.clearAllMocks());

describe('persistedStatusFor / buildReportUpdate (pure)', () => {
  it('persists every runner status verbatim (cost-capped no longer collapses to failed)', () => {
    expect(persistedStatusFor('complete')).toBe('complete');
    expect(persistedStatusFor('failed')).toBe('failed');
    expect(persistedStatusFor('cost-capped')).toBe('cost-capped');
  });

  it('writes the provided structured fields + costUsd', () => {
    const data = buildReportUpdate(JSON.parse(goodBody()));
    expect(data).toMatchObject({
      status: 'complete',
      model: 'anthropic/claude',
      codeReview: { findings: [] },
      securityAudit: { high: 0 },
      scopeVerdicts: { 'apps:storage': 'ok' },
      tokenUsage: { input: 10, output: 20 },
      costUsd: 0.42,
    });
    expect(data.completedAt).toBeInstanceOf(Date);
  });

  it('persists cost-capped verbatim AND prepends a cost-cap marker to the summary', () => {
    const data = buildReportUpdate(JSON.parse(goodBody({ status: 'cost-capped' })));
    expect(data.status).toBe('cost-capped');
    expect(String(data.summaryMd)).toContain('cost cap');
  });

  it('drops a non-finite / negative costUsd', () => {
    expect(buildReportUpdate(JSON.parse(goodBody({ costUsd: -1 }))).costUsd).toBeUndefined();
    expect(buildReportUpdate(JSON.parse(goodBody({ costUsd: 'nope' }))).costUsd).toBeUndefined();
  });

  /**
   * 🔴 SEAM GUARD, NOT A COMPONENT GUARD — the writable section set vs the shared ledger.
   *
   * `AGENT_REVIEW_SECTIONS` now has four consumers (the request schema, the service that
   * builds the job, the renderer, and THIS writer). The writer's divergence is the silent
   * one: a fifth analysis wired through schema + service + UI but missed here would have
   * its results dropped on write, and every one of those surfaces would still test green
   * in isolation. So this pins the RELATIONSHIP — it fails when the set GROWS (a new ledger
   * section the writer ignores) and when the writer ACCEPTS a key the ledger does not list.
   *
   * 🔴 THE TWO HALVES ARE NOT EQUALLY STRONG, AND AN EARLIER DOCSTRING CLAIMED THEY WERE.
   * The growth half is universal: the body is built FROM the ledger, so any section the
   * writer ignores fails. The other half cannot be — a key the ledger does not contain is
   * never in a ledger-built fixture, so `writtenSections` equals the ledger by construction
   * and a hand-spelled branch for an UNPLANTED key survives. Measured: adding one for
   * `licenceAudit` left all 16 cases green. It is therefore a BATTERY, not a proof: the
   * decoys below cover a plausible fourth analysis, two near-misses of real section names,
   * and the two prototype members an adversarial body would reach for.
   *
   * A branch for a key outside the battery is not caught here, and the structural fact that
   * bounds it is narrower than "one assignment site": the ledger loop is the writer's only
   * COMPUTED-key write (`data[section]`). The other five writes are hardcoded non-section
   * keys — `status`/`completedAt` in the literal, then `model`, `tokenUsage`, `costUsd`,
   * `summaryMd` — so a hand-spelled `data.licenceAudit = …` is type-legal and adds a seventh
   * site that nothing structurally prevents. It is visible in review and nowhere else.
   *
   * ⚠️ AND THE SECOND HALF IS WIDER THAN "SECTION-SHAPED". `nonSection` is a closed literal
   * set, so the equality is an exact ledger of every column this writer may write — a new
   * NON-section column (`data.runnerVersion = …`) also turns it red, measured. That is
   * deliberate: `data` is handed to Prisma as a column map, so an unledgered column is the
   * same class of defect as an unledgered section. A legitimate new column means adding it to
   * `nonSection` in the same commit.
   *
   * ⚠️ The mutant that does survive is specifically a GUARDED branch for a key the
   * ledger-built fixture never plants (`if (body.licenceAudit) data.licenceAudit = …` never
   * fires ⇒ no key ⇒ green). An UNCONDITIONAL one is caught by the same set-equality.
   *
   * The body is built FROM the ledger rather than hand-spelled, which is what makes the
   * growth half automatic. Values are pairwise distinct AND distinct from any literal this
   * file asserts elsewhere, so a writer that hardcoded one key's value cannot survive.
   *
   * 🔴 MEASURED GREEN AT `origin/main` → A SEAM GUARD, NOT REGRESSION COVERAGE. Run against
   * the base (with this file and the ledger module copied in), it passes: the pre-change
   * writer spelled the same three keys as three `if`s, so it satisfies the ledger too. What
   * the change bought is that the two can no longer DIVERGE — which is a future defect, not
   * one anybody watched. Do not count it toward "the redesign is tested".
   */
  it('🔴 writes EXACTLY the shared ledger’s section keys — no more, no fewer', () => {
    const marker = (section: string) => ({ from: `ledger:${section}` });
    // The decoy battery. A plausible fourth analysis, two NEAR-MISSES of real section names
    // (the shape a typo takes), and the two prototype members an adversarial body reaches
    // for — none of which may reach the UPDATE `data`, because `data` is handed to Prisma as
    // a column map.
    const DECOYS = [
      'licenseAudit',
      'license_audit',
      'codeReviews',
      'scopeVerdict',
      '__proto__',
      'constructor',
    ] as const;

    // 🔴 BUILT THROUGH `JSON.parse`, NOT AS AN OBJECT LITERAL, because the handler's body
    // arrives that way and the two are not equivalent for this fixture: assigning
    // `obj.__proto__ = …` on a literal invokes the SETTER and replaces the prototype, so the
    // decoy would never become a key at all and the case would pass while testing nothing.
    // `JSON.parse` materialises it as an ordinary OWN property — which is exactly the shape
    // an adversarial request body has.
    // The JSON TEXT is assembled directly: round-tripping a literal through
    // `JSON.stringify` does not work either, because `payload.__proto__ = …` already went to
    // the setter and the key was never there to serialise.
    const members = [
      `"publishRequestId":${JSON.stringify(PUBREQ)}`,
      `"status":"complete"`,
      ...DECOYS.map((d) => `${JSON.stringify(d)}:${JSON.stringify({ from: `decoy:${d}` })}`),
      ...AGENT_REVIEW_SECTIONS.map((x) => `${JSON.stringify(x)}:${JSON.stringify(marker(x))}`),
    ];
    const body = JSON.parse(`{${members.join(',')}}`) as Record<string, unknown>;
    // The fixture must actually carry the hostile key as an own property, or the two
    // prototype decoys are decorative.
    expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(true);

    const data = buildReportUpdate(body);

    // Growth half: every ledger section is written, with ITS OWN value.
    for (const section of AGENT_REVIEW_SECTIONS) {
      expect(data[section], `ledger section \`${section}\` was not written`).toEqual(
        marker(section)
      );
    }
    // Shrink half: the written section-shaped keys are exactly the ledger's.
    const ledger = new Set<string>(AGENT_REVIEW_SECTIONS);
    const nonSection = new Set([
      'status',
      'completedAt',
      'model',
      'tokenUsage',
      'costUsd',
      'summaryMd',
    ]);
    const writtenSections = Object.keys(data).filter((k) => !nonSection.has(k));
    expect(new Set(writtenSections)).toEqual(ledger);
    for (const decoy of DECOYS) {
      // 🔴 OWN-PROPERTY, NOT `toBeUndefined()`. `data.__proto__` resolves to
      // `Object.prototype` through the chain, so a value check reports a hit for a key
      // nobody wrote — and `data.constructor` likewise. Presence is the question.
      expect(
        Object.prototype.hasOwnProperty.call(data, decoy),
        `decoy key \`${decoy}\` must not reach the column map`
      ).toBe(false);
    }
    // …and the writer did not swap the object's prototype on the way through.
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);

    // 🔴 POSITIVE CONTROL — a ledger that had gone empty would satisfy both halves above
    // while asserting nothing. Three is today's count; the bound is what matters.
    expect(AGENT_REVIEW_SECTIONS.length).toBeGreaterThanOrEqual(3);
  });

  /**
   * The carry-forward contract a TARGETED re-run depends on: a callback reporting on ONE
   * section must not blank the other two.
   *
   * 🔴 ALSO MEASURED GREEN AT `origin/main` → AN INVARIANT GUARD. The absent-key semantics
   * are unchanged by this PR and deliberately so; this pins them because the new targeted
   * re-run is the first caller that DEPENDS on them. `startAgentReview` step (d') copies the previous
   * report's untargeted sections forward precisely because this writer leaves an absent
   * key alone — so if that ever became "write null", a one-section retry would erase the
   * two analyses it did not re-run.
   */
  it('🔴 an ABSENT or NULL section is left alone — a one-section retry cannot blank the others', () => {
    const [first, ...rest] = AGENT_REVIEW_SECTIONS;
    const data = buildReportUpdate({
      publishRequestId: PUBREQ,
      status: 'complete',
      [first]: { only: 'this one ran' },
      // An explicit null is the runner's way of saying "no result", and must be treated
      // as absence rather than written as a NULL column value.
      ...(rest[0] ? { [rest[0]]: null } : {}),
    });
    expect(data[first]).toEqual({ only: 'this one ran' });
    for (const section of rest) {
      expect(data, `\`${section}\` must not be written at all`).not.toHaveProperty(section);
    }
    expect(rest.length, 'the fixture needs at least one untargeted section').toBeGreaterThan(0);
  });
});

describe('POST /api/internal/blocks/agent-report-callback', () => {
  it('405 on non-POST', async () => {
    const { req, res } = makeReqRes(goodBody(), { method: 'GET' });
    await handler(req, res);
    expect(res.statusCode).toBe(405);
  });

  it('400 on invalid JSON', async () => {
    const { req, res } = makeReqRes('{not json');
    await handler(req, res);
    expect(res.statusCode).toBe(400);
  });

  it('400 on an invalid publishRequestId', async () => {
    const { req, res } = makeReqRes(goodBody({ publishRequestId: 'nope' }));
    await handler(req, res);
    expect(res.statusCode).toBe(400);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('401 on a bad/missing bearer', async () => {
    mockVerify.mockReturnValue({ ok: false });
    const { req, res } = makeReqRes(goodBody(), { auth: 'Bearer wrong' });
    await handler(req, res);
    expect(res.statusCode).toBe(401);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('verifies the bearer is bound to the body publishRequestId', async () => {
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(mockVerify).toHaveBeenCalledWith('good.token', PUBREQ);
  });

  it('503 under the pipeline kill-switch (dark)', async () => {
    mockFlag.enabled = false;
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(503);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('401 on a stale timestamp', async () => {
    const { req, res } = makeReqRes(goodBody({ ts: 1 }));
    await handler(req, res);
    expect(res.statusCode).toBe(401);
  });

  it('400 on an unknown status', async () => {
    const { req, res } = makeReqRes(goodBody({ status: 'weird' }));
    await handler(req, res);
    expect(res.statusCode).toBe(400);
  });

  it('200 applied:true — writes the report to the running row', async () => {
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    const args = mockUpdateMany.mock.calls[0][0];
    expect(args.where).toEqual({ publishRequestId: PUBREQ, status: 'running' });
    expect(args.data.status).toBe('complete');
  });

  it('200 applied:false when there is no running row (torn down / decided)', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, applied: false });
  });

  it('🔴 runs the impersonation check for THIS request once the report has landed', async () => {
    const { req, res } = makeReqRes(goodBody({ status: 'failed' }));
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(mockImpersonation).toHaveBeenCalledTimes(1);
    expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ);
  });

  it('does not run the impersonation check when nothing was applied', async () => {
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(mockImpersonation).not.toHaveBeenCalled();
  });
});

describe('agent teardown once the report lands', () => {
  const tornDownWrites = () =>
    mockUpdateMany.mock.calls.filter(([a]) => a.data?.status === 'torn-down');

  it('🔴 tears the agent down when the request was already approved (a moderator re-run)', async () => {
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockImplementation(async (args: any) =>
      args?.where?.status === 'running' ? null : { id: 'arar_TEST' }
    );
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    // The report was stored first, as complete, and the teardown never overwrites it: it only
    // touches a row still `running`.
    expect(mockUpdateMany.mock.calls[0][0].data.status).toBe('complete');
    expect(tornDownWrites()).toHaveLength(1);
    expect(tornDownWrites()[0][0].where).toEqual({ publishRequestId: PUBREQ, status: 'running' });
  });

  it('🔴 leaves a newer run alone: a moderator re-ran after this report landed', async () => {
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockImplementation(async (args: any) =>
      args?.where?.status === 'running' ? { id: 'arar_NEWER' } : { id: 'arar_TEST' }
    );
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(tornDownWrites()).toHaveLength(0);
  });

  it('🔴 leaves the agent alone while a start of the same request holds the lock', async () => {
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockImplementation(async (args: any) =>
      args?.where?.status === 'running' ? null : { id: 'arar_TEST' }
    );
    // The start took the per-request lock and has not inserted its running row yet.
    redisMock.redis.set.mockImplementation(async (key: string) =>
      key.endsWith(`agent-review-request:${PUBREQ}`) ? null : 'OK'
    );
    try {
      const { req, res } = makeReqRes(goodBody());
      await handler(req, res);
      expect(res.body).toMatchObject({ ok: true, applied: true });
      expect(tornDownWrites()).toHaveLength(0);
      expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ);
    } finally {
      redisMock.redis.set.mockImplementation(async () => 'OK');
    }
  });

  it('tears down before the impersonation check, so a slow check cannot widen the window', async () => {
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockImplementation(async (args: any) =>
      args?.where?.status === 'running' ? null : { id: 'arar_TEST' }
    );
    const order: string[] = [];
    mockUpdateMany.mockImplementation(async (a) => {
      if (a.data?.status === 'torn-down') order.push('teardown');
      return { count: 1 };
    });
    mockImpersonation.mockImplementation(async () => {
      order.push('impersonation');
      return 'checked';
    });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(order).toEqual(['teardown', 'impersonation']);
  });

  it('🔴 a failed decided-request read still runs the impersonation check', async () => {
    mockRequestFindUnique.mockRejectedValue(new Error('db down'));
    const { req, res } = makeReqRes(goodBody());
    await expect(handler(req, res)).resolves.not.toThrow();
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ);
  });

  it('leaves a pending request alone (its decision tears the agent down)', async () => {
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(mockReportFindFirst).not.toHaveBeenCalled();
    expect(tornDownWrites()).toHaveLength(0);
  });
});

describe('the release-notes check runs after the report lands, in BOTH lanes', () => {
  const ALPR = 'alpr_0123456789ABCDEFGHJKMNPQRS';
  const NOTES = {
    developerNotes: 'Adds albums.',
    generatedNotes: null,
    generatedAt: null,
    editedByUserId: null,
    editedAt: null,
  };
  const storedFor = () =>
    mockReleaseNotes.kvUpsert.mock.calls.map(([a]) => (a as { where: { key: string } }).where.key);

  it.each([
    ['on-site', PUBREQ, 'arar_onsite_0001'],
    ['connect', ALPR, 'arar_connect_0002'],
  ])(
    '%s: a check result is stored against the report that just landed',
    async (_lane, id, reportId) => {
      mockReleaseNotes.flag = true;
      mockVerify.mockReturnValue({ ok: true, publishRequestId: id });
      mockFindFirst.mockResolvedValue({ id });
      mockReleaseNotes.reportFindFirst.mockResolvedValue({ id: reportId });
      mockReleaseNotes.notesFindUnique.mockResolvedValue({ publishRequestId: id, ...NOTES });
      const { req, res } = makeReqRes(goodBody({ publishRequestId: id }));
      await handler(req, res);
      expect(res.body).toMatchObject({ ok: true, applied: true });
      expect(mockReleaseNotes.reportFindFirst).toHaveBeenCalledWith({
        where: { publishRequestId: id },
        orderBy: { startedAt: 'desc' },
        select: { id: true },
      });
      expect(storedFor()).toEqual([`app-release-notes-check:${reportId}`]);
    }
  );

  it('🔴 the impersonation check is not held behind a slow release-notes check', async () => {
    mockReleaseNotes.flag = true;
    let release!: (v: { id: string }) => void;
    mockReleaseNotes.reportFindFirst.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      })
    );
    const { req, res } = makeReqRes(goodBody());
    const done = handler(req, res);
    await vi.waitFor(() => expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ));
    release({ id: 'arar_slow_0004' });
    await done;
  });

  it('a failing release-notes check does not stop the impersonation check', async () => {
    mockReleaseNotes.flag = true;
    mockReleaseNotes.reportFindFirst.mockRejectedValueOnce(new Error('primary unreachable'));
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ);
  });

  it('stores nothing while the flag is off', async () => {
    mockReleaseNotes.reportFindFirst.mockResolvedValue({ id: 'arar_off_0003' });
    mockReleaseNotes.notesFindUnique.mockResolvedValue({ publishRequestId: PUBREQ, ...NOTES });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(mockReleaseNotes.kvUpsert).not.toHaveBeenCalled();
  });
});

describe('the impersonation record is civitai-written only', () => {
  it('🔴 a runner-supplied securityAudit.impersonationCheck is dropped before the write', () => {
    const data = buildReportUpdate(
      JSON.parse(
        goodBody({
          securityAudit: {
            findings: [{ severity: 'low', title: 'x' }],
            impersonationCheck: { status: 'complete' },
          },
        })
      )
    );
    expect(data.securityAudit).toEqual({ findings: [{ severity: 'low', title: 'x' }] });
  });
});

describe('CONNECT lane (an alpr_ listing request)', () => {
  const ALPR = 'alpr_0123456789ABCDEFGHJKMNPQRS';
  const runnerBody = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      publishRequestId: ALPR,
      status: 'complete',
      scopeVerdicts: { scopes: [{ declared: 'offline_access ', sensitive: false }] },
      codeReview: { findings: [{ title: 'Offline access: not reachable' }] },
      summaryMd: 'Listing looks consistent.',
      ...over,
    });

  beforeEach(() => {
    mockVerify.mockReturnValue({ ok: true, publishRequestId: ALPR });
    mockFindFirst.mockResolvedValue({ id: ALPR });
  });

  it('accepts a listing request id and stores the runner output as sent — nothing merged in', async () => {
    const { req, res } = makeReqRes(runnerBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockFindFirst).toHaveBeenCalledWith({
      where: { id: ALPR, status: 'pending' },
      select: { id: true },
    });
    const { where, data } = mockUpdateMany.mock.calls[0][0] as { where: unknown; data: any };
    expect(where).toEqual({ publishRequestId: ALPR, status: 'running' });
    expect(data.scopeVerdicts).toEqual({
      scopes: [{ declared: 'offline_access ', sensitive: false }],
    });
    expect(data.summaryMd).toBe('Listing looks consistent.');
  });

  it('🔴 F2: a report for a request decided meanwhile is not stored; the row is torn down', async () => {
    mockFindFirst.mockResolvedValue(null);
    const { req, res } = makeReqRes(runnerBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, applied: false });
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const { where, data } = mockUpdateMany.mock.calls[0][0] as { where: unknown; data: any };
    expect(where).toEqual({ publishRequestId: ALPR, status: 'running' });
    expect(data.status).toBe('torn-down');
    // None of the runner's content was written.
    expect(data.scopeVerdicts).toBeUndefined();
    expect(data.summaryMd).not.toBe('Listing looks consistent.');
    expect(mockImpersonation).not.toHaveBeenCalled();
  });

  it('runs no impersonation check (it reads an on-site request a listing request is not)', async () => {
    const { req, res } = makeReqRes(runnerBody());
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    expect(mockImpersonation).not.toHaveBeenCalled();
  });

  it('an on-site report makes no listing re-check', async () => {
    mockVerify.mockReturnValue({ ok: true, publishRequestId: PUBREQ });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(mockFindFirst).not.toHaveBeenCalled();
    const { data } = mockUpdateMany.mock.calls[0][0] as { data: any };
    expect(data.summaryMd).toBe('# Looks fine');
  });

  it('still refuses an id that is neither shape', async () => {
    const { req, res } = makeReqRes(
      JSON.stringify({ publishRequestId: 'alpr_short', status: 'complete' })
    );
    await handler(req, res);
    expect(res.statusCode).toBe(400);
  });
});

describe('the first-party auto-approve hook (plan §2)', () => {
  it('🔴 on-site: runs once, only after the impersonation check has written', async () => {
    let release!: (v: string) => void;
    mockImpersonation.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      })
    );
    mockVerify.mockReturnValue({ ok: true, publishRequestId: PUBREQ });
    const { req, res } = makeReqRes(goodBody());
    const done = handler(req, res);
    await vi.waitFor(() => expect(mockImpersonation).toHaveBeenCalledWith(PUBREQ));
    expect(mockAutoship).not.toHaveBeenCalled();
    release('checked');
    await done;
    expect(mockAutoship).toHaveBeenCalledTimes(1);
  });

  it('🔴 a connect listing request never reaches it', async () => {
    const ALPR = 'alpr_0123456789ABCDEFGHJKMNPQRS';
    mockVerify.mockReturnValue({ ok: true, publishRequestId: ALPR });
    mockFindFirst.mockResolvedValue({ id: ALPR });
    const { req, res } = makeReqRes(goodBody({ publishRequestId: ALPR }));
    await handler(req, res);
    expect(res.body).toMatchObject({ ok: true, applied: true });
    expect(mockAutoship).not.toHaveBeenCalled();
  });

  it('🔴 a report that was not applied never reaches it', async () => {
    mockVerify.mockReturnValue({ ok: true, publishRequestId: PUBREQ });
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    const { req, res } = makeReqRes(goodBody());
    await handler(req, res);
    expect(res.body).toMatchObject({ applied: false });
    expect(mockAutoship).not.toHaveBeenCalled();
  });
});
