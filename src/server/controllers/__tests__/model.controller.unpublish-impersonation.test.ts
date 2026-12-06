import { describe, expect, it, vi } from 'vitest';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';

// Reached at import through the orchestrator caller, which throws without a token.
vi.mock('~/server/services/training.service', () => ({}));

const { unpublishModelHandler } = await import('~/server/controllers/model.controller');

// Refunding early-access purchases debits the creator's own account, so an impersonated session
// may not consent to it. The refusal runs before the model is read.
describe('unpublishModelHandler — impersonated session', () => {
  const call = (input: Record<string, unknown>, impersonatedBy: number | null) =>
    unpublishModelHandler({
      input: { id: 42, ...input },
      ctx: { user: { id: 7, isModerator: false }, impersonatedBy },
    } as never);

  it('refuses an early-access refund', async () => {
    await expect(call({ refundEarlyAccess: true }, 1)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
  });

  it('control: the same refund signed in directly gets past the refusal', async () => {
    await expect(call({ refundEarlyAccess: true }, null)).rejects.not.toMatchObject({
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
  });
});
