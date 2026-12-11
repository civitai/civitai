import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
import handler from '~/pages/api/og';

/**
 * `/api/og?type=tree-invite`: a private tree's invite card, served signed out to link previews.
 * The tree's picture is the one thing on it the invite page itself gates, so it is drawn only for an
 * open tree whose picture still passes the line's check (a primary read), never for a closed one.
 */

type CapturedRes = NextApiResponse & { _status: number; _headers: Record<string, string> };

async function render(code: string) {
  const res = { _status: 200, _headers: {} } as unknown as CapturedRes;
  res.status = vi.fn((s: number) => ((res._status = s), res)) as never;
  res.setHeader = vi.fn(
    (k: string, v: string) => ((res._headers[k.toLowerCase()] = v), res)
  ) as never;
  res.send = vi.fn(() => res) as never;
  res.json = vi.fn(() => res) as never;
  res.end = vi.fn(() => res) as never;
  await handler(
    {
      method: 'GET',
      query: { type: 'tree-invite', id: code },
      headers: {},
    } as unknown as NextApiRequest,
    res
  );
  return res;
}

const CODE = 'abcdefghijklmnop';
const TREE_IMAGE_ID = 4242;
const AVATAR_IMAGE_ID = 77;
const inviteRow = (status: string, pictureId: number | null = null) => ({
  status,
  imageId: TREE_IMAGE_ID,
  username: 'holly_jolly',
  ornaments: 12,
  members: 3,
  pictureId,
});
const readOf = (id: number) => expect.objectContaining({ where: expect.objectContaining({ id }) });

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.image.findFirst.mockReset();
  dbMock.dbRead.image.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.image.findFirst.mockReset();
});

describe('/api/og?type=tree-invite', () => {
  it('reads the tree picture for an open tree that passes the line check', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([inviteRow('private_open')]);
    dbMock.dbWrite.image.findFirst.mockResolvedValue({ id: TREE_IMAGE_ID });
    await render(CODE);

    expect(dbMock.dbRead.image.findFirst).toHaveBeenCalledWith(readOf(TREE_IMAGE_ID));
  });

  it('never reads the tree picture when it fails the line check', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([inviteRow('private_open')]);
    dbMock.dbWrite.image.findFirst.mockResolvedValue(null);
    await render(CODE);

    // The line check ran, and its refusal stopped the read.
    expect(dbMock.dbWrite.image.findFirst).toHaveBeenCalled();
    expect(dbMock.dbRead.image.findFirst).not.toHaveBeenCalled();
  });

  it("filters the inviter's picture as the og card filters every image", async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([inviteRow('private_open', AVATAR_IMAGE_ID)]);
    dbMock.dbWrite.image.findFirst.mockResolvedValue(null);
    await render(CODE);

    expect(dbMock.dbRead.image.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: AVATAR_IMAGE_ID, type: { not: 'audio' } }),
      })
    );
  });

  it('draws the generic card for a shipped tree', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([inviteRow('shipped')]);
    const failed = vi.spyOn(console, 'error');
    const res = await render(CODE);

    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalled();
    expect(dbMock.dbWrite.image.findFirst).not.toHaveBeenCalled();
    // Not the error branch, which takes the same cache.
    expect(failed).not.toHaveBeenCalled();
    // The no-entity branch's cache. An invite card would take the short one.
    expect(res._headers['cache-control']).toBe('public, max-age=3600, s-maxage=3600');
  });
});
