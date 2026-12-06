import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const article = await import('~/server/metrics/article.metrics');
const post = await import('~/server/metrics/post.metrics');
const model3d = await import('~/server/metrics/model3d.metrics');

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "MetricTimeframe" AS ENUM ('Day', 'Week', 'Month', 'Year', 'AllTime');
    CREATE TABLE "CommentV3" (
      id int PRIMARY KEY, "entityType" text NOT NULL, "entityId" int NOT NULL, "parentId" int,
      "createdAt" timestamp(3) NOT NULL DEFAULT '2026-10-01', "deletedAt" timestamp(3),
      "tosViolation" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId") VALUES
      (1, 'article', 10, NULL), (2, 'article', 10, 1), (3, 'article', 10, NULL),
      (4, 'post', 10, NULL),
      (5, 'model3d', 10, NULL);
  `);
});
afterAll(async () => {
  await pg.close();
});

// Entity 20 is queued (a thread was moved off it, or its last comment deleted) and has no comments left.
const ctxFor = (idKey: string) => ({
  lastUpdate: new Date('2026-11-01T00:00:00Z'),
  queue: [10, 20],
  updates: {} as Record<number, Record<string, number>>,
  idKey,
  addAffected: () => undefined,
  jobContext: { checkIfCanceled: () => undefined, on: () => undefined },
  pg: {
    cancellableQuery: async (sql: string, params?: unknown[]) => ({
      cancel: () => undefined,
      result: async () => (await pg.query(sql, params)).rows,
    }),
  },
});

describe('comment counts of a queued entity', () => {
  it.each([
    ['article', article.getCommentTasks, 'articleId', 2],
    ['post', post.getCommentTasks, 'postId', 1],
    ['model3d', model3d.getCommentTasks, 'model3dId', 1],
  ] as const)(
    '%s: an entity left with no comments is written 0',
    async (_, getCommentTasks, idKey, n) => {
      const ctx = ctxFor(idKey);
      const tasks = await getCommentTasks(ctx as never);
      for (const task of tasks) await task();
      expect(ctx.updates).toEqual({
        10: { [idKey]: 10, commentCount: n },
        20: { [idKey]: 20, commentCount: 0 },
      });
    }
  );
});
