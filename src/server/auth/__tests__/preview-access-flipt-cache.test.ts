import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '~/types/session';

/**
 * The preview access check's Flipt cache when Flipt does not answer. A failure denies (fail closed),
 * and the denial is reused for a short window, so an unreachable Flipt costs one timeout per user per
 * window instead of one per API request. Concurrent checks for one user share one evaluation.
 */

const fetchMock = vi.fn();
const user = (id: number) => ({ id, isModerator: false } as SessionUser);
let checkPreviewAccess: (u: SessionUser) => Promise<boolean>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  // Read when the module loads; a fresh module per test is a fresh cache.
  vi.stubEnv('FLIPT_URL', 'http://flipt.test');
  vi.resetModules();
  ({ checkPreviewAccess } = await import('../preview-access'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const answer = (enabled: boolean) => new Response(JSON.stringify({ enabled }), { status: 200 });

describe.each([
  ['a network error or timeout', () => fetchMock.mockRejectedValue(new Error('unreachable'))],
  ['a non-2xx answer', () => fetchMock.mockResolvedValue(new Response('', { status: 503 }))],
])('when Flipt fails with %s', (_name, fail) => {
  it('denies, and reuses the denial for 10s instead of asking again per request', async () => {
    fail();
    expect(await checkPreviewAccess(user(7))).toBe(false);
    expect(await checkPreviewAccess(user(7))).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 9_000);
    expect(await checkPreviewAccess(user(7))).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After the window Flipt is asked again, and its answer is used.
    vi.setSystemTime(Date.now() + 2_000);
    fetchMock.mockResolvedValue(answer(true));
    expect(await checkPreviewAccess(user(7))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

it('keeps an answer from Flipt for 60s, not the failure window', async () => {
  fetchMock.mockResolvedValue(answer(true));
  expect(await checkPreviewAccess(user(8))).toBe(true);
  vi.setSystemTime(Date.now() + 30_000);
  expect(await checkPreviewAccess(user(8))).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 31_000);
  fetchMock.mockResolvedValue(answer(false));
  expect(await checkPreviewAccess(user(8))).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('shares one evaluation between concurrent checks for a user, and keys it per user', async () => {
  let release!: (r: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>((r) => (release = r)));
  const pending = [checkPreviewAccess(user(9)), checkPreviewAccess(user(9))];
  expect(fetchMock).toHaveBeenCalledTimes(1);
  release(answer(true));
  expect(await Promise.all(pending)).toEqual([true, true]);

  fetchMock.mockResolvedValue(answer(false));
  expect(await checkPreviewAccess(user(10))).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
