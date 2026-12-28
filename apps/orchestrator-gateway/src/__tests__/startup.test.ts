import { describe, expect, it, vi } from 'vitest';

const { warmSessionStore } = vi.hoisted(() => ({ warmSessionStore: vi.fn() }));
vi.mock('../lib/server/auth/verifier', () => ({
  verifier: { verifyToken: vi.fn(), getSession: vi.fn() },
  warmSessionStore,
}));

const { buildServer } = await import('../app');

describe('gateway startup', () => {
  it('does not finish starting until the session store is connected', async () => {
    let finish!: () => void;
    warmSessionStore.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    const app = await buildServer();
    let settled = false;
    const starting = app.ready().then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(warmSessionStore).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    finish();
    await starting;
    expect(settled).toBe(true);
    await app.close();
  });
});
