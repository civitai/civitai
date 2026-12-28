import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const warm = vi.fn(async () => 'ready' as const);

// DEV_LOGIN is read at module load, so each case loads the hook module fresh.
async function loadInit(opts: { building: boolean; dev: boolean }) {
  vi.resetModules();
  vi.doMock('$app/environment', () => ({ building: opts.building, dev: opts.dev }));
  vi.doMock('$lib/server/auth', () => ({ guard: { check: vi.fn() }, isRevoked: { warm } }));
  vi.doMock('$lib/server/flipt', () => ({ isTrainingStudioAllowed: async () => true }));
  const { init } = await import('../hooks.server');
  return init;
}

beforeEach(() => warm.mockClear());
afterEach(() => vi.unstubAllEnvs());

describe('training-studio init', () => {
  it('connects the session store before startup finishes', async () => {
    const init = await loadInit({ building: false, dev: false });
    let finish!: () => void;
    warm.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve('ready' as const)))
    );
    let settled = false;
    const booting = Promise.resolve(init()).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(warm).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    finish();
    await booting;
    expect(settled).toBe(true);
  });

  it('does not touch the session store while building', async () => {
    const init = await loadInit({ building: true, dev: false });
    await init();
    expect(warm).not.toHaveBeenCalled();
  });

  it('does not touch the session store under the dev login', async () => {
    const init = await loadInit({ building: false, dev: true });
    await init();
    expect(warm).not.toHaveBeenCalled();
  });

  it('connects it in dev when the dev login is turned off', async () => {
    vi.stubEnv('TRAINING_STUDIO_DEV_LOGIN', '0');
    const init = await loadInit({ building: false, dev: true });
    await init();
    expect(warm).toHaveBeenCalledOnce();
  });
});
