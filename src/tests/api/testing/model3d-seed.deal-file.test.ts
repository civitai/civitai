import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { dealCopyCheckFor } from '~/server/services/__tests__/deal-file-copy.fake';
import handler from '~/pages/api/testing/model3d-seed';

const SECRET = 'a-real-secret';
const COPY = 901;
const PLAIN = 902;

async function seed(body: Record<string, unknown>) {
  let statusCode = 0;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json: () => res,
    setHeader: () => res,
    end: () => res,
  };
  await handler(
    {
      method: 'POST',
      query: { token: SECRET },
      headers: {},
      body: {
        name: 'seeded',
        userId: 7,
        files: [{ format: 'glb', url: 'https://example.com/a.glb', sizeKB: 1 }],
        ...body,
      },
    } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  ).catch(() => undefined);
  return statusCode;
}

describe('model3d-seed refuses a delivery file copy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setEnv({ WEBHOOK_TOKEN: SECRET });
    dbMock.dbWrite.$queryRaw.mockImplementation(dealCopyCheckFor(COPY));
  });

  it('as the thumbnail', async () => {
    expect(await seed({ thumbnail: { imageId: COPY } })).toBe(403);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('as the source image', async () => {
    expect(await seed({ thumbnail: { imageId: PLAIN }, sourceImageId: COPY })).toBe(403);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('POSITIVE CONTROL: other images reach the write', async () => {
    expect(await seed({ thumbnail: { imageId: PLAIN }, sourceImageId: PLAIN })).not.toBe(403);
    expect(dbMock.dbWrite.$transaction).toHaveBeenCalled();
  });
});
