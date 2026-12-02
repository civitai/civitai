import { describe, expect, it, vi } from 'vitest';
import type { GateRule } from '~/shared/generation/gates';

/**
 * A gate on one base model leaves its surface's siblings open. The selection check relies on the
 * base model the payload's `model` claims: an honest payload is moved onto the checkpoint's base
 * model and refused there, but one that omits or misstates it is not. So the checkpoint's own base
 * model, as loaded from the database, is checked against the rules too.
 */

const { mockGetResourceData } = vi.hoisted(() => ({ mockGetResourceData: vi.fn() }));

vi.mock('~/server/services/blocklist.service', () => ({ stripBenignPhrases: vi.fn() }));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
  preventReplicationLag: vi.fn(),
}));
vi.mock('~/server/db/datapacketDb', () => ({ datapacketDbRead: {}, datapacketDbWrite: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/search-index', () => ({}));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  resolveTestingAccess: vi.fn(async () => false),
  getGateRules: vi.fn(async () => []),
  getSelfHostedDisabledEcosystems: vi.fn(() => [] as string[]),
  getResourceData: mockGetResourceData,
}));
vi.mock('~/server/services/image.service', () => ({
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  imagesForModelVersionsCache: {},
}));

import { createWorkflowStepsFromGraph } from '~/server/services/orchestrator/orchestration-new.service';

const DOWN: GateRule = {
  id: 'anima-down',
  name: '',
  availableTo: 'moderators',
  presentation: 'disabled',
  message: 'Anima is down.',
  baseModels: ['Anima'],
  ecosystems: [],
  workflows: [],
  modelVersionIds: [],
};

/** The error message this submission produced, or `''` when it produced none. */
async function submit(gateRules: GateRule[]) {
  mockGetResourceData.mockResolvedValue([
    {
      id: 1,
      name: 'Anima',
      baseModel: 'Anima',
      canGenerate: true,
      availability: 'Public',
      model: { type: 'Checkpoint', poi: false },
    },
  ]);
  const error = await createWorkflowStepsFromGraph({
    data: { baseModel: 'Anima Turbo', model: { id: 1 }, prompt: 'a cat' } as never,
    user: { id: 5, isModerator: false },
    gateRules,
  }).then(
    () => undefined,
    (e: unknown) => e
  );
  if (error === undefined) return '';
  return error instanceof Error ? error.message : String(error);
}

describe("a gate on a checkpoint's own base model", () => {
  it('refuses the checkpoint under a sibling selection', async () => {
    expect(await submit([DOWN])).toMatch(/Anima is down/);
  });

  // The fixture may still fail further down; what must not appear without the rule is the gate.
  it('CONTROL: does not refuse it without the rule', async () => {
    expect(await submit([])).not.toMatch(/currently unavailable/);
  });
});
