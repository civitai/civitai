import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import handler from '~/pages/api/internal/notifications/render-push';

const TOKEN = 'render-push-test-token';

const TITLE = 'A mature title';
const details = {
  articleId: 11,
  articleTitle: TITLE,
  username: 'author',
  articleCategory: null,
  articleNsfwLevel: 4,
};

async function renderPush(notifications: unknown[]) {
  let status = 0;
  let json: unknown;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: unknown) {
      json = value;
      return res;
    },
  } as unknown as NextApiResponse;
  const req = {
    method: 'POST',
    url: '/api/internal/notifications/render-push',
    query: {},
    headers: { 'x-webhook-token': TOKEN },
    body: { notifications },
  } as unknown as NextApiRequest;
  await handler(req, res);
  expect(status).toBe(200);
  return json as { results: ({ body: string } | null)[] };
}

// Policy: civitai/civitai#12081.
describe('render-push: one payload per recipient browsing level', () => {
  beforeEach(() => {
    resetEnv();
    setEnv({ WEBHOOK_TOKEN: TOKEN });
    dbMock.dbRead.article.findMany.mockResolvedValue([
      {
        id: 11,
        title: TITLE,
        nsfwLevel: 4,
        status: 'Published',
        ingestion: 'Scanned',
        tosViolation: false,
        unlisted: false,
        availability: 'Public',
        user: { id: 7, username: 'author' },
      },
    ] as never);
  });

  it('names a mature article only for a level that includes it', async () => {
    const type = 'new-article-from-following';
    const { results } = await renderPush([
      { type, details, browsingLevel: 31, showNsfw: true },
      { type, details, browsingLevel: 1, showNsfw: true },
      // Mature content switched off: the saved level no longer counts.
      { type, details, browsingLevel: 31, showNsfw: false },
      { type, details, browsingLevel: 0, showNsfw: true },
      { type, details, browsingLevel: null },
      { type, details },
    ]);
    expect(results[0]?.body).toContain(TITLE);
    for (const hidden of results.slice(1)) {
      expect(hidden?.body).toBe(
        "author published a new article. It's hidden at your current browsing level."
      );
      expect(JSON.stringify(hidden)).not.toContain(TITLE);
    }
  });

  it('enriches once per level the entries resolve to, not once per entry', async () => {
    dbMock.dbRead.article.findMany.mockClear();
    const type = 'new-article-from-following';
    await renderPush([
      { type, details, browsingLevel: 31, showNsfw: true },
      { type, details, browsingLevel: 1, showNsfw: true },
      { type, details, browsingLevel: 31, showNsfw: false },
      { type, details, browsingLevel: 0, showNsfw: true },
      { type, details, browsingLevel: null },
      { type, details },
    ]);
    // 31; then 1 twice (saved 1, and 31 with mature off); then 0 three times.
    expect(dbMock.dbRead.article.findMany).toHaveBeenCalledTimes(3);
  });
});
