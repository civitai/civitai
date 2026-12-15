import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as PromClient from '~/server/prom/client';

// Which image reads the shared query cache keeps, and that a signed-in collection read is keyed per
// viewer. Mock recipe follows collection-review-image-read.test.ts.

const { cached } = vi.hoisted(() => ({
  cached: [] as { ttl: number; query: { text: string; values: unknown[] } }[],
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
  getUserCollectionPermissionsById: vi.fn().mockResolvedValue({ read: true }),
}));

vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  queryCacheRaw:
    () =>
    async (query: { text: string; values: unknown[] }, { ttl }: { ttl: number }) => {
      cached.push({ ttl, query });
      throw new Error('stop here');
    },
}));

import { env } from '~/env/server';
import { getAllImages } from '../image.service';
import { imageHasMetaSql, ownerTabImageSql } from '~/server/common/image-visibility';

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

describe('the metadata filter on a creator-scoped read', () => {
  const filters = { ...profile, withMeta: true };
  const hasMeta = (query: { text: string }) =>
    squash(query.text).includes(squash(imageHasMetaSql().text));

  it("applies on the owner's own media tab", async () => {
    expect(hasMeta((await readTab({ ...filters, ownerSeesHeld: true }, OWNER)).query)).toBe(true);
  });

  it('never appears off the owner read: every other caller is unchanged', async () => {
    for (const viewer of [OWNER, STRANGER, MODERATOR, undefined])
      expect(hasMeta((await readTab(filters, viewer)).query)).toBe(false);
  });
});
