import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  AGENT_REPORT_LIST_LIMIT,
  listAgentReports,
} from '~/server/services/blocks/app-review-report.service';
import { agentReviewSummariesForRequests } from '~/server/services/blocks/publish-request.service';
import { checkAgentReviewBeforeApprove } from '~/server/services/blocks/publish-request-holds.service';
import {
  AGENT_REVIEW_FINDINGS_REFUSAL,
  AGENT_REVIEW_IMPERSONATION_PENDING_REFUSAL,
  AGENT_REVIEW_IMPERSONATION_REFUSAL,
  AGENT_REVIEW_OVERRIDE_REFUSAL,
  AGENT_REVIEW_RUNNING_REFUSAL,
} from '~/shared/utils/agent-review-approve-gate';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const OK = { findings: [] };
const RAN_AT = '2026-06-01T00:00:00.000Z';
/** The impersonation check's record, as `runImpersonationChecks` stores it. */
const checked = (status = 'complete', ranAt = RAN_AT) => ({
  impersonationCheck: { status, ranAt },
});
const AUDITED = { ...OK, ...checked() };
const REASON = 'reviewed the bundle by hand; the agent run hit a provider outage';

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE app_review_agent_reports (
      id text PRIMARY KEY,
      publish_request_id text NOT NULL,
      status text NOT NULL,
      started_at timestamptz NOT NULL,
      model text,
      completed_at timestamptz,
      cost_usd numeric(10, 6),
      code_review jsonb,
      security_audit jsonb,
      scope_verdicts jsonb
    );
    CREATE TABLE app_block_publish_requests (id text PRIMARY KEY, agent_review_override_reason text);
  `);
  // `undefined` in a slot stores SQL NULL; `null` stores JSON null.
  const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
  const row = (
    id: string,
    req: string,
    status: string,
    startedAt: string,
    sections: [unknown, unknown, unknown],
    costUsd: string | null = null,
    completedAt: string | null = startedAt
  ) =>
    h.prisma.$executeRaw`INSERT INTO app_review_agent_reports
      (id, publish_request_id, status, started_at, completed_at, cost_usd, code_review, security_audit, scope_verdicts)
      VALUES (${id}, ${req}, ${status}, ${new Date(startedAt)},
      ${completedAt && new Date(completedAt)}, ${costUsd}::numeric,
      ${json(sections[0])}::jsonb, ${json(sections[1])}::jsonb, ${json(sections[2])}::jsonb)`;
  await row('r1', 'clean', 'complete', '2026-01-01', [OK, AUDITED, OK]);
  await row('r2', 'audit-error', 'complete', '2026-01-01', [OK, { error: 'timeout' }, OK]);
  await row('r3', 'no-code-review', 'complete', '2026-01-01', [null, OK, OK]);
  await row('r4', 'running', 'running', '2026-01-01', [null, null, null]);
  await row('r5', 'newest-failed', 'complete', '2026-01-01', [OK, OK, OK]);
  await row('r6', 'newest-failed', 'failed', '2026-01-02', [null, null, null]);
  const NULL_ERROR = { findings: [], error: null };
  await row('r7', 'error-null', 'complete', '2026-01-01', [
    NULL_ERROR,
    { ...NULL_ERROR, ...checked() },
    NULL_ERROR,
  ]);
  await row('r8', 'sql-null', 'complete', '2026-01-01', [undefined, undefined, undefined]);
  await row('r9', 'not-object', 'complete', '2026-01-01', [OK, ['x'], OK]);
  const found = (...severities: unknown[]) => ({
    findings: severities.map((severity) => ({ severity })),
  });
  await row('f1', 'code-medium', 'complete', '2026-01-01', [found('low', 'medium'), OK, OK]);
  await row('f2', 'audit-high', 'complete', '2026-01-01', [OK, found('HIGH'), OK]);
  await row('f3', 'moderate', 'complete', '2026-01-01', [found('moderate'), OK, OK]);
  await row('f4', 'unrated', 'complete', '2026-01-01', [found(null), OK, OK]);
  await row('f5', 'low-only', 'complete', '2026-01-01', [
    found('low'),
    { ...found('info'), ...checked() },
    OK,
  ]);
  await row('f6', 'fixed', 'complete', '2026-01-01', [found('high'), OK, OK]);
  await row('f7', 'fixed', 'complete', '2026-01-02', [OK, AUDITED, OK]);
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  const recent = minutesAgo(1);
  const imp = (req: string, audit: unknown, completedAt: string | null) =>
    row(`i-${req}`, req, 'complete', minutesAgo(30), [OK, audit, OK], null, completedAt);
  await imp('imp-recent', OK, recent);
  await imp('imp-recent-finding', found('high'), recent);
  await imp('imp-old', OK, minutesAgo(10));
  await imp('imp-no-completion', AUDITED, null);
  await imp('imp-failed', { ...OK, ...checked('failed', recent) }, recent);
  await imp('imp-same-instant', { ...OK, ...checked('complete', recent) }, recent);
  await imp('imp-carried-recent', { ...OK, ...checked('complete', minutesAgo(20)) }, recent);
  await imp('imp-carried-old', { ...OK, ...checked('complete', minutesAgo(20)) }, minutesAgo(10));
  // listAgentReports: three runs out of start order, beside another request's newer run.
  await row('l2', 'listed', 'complete', '2026-02-02', [OK, OK, OK], '0.012500');
  await row('l1', 'listed', 'complete', '2026-02-01', [OK, { error: 'timeout' }, OK]);
  await row('l3', 'listed', 'running', '2026-02-03', [undefined, undefined, undefined]);
  await row('lx', 'other', 'complete', '2026-02-04', [OK, OK, OK]);
  for (let i = 0; i <= AGENT_REPORT_LIST_LIMIT; i++) {
    const day = String(1 + (i % 28)).padStart(2, '0');
    await row(`m${i}`, 'many', 'failed', `2026-03-${day}T${String(i % 24).padStart(2, '0')}:00Z`, [
      null,
      null,
      null,
    ]);
  }
});
afterAll(() => h?.stop());
beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
});

const check = (publishRequestId: string, overrideReason?: string) =>
  checkAgentReviewBeforeApprove(h.prisma, { publishRequestId, overrideReason });

// The approve gate: docs/features/app-blocks.md, "Agentic-review gate" (civitai/civitai#12029).
describe('checkAgentReviewBeforeApprove against real SQL', () => {
  it.each([
    ['every analysis produced a result', 'clean'],
    ['each analysis carries error: null', 'error-null'],
    ['every finding is low or info', 'low-only'],
    ['only an older report had a high finding', 'fixed'],
  ])('a complete report where %s clears with no reason', async (_l, id) => {
    await expect(check(id)).resolves.toEqual({ overrideReason: null });
  });

  it.each([
    ['an analysis recorded an error', 'audit-error'],
    ['an analysis slot is empty', 'no-code-review'],
    ['every analysis slot is SQL NULL', 'sql-null'],
    ['an analysis slot is not an object', 'not-object'],
    ['the newest report failed, though an older one is clean', 'newest-failed'],
    ['no report exists', 'none'],
  ])('🔴 %s: refused without a reason', async (_l, id) => {
    await expect(check(id)).rejects.toThrow(AGENT_REVIEW_OVERRIDE_REFUSAL);
  });

  it.each([
    ['a medium code-review finding', 'code-medium'],
    ['a high security-audit finding, whatever its case', 'audit-high'],
    ['a moderate finding', 'moderate'],
    ['a finding with no severity', 'unrated'],
  ])('🔴 a complete report with %s: refused without a reason, passes with one', async (_l, id) => {
    await expect(check(id)).rejects.toThrow(AGENT_REVIEW_FINDINGS_REFUSAL);
    await expect(check(id, '   too short   ')).rejects.toThrow(AGENT_REVIEW_FINDINGS_REFUSAL);
    await expect(check(id, REASON)).resolves.toEqual({ overrideReason: REASON });
  });

  it('a complete report with an errored analysis passes with a reason', async () => {
    await expect(check('audit-error', REASON)).resolves.toEqual({ overrideReason: REASON });
  });

  it.each([
    ['has not written its result yet', 'imp-recent'],
    ['has not written its result yet, beside a high finding', 'imp-recent-finding'],
    ['left only a record carried over from an earlier report', 'imp-carried-recent'],
  ])(
    '🔴 a report that just completed whose impersonation check %s: refused even with a reason',
    async (_l, id) => {
      await expect(check(id, REASON)).rejects.toThrow(AGENT_REVIEW_IMPERSONATION_PENDING_REFUSAL);
    }
  );

  it.each([
    ['never wrote a result', 'imp-old'],
    ['failed', 'imp-failed'],
    ['left only a carried-over record', 'imp-carried-old'],
    ['cannot be dated against the report', 'imp-no-completion'],
  ])('🔴 the impersonation check %s: refused without a reason, passes with one', async (_l, id) => {
    await expect(check(id)).rejects.toThrow(AGENT_REVIEW_IMPERSONATION_REFUSAL);
    await expect(check(id, REASON)).resolves.toEqual({ overrideReason: REASON });
  });

  it('a check recorded in the same millisecond the report completed counts', async () => {
    await expect(check('imp-same-instant')).resolves.toEqual({ overrideReason: null });
  });

  it('a running report is refused even with a reason', async () => {
    await expect(check('running', REASON)).rejects.toThrow(AGENT_REVIEW_RUNNING_REFUSAL);
  });
});

describe('agentReviewSummariesForRequests against real SQL', () => {
  it('🔴 the review queue counts a carried-over impersonation record as no result', async () => {
    const ids = ['clean', 'imp-failed', 'imp-carried-recent', 'imp-carried-old'];
    const summaries = await agentReviewSummariesForRequests(ids, h.prisma as never);
    expect(ids.map((id) => summaries.get(id)?.impersonationCheck)).toEqual([
      'complete',
      'failed',
      'pending',
      'missing',
    ]);
  });
});

describe('listAgentReports against real SQL', () => {
  it("🔴 lists only the request's runs, newest first, with sectionsOk and cost as a number", async () => {
    const runs = await listAgentReports('listed');
    expect(runs.map((r) => [r.id, r.status, r.sectionsOk, r.costUsd])).toEqual([
      ['l3', 'running', false, null],
      ['l2', 'complete', true, 0.0125],
      ['l1', 'complete', false, null],
    ]);
  });

  it("lists each run's finding severities", async () => {
    const [run] = await listAgentReports('low-only');
    expect(run.severities).toEqual(['low', 'info']);
  });

  it("lists each run's impersonation state", async () => {
    const state = async (id: string) => (await listAgentReports(id))[0].impersonation;
    expect(await state('imp-recent')).toBe('pending');
    expect(await state('clean')).toBe('complete');
    expect(await state('running')).toBeNull();
  });

  it('caps the list at AGENT_REPORT_LIST_LIMIT, keeping the newest', async () => {
    const runs = await listAgentReports('many');
    expect(runs).toHaveLength(AGENT_REPORT_LIST_LIMIT);
    const starts = runs.map((r) => new Date(r.startedAt).getTime());
    expect(starts).toEqual([...starts].sort((a, b) => b - a));
  });
});
