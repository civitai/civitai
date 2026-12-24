/**
 * Per moderation ruling: an owner's pending feed lists their held images and tells them only that
 * each is held, or that their appeal is; a moderator gets the hold as stored. Through the real
 * getAllImages, with the page's rows answered where the query leaves for the database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as PromClient from '~/server/prom/client';
import { ImageSort } from '~/server/common/enums';
import { ownTabOrderBy } from '~/server/services/image-own-tab-order';

const rows = vi.hoisted(() => ({ current: [] as Record<string, unknown>[] }));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  queryWithTimeout: vi.fn(async () => ({ rows: rows.current })),
}));
vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof PromClient>();
  return { ...actual, registerCounter: () => ({ inc: vi.fn() }) };
});
const { getAllImages } = await import('../image.service');

const OWNER = 3300;
const heldRow = (needsReview: string | null) => ({
  id: 1,
  cursorId: 1,
  userId: OWNER,
  postId: 10,
  nsfwLevel: 1,
  url: 'k',
  type: 'image',
  ingestion: 'Scanned',
  blockedFor: null,
  needsReview,
  metadata: { width: 10, ruleId: 12, ruleReason: 'rule-reason-text' },
  createdAt: new Date(0),
  sortAt: new Date(0),
});

async function pendingFeed(needsReview: string | null, isModerator: boolean) {
  rows.current = [heldRow(needsReview)];
  const result = await getAllImages({
    asModerator: true,
    asOwner: true,
    limit: 20,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    pending: true,
    user: { id: isModerator ? 5 : OWNER, isModerator },
    userId: OWNER,
  } as unknown as Parameters<typeof getAllImages>[0]);
  return result.items.map((x) => ({ needsReview: x.needsReview, metadata: x.metadata }));
}

async function pendingBlockedFor(blockedFor: string, isModerator: boolean) {
  rows.current = [{ ...heldRow(null), ingestion: 'Blocked', blockedFor }];
  const result = await getAllImages({
    asModerator: true,
    asOwner: true,
    limit: 20,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    pending: true,
    user: { id: isModerator ? 5 : OWNER, isModerator },
    userId: OWNER,
  } as unknown as Parameters<typeof getAllImages>[0]);
  return result.items.map((x) => x.blockedFor);
}

beforeEach(() => {
  rows.current = [];
});

describe("getAllImages: the owner's pending feed", () => {
  it.each([
    ['a minor hold', 'minor', 'review'],
    ['another review', 'poi', 'review'],
    ['their appeal', 'appeal', 'appeal'],
  ])('tells the owner only that %s is held, and no rule', async (_, needsReview, expected) => {
    expect(await pendingFeed(needsReview, false)).toEqual([
      { needsReview: expected, metadata: { width: 10 } },
    ]);
  });

  // The query already drops such a row for a non-moderator; this pins the row cut on its own.
  it.each([
    ['a safety block', 'tos', null],
    ['a hold the owner clears', 'AiNotVerified', 'AiNotVerified'],
  ])('tells the owner of %s only a reason they can act on', async (_, blockedFor, expected) => {
    expect(await pendingBlockedFor(blockedFor, false)).toEqual([expected]);
  });

  it('gives a moderator the block reason as stored', async () => {
    expect(await pendingBlockedFor('tos', true)).toEqual(['tos']);
  });

  it('gives a moderator the hold and the rule as stored', async () => {
    expect(await pendingFeed('csam', true)).toEqual([
      {
        needsReview: 'csam',
        metadata: { width: 10, ruleId: 12, ruleReason: 'rule-reason-text' },
      },
    ]);
  });
});

describe("getAllImages: the owner's own media tab order", () => {
  async function ownTabSql(input: Record<string, unknown>) {
    const { queryWithTimeout } = await import('~/server/db/db-helpers');
    vi.mocked(queryWithTimeout).mockClear();
    await getAllImages({
      asModerator: true,
      asOwner: true,
      limit: 20,
      period: 'AllTime',
      periodMode: 'published',
      sort: 'Newest',
      browsingLevel: 31,
      include: [],
      ownerSeesHeld: true,
      user: { id: OWNER, isModerator: false },
      userId: OWNER,
      ...input,
    } as unknown as Parameters<typeof getAllImages>[0]);
    return vi.mocked(queryWithTimeout).mock.calls.at(-1)?.[2] as { sql: string; values: unknown[] };
  }
  const orderOf = async (input: Record<string, unknown>) =>
    (await ownTabSql(input)).sql.match(/ORDER BY ([^\n]+)/)?.[1].trim();

  it('lists the owner their own images by when each went live, newest or oldest first', async () => {
    expect(await orderOf({})).toBe(ownTabOrderBy(ImageSort.Newest));
    expect(await orderOf({ sort: 'Oldest' })).toBe(ownTabOrderBy(ImageSort.Oldest));
  });

  it("keeps upload order for another user's gallery and the owner's pending view", async () => {
    expect(await orderOf({ user: { id: 5, isModerator: false } })).toBe('i."id" DESC');
    expect(await orderOf({ pending: true })).toBe('i."id" DESC');
  });

  it("keeps a post's own order and the other sorts on the owner's tab", async () => {
    expect(await orderOf({ postId: 1 })).toBe('i."index", i."id"');
    expect(await orderOf({ sort: 'Most Reactions' })).not.toContain('sortAt');
  });

  it('hands out the next page cursor as the go-live time and id of the row after the page', async () => {
    const next = { ...heldRow(null), id: 2, cursorId: '2026-12-14 08:00:00.12|2' };
    rows.current = [heldRow(null), next];
    const { queryWithTimeout } = await import('~/server/db/db-helpers');
    const result = await getAllImages({
      asModerator: true,
      asOwner: true,
      limit: 1,
      period: 'AllTime',
      periodMode: 'published',
      sort: 'Newest',
      browsingLevel: 31,
      include: [],
      ownerSeesHeld: true,
      user: { id: OWNER, isModerator: false },
      userId: OWNER,
    } as unknown as Parameters<typeof getAllImages>[0]);
    const { sql } = vi.mocked(queryWithTimeout).mock.calls.at(-1)?.[2] as { sql: string };
    expect(sql).toContain(`CONCAT(i."sortAt", '|', i."id") "cursorId"`);
    expect(result.nextCursor).toBe('2026-12-14 08:00:00.12|2');
  });

  it("pages the owner's tab from the cursor's go-live time and id", async () => {
    const { sql, values } = await ownTabSql({ cursor: '2026-12-15 19:40:00.12|147865141' });
    expect(sql).toContain('(i."sortAt", i."id") <= (?,?)');
    expect(values).toContainEqual(new Date('2026-12-15T19:40:00.120Z'));
    expect(values).toContain(147865141);
  });

  it("jumps the owner's tab to a month by go-live time, not upload", async () => {
    const { sql, values } = await ownTabSql({ jumpTo: '2026-11' });
    expect(sql).toContain('i."sortAt" < ?');
    expect(sql).not.toContain('j."createdAt"');
    expect(values).toContainEqual(new Date('2026-12-01T00:00:00.000Z'));
  });

  it("jumps the owner's Oldest tab to the start of the month by go-live time", async () => {
    const { sql, values } = await ownTabSql({ sort: 'Oldest', jumpTo: '2026-11' });
    expect(sql).toContain('i."sortAt" >= ?');
    expect(values).toContainEqual(new Date('2026-11-01T00:00:00.000Z'));
  });
});
