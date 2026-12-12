import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as PromClient from '~/server/prom/client';
import type * as DbHelpers from '~/server/db/db-helpers';

const { queryWithTimeoutMock } = vi.hoisted(() => ({ queryWithTimeoutMock: vi.fn() }));

vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof PromClient>();
  return { ...actual, registerCounter: () => ({ inc: vi.fn() }) };
});
vi.mock('~/server/db/db-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof DbHelpers>();
  return { ...actual, queryWithTimeout: queryWithTimeoutMock };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));

import { getAllImages, getAllImagesIndex } from '../image.service';

/** A 3D model's gallery answers a viewer only when the model itself does (`canServeModel3DById`). */

const MODEL3D = 3;
const STRANGER = 99;

const gallery = (user?: { id: number; isModerator: boolean }) =>
  getAllImages({
    limit: 50,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    model3dId: MODEL3D,
    user,
    // What the router sets for a session caller.
    asOwner: true,
    asModerator: true,
  } as unknown as Parameters<typeof getAllImages>[0]).catch(() => 'reached the query');

beforeEach(() => {
  queryWithTimeoutMock.mockReset().mockRejectedValue(new Error('stop here'));
  dbMock.dbRead.model3D.findFirst.mockReset();
});

describe('getAllImages for a 3D model gallery', () => {
  it('answers an empty page, without querying images, when the model is not served to the viewer', async () => {
    dbMock.dbRead.model3D.findFirst.mockResolvedValue(null);
    expect(await gallery({ id: STRANGER, isModerator: false })).toEqual({
      nextCursor: undefined,
      items: [],
    });
    expect(queryWithTimeoutMock).not.toHaveBeenCalled();
  });

  it('queries images when the model is served to the viewer', async () => {
    dbMock.dbRead.model3D.findFirst.mockResolvedValue({ userId: 7, poi: false } as never);
    expect(await gallery({ id: STRANGER, isModerator: false })).toBe('reached the query');
    expect(queryWithTimeoutMock).toHaveBeenCalled();
  });

  it('queries images for a moderator without asking whether the model is served', async () => {
    expect(await gallery({ id: STRANGER, isModerator: true })).toBe('reached the query');
    expect(dbMock.dbRead.model3D.findFirst).not.toHaveBeenCalled();
    expect(queryWithTimeoutMock).toHaveBeenCalled();
  });
});

describe('getAllImagesIndex for a 3D model gallery', () => {
  const indexGallery = (user: { id: number; isModerator: boolean }) =>
    getAllImagesIndex({
      limit: 50,
      period: 'AllTime',
      periodMode: 'published',
      sort: 'Newest',
      browsingLevel: 31,
      include: [],
      model3dId: MODEL3D,
      user,
      asOwner: true,
      asModerator: true,
    } as unknown as Parameters<typeof getAllImagesIndex>[0]).catch(() => 'reached the feed');

  it('answers an empty page when the model is not served to the viewer', async () => {
    dbMock.dbRead.model3D.findFirst.mockResolvedValue(null);
    expect(await indexGallery({ id: STRANGER, isModerator: false })).toEqual({
      nextCursor: undefined,
      items: [],
    });
    expect(queryWithTimeoutMock).not.toHaveBeenCalled();
  });

  it('goes on to serve the page when the model is served to the viewer', async () => {
    // Without a feed service (as here) the index path answers from Postgres: the page query runs.
    dbMock.dbRead.model3D.findFirst.mockResolvedValue({ userId: 7, poi: false } as never);
    expect(await indexGallery({ id: STRANGER, isModerator: false })).toBe('reached the feed');
    expect(queryWithTimeoutMock).toHaveBeenCalled();
  });
});
