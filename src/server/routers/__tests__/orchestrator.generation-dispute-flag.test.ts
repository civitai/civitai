import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClientModule from '~/server/flipt/client';

/**
 * Disputing a generator block is behind `generationBlockDisputes`, moderators first: without the flag
 * both procedures refuse before touching the database (the token read, the dispute state); with it,
 * a moderator gets past the gate to those reads.
 */

// 🔴 Do NOT mock `~/env/server` here — see `deprecated-rewards.gate.test.ts`.

const h = vi.hoisted(() => ({
  // The database boundary: a read past the gate fails here, and the call shows the gate let it by.
  getKyselyWithoutLag: vi.fn(async () => {
    throw new Error('database read');
  }),
}));

// Flipt answers nothing, so the flag takes its static rule: moderators only.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClientModule>()),
  isFliptSync: () => null,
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
  resetEnv();
});

describe('generation disputes before they are widened', () => {
  it('refuses a user who is not a moderator before reading anything', async () => {
    // The flag's own refusal (a bare FORBIDDEN): the token read, which comes after it, never ran.
    await expect(caller(false).fileGenerationDispute({ workflowId: W })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'FORBIDDEN',
    });
    expect(await caller(false).getGenerationDisputes({ workflowIds: [W] })).toBeNull();
    expect(h.getKyselyWithoutLag).not.toHaveBeenCalled();
  });

  it('lets a moderator past the gate to the reads', async () => {
    await expect(caller(true).getGenerationDisputes({ workflowIds: [W] })).rejects.toThrow(
      'database read'
    );
    expect(h.getKyselyWithoutLag).toHaveBeenCalledTimes(1);
    const filing = await caller(true)
      .fileGenerationDispute({ workflowId: W })
      .catch((e: unknown) => e);
    // A step after the flag refuses it (the token read: no database behind this test), never the
    // flag's bare FORBIDDEN; a filing that resolved or crashed would not be a tRPC refusal.
    expect(filing).toBeInstanceOf(TRPCError);
    expect((filing as TRPCError).message).not.toBe('FORBIDDEN');
  });
});
