import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { articleUnpublishNotifications } from '~/server/notifications/article-unpublish.notifications';

/** The `article-unpublished` sweep's own SQL, run against a real Postgres `Article` table. Ids are invented. */

type Def = (typeof articleUnpublishNotifications)['article-unpublished'];
const def = (articleUnpublishNotifications as Record<string, Def>)['article-unpublished'];

const LAST_SENT = '2026-12-01T00:00:00.000Z';
const AFTER = '2026-12-02T00:00:00.000Z';

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(
    `CREATE TABLE "Article" (id int PRIMARY KEY, "userId" int, title text, metadata jsonb)`
  );
  const rows: [number, object][] = [
    [1, { unpublishedReason: 'spam', customMessage: 'internal note', unpublishedAt: AFTER }],
    [
      2,
      {
        unpublishedReason: 'other',
        customMessage: 'Please credit the source.',
        unpublishedAt: AFTER,
      },
    ],
    [3, { unpublishedReason: 'made-up-reason', customMessage: 'note', unpublishedAt: AFTER }],
    [4, { unpublishedAt: AFTER }],
  ];
  for (const [id, metadata] of rows)
    await db.query(`INSERT INTO "Article" VALUES ($1, 5, 'T', $2)`, [id, JSON.stringify(metadata)]);
});
afterAll(() => db.close());

const sweep = async () => {
  const sql = (def.prepareQuery as (input: { lastSent: string }) => string)({
    lastSent: LAST_SENT,
  });
  const { rows } = await db.query<{ details: { articleId: number; customMessage: string | null } }>(
    sql
  );
  return new Map(rows.map((row) => [row.details.articleId, row.details]));
};

describe('article-unpublished sweep', () => {
  it('notifies only for a reason a moderator picks', async () => {
    expect([...(await sweep()).keys()].sort()).toEqual([1, 2]);
  });

  it('stores the moderator note only for "other", where the author is shown it', async () => {
    const sent = await sweep();
    expect(sent.get(2)?.customMessage).toBe('Please credit the source.');
    expect(sent.get(1)?.customMessage).toBeNull();
  });
});
