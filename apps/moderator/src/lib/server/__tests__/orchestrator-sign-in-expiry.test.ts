import { describe, expect, it, vi } from 'vitest';

/** When the stored orchestrator sign-in runs out, from the cache's own lifetime for it. */
const ttl = vi.fn(async (_key: string) => 0);
vi.mock('../redis', () => ({ getRedis: () => ({ ttl }) }));
const { orchestratorSignInExpiresAt } = await import('../orchestrator-sign-in-expiry');

describe("a moderator's orchestrator sign-in expiry", () => {
  it('is the stored sign-in lifetime from now, for that moderator', async () => {
    ttl.mockResolvedValueOnce(600);
    const at = await orchestratorSignInExpiresAt(7);
    expect(at!.getTime() - Date.now()).toBeGreaterThan(599_000);
    expect(ttl).toHaveBeenLastCalledWith('app:orchestrator-token:7');
  });

  it('is null with no sign-in, or when the cache cannot be read', async () => {
    ttl.mockResolvedValueOnce(-2);
    expect(await orchestratorSignInExpiresAt(7)).toBeNull();
    // No lifetime at all (a key set without one) is no known expiry, not one already past.
    ttl.mockResolvedValueOnce(-1);
    expect(await orchestratorSignInExpiresAt(7)).toBeNull();
    ttl.mockRejectedValueOnce(new Error('down'));
    expect(await orchestratorSignInExpiresAt(7)).toBeNull();
  });
});
