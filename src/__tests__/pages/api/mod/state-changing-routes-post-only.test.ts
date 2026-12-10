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

// The payment provider's HTTP client: the process boundary the payment route crosses.
vi.mock('~/server/http/nowpayments/nowpayments.caller', () => ({ default: nowpayments }));

const routes = {
  'delete-user-images': () => import('~/server/api-routes/mod/delete-user-images'),
  'reset-vault': () => import('~/server/api-routes/mod/reset-vault'),
  'update-index': () => import('~/server/api-routes/mod/update-index'),
  'unblock-images': () => import('~/server/api-routes/mod/unblock-images'),
  'reconcile-nowpayments': () => import('~/server/api-routes/mod/reconcile-nowpayments'),
  'unequip-event-cosmetics': () => import('~/server/api-routes/mod/unequip-event-cosmetics'),
  'reprocess-scan': () => import('~/server/api-routes/mod/reprocess-scan'),
  'queue-model-metric-update': () => import('~/server/api-routes/mod/queue-model-metric-update'),
  'compute-tags': () => import('~/server/api-routes/mod/compute-tags'),
  'resource-training-v2': () => import('~/server/api-routes/mod/resource-training-v2'),
  'search/models-update': () => import('~/server/api-routes/mod/search/models-update'),
  'search/articles-update': () => import('~/server/api-routes/mod/search/articles-update'),
};
type Route = keyof typeof routes;

const TARGET = 5;
const PAYMENT_ID = 4711;

// Each route gets the input it acts on, so a handler that still ran on GET would act.
const queries: Partial<Record<Route, Record<string, string>>> = {
  'reconcile-nowpayments': { paymentIds: String(PAYMENT_ID) },
  'unequip-event-cosmetics': { eventName: 'no-such-event' },
  'reprocess-scan': { modelFileIds: String(TARGET) },
  'queue-model-metric-update': { modelIds: 'not-a-number' },
  'compute-tags': { imageIds: String(TARGET), wait: 'true' },
  'resource-training-v2': {},
  'search/models-update': { update: 'user' },
  'search/articles-update': { update: 'user' },
};
const queryFor = (route: Route): Record<string, string> =>
  queries[route] ?? { userId: String(TARGET) };

const call = async (route: Route, method: string, query: Record<string, string> = {}) => {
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
    body: undefined as unknown,
    json(body: unknown) {
      res.body = body;
      return res;
    },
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
  it.each(Object.keys(routes) as Route[])(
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

  // What each route does first with `queryFor`'s input, so a POST that reached it is visible.
  const dispatched: [Route, number, (res: { body: unknown }) => void][] = [
    [
      'unequip-event-cosmetics',
      400,
      (res) => expect(res.body).toEqual({ error: 'Invalid event name' }),
    ],
    [
      'reprocess-scan',
      200,
      () =>
        expect(dbMock.dbWrite.modelFile.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { OR: [{ id: { in: [TARGET] } }] } })
        ),
    ],
    [
      'queue-model-metric-update',
      400,
      (res) => expect(res.body).toMatchObject({ error: 'Invalid input' }),
    ],
    ['compute-tags', 200, (res) => expect(res.body).toEqual({ images: 1 })],
    ['resource-training-v2', 400, (res) => expect(res.body).toMatchObject({ ok: false })],
    ['search/models-update', 200, () => expect(dbMock.dbWrite.model.findMany).toHaveBeenCalled()],
    [
      'search/articles-update',
      200,
      () => expect(dbMock.dbWrite.article.findMany).toHaveBeenCalled(),
    ],
  ];

  it.each(dispatched)('%s does nothing on GET and runs on POST', async (route, status, ran) => {
    const refused = await call(route, 'GET', queryFor(route));
    expect(refused.body).toEqual({ error: 'Method not allowed' });
    expect(dbMock.dbWrite.modelFile.findMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.model.findMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.article.findMany).not.toHaveBeenCalled();

    const res = await call(route, 'POST', queryFor(route));
    expect(res.statusCode).toBe(status);
    ran(res);
  });

  it('reconcile-nowpayments looks the payment up on POST', async () => {
    nowpayments.getPaymentStatus.mockResolvedValue(null);
    const res = await call('reconcile-nowpayments', 'POST', queryFor('reconcile-nowpayments'));
    expect(res.statusCode).toBe(200);
    expect(nowpayments.getPaymentStatus).toHaveBeenCalledWith(PAYMENT_ID);
  });
});
