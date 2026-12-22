import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as PromClient from '~/server/prom/client';

// Which image reads the shared query cache keeps, and that a signed-in collection read is keyed per
// viewer. Mock recipe follows collection-review-image-read.test.ts.

const { cached, permissions, rows } = vi.hoisted(() => ({
  cached: [] as { ttl: number; query: { text: string; values: unknown[] } }[],
  permissions: { current: { read: true } as Record<string, boolean> },
  // Set: the cache answers these raw rows instead of stopping the read.
  rows: { current: null as Record<string, unknown>[] | null },
}));

vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof PromClient>();
  return { ...actual, registerCounter: () => ({ inc: vi.fn() }) };
});
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTags: vi.fn().mockResolvedValue({ emptyResult: false }),
}));

vi.mock('~/server/services/collection.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getUserCollectionPermissionsById: vi.fn(async () => permissions.current),
}));

vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  queryCacheRaw:
    () =>
    async (query: { text: string; values: unknown[] }, { ttl }: { ttl: number }) => {
      if (rows.current) return rows.current.map((r) => ({ ...r }));
      cached.push({ ttl, query });
      throw new Error('stop here');
    },
}));

import { env } from '~/env/server';
import { getAllImages } from '../image.service';
import { ownerTabImageSql } from '~/server/common/image-visibility';

const VIEWER = { id: 10, isModerator: false };
const OTHER_VIEWER = { id: 11, isModerator: false };

async function read(filters: object, user?: object) {
  cached.length = 0;
  await getAllImages({
    // The session views the feed grants a session or full-access key.
    asModerator: true,
    asOwner: true,
    limit: 20,
    period: 'AllTime',
    periodMode: 'stats',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    user,
    ...filters,
  } as unknown as Parameters<typeof getAllImages>[0]).catch(() => undefined);
  expect(cached, 'the read no longer reaches the query cache').toHaveLength(1);
  return cached[0];
}

beforeAll(() => {
  (env as Record<string, unknown>).IMAGE_QUERY_CACHING = true;
});

describe("a collection image read's query cache", () => {
  it('keeps caching a model version gallery read inside a collection for a signed-in viewer', async () => {
    const filters = { collectionId: 7, modelVersionId: 3 };
    expect((await read(filters, VIEWER)).ttl).toBeGreaterThan(0);
    expect((await read(filters)).ttl).toBeGreaterThan(0);
  });

  it("keys a signed-in viewer's collection read apart from another viewer's", async () => {
    const filters = { collectionId: 7, modelVersionId: 3 };
    const mine = (await read(filters, VIEWER)).query;
    const theirs = (await read(filters, OTHER_VIEWER)).query;
    expect([mine.text, mine.values]).not.toEqual([theirs.text, theirs.values]);
  });
});

// The owner's own media tab (`ownerSeesHeld`) lists their held images, so its read is never written to
// the shared query cache, and its key never matches another viewer's.
const OWNER = VIEWER;
const STRANGER = OTHER_VIEWER;
const MODERATOR = { id: 12, isModerator: true };
const squash = (sql: string) => sql.replace(/\$\d+/g, '?').replace(/\s+/g, ' ');

async function readTab(
  filters: object,
  user?: object,
  views = { asModerator: true, asOwner: true }
) {
  cached.length = 0;
  await getAllImages({
    ...views,
    limit: 20,
    period: 'AllTime',
    periodMode: 'stats',
    sort: 'Newest',
    browsingLevel: 1,
    include: [],
    user,
    ...filters,
  } as unknown as Parameters<typeof getAllImages>[0]).catch(() => undefined);
  expect(cached, 'the read no longer reaches the query cache').toHaveLength(1);
  return cached[0];
}

/** Whether the query lifts the holds for `viewerId`'s own images. */
const liftsFor = (query: { text: string; values: unknown[] }, viewerId: number) => {
  const arm = ownerTabImageSql(viewerId, 1);
  if (!squash(query.text).includes(squash(arm.text))) return false;
  // The arm's own values, the viewer's id among them, in one run of the query's values.
  const at = (i: number) => arm.values.every((v, j) => query.values[i + j] === v);
  return query.values.some((_, i) => at(i));
};

const profile = { userId: OWNER.id };

