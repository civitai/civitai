/**
 * Per moderation ruling: an owner's pending feed lists their held images and tells them only that
 * each is held, or that their appeal is; a moderator gets the hold as stored. Through the real
 * getAllImages, with the page's rows answered where the query leaves for the database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as PromClient from '~/server/prom/client';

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

  // The query never returns a csam hold to its owner (civitai/civitai#12610). This mock feeds one
  // in regardless, to pin that the row mapping alone still names no hold.
  it('names no hold on a csam-held row, should one reach the mapping', async () => {
    expect(await pendingFeed('csam', false)).toEqual([
      { needsReview: 'review', metadata: { width: 10 } },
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
