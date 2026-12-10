import { beforeEach, describe, expect, it, vi } from 'vitest';

const { warm, registerEnumArrayTypeParsers, appEnv } = vi.hoisted(() => {
  vi.stubGlobal('__APP_VERSION__', 'test');
  return {
    warm: vi.fn(async () => 'ready' as const),
    registerEnumArrayTypeParsers: vi.fn(async () => undefined),
    appEnv: { building: false },
  };
});
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/auth', () => ({ guard: { check: vi.fn() }, isRevoked: { warm } }));
vi.mock('$app/environment', () => ({
  dev: false,
  get building() {
    return appEnv.building;
  },
}));
vi.mock('@civitai/db/kysely', () => ({ registerEnumArrayTypeParsers }));
vi.mock('$lib/server/db', () => ({ dbPool: {} }));
vi.mock('$lib/server/logger', () => ({
  getLogger: () => ({ logToAxiom: async () => undefined }),
}));

const { init } = await import('../hooks.server');

beforeEach(() => {
  vi.clearAllMocks();
  appEnv.building = false;
});

describe('creator-studio init', () => {
  it('connects the session store before startup finishes', async () => {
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
    appEnv.building = true;
    await init();
    expect(warm).not.toHaveBeenCalled();
    expect(registerEnumArrayTypeParsers).toHaveBeenCalledOnce();
  });
});