describe("the owner's own media tab and the query cache", () => {
  it('is never written to the cache', async () => {
    const owner = await readTab({ ...profile, ownerSeesHeld: true }, OWNER);
    expect(liftsFor(owner.query, OWNER.id)).toBe(true);
    expect(owner.ttl).toBe(0);
  });

  // A creator-scoped read is uncached already; `ownerSeesHeld` must keep it so if that changes. A
  // version gallery read is a shape the cache keeps, so it shows the flag alone forces no-cache.
  it('forces no-cache by itself, on a shape the cache would otherwise keep', async () => {
    const gallery = { modelVersionId: 3 };
    expect((await readTab(gallery, OWNER)).ttl, 'control: this shape is cached').toBeGreaterThan(0);
    expect((await readTab({ ...gallery, ownerSeesHeld: true }, OWNER)).ttl).toBe(0);
  });

  it("never shares a key with another viewer's read of the same profile", async () => {
    const owner = (await readTab({ ...profile, ownerSeesHeld: true }, OWNER)).query;
    for (const viewer of [STRANGER, MODERATOR, undefined]) {
      const theirs = await readTab(profile, viewer);
      expect([theirs.query.text, theirs.query.values]).not.toEqual([owner.text, owner.values]);
      expect(liftsFor(theirs.query, OWNER.id)).toBe(false);
      expect(squash(theirs.query.text)).toContain('i."needsReview" IS NULL');
    }
  });

  it("lifts nothing of the profile owner's for another session, even with ownerSeesHeld set", async () => {
    const theirs = (await readTab({ ...profile, ownerSeesHeld: true }, STRANGER)).query;
    expect(liftsFor(theirs, OWNER.id)).toBe(false);
  });

  it('lifts nothing inside a collection, where a collection manager reads the same images', async () => {
    const inCollection = await readTab({ collectionId: 7, ownerSeesHeld: true }, OWNER);
    expect(liftsFor(inCollection.query, OWNER.id)).toBe(false);
  });

  it("lifts nothing without the owner's view (a scoped key)", async () => {
    const keyed = await readTab({ ...profile, ownerSeesHeld: true }, OWNER, {
      asModerator: false,
      asOwner: false,
    });
    expect(liftsFor(keyed.query, OWNER.id)).toBe(false);
    expect(squash(keyed.query.text)).toContain('i."needsReview" IS NULL');
  });
});

// Who added a collection item is answered per viewer, after the shared raw-row cache: the owner and
// managers see every adder, anyone else only their own.
const ADDER_VIEWER = { id: 3, isModerator: false };
const ANYONE = { id: 2, isModerator: false };
const OTHER_ADDER = 4;

const raw = (id: number, addedById: number) => ({
  id,
  name: null,
  url: `00000000-0000-4000-8000-00000000000${id}`,
  nsfwLevel: 1,
  width: 1,
  height: 1,
  hash: null,
  hasMeta: false,
  hasPositivePrompt: false,
  onSite: false,
  remixOfId: null,
  createdAt: new Date('2026-01-01'),
  sortAt: new Date('2026-01-01'),
  mimeType: 'image/png',
  type: 'image',
  metadata: null,
  ingestion: 'Scanned',
  blockedFor: null,
  scannedAt: new Date('2026-01-01'),
  needsReview: null,
  userId: 99,
  postId: 50,
  postTitle: null,
  index: 0,
  publishedAt: new Date('2026-01-01'),
  unpublishedAt: null,
  modelVersionId: null,
  model3dId: null,
  availability: 'Public',
  minor: false,
  poi: false,
  acceptableMinor: false,
  restricted: false,
  cursorId: id,
  collectionItemNote: null,
  collectionItemStatus: 'ACCEPTED',
  collectionItemAddedById: addedById,
});

async function adders(user: object, perms: Record<string, boolean>) {
  permissions.current = { read: true, ...perms };
  rows.current = [raw(1, ADDER_VIEWER.id), raw(2, OTHER_ADDER)];
  const { items } = await getAllImages({
    collectionId: 7,
    limit: 20,
    period: 'AllTime',
    periodMode: 'stats',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    user,
  } as unknown as Parameters<typeof getAllImages>[0]);
  return Object.fromEntries(
    items.map((i) => [
      i.id,
      (i as { collectionItemAddedById?: number | null }).collectionItemAddedById,
    ])
  );
}

afterEach(() => {
  rows.current = null;
  permissions.current = { read: true };
});

describe('a collection image feed answers who added each item', () => {
  it('to the owner, for every item', async () => {
    expect(await adders({ id: 1, isModerator: false }, { isOwner: true, manage: true })).toEqual({
      1: ADDER_VIEWER.id,
      2: OTHER_ADDER,
    });
  });

  it('to a manager, for every item', async () => {
    expect(await adders(ANYONE, { manage: true })).toEqual({ 1: ADDER_VIEWER.id, 2: OTHER_ADDER });
  });

  it('to a contributor, only for their own item', async () => {
    expect(await adders(ADDER_VIEWER, {})).toEqual({ 1: ADDER_VIEWER.id, 2: null });
  });

  it('to anyone else, for no item', async () => {
    expect(await adders(ANYONE, {})).toEqual({ 1: null, 2: null });
  });
});
