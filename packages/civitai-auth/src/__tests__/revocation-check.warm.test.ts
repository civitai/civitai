import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRevocationCheck } from '../revocation-check';
import type { SessionRegistryRedis } from '../session-registry';

const CONNECT_MS = 80;
const READ_DEADLINE_MS = 40;

const claimsOf = () => ({ jti: 'j1', sub: '7', signedAt: Date.now() } as never);

/**
 * A store whose connection opens when the app first asks for it (as the apps' lazy getters do) and takes
 * CONNECT_MS. Before then a command either waits for the connection (`queue`) or is refused at once
 * (`reject`, a client with no offline queue).
 */
function coldStore(mode: 'queue' | 'reject') {
  let connected: Promise<void> | undefined;
  let isConnected = false;
  const open = () =>
    (connected ??= new Promise<void>((resolve) =>
      setTimeout(() => {
        isConnected = true;
        resolve();
      }, CONNECT_MS)
    ));
  const command = async () => {
    if (!isConnected) {
      if (mode === 'reject')
        throw Object.assign(new Error('offline'), { name: 'ClientOfflineError' });
      await connected;
    }
    return null;
  };
  const client = { hGet: command, get: command } as unknown as SessionRegistryRedis;
  return () => {
    open();
    return client;
  };
}

const hangingStore = () =>
  ({
    hGet: () => new Promise(() => {}),
    get: () => new Promise(() => {}),
  } as unknown as SessionRegistryRedis);

afterEach(() => vi.restoreAllMocks());

describe('createRevocationCheck warm', () => {
  it('without it, the first read on a cold store leaves an elevated session unconfirmed', async () => {
    const check = createRevocationCheck({
      redis: coldStore('queue'),
      timeoutMs: READ_DEADLINE_MS,
      markerCache: false,
    });
    const a = claimsOf();
    expect(await check(a)).toBe(false);
    expect(await check.confirmElevated(a)).toBe('unavailable');
  });

  it.each(['queue', 'reject'] as const)(
    'connects a cold store (%s) so the first read answers within its deadline',
    async (mode) => {
      const onError = vi.fn();
      const check = createRevocationCheck({
        redis: coldStore(mode),
        timeoutMs: READ_DEADLINE_MS,
        markerCache: false,
        onError,
      });
      expect(await check.warm({ timeoutMs: 1000 })).toBe('ready');
      const a = claimsOf();
      expect(await check(a)).toBe(false);
      expect(await check.confirmElevated(a)).toBe('ok');
      expect(onError).not.toHaveBeenCalled();
    }
  );

  it('gives up at its cap on a store that never answers, logging one line with no session detail', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const onError = vi.fn();
    const onOutcome = vi.fn();
    const check = createRevocationCheck({ redis: hangingStore, onError, onOutcome });
    const started = Date.now();
    expect(await check.warm({ timeoutMs: 100 })).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(info).toHaveBeenCalledOnce();
    expect(info.mock.calls[0][1]).toEqual({
      outcome: 'timeout',
      ms: expect.any(Number),
      lastError: undefined,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it('keeps retrying a store that refuses every read until its cap, then gives up', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    let reads = 0;
    const refusing = () => {
      reads++;
      return Promise.reject(Object.assign(new Error('offline'), { name: 'ClientOfflineError' }));
    };
    const store = { hGet: refusing, get: refusing } as unknown as SessionRegistryRedis;
    const check = createRevocationCheck({ redis: () => store });
    const started = Date.now();
    expect(await check.warm({ timeoutMs: 350 })).toBe('timeout');
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(info.mock.calls[0][1]).toMatchObject({ lastError: 'ClientOfflineError' });
  }, 2000);

  it('answers error, without throwing, when there is no store to open', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const check = createRevocationCheck({
      redis: () => {
        throw new Error('REDIS_SYS_URL is not set');
      },
    });
    expect(await check.warm({ timeoutMs: 100 })).toBe('error');
  });

  it('confirms no session: a warmed check whose first real read fails stays unavailable', async () => {
    let calls = 0;
    const check = createRevocationCheck({
      redis: coldStore('queue'),
      markerCache: false,
      // The warm read does not go through `bound`; the session's read does, and fails.
      bound: (read) => {
        calls++;
        read.catch(() => {});
        return Promise.reject(Object.assign(new Error('timeout'), { reason: 'timeout' }));
      },
    });
    expect(await check.warm({ timeoutMs: 1000 })).toBe('ready');
    const a = claimsOf();
    expect(await check.confirmElevated(a)).toBe('unavailable');
    expect(await check(a)).toBe(false);
    expect(calls).toBe(1);
    expect(await check.confirmElevated(a)).toBe('unavailable');
  });
});
