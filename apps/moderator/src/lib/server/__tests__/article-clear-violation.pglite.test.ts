import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

const { dbHandle, createNotification } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  createNotification: vi.fn(async (_: Record<string, unknown>) => undefined),
}));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
vi.mock('../notifications', () => ({ getNotifications: () => ({ createNotification }) }));

const { clearArticleViolation } = await import('../article-moderation');
const { applyGrants, canAccess } = await import('../access');

const SCHEMA = `
CREATE TABLE "Article" (
  "id" INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "status" TEXT NOT NULL, "title" TEXT,
  "publishedAt" TIMESTAMP(3), "scheduledAt" TIMESTAMP(3), "metadata" JSONB
);
CREATE TABLE "ModActivity" (
  id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER,
  activity TEXT NOT NULL, details JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
);
`;

const AUTHOR = 7;
const MODERATOR = 3;
const ARTICLE = 50;
const PUBLISHED_AT = '2026-01-01T00:00:00Z';
const VIOLATION = { unpublishedReason: 'other', customMessage: 'Fix it', unpublishedBy: MODERATOR };

let db: PGlite;

beforeEach(async () => {
  createNotification.mockClear();
  db = await freshPglite();
  await db.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

const seed = (status: string, metadata: object, extra: { scheduledAt?: string } = {}) =>
  db.query(
    `INSERT INTO "Article" (id, "userId", status, title, "publishedAt", "scheduledAt", metadata)
     VALUES ($1, $2, $3, 'Title', $4, $5, $6::jsonb)`,
    [ARTICLE, AUTHOR, status, PUBLISHED_AT, extra.scheduledAt ?? null, JSON.stringify(metadata)]
  );

const article = async () =>
  (
    await db.query<{
      status: string;
      metadata: Record<string, unknown>;
      publishedAt: Date | null;
      scheduledAt: Date | null;
    }>(`SELECT status, metadata, "publishedAt", "scheduledAt" FROM "Article" WHERE id = ${ARTICLE}`)
  ).rows[0];

const activity = async () =>
  (
    await db.query<{ userId: number; entityType: string; entityId: number; details: object }>(
      `SELECT "userId", "entityType", "entityId", details FROM "ModActivity" WHERE activity = 'clearViolation'`
    )
  ).rows;

const clear = (reason: string | null = null) =>
  clearArticleViolation({ articleId: ARTICLE, userId: MODERATOR, reason });

describe("a moderator clearing an article's violation", () => {
  it('hands a published article back to its author unpublished, records it and tells the author', async () => {
    await seed('UnpublishedViolation', { ...VIOLATION, unpublishedAt: '2026-02-01T00:00:00Z' });

    expect(await clear('  fixable  ')).toEqual({ ok: true });

    const row = await article();
    expect(row.status).toBe('Unpublished');
    // The violation keys gone, so the main app's owner lock and the queue's Restore no longer apply.
    expect(row.metadata).toEqual({ unpublishedAt: '2026-02-01T00:00:00Z' });
    expect(row.publishedAt).toEqual(new Date(PUBLISHED_AT));
    expect(await activity()).toEqual([
      {
        userId: MODERATOR,
        entityType: 'article',
        entityId: ARTICLE,
        details: {
          to: 'Unpublished',
          unpublishedReason: 'other',
          unpublishedBy: MODERATOR,
          reason: 'fixable',
        },
      },
    ]);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification.mock.calls[0][0]).toMatchObject({
      userId: AUTHOR,
      type: 'system-message',
      details: { url: `/articles/${ARTICLE}/edit` },
    });
  });

  it('returns a blocked draft to Draft, and drops its schedule', async () => {
    await seed(
      'UnpublishedViolation',
      { ...VIOLATION, statusBeforeViolation: 'Draft' },
      { scheduledAt: '2026-01-02T00:00:00Z' }
    );

    expect(await clear()).toEqual({ ok: true });

    expect(await article()).toMatchObject({ status: 'Draft', scheduledAt: null, metadata: {} });
  });

  it('never publishes, whatever the block recorded as the status before it', async () => {
    await seed('UnpublishedViolation', { ...VIOLATION, statusBeforeViolation: 'Published' });

    expect(await clear()).toEqual({ ok: true });

    expect((await article()).status).toBe('Unpublished');
  });

  it.each(['Published', 'Unpublished', 'Draft'])(
    'refuses an article that is %s, and changes nothing',
    async (status) => {
      await seed(status, VIOLATION);

      expect(await clear()).toEqual({
        ok: false,
        error: 'Article is not unpublished as a violation',
      });

      expect(await article()).toMatchObject({ status, metadata: VIOLATION });
      expect(await activity()).toEqual([]);
      expect(createNotification).not.toHaveBeenCalled();
    }
  );
});

// The action posts to the queue's own path, which `hooks.server.ts` gates (after the spoke guard has
// already turned away anyone who is not a moderator).
describe('who can reach the clear action', () => {
  beforeEach(() => applyGrants({ '/articles/unpublished': ['moderator:articles'] }));

  it('refuses a user without the queue grant', () => {
    expect(canAccess({ roles: [] }, '/articles/unpublished')).toBe(false);
    expect(canAccess({ roles: ['moderator:other'] }, '/articles/unpublished')).toBe(false);
  });

  it('lets a moderator holding the queue grant through', () => {
    expect(canAccess({ roles: ['moderator:articles'] }, '/articles/unpublished')).toBe(true);
  });
});
