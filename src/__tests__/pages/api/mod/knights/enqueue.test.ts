import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

const { mockEnqueue, session } = vi.hoisted(() => ({
  mockEnqueue: vi.fn(),
  session: {
    user: {
      id: 7,
      isModerator: true,
      permissions: ['knightsEnqueue'] as string[],
      bannedAt: null,
    },
  },
}));

vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: vi.fn() }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => session),
}));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    retoolAudit = vi.fn();
    userActivity = vi.fn();
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
// The revert reads its logged lifts and their images from here.
const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => ({ kyselyWrite: pgliteKysely(() => holder.pg) }));
vi.mock('~/server/services/knights/enqueue.service', () => ({ enqueueKnightsItems: mockEnqueue }));

import handler from '~/server/api-routes/mod/knights/enqueue';
import revertHandler from '~/server/api-routes/mod/knights/restricted-review-revert';

async function call(body: Record<string, unknown>, method = 'POST', endpoint = handler) {
  const req = { method, headers: {}, body, query: {} } as Parameters<typeof handler>[0];
  let statusCode = 200;
  let payload: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(value: unknown) {
      payload = value;
      return res;
    },
    setHeader: vi.fn(),
    end: () => res,
  } as unknown as Parameters<typeof handler>[1];
  await endpoint(req, res);
  return { status: statusCode, body: payload as Record<string, unknown> };
}

const valid = {
  source: 'dataset-import',
  questionKey: 'knights.image.nsfwLevel',
  items: [{ imageId: 5, priority: 2 }],
};

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await holder.pg.exec(`
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "nsfwLevel" int NOT NULL, "nsfwLevelLocked" boolean NOT NULL, metadata jsonb
    );
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, activity text NOT NULL, "entityType" text, "entityId" int,
      "createdAt" timestamp NOT NULL, details jsonb
    );
  `);
});
afterAll(() => holder.pg.close());

beforeEach(() => {
  vi.clearAllMocks();
  session.user.isModerator = true;
  session.user.permissions = ['knightsEnqueue'];
  mockEnqueue.mockResolvedValue([{ imageId: 5, outcome: 'enqueued', itemId: 11 }]);
  redisMock.sysRedis.multi.mockImplementation(() => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(['OK', 1]),
  }));
  redisMock.sysRedis.ttl.mockResolvedValue(60);
});

