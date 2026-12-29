import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

// Hoisted mocks shared between vi.mock factories and the test bodies.
const { mockWithSignals } = vi.hoisted(() => ({
  mockWithSignals: vi.fn(),
}));

// `logToAxiom` comes from the canonical shared mock. The local stand-in for
// `safeError` goes with it: the canonical registration spreads the real module,
// so the service now runs the REAL `safeError` rather than a re-implementation
// of it that could drift.
const mockLogToAxiom = loggingMock.logToAxiom;

// SignalsCallTimeoutError must be the REAL class so `instanceof` in the service
// matches; withSignals is mocked so the test drives the fetch outcome directly
// without exercising the circuit breaker.
vi.mock('~/server/signals/wrapper', async () => {
  class SignalsCallTimeoutError extends Error {
    readonly code = 'SIGNALS_CALL_TIMEOUT';
    readonly reason: 'timeout' | 'concurrency';
    constructor(reason: 'timeout' | 'concurrency', message?: string) {
      super(message ?? reason);
      this.name = 'SignalsCallTimeoutError';
      this.reason = reason;
    }
  }
  return { SignalsCallTimeoutError, withSignals: mockWithSignals };
});

vi.mock('~/server/utils/errorHandling', () => ({
  throwBadRequestError: () => {
    throw new Error('BAD_REQUEST');
  },
}));

import { getAccessToken } from '~/server/services/signals.service';
import { SignalsCallTimeoutError } from '~/server/signals/wrapper';

describe('signals.service getAccessToken', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    setEnv({ SIGNALS_ENDPOINT: 'http://signals.test' });
    vi.stubGlobal('fetch', fetchMock);
    // Default: withSignals just runs the wrapped fn (i.e. the fetch).
    mockWithSignals.mockImplementation((fn: () => Promise<unknown>) => fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the token on success', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accessToken: 'tok_123' }),
    });

    const result = await getAccessToken({ id: 42 });

    expect(result).toEqual({ accessToken: 'tok_123' });
    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });

  it("mints tokens on the wrapper's own 'token' lane (a token storm cannot crowd out pushes)", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

    await getAccessToken({ id: 42 });

    expect(mockWithSignals).toHaveBeenCalledTimes(1);
    expect(mockWithSignals).toHaveBeenCalledWith(expect.any(Function), { lane: 'token' });
  });

  it('fails SOFT (degraded, no token) when the signals fetch rejects with "fetch failed"', async () => {
    // The exact production symptom: undici TypeError, cause "fetch failed".
    const err = new TypeError('fetch failed');
    fetchMock.mockRejectedValue(err);

    const result = await getAccessToken({ id: 42 });

    // Degraded result the client tolerates — NOT a throw / 500.
    expect(result).toEqual({});
    expect(result.accessToken).toBeUndefined();

    // Still observable to ops.
    expect(mockLogToAxiom).toHaveBeenCalledTimes(1);
    const payload = mockLogToAxiom.mock.calls[0][0];
    expect(payload).toMatchObject({
      name: 'signals-fail-soft',
      type: 'warning',
      reason: 'fetch-failed',
      fn: 'getAccessToken',
      userId: 42,
    });
  });

  it('fails SOFT when the circuit is open / call times out (SignalsCallTimeoutError)', async () => {
    mockWithSignals.mockRejectedValue(new SignalsCallTimeoutError('timeout'));

    const result = await getAccessToken({ id: 7 });

    expect(result).toEqual({});
    expect(mockLogToAxiom).toHaveBeenCalledTimes(1);
    expect(mockLogToAxiom.mock.calls[0][0]).toMatchObject({
      name: 'signals-fail-soft',
      reason: 'circuit-timeout',
    });
  });

  it('fails SOFT on a non-OK (non-400) signals response', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });

    const result = await getAccessToken({ id: 9 });

    expect(result).toEqual({});
    expect(mockLogToAxiom).toHaveBeenCalledTimes(1);
    expect(mockLogToAxiom.mock.calls[0][0]).toMatchObject({
      name: 'signals-fail-soft',
      reason: 'non-ok-response',
      status: 503,
    });
  });

  it('still throws on a 400 (real bad request, not a transient outage)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({}) });

    await expect(getAccessToken({ id: 9 })).rejects.toThrow('BAD_REQUEST');
    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });
});
