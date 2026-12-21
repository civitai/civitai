import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// `ModelVersion.id`, `ModelFile.id` and `QuantShare.id` are Postgres int4. An id the column
// cannot hold must be a 400 from the route's schema, never handed to the file lookup — there it
// throws ("value out of range for type integer" / Prisma's 32-bit check) and comes back a 500.
// Production saw that 500 for `/api/download/models/1198822118153232294273510146`.

const { mockGetServerAuthSession, mockGetFileForModelVersion } = vi.hoisted(() => ({
  mockGetServerAuthSession: vi.fn(),
  mockGetFileForModelVersion: vi.fn(),
}));

vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockGetServerAuthSession,
}));
vi.mock('~/server/services/file.service', () => ({
  getFileForModelVersion: mockGetFileForModelVersion,
}));
vi.mock('~/server/services/user.service', () => ({
  bustUserDownloadsCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: undefined,
  Tracker: class {
    modelVersionEvent = vi.fn().mockResolvedValue(undefined);
  },
}));
vi.mock('~/server/utils/rate-limiting', () => ({
  createLimiter: () => ({
    hasExceededLimit: vi.fn().mockResolvedValue(false),
    increment: vi.fn().mockResolvedValue(undefined),
    getCount: vi.fn(),
  }),
}));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  PublicEndpoint: (handler: (req: NextApiRequest, res: NextApiResponse) => unknown) => handler,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv } from '~/__tests__/mocks/env.mock';
import handler from '~/pages/api/download/models/[modelVersionId]';

async function run(query: Record<string, string>) {
  const search = new URLSearchParams(query);
  search.delete('modelVersionId');
  const qs = search.toString();
  const req = {
    method: 'GET',
    url: `/api/download/models/${query.modelVersionId}${qs ? `?${qs}` : ''}`,
    query,
    headers: { 'user-agent': 'python-requests/2.31' },
    socket: { remoteAddress: '203.0.113.7' },
  } as unknown as NextApiRequest;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    headersSent: false,
  } as unknown as NextApiResponse;
  await handler(req, res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetEnv();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  mockGetServerAuthSession.mockResolvedValue({ user: { id: 42 } });
  mockGetFileForModelVersion.mockResolvedValue({ status: 'not-found' });
});

describe('/api/download/models/[modelVersionId] — id bounds', () => {
  it.each([
    ['the oversized id seen in production', '1198822118153232294273510146'],
    ['a 19-digit id seen in production', '2071779989955112961'],
    ['2^31, one past the int4 maximum', '2147483648'],
    ['a fractional id', '12.5'],
    ['a negative id', '-5'],
    ['a non-numeric id', 'abc'],
  ])('answers 400 for %s without looking the file up', async (_label, modelVersionId) => {
    const res = await run({ modelVersionId });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(mockGetFileForModelVersion).not.toHaveBeenCalled();
  });

  it.each([
    ['fileId', '2147483648'],
    ['quantId', '2147483648'],
  ])('answers 400 for an out-of-range %s', async (key, value) => {
    const res = await run({ modelVersionId: '123', [key]: value });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockGetFileForModelVersion).not.toHaveBeenCalled();
  });

  it.each([
    ['the int4 maximum', '2147483647', 2147483647],
    ['an ordinary id', '123', 123],
  ])('passes %s through to the file lookup', async (_label, modelVersionId, expected) => {
    const res = await run({ modelVersionId });

    expect(mockGetFileForModelVersion).toHaveBeenCalledTimes(1);
    expect(mockGetFileForModelVersion.mock.calls[0][0]).toMatchObject({
      modelVersionId: expected,
    });
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
