import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkflowsMod from '~/server/services/orchestrator/workflows';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';

// 🔴 Do NOT mock `~/env/server` here — see `deprecated-rewards.gate.test.ts`.

const h = vi.hoisted(() => ({ getWorkflow: vi.fn(), queryWorkflows: vi.fn() }));

vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: vi.fn(async () => 'token'),
}));
vi.mock('~/server/services/orchestrator/workflows', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkflowsMod>()),
  getWorkflow: h.getWorkflow,
  queryWorkflows: h.queryWorkflows,
}));

import { orchestratorRouter } from '~/server/routers/orchestrator.router';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const MARKER = 'PLANTED-EPOCH-HANDLE';
const planted = { url: `https://example.invalid/${MARKER}.safetensors`, id: MARKER };
const trainingRun = (id: string) => ({
  id,
  status: 'succeeded',
  createdAt: new Date().toISOString(),
  steps: [
    {
      $type: 'training',
      name: 't',
      status: 'succeeded',
      // Copies outside the epoch outputs, which only the weight-handle strip removes.
      metadata: { modelFileId: 11, output: [planted], params: { e: planted } },
      input: { continueFrom: `urn:air:flux1:lora:blob:${MARKER}` },
      output: {
        epochs: [{ epochNumber: 1, model: { type: 'model', available: true, ...planted } }],
      },
    },
  ],
});

const moderator = () =>
  orchestratorRouter.createCaller({
    user: {
      id: 1,
      isModerator: true,
      onboarding: OnboardingSteps.Buzz,
      emailVerified: new Date('2020-01-01'),
      muted: false,
      bannedAt: null,
      showNsfw: false,
    },
    ip: '1.2.3.4',
    features: {},
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
  } as never);

// The training-run read answers these workflow ids as linked to a weights-locked version.
let lockedRuns: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  installFakeCacheRedis();
  lockedRuns = [];
  dbMock.dbWrite.$queryRaw.mockImplementation((async () =>
    lockedRuns.map((workflowId) => ({ workflowId }))) as never);
});

// docs/features/weights-lock.md: a locked version's epochs reach no one, moderators included.
describe("orchestrator workflow reads — a weights-locked run's weight handles", () => {
  it('getWorkflow names none of them to a moderator', async () => {
    lockedRuns = ['wf-locked'];
    h.getWorkflow.mockResolvedValue(trainingRun('wf-locked'));
    expect(
      JSON.stringify(await moderator().getWorkflow({ workflowId: 'wf-locked' }))
    ).not.toContain(MARKER);
  });

  it("getWorkflow still names an unlocked run's to a moderator", async () => {
    h.getWorkflow.mockResolvedValue(trainingRun('wf-open'));
    expect(JSON.stringify(await moderator().getWorkflow({ workflowId: 'wf-open' }))).toContain(
      MARKER
    );
  });

  it('queryWorkflowsByTags strips the locked run only, in a mixed page', async () => {
    lockedRuns = ['wf-locked'];
    h.queryWorkflows.mockResolvedValue({
      items: [trainingRun('wf-locked'), trainingRun('wf-open')],
      nextCursor: undefined,
    });
    const { items } = await moderator().queryWorkflowsByTags({ tags: ['training'] } as never);
    const byId = Object.fromEntries(
      (items as { id: string }[]).map((w) => [w.id, JSON.stringify(w)])
    );
    expect(byId['wf-locked']).not.toContain(MARKER);
    expect(byId['wf-open']).toContain(MARKER);
  });
});
