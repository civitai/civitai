import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { commentSurfaces } from '~/server/services/commentv3/surfaces';

const AUTHOR = 5;
const narrowKey = {
  apiKeyId: 9,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9 },
  tokenScope: 1n,
};

// The database is the boundary: the surface's own `where` decides, so the stub answers as a post
// row would for that `where`: a draft of AUTHOR's is found only through the author branch.
beforeEach(() => {
  dbMock.dbRead.post.findFirst.mockImplementation((async ({
    where,
  }: {
    where: { OR?: unknown[] };
  }) =>
    JSON.stringify(where.OR ?? []).includes(`{"userId":${AUTHOR}}`) ? { id: 1 } : null) as never);
});

const read = (ctx: Record<string, unknown>) =>
  commentSurfaces.post.assertVisible!(1, { user: { id: AUTHOR }, ...ctx } as never);

describe("a post's comment thread", () => {
  it("opens for the author's own draft on their session", async () => {
    await expect(read({})).resolves.toBeUndefined();
  });

  it("is not found on the author's narrow-scope key, which reads as no one", async () => {
    await expect(read(narrowKey)).rejects.toThrow('Post not found');
  });
});
