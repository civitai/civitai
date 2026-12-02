import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as ModelService from '~/server/services/model.service';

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
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(async () => ({ model: { findFirst } })),
}));
vi.mock('~/server/db/client', () => ({
  dbRead: {
    modelMetric: { findUnique: vi.fn(() => Promise.resolve(null)) },
    image: { findFirst: vi.fn(async () => null) },
  },
  dbWrite: {},
}));
vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  getShowcaseHeldLevels: vi.fn(async () => new Map()),
}));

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
const matureNoCover = { ...base, nsfw: true, nsfwLevel: 28 };
const matureListed = { ...matureNoCover, nsfwLevel: 29, sfwCoverImageId: 5 };
const matureRemoved = {
  ...matureNoCover,
  meta: {
    comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
  },
};
const matureNoComText = { ...matureNoCover, sfwName: null, sfwDescription: null };

const card = async (model: object, host?: string) => {
  findFirst.mockResolvedValue(model);
  drawn.length = 0;
  const res = {
    status: vi.fn(() => res),
    setHeader: vi.fn(() => res),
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
});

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
    expect(drawnCard.title).toBe('LoRA on Civitai');
    expect(drawnCard.description).toBe('');
  });

  it('a request with no host gets the civitai.com card', async () => {
    expect((await card(matureNoCover)).title).toBe('LoRA on Civitai');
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
