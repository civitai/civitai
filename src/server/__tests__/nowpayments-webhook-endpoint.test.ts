import { beforeEach, describe, expect, it, vi } from 'vitest';

// The handler pulls these in at module scope; install canonical mocks first.
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const { env, processDeposit, validateWebhookEvent, getPaymentStatus } = vi.hoisted(() => ({
  env: { NOW_PAYMENTS_IPN_KEY: 'ipn-secret' } as { NOW_PAYMENTS_IPN_KEY?: string },
  processDeposit: vi.fn(async () => ({ userId: 42, buzzAmount: 0, transactionId: undefined })),
  // Signature validation is not what this suite tests; hold it valid and vary the body.
  validateWebhookEvent: vi.fn((_sig: string, body: unknown) => ({
    isValid: true,
    ...(body as object),
  })),
  getPaymentStatus: vi.fn(),
}));

vi.mock('~/env/server', () => ({ env }));
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({
  trackWebhookEvent: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/server/http/nowpayments/nowpayments.caller', () => ({
  default: {
    validateWebhookEvent,
    lookupPayment: async (id: number) => ({ payment: await getPaymentStatus(id), status: 200 }),
  },
}));
vi.mock('~/server/services/nowpayments.service', () => ({
  processDeposit,
  isDepositCredited: async () => false,
  recordUnverifiedDeposit: async () => undefined,
  readLateCreditPolicy: async () => ({
    leaveAlone: new Set(),
    forPayment: () => ({ skip: null, holdWhenUnsure: false }),
  }),
}));

const handler = (await import('~/pages/api/webhooks/nowpayments')).default;

function createMocks(body: unknown) {
  const req = { method: 'POST', headers: { 'x-nowpayments-sig': 'sig' }, body } as Record<
    string,
    unknown
  >;

  let statusCode = 0;
  let sent: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json: () => res,
    send: (body: unknown) => {
      sent = body;
      return res;
    },
    _sent: () => sent,
    setHeader: () => res,
    end: () => res,
    once: () => res,
    _status: () => statusCode,
  };
  return { req, res };
}

const run = (payment_status: string) => {
  getPaymentStatus.mockResolvedValue({
    payment_id: 12345,
    payment_status,
    order_id: 'user:42',
    outcome_amount: 9.5,
    pay_address: '0xaddr',
    pay_currency: 'btc',
  });
  const { req, res } = createMocks({ payment_id: 12345, payment_status, order_id: 'user:42' });
  return handler(req as never, res as never).then(() => res);
};

beforeEach(() => {
  vi.clearAllMocks();
  getPaymentStatus.mockReset();
  env.NOW_PAYMENTS_IPN_KEY = 'ipn-secret';
});

describe('nowpayments webhook endpoint', () => {
  it('routes a failed event to processDeposit', async () => {
    await run('failed');

    expect(processDeposit).toHaveBeenCalledTimes(1);
    expect(processDeposit).toHaveBeenCalledWith(12345, 'failed', expect.any(Object), undefined, {
      holdWhenUnsure: false,
    });
  });

  it.each(['confirming', 'confirmed', 'sending', 'finished', 'partially_paid'])(
    'routes a %s event to processDeposit',
    async (status) => {
      await run(status);
      expect(processDeposit).toHaveBeenCalledWith(12345, status, expect.any(Object), undefined, {
        holdWhenUnsure: false,
      });
    }
  );

  it('does not process a non-actionable status', async () => {
    const res = await run('waiting');

    expect(processDeposit).not.toHaveBeenCalled();
    expect(res._status()).toBe(200);
  });
});

const EXTRA = 'ab'.repeat(64);

describe('nowpayments webhook endpoint: a request that fails validation', () => {
  it('returns only an error message', async () => {
    validateWebhookEvent.mockReturnValueOnce({
      isValid: false,
      extra: EXTRA,
    } as never);
    const { req, res } = createMocks({ payment_id: 12345, payment_status: 'finished' });

    await handler(req as never, res as never);

    expect(res._status()).toBe(400);
    expect(Object.keys(res._sent() as object)).toEqual(['error']);
    expect(JSON.stringify(res._sent())).not.toMatch(/[0-9a-f]{64}/);
    expect(JSON.stringify(loggingMock.logToAxiom.mock.calls)).not.toContain(EXTRA);
  });
});
