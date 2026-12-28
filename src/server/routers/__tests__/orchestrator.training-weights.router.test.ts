import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrchestrationClient from '@civitai/orchestration-client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';

// 🔴 Do NOT mock `~/env/server` here — see `deprecated-rewards.gate.test.ts`.

const h = vi.hoisted(() => ({ clientGetWorkflow: vi.fn() }));

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  getWorkflow: h.clientGetWorkflow,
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
  // The lock comes from the owner-free locked-workflow set; the owner-scoped read finds nothing,
  // as for a run whose model the moderator doesn't own.
  dbMock.dbRead.$queryRaw.mockImplementation((async () =>
    lockedRuns.map((workflowId) => ({ workflowId }))) as never);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
});

// docs/features/weights-lock.md: a locked version's epochs reach no one, moderators included.
describe("orchestrator workflow reads — a weights-locked run's weight handles", () => {
  it("getWorkflowForModeration names none of a locked run's to a moderator, whoever owns it", async () => {
    lockedRuns = ['wf-locked'];
    h.clientGetWorkflow.mockResolvedValue({ data: trainingRun('wf-locked') });
    expect(
      JSON.stringify(await moderator().getWorkflowForModeration({ workflowId: 'wf-locked' }))
    ).not.toContain(MARKER);
  });

  it("getWorkflowForModeration still names an unlocked run's to a moderator", async () => {
    h.clientGetWorkflow.mockResolvedValue({ data: trainingRun('wf-open') });
    expect(
      JSON.stringify(await moderator().getWorkflowForModeration({ workflowId: 'wf-open' }))
    ).toContain(MARKER);
  });
});
