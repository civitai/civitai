import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import type * as LagHelpers from '~/server/db/db-lag-helpers';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
// A .com title shows only against the managed list version it was stamped under.
const LIST = 'list-v1';
setProfanityListReaderForTests({
  read: async () => ({ blocked: null, allowed: null, source: 'managed', version: LIST }),
});
afterAll(() => setProfanityListReaderForTests());

// As in production: civitai.red is both the blue and the red domain.
vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
vi.stubEnv('SERVER_DOMAIN_GREEN_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_BLUE_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_RED_ALIASES', '');

const { findFirst, drawn } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  drawn: [] as { title: string; description: string }[],
}));

// The card is drawn from the element passed to ImageResponse; keep the data it was given.
vi.mock('next/og', () => ({
  ImageResponse: class {
    constructor(element: { props?: { data?: { title: string; description: string } } }) {
      if (element.props?.data) drawn.push(element.props.data);
    }
    async arrayBuffer() {
      return new ArrayBuffer(0);
    }
  },
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof LagHelpers>()),
  getDbWithoutLag: vi.fn(async () => ({ model: { findFirst } })),
}));

// Only civitai.com has a Cloudflare zone here, as when CF_ZONE_IDS omits a served host.
envMock.set({ CF_ZONE_ID: 'zone', CF_ZONE_IDS: '' });
const { default: handler } = await import('~/pages/api/og');

const RED_TITLE = 'Red title';
const COM_TITLE = 'Com title';

const base = {
  name: RED_TITLE,
  description: '<p>Red description</p>',
  sfwName: COM_TITLE,
  sfwDescription: '<p>Com description</p>',
  coverImageId: null,
  sfwCoverImageId: null as number | null,
  nsfw: false,
  nsfwLevel: 1,
  type: 'LORA',
  meta: null as unknown,
  mode: null,
  userId: 10,
  minor: false,
  sfwOnly: false,
  user: { username: 'owner', settings: null },
  modelVersions: [{ id: 2, description: '<p>Red version notes</p>' }],
};
// Mature and held by the listing intent check's lock, so it keeps the neutral name.
const matureNoCover = {
  ...base,
  nsfw: true,
  nsfwLevel: 28,
  meta: { systemNsfwLock: { source: 'com-face-intent', at: '2026-01-01T00:00:00Z' } } as unknown,
};
// Mature with nothing holding its title back.
const matureClean = {
  ...base,
  nsfw: true,
  nsfwLevel: 28,
  meta: { comTitleChecked: { name: RED_TITLE, list: LIST } },
};
const matureListed = { ...matureNoCover, nsfwLevel: 29, sfwCoverImageId: 5 };
const matureRemoved = {
  ...matureNoCover,
  meta: {
    comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
  },
};
const matureNoComText = { ...matureNoCover, sfwName: null, sfwDescription: null };

let cacheControl: string | undefined;
const card = async (model: object, host?: string) => {
  findFirst.mockResolvedValue(model);
  drawn.length = 0;
  cacheControl = undefined;
  const res = {
    status: vi.fn(() => res),
    setHeader: vi.fn((name: string, value: string) => {
      if (name.toLowerCase() === 'cache-control') cacheControl = value;
      return res;
    }),
    send: vi.fn(() => res),
    json: vi.fn(() => res),
    end: vi.fn(() => res),
  } as unknown as NextApiResponse;
  await handler(
    {
      method: 'GET',
      query: { type: 'model', id: '1' },
      headers: host ? { host } : {},
    } as unknown as NextApiRequest,
    res
  );
  expect(drawn).toHaveLength(1);
  return drawn[0];
};

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.modelMetric.findUnique.mockResolvedValue(null as never);
  dbMock.dbRead.image.findFirst.mockResolvedValue(null as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

// Which face each host serves: docs/features/model-com-face.md.
describe('/api/og?type=model face by host', () => {
  it.each([
    ['without a .com cover', matureNoCover],
    ['listed on .com', matureListed],
  ])('the civitai.red card shows a mature model %s its .red title', async (_, model) => {
    const drawnCard = await card(model, 'civitai.red');
    expect(drawnCard.title).toBe(RED_TITLE);
    expect(drawnCard.description).toContain('Red version notes');
  });

  it.each([
    ['without a .com cover', matureNoCover],
    ['taken off .com by the re-check', matureRemoved],
    ['without any .com text', matureNoComText],
  ])('the civitai.com card names a mature model %s neutrally', async (_, model) => {
    const drawnCard = await card(model, 'civitai.com');
    expect(drawnCard.title).toBe(NEUTRAL_MODEL_NAME);
    expect(drawnCard.description).toBe('');
  });

  // Policy: docs/features/model-com-face.md.
  it('the civitai.com card shows the stored title of a mature model nothing holds back, with no description', async () => {
    const drawnCard = await card(matureClean, 'civitai.com');
    expect(drawnCard.title).toBe(RED_TITLE);
    expect(drawnCard.description).toBe('');
  });

  it('a request with no host gets the civitai.com card', async () => {
    expect((await card(matureNoCover)).title).toBe(NEUTRAL_MODEL_NAME);
  });

  it('the civitai.com card shows a mature model listed there its .com pair', async () => {
    const drawnCard = await card(matureListed, 'civitai.com');
    expect(drawnCard.title).toBe(COM_TITLE);
    expect(drawnCard.description).toContain('Com description');
  });

  it.each(['civitai.com', 'civitai.red'])(
    'a non-mature model with a .com pair shows it on %s, as before',
    async (host) => {
      expect((await card(base, host)).title).toBe(COM_TITLE);
    }
  );
});

// A takedown purges a card only where Cloudflare has a zone for the host; anywhere else the card
// must expire on its own rather than sit at the edge for a week.
describe('/api/og?type=model edge cache by host', () => {
  it('is long on civitai.com, whose zone a takedown purges', async () => {
    await card(matureListed, 'civitai.com');
    expect(cacheControl).toContain('s-maxage=604800');
  });

  it.each(['civitai.red', undefined])('is short on %s, with no zone to purge', async (host) => {
    await card(matureListed, host);
    expect(cacheControl).toBe('public, max-age=300, s-maxage=300');
  });
});
