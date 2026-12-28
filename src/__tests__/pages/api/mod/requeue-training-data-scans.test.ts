import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requeue: vi.fn(), givenUp: vi.fn(), reverify: vi.fn() }));

vi.mock('~/server/services/training-data-scan.service', () => ({
  requeuePendingTrainingDataScans: h.requeue,
  requeueGivenUpTrainingDataScans: h.givenUp,
  reverifyTrainingDataScans: h.reverify,
}));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  ModEndpoint: (handler: unknown) => handler,
}));

import handler from '~/server/api-routes/mod/requeue-training-data-scans';

const call = (method: string, query: Record<string, string> = {}) => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  return (handler as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<void>)(
    { method, query } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
};

beforeEach(() => {
  for (const fn of [h.requeue, h.givenUp, h.reverify]) fn.mockReset().mockResolvedValue({});
});

describe('/api/mod/requeue-training-data-scans', () => {
  it('only counts on a GET', async () => {
    await call('GET');
    expect(h.requeue).toHaveBeenCalledWith({ limit: 10, afterId: undefined, dryRun: true });
  });

  it('submits the page on a POST', async () => {
    await call('POST', { limit: '20', afterId: '99' });
    expect(h.requeue).toHaveBeenCalledWith({ limit: 20, afterId: 99, dryRun: false });
  });

  it('refuses a page over 25', async () => {
    await expect(call('POST', { limit: '26' })).rejects.toThrow();
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('takes back given-up zips with givenUp=1', async () => {
    await call('POST', { givenUp: '1' });
    expect(h.givenUp).toHaveBeenCalledWith({ limit: 10, afterId: undefined, dryRun: false });
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it('reverifies with reverify=1, with the window when given', async () => {
    await call('GET', { reverify: '1' });
    expect(h.reverify).toHaveBeenLastCalledWith({
      limit: 10,
      afterId: undefined,
      dryRun: true,
      window: undefined,
    });
    await call('GET', { reverify: '1', from: '2026-12-01T00:00Z', to: '2026-12-08T00:00Z' });
    expect(h.reverify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        window: { from: new Date('2026-12-01T00:00Z'), to: new Date('2026-12-08T00:00Z') },
      })
    );
    expect(h.requeue).not.toHaveBeenCalled();
  });

  it.each([
    ['both modes', { givenUp: '1', reverify: '1' }],
    ['a window without reverify', { from: '2026-12-01', to: '2026-12-08' }],
    ['half a window', { reverify: '1', from: '2026-12-01' }],
    [
      'a window that ends before it starts',
      { reverify: '1', from: '2026-12-08', to: '2026-12-01' },
    ],
    ['a mode flag other than 1', { givenUp: 'true' }],
  ])('refuses %s', async (_, query) => {
    await expect(call('GET', query)).rejects.toThrow();
    for (const fn of [h.requeue, h.givenUp, h.reverify]) expect(fn).not.toHaveBeenCalled();
  });
});
