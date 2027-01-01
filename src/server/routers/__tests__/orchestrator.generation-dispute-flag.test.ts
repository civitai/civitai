import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClientModule from '~/server/flipt/client';

/**
 * Disputing a generator block is behind `generationBlockDisputes`, which only Flipt turns on: with
 * Flipt silent (down, or the key missing) both procedures refuse everyone, moderators included,
 * before touching the database (the token read, the dispute state); with Flipt on, the caller gets
 * past the gate to those reads.
 */

// 🔴 Do NOT mock `~/env/server` here — see `deprecated-rewards.gate.test.ts`.

const h = vi.hoisted(() => ({
  isFliptSync: vi.fn<(key: string) => boolean | null>(() => null),
  // The database boundary: a read past the gate fails here, and the call shows the gate let it by.
  getKyselyWithoutLag: vi.fn(async () => {
    throw new Error('database read');
  }),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClientModule>()),
  isFliptSync: h.isFliptSync,
  ensureFliptInitialized: async () => undefined,
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKyselyWithoutLag: h.getKyselyWithoutLag,
}));

import { orchestratorRouter } from '~/server/routers/orchestrator.router';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { resetEnv } from '~/__tests__/mocks/env.mock';
import { resetFeatureFlagsStateVersionCacheForTests } from '~/server/services/feature-flags.service';

const caller = (isModerator: boolean) =>
  orchestratorRouter.createCaller({
    user: {
      id: 7,
      isModerator,
      tier: 'free',
      onboarding: OnboardingSteps.Buzz,
      emailVerified: new Date('2020-01-01'),
      muted: false,
      bannedAt: null,
      showNsfw: false,
    },
    ip: '1.2.3.4',
    domain: 'red',
    // No per-request flag record: the guard computes the flags from the caller, as in production.
    features: {},
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    track: {},
    req: { headers: {}, socket: {} },
    res: { setHeader: () => undefined },
  } as never);

const W = '7-20261206183012345-k2xq';
beforeEach(() => {
  vi.clearAllMocks();
  h.isFliptSync.mockImplementation(() => null);
  resetFeatureFlagsStateVersionCacheForTests();
  resetEnv();
});

// Pins the rollout in docs/generation-review-plan.md ("Who sees it", and the release order's step 1).
describe('generation disputes are off unless Flipt turns them on', () => {
  it.each([
    ['a user', false],
    ['a moderator', true],
  ])('refuses %s before reading anything while Flipt has no answer', async (_, isModerator) => {
    // The flag's own refusal (a bare FORBIDDEN): the token read, which comes after it, never ran.
    await expect(
      caller(isModerator).fileGenerationDispute({ workflowId: W })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'FORBIDDEN' });
    expect(await caller(isModerator).getGenerationDisputes({ workflowIds: [W] })).toBeNull();
    expect(h.getKyselyWithoutLag).not.toHaveBeenCalled();
  });

  it.each([
    ['a user', false],
    ['a moderator', true],
  ])('lets %s past the gate to the reads when Flipt turns it on', async (_, isModerator) => {
    h.isFliptSync.mockImplementation((key) => key === 'generation-block-disputes' || null);
    await expect(caller(isModerator).getGenerationDisputes({ workflowIds: [W] })).rejects.toThrow(
      'database read'
    );
    expect(h.getKyselyWithoutLag).toHaveBeenCalledTimes(1);
    const filing = await caller(isModerator)
      .fileGenerationDispute({ workflowId: W })
      .catch((e: unknown) => e);
    // A step after the flag refuses it (the token read: no database behind this test), never the
    // flag's bare FORBIDDEN; a filing that resolved or crashed would not be a tRPC refusal.
    expect(filing).toBeInstanceOf(TRPCError);
    expect((filing as TRPCError).message).not.toBe('FORBIDDEN');
  });
});