describe('knights.enqueue', () => {
  it('hands the contract to the queue and returns one outcome per item', async () => {
    mockEnqueue.mockResolvedValue([
      { imageId: 5, outcome: 'enqueued', itemId: 11 },
      { imageId: 6, outcome: 'duplicate' },
      { imageId: 7, outcome: 'refused', reason: 'bad-rank' },
    ]);

    const res = await call({
      ...valid,
      items: [
        {
          imageId: 5,
          priority: 1,
          minRank: 'Templar',
          votesNeeded: 3,
          expiresAt: '2026-12-20T00:00:00.000Z',
          prediction: { value: '4' },
        },
        { imageId: 6, priority: 3, expiresAt: null },
        { imageId: 7, priority: 2, minRank: 'Acolyte' },
      ],
    });

    expect(res.status).toBe(200);
    expect(mockEnqueue.mock.calls[0][1]).toEqual({
      source: 'dataset-import',
      questionKey: 'knights.image.nsfwLevel',
      items: [
        {
          imageId: 5,
          priority: 1,
          minRank: 'Templar',
          votesNeeded: 3,
          expiresAt: new Date('2026-12-20T00:00:00.000Z'),
          prediction: { value: '4' },
        },
        { imageId: 6, priority: 3, expiresAt: null },
        { imageId: 7, priority: 2, minRank: 'Acolyte' },
      ],
    });
    expect(res.body.results).toEqual([
      { imageId: 5, outcome: 'enqueued', itemId: 11 },
      { imageId: 6, outcome: 'duplicate' },
      { imageId: 7, outcome: 'refused', reason: 'bad-rank' },
    ]);
  });

  it('asks the queue to refuse what it could not serve', async () => {
    await call(valid);

    expect(mockEnqueue).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, {
      servableOnly: true,
    });
  });

  it('needs the knightsEnqueue grant on top of the moderator role', async () => {
    session.user.permissions = [];
    expect((await call(valid)).status).toBe(403);

    session.user.permissions = ['knightsEnqueue'];
    session.user.isModerator = false;
    expect((await call(valid)).status).toBe(403);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['a priority outside 1-3', { items: [{ imageId: 5, priority: 4 }] }],
    ['no items', { items: [] }],
    [
      'more than 1000 items',
      { items: Array.from({ length: 1001 }, (_, i) => ({ imageId: i + 1, priority: 1 })) },
    ],
    ['an image id that is not an integer', { items: [{ imageId: '5', priority: 1 }] }],
    ['a source with spaces', { source: 'Dataset Import' }],
    [
      'an expiry that is not a date',
      { items: [{ imageId: 5, priority: 1, expiresAt: 'tomorrow' }] },
    ],
  ])('answers 400 for %s', async (_label, patch) => {
    const res = await call({ ...valid, ...patch });
    expect(res.status).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['restrictedReview', { mode: 'restrictedReview', level: 4, limit: 5 }],
    ['closeRestrictedReview', { mode: 'closeRestrictedReview' }],
  ])('needs the knightsEnqueue grant for the %s mode too', async (_label, body) => {
    session.user.permissions = [];
    expect((await call(body)).status).toBe(403);

    session.user.permissions = ['knightsEnqueue'];
    session.user.isModerator = false;
    expect((await call(body)).status).toBe(403);
  });

  // Restricted review takes R only (docs/features/knights-sources.md).
  it('refuses X and XXX for restricted review, saying R only, and a batch over 2,000', async () => {
    for (const level of [8, 16]) {
      const res = await call({ mode: 'restrictedReview', level, limit: 5 });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('R only');
    }
    expect((await call({ mode: 'restrictedReview', level: 4, limit: 2001 })).status).toBe(400);
    expect((await call({ mode: 'restrictedReview', level: 4 })).status).toBe(400);
    expect((await call({ mode: 'nope' })).status).toBe(400);
  });

  it('keeps priority 0 for restricted review: an item list cannot ask for it', async () => {
    expect((await call({ ...valid, items: [{ imageId: 5, priority: 0 }] })).status).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('only answers POST', async () => {
    expect((await call(valid, 'GET')).status).toBe(405);
  });
});

// The revert re-rates images, which the moderator role does on its own (`image.setNsfwLevel`): no knightsEnqueue grant.
describe('knights.restrictedReviewRevert', () => {
  const revert = (body: Record<string, unknown>) => call(body, 'POST', revertHandler);

  it('refuses anyone but a moderator', async () => {
    session.user.isModerator = false;
    expect((await revert({ since: '2026-11-30T00:00:00.000Z' })).status).toBe(403);
  });

  it('takes a moderator without the knightsEnqueue grant as far as its input, which needs `since`', async () => {
    session.user.permissions = [];
    expect((await revert({})).status).toBe(400);
  });

  it('only lists the logged lifts on a call that does not say dryRun', async () => {
    await holder.pg.exec(`
      INSERT INTO "Image" (id, "nsfwLevel", "nsfwLevelLocked", metadata)
        VALUES (21, 2, true, '{"nsfwLevelReason": "Knights Vote"}');
      INSERT INTO "ModActivity" (activity, "entityType", "entityId", "createdAt", details)
        VALUES ('setNsfwLevelKono', 'image', 21, '2026-11-30 12:00:00',
          '{"from": 4, "to": 2, "itemId": 1, "lifted": true}');
    `);

    const res = await revert({ since: '2026-11-30T00:00:00.000Z' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      dryRun: true,
      reverted: [],
      wouldRevert: [{ imageId: 21, from: 4, to: 2 }],
      skipped: [],
    });
    const { rows } = await holder.pg.query(`SELECT "nsfwLevel" FROM "Image" WHERE id = 21`);
    expect(rows).toEqual([{ nsfwLevel: 2 }]);
  });
});
