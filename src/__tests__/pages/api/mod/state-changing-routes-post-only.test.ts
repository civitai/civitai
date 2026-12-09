import { EventEmitter } from 'events';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as SessionModule from '~/server/auth/get-server-auth-session';

/**
 * Moderator routes that change state answer only POST. The session cookie is `SameSite=Lax`, which
 * a browser still sends on a cross-site top-level GET navigation, so a GET that writes can be
 * triggered by a link a moderator follows; a cross-site POST carries no cookie.
 */

const session = vi.hoisted(() => ({ value: null as unknown }));
const nowpayments = vi.hoisted(() => ({ getPaymentStatus: vi.fn() }));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionModule>()),
  getServerAuthSession: async () => session.value,
}));

// The payment provider's HTTP client: the process boundary the two payment routes cross.
vi.mock('~/server/http/nowpayments/nowpayments.caller', () => ({ default: nowpayments }));

const routes = {
  'delete-user-images': () => import('~/server/api-routes/mod/delete-user-images'),
  'reset-vault': () => import('~/server/api-routes/mod/reset-vault'),
  'update-index': () => import('~/server/api-routes/mod/update-index'),
  'unblock-images': () => import('~/server/api-routes/mod/unblock-images'),
  'reconcile-nowpayments': () => import('~/server/api-routes/mod/reconcile-nowpayments'),
  'reprocess-order': () => import('~/server/api-routes/mod/reprocess-order'),
};

const TARGET = 5;
const PAYMENT_ID = 4711;

// Each route gets the input it acts on, so a handler that still ran on GET would act.
const queryFor = (route: keyof typeof routes): Record<string, string> =>
  route === 'reconcile-nowpayments'
    ? { paymentIds: String(PAYMENT_ID) }
    : route === 'reprocess-order'
    ? { provider: 'nowpayments', orderId: String(PAYMENT_ID) }
    : { userId: String(TARGET) };

const call = async (
  route: keyof typeof routes,
  method: string,
  query: Record<string, string> = {}
) => {
  const { default: handler } = await routes[route]();
  const req = Object.assign(new EventEmitter(), {
    method,
    url: `/api/mod/${route}`,
    query,
    headers: {},
    cookies: {},
  }) as unknown as NextApiRequest;
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {} as Record<string, unknown>,
    setHeader(name: string, value: unknown) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => res.headers[name.toLowerCase()],
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json: () => res,
    send: () => res,
    end: () => res,
  });
  await (handler as (req: NextApiRequest, res: NextApiResponse) => Promise<void>)(
    req,
    res as unknown as NextApiResponse
  );
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  session.value = { user: { id: 7, isModerator: true } };
  dbMock.dbWrite.customerSubscription.findMany.mockResolvedValue([
    { product: { metadata: { tier: 'gold', vaultSizeKb: 1024 } } },
  ] as never);
  dbMock.dbWrite.vault.findFirst.mockResolvedValue({ userId: TARGET, storageKb: 0 } as never);
});

describe('state-changing moderator routes', () => {
  it.each(Object.keys(routes) as (keyof typeof routes)[])(
    '%s refuses GET from a moderator session',
    async (route) => {
      const res = await call(route, 'GET', queryFor(route));
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toEqual(['POST']);
      expect(nowpayments.getPaymentStatus).not.toHaveBeenCalled();
    }
  );

  it('reset-vault writes nothing on GET and resizes the vault on POST', async () => {
    await call('reset-vault', 'GET', { userId: String(TARGET) });
    expect(dbMock.dbWrite.vault.update).not.toHaveBeenCalled();

    const res = await call('reset-vault', 'POST', { userId: String(TARGET) });
    expect(res.statusCode).toBe(200);
    expect(dbMock.dbWrite.vault.update).toHaveBeenCalledWith({
      where: { userId: TARGET },
      data: { storageKb: 1024 },
    });
  });

  it('reconcile-nowpayments looks the payment up on POST', async () => {
    nowpayments.getPaymentStatus.mockResolvedValue(null);
    const res = await call('reconcile-nowpayments', 'POST', queryFor('reconcile-nowpayments'));
    expect(res.statusCode).toBe(200);
    expect(nowpayments.getPaymentStatus).toHaveBeenCalledWith(PAYMENT_ID);
  });

  it('reprocess-order looks the payment up on POST', async () => {
    // An unfinished payment: the route reaches the provider and stops before crediting anything.
    nowpayments.getPaymentStatus.mockResolvedValue({
      payment_id: PAYMENT_ID,
      payment_status: 'waiting',
      order_id: `user:${TARGET}`,
    });
    const res = await call('reprocess-order', 'POST', queryFor('reprocess-order'));
    expect(nowpayments.getPaymentStatus).toHaveBeenCalledWith(PAYMENT_ID);
    expect(res.statusCode).toBe(500);
  });
});
