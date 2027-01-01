import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { env } = vi.hoisted(() => ({
  env: {
    NOW_PAYMENTS_API_URL: 'https://nowpayments.test',
    NOW_PAYMENTS_API_KEY: 'api-key',
    NOW_PAYMENTS_EMAIL: 'billing@example.test',
    NOW_PAYMENTS_PASSWORD: 'hunter2-password',
  } as Record<string, string | undefined>,
}));
vi.mock('~/env/server', () => ({ env }));

const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

const fetchMock = vi.fn();
const load = async () => (await import('~/server/http/nowpayments/nowpayments.caller')).default;
const signIn = async () => (await load()).authenticate();

beforeEach(() => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('NOWPayments sign-in', () => {
  it('says what NowPayments answered, without the credentials it was sent', async () => {
    fetchMock.mockResolvedValue(
      json(401, {
        code: 'AUTH_REQUIRED',
        message: 'bad login for billing@example.test hunter2-password',
      })
    );
    const error = await signIn().then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toContain('HTTP 401');
    expect(error?.message).toContain('AUTH_REQUIRED');
    expect(error?.message).not.toContain('billing@example.test');
    expect(error?.message).not.toContain('hunter2-password');
    // The request carried the login; the error must not echo any of it.
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('hunter2-password');
  });

  it('caps a long message and survives a body that is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(json(400, { message: 'x'.repeat(5000) }));
    await expect(signIn()).rejects.toSatisfy((e: Error) => e.message.length < 300);

    vi.resetModules();
    fetchMock.mockResolvedValueOnce(json(502, '<html>bad gateway</html>'));
    await expect(signIn()).rejects.toThrow('HTTP 502');
  });

  it('makes no request while paused after a 429, and signs in again once the pause ends', async () => {
    fetchMock.mockResolvedValueOnce(json(429, { code: 'TOO_MANY_REQUESTS', message: 'slow down' }));
    await expect(signIn()).rejects.toThrow('HTTP 429');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60 * 1000);
    await expect(signIn()).rejects.toThrow('sign-in paused until');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60 * 1000);
    fetchMock.mockResolvedValueOnce(json(200, { token: 'tok', expires_in: 300 }));
    await expect(signIn()).resolves.toBe('tok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not pause after other refusals', async () => {
    fetchMock.mockResolvedValue(json(403, { code: 'FORBIDDEN', message: 'not allowed' }));
    await expect(signIn()).rejects.toThrow('HTTP 403');
    await expect(signIn()).rejects.toThrow('HTTP 403');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('NOWPayments payment list', () => {
  const row = {
    payment_id: 1,
    payment_status: 'finished',
    pay_address: '0xa',
    price_amount: 1,
    price_currency: 'usd',
    pay_amount: 1,
    pay_currency: 'eth',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  const list = async (...args: [{ onUnreadable: (row: unknown) => void }?]) => {
    fetchMock
      .mockResolvedValueOnce(json(200, { token: 'tok', expires_in: 300 }))
      .mockResolvedValueOnce(
        json(200, { data: [row, { ...row, payment_id: 2, pay_address: null }] })
      );
    return (await load()).getListPayments({}, ...args);
  };

  it('hands over a row it cannot read and returns the rest, only when asked to', async () => {
    const unreadable = vi.fn();
    const result = await list({ onUnreadable: unreadable });
    expect(result?.data.map((p) => p.payment_id)).toEqual([1]);
    expect(unreadable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payment_id: 2 }));

    vi.resetModules();
    await expect(list()).rejects.toThrow('pay_address');
  });
});
