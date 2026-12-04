import { describe, it, expect, vi } from 'vitest';
// Static import, same reasoning as get-models-raw.transient-503.test.ts.
import { getModelsRaw } from '~/server/services/model.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

redisMock.redis.packed.get.mockImplementation(async () => null);
redisMock.redis.packed.set.mockImplementation(async () => undefined);

const { capturedQueries } = vi.hoisted(() => ({
  capturedQueries: [] as { text: string; values: unknown[] }[],
}));

vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {
    cancellableQuery: vi.fn(async (query: { text: string; values: unknown[] }) => {
      capturedQueries.push(query);
      return { result: async () => [], cancel: async () => undefined };
    }),
  },
  pgDbWrite: {},
  pgDbReadLong: {},
}));
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: vi.fn(),
  queueImageSearchIndexUpdate: vi.fn(),
}));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn().mockResolvedValue(false) }));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn().mockResolvedValue({ emptyResult: false }),
}));

const OWNER = 3300;
const STRANGER = 4400;

const MINOR = /\(\w+\."minor" = false OR mm\."userId" = \$(\d+)\)|\w+\."minor" = false/g;

/**
 * The minor clause's owner arm, as the id bound into it, or `null` when there is none. `username`
 * scopes the feed to a creator's profile, so the stranger case can tell the viewer from the owner.
 */
async function exemptedIdFor(
  viewer: { id: number } | undefined,
  profile?: string,
  ownerView?: boolean
) {
  capturedQueries.length = 0;
  if (profile) dbMock.dbRead.user.findUnique.mockResolvedValueOnce({ id: OWNER } as never);
  await getModelsRaw({
    input: { browsingLevel: 1, take: 10, disableMinor: true, username: profile } as never,
    user: viewer ? ({ ...viewer, isModerator: false } as never) : undefined,
    ownerView,
  });
  expect(capturedQueries).toHaveLength(1);
  const { text, values } = capturedQueries[0];
  // Exactly one: the clauses are ANDed, so a leftover bare clause hides the viewer's rows again.
  const matches = [...text.matchAll(MINOR)];
  expect(
    matches.map((m) => m[0]),
    `expected exactly one minor clause in: ${text}`
  ).toHaveLength(1);
  return matches[0][1] ? values[Number(matches[0][1]) - 1] : null;
}

describe('getModelsRaw minor exclusion', () => {
  it('exempts the signed-in viewer by id', async () => {
    expect(await exemptedIdFor({ id: OWNER })).toBe(OWNER);
  });

  it("exempts the viewer, not the profile owner, on someone else's profile", async () => {
    expect(await exemptedIdFor({ id: STRANGER }, 'owner')).toBe(STRANGER);
  });

  it("exempts no one on the owner's scoped key (no owner view)", async () => {
    expect(await exemptedIdFor({ id: OWNER }, undefined, false)).toBeNull();
  });

  it('exempts no one for a signed-out viewer', async () => {
    expect(await exemptedIdFor(undefined, 'owner')).toBeNull();
  });
});

describe('getModelsRaw availability=Private', () => {
  const MODERATOR = 5500;
  async function privateListing(viewer: { id: number; isModerator?: boolean } | undefined) {
    capturedQueries.length = 0;
    dbMock.dbRead.user.findUnique.mockResolvedValueOnce({ id: OWNER } as never);
    return getModelsRaw({
      input: { browsingLevel: 1, take: 10, availability: 'Private', username: 'owner' } as never,
      user: viewer ? ({ isModerator: false, ...viewer } as never) : undefined,
    }).then(
      () => {
        const [query] = capturedQueries;
        expect(query.text).toMatch(/"availability" = \$\d+::"Availability"/);
        expect(query.values).toContain('Private');
        return 'listed';
      },
      (error: { code?: string }) => error.code ?? 'error'
    );
  }

  it('refuses a signed-out viewer', async () => {
    expect(await privateListing(undefined)).toBe('UNAUTHORIZED');
    expect(capturedQueries).toHaveLength(0);
  });

  it('refuses a signed-in viewer who is not the owner', async () => {
    expect(await privateListing({ id: STRANGER })).toBe('UNAUTHORIZED');
    expect(capturedQueries).toHaveLength(0);
  });

  it("lists the owner's own", async () => {
    expect(await privateListing({ id: OWNER })).toBe('listed');
  });

  it('lists them for a moderator', async () => {
    expect(await privateListing({ id: MODERATOR, isModerator: true })).toBe('listed');
  });
});
