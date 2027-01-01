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
import {
  GET_ALL_IMAGES_PER_MODEL_SLIM,
  buildGetAllModelImages,
} from '~/server/utils/model-getall-images';
import type { SessionUser } from '~/types/session';

type Image = { id: number; nsfwLevel: number };
type Model = { id: number; nsfwLevel: number; domain?: string; images?: Image[] };
type HydrateArgs = {
  input: { browsingLevel?: number; limit?: number };
  onlyModelIds?: number[];
  domain?: string;
  user?: unknown;
  imagesPerModel?: number;
  biasImageSlice?: boolean;
};

/**
 * The models query: the rows whose level and domain the request admits, by id when asked, in id
 * order, at most `limit`, each carrying the images the real hydration would send.
 */
function fakeHydrate(rows: Model[]) {
  return vi.fn(
    async ({ input, onlyModelIds, domain, imagesPerModel, biasImageSlice }: HydrateArgs) => ({
      items: rows
        .filter((row) => (row.nsfwLevel & (input.browsingLevel ?? 0)) !== 0)
        .filter((row) => !row.domain || row.domain === domain)
        .filter((row) => !onlyModelIds || onlyModelIds.includes(row.id))
        .sort((a, b) => a.id - b.id)
        .slice(0, input.limit)
        .map((row) => ({
          ...row,
          images: buildGetAllModelImages(row.images ?? [], imagesPerModel, biasImageSlice),
        })),
      nextCursor: undefined,
      isPrivate: false,
    })
  );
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

  it("keeps one domain's row out of another domain at the same level", async () => {
    const hydrate = fakeHydrate([
      { id: 1, nsfwLevel: PG, domain: 'green' },
      { id: 2, nsfwLevel: PG, domain: 'blue' },
    ]);

    const green = await getLandingHot({ browsingLevel: PG, domain: 'green' }, asHydrate(hydrate));
    const blue = await getLandingHot({ browsingLevel: PG, domain: 'blue' }, asHydrate(hydrate));

    expect(green.map((m) => m.id)).toEqual([1]);
    expect(blue.map((m) => m.id)).toEqual([2]);
  });

  it('sends the slim image set, still holding an image of every level the model has', async () => {
    // Eleven PG-13 images lead the showcase; the only PG image comes last.
    const images = [
      ...Array.from({ length: 11 }, (_, i) => ({ id: i + 1, nsfwLevel: PG13 })),
      { id: 12, nsfwLevel: PG },
    ];
    const hydrate = fakeHydrate([{ id: 1, nsfwLevel: PG | PG13, images }]);

    const [model] = await getLandingHot(
      { browsingLevel: PG | PG13, domain: 'green' },
      asHydrate(hydrate)
    );

    expect(model.images).toHaveLength(GET_ALL_IMAGES_PER_MODEL_SLIM);
    expect(model.images.map((image) => image.nsfwLevel)).toContain(PG);
  });
});

describe('getForYouShelf', () => {
  const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id, nsfwLevel: PG }));
  const shelf = (
    overrides: Partial<Parameters<typeof getForYouShelf>[0]> = {},
    { cohort = true, lead = [8, 3, 5, 1, 7, 2, 4, 6] }: { cohort?: boolean; lead?: number[] } = {}
  ) =>
    getForYouShelf(
      { user, fullCredential: true, browsingLevel: PG, options, ...overrides },
      {
        isCohort: async () => cohort,
        leadIds: async () => lead,
        hydrate: asHydrate(fakeHydrate(rows)),
      }
    );

  it('serves up to seven of the lead, in lead order', async () => {
    expect((await shelf()).map((m) => m.id)).toEqual([8, 3, 5, 1, 7, 2, 4]);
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
    expect(await shelf({}, { lead: [1, 2, 3, 99] })).toEqual([]);
    expect(await shelf({}, { lead: [] })).toEqual([]);
  });

  it('shows a row of four', async () => {
    expect((await shelf({}, { lead: [4, 3, 2, 1] })).map((m) => m.id)).toEqual([4, 3, 2, 1]);
  });
});

describe('getRecentShelf', () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, nsfwLevel: PG }));

  it('serves the models it is given, in that order', async () => {
    const items = await getRecentShelf(
      { ids: [9, 2, 5], browsingLevel: PG, options },
      asHydrate(fakeHydrate(rows))
    );
    expect(items.map((m) => m.id)).toEqual([9, 2, 5]);
  });

  it('drops a model above the requested level', async () => {
    const items = await getRecentShelf(
      { ids: [3, 15, 1], browsingLevel: PG, options },
      asHydrate(fakeHydrate([...rows, { id: 15, nsfwLevel: PG13 }]))
    );
    expect(items.map((m) => m.id)).toEqual([3, 1]);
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
