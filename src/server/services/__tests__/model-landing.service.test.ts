import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import type * as FliptClient from '~/server/flipt/client';

// The coverage rule reads Flipt; every flag answers off, without a Flipt client.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
}));

import {
  getForYouShelf,
  getLandingHot,
  getRecentShelf,
} from '~/server/services/model-landing.service';
import type { SessionUser } from '~/types/session';

type Model = { id: number; nsfwLevel: number };
type HydrateArgs = {
  input: { browsingLevel?: number };
  onlyModelIds?: number[];
  user?: unknown;
};

/** The models query: the rows whose level the request admits, by id when asked, in id order. */
function fakeHydrate(rows: Model[]) {
  return vi.fn(async ({ input, onlyModelIds }: HydrateArgs) => ({
    items: rows
      .filter((row) => (row.nsfwLevel & (input.browsingLevel ?? 0)) !== 0)
      .filter((row) => !onlyModelIds || onlyModelIds.includes(row.id))
      .sort((a, b) => a.id - b.id),
    nextCursor: undefined,
    isPrivate: false,
  }));
}
// The fake stands in for the real hydration, whose item type it does not spell out.
const asHydrate = (fake: ReturnType<typeof fakeHydrate>) => fake as never;

const PG = 1;
const PG13 = 2;
const user = { id: 7 } as SessionUser;
const options = {};

beforeEach(() => {
  installFakeCacheRedis();
});

describe('getLandingHot', () => {
  it('keeps a PG-13 model out of the PG row after the PG-13 row was cached', async () => {
    const hydrate = fakeHydrate([
      { id: 1, nsfwLevel: PG },
      { id: 2, nsfwLevel: PG13 },
    ]);

    const pg13 = await getLandingHot(
      { browsingLevel: PG | PG13, domain: 'green' },
      asHydrate(hydrate)
    );
    const pg = await getLandingHot({ browsingLevel: PG, domain: 'green' }, asHydrate(hydrate));

    expect(pg13.map((m) => m.id)).toEqual([1, 2]);
    expect(pg.map((m) => m.id)).toEqual([1]);
  });
});

describe('getForYouShelf', () => {
  const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id, nsfwLevel: PG }));
  const shelf = (
    overrides: Partial<Parameters<typeof getForYouShelf>[0]> = {},
    { cohort = true, lead = [8, 3, 5, 1, 7, 2, 4] }: { cohort?: boolean; lead?: number[] } = {}
  ) =>
    getForYouShelf(
      { user, fullCredential: true, browsingLevel: PG, options, ...overrides },
      {
        isCohort: async () => cohort,
        leadIds: async () => lead,
        hydrate: asHydrate(fakeHydrate(rows)),
      }
    );

  it('serves up to six of the lead, in lead order', async () => {
    expect((await shelf()).map((m) => m.id)).toEqual([8, 3, 5, 1, 7, 2]);
  });

  it('is empty signed out', async () => {
    expect(await shelf({ user: undefined })).toEqual([]);
  });

  it('is empty for a scoped token', async () => {
    expect(await shelf({ fullCredential: false })).toEqual([]);
  });

  it('is empty outside the personal-hot-lead cohort', async () => {
    expect(await shelf({}, { cohort: false })).toEqual([]);
  });

  it('is empty when fewer than four lead models resolve', async () => {
    expect(await shelf({}, { lead: [1, 2, 99] })).toEqual([]);
    expect(await shelf({}, { lead: [] })).toEqual([]);
  });
});

describe('getRecentShelf', () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, nsfwLevel: PG }));

  it('keeps the order it is given', async () => {
    const items = await getRecentShelf(
      { ids: [9, 2, 5], browsingLevel: PG, options },
      asHydrate(fakeHydrate(rows))
    );
    expect(items.map((m) => m.id)).toEqual([9, 2, 5]);
  });

  it('serves at most twelve', async () => {
    const ids = rows.map((r) => r.id).reverse();
    const items = await getRecentShelf(
      { ids, browsingLevel: PG, options },
      asHydrate(fakeHydrate(rows))
    );
    expect(items.map((m) => m.id)).toEqual(ids.slice(0, 12));
  });
});
