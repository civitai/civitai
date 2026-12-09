import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { checkAgentReviewBeforeApprove } from '~/server/services/blocks/publish-request-holds.service';
import {
  AGENT_REVIEW_OVERRIDE_REFUSAL,
  AGENT_REVIEW_RUNNING_REFUSAL,
} from '~/shared/utils/agent-review-approve-gate';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const OK = { findings: [] };
const REASON = 'reviewed the bundle by hand; the agent run hit a provider outage';

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE app_review_agent_reports (
      id text PRIMARY KEY,
      publish_request_id text NOT NULL,
      status text NOT NULL,
      started_at timestamptz NOT NULL,
      code_review jsonb,
      security_audit jsonb,
      scope_verdicts jsonb
    );
    CREATE TABLE app_block_publish_requests (id text PRIMARY KEY, agent_review_override_reason text);
  `);
  const row = (
    id: string,
    req: string,
    status: string,
    startedAt: string,
    sections: [unknown, unknown, unknown]
  ) =>
    h.prisma.$executeRaw`INSERT INTO app_review_agent_reports VALUES (${id}, ${req}, ${status},
      ${new Date(startedAt)}, ${JSON.stringify(sections[0])}::jsonb,
      ${JSON.stringify(sections[1])}::jsonb, ${JSON.stringify(sections[2])}::jsonb)`;
  await row('r1', 'clean', 'complete', '2026-01-01', [OK, OK, OK]);
  await row('r2', 'audit-error', 'complete', '2026-01-01', [OK, { error: 'timeout' }, OK]);
  await row('r3', 'no-code-review', 'complete', '2026-01-01', [null, OK, OK]);
  await row('r4', 'running', 'running', '2026-01-01', [null, null, null]);
  await row('r5', 'newest-failed', 'complete', '2026-01-01', [OK, OK, OK]);
  await row('r6', 'newest-failed', 'failed', '2026-01-02', [null, null, null]);
});
afterAll(() => h?.stop());

const check = (publishRequestId: string, overrideReason?: string) =>
  checkAgentReviewBeforeApprove(h.prisma, { publishRequestId, overrideReason });

describe('checkAgentReviewBeforeApprove against real SQL', () => {
  it('a complete report whose every analysis produced a result clears with no reason', async () => {
    await expect(check('clean')).resolves.toEqual({ overrideReason: null });
  });

  it.each([
    ['an analysis recorded an error', 'audit-error'],
    ['an analysis slot is empty', 'no-code-review'],
    ['the newest report failed, though an older one is clean', 'newest-failed'],
    ['no report exists', 'none'],
  ])('🔴 %s: refused without a reason', async (_l, id) => {
    await expect(check(id)).rejects.toThrow(AGENT_REVIEW_OVERRIDE_REFUSAL);
  });

  it('a complete report with an errored analysis passes with a reason', async () => {
    await expect(check('audit-error', REASON)).resolves.toEqual({ overrideReason: REASON });
  });

  it('a running report is refused even with a reason', async () => {
    await expect(check('running', REASON)).rejects.toThrow(AGENT_REVIEW_RUNNING_REFUSAL);
  });
});
