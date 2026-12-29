import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedPlayer } from '../../../test/seed';
import {
  castVote,
  enqueueItem,
  ensureVotePartitions,
  type QueueDeps,
} from '../queue/queue.service';
import type { VoteLimit } from '../queue/vote-rate';
import { fakeRedis } from './fake-redis';
import { createVoteGate, type GateClient } from './gate';
import { votePause } from './lockout';

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');
const LIMITS: VoteLimit[] = [{ windowSeconds: 60, max: 2 }];
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

let pg: PGlite;
let db: Kysely<DB>;
const deps = (voteLimits: VoteLimit[], now = NOW): QueueDeps => ({
  applyConsensus: async () => ({ outcome: 'applied' }),
  now: () => now,
  voteLimits,
});

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsVote","KnightsQueueItem","NewOrderPlayer","NewOrderSmite","Image","Post" RESTART IDENTITY CASCADE`
  );
  await seedPlayer(pg, 1);
});

let nextImage = 100;
async function vote(limits: VoteLimit[], gate?: ReturnType<typeof createVoteGate>, now = NOW) {
  const id = nextImage++;
  await pg.query(`INSERT INTO "Post" ("id","publishedAt") VALUES ($1,'2020-01-01')`, [id]);
  await pg.query(`INSERT INTO "Image" ("id","url","nsfwLevel","postId") VALUES ($1,$2,4,$1)`, [
    id,
    `key-${id}`,
  ]);
  const itemId = await enqueueItem(
    db,
    { questionKey: Q, imageId: id, source: 'test', minRank: 'Knight' },
    NOW
  );
  const cast = () => castVote(db, { userId: 1, itemId, answer: '4' }, deps(limits, now));
  return gate ? gate.guard(1, now, cast) : cast();
}

const down: GateClient = new Proxy({} as GateClient, {
  get: () => async () => Promise.reject(new Error('down')),
});
const ledgerRows = async () =>
  (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM "KnightsVote"`)).rows[0].n;

function setup(limits: VoteLimit[]) {
  const redis = fakeRedis();
  redis.clock.now = NOW.getTime();
  const gate = createVoteGate({
    client: () => redis.client,
    limits: async () => limits,
    timeoutMs: 2000,
  });
  return {
    gate,
    /** One vote as the action runs it, with a ledger refusal frozen into the cooldown. */
    async cast(now: Date): Promise<Date | 'recorded'> {
      redis.clock.now = now.getTime();
      const out = await vote(limits, gate, now);
      if (out.status !== 'limited') return 'recorded';
      const pause = { until: out.until, windowSeconds: out.windowSeconds ?? null };
      return (await votePause(1, now, gate, pause))!.until;
    },
    shown(now: Date) {
      redis.clock.now = now.getTime();
      return votePause(1, now, gate);
    },
  };
}

describe('the Redis gate and the ledger limit together', () => {
  it('pauses nobody for filling a window: the next vote is taken once the window has room', async () => {
    const { cast, shown } = setup(LIMITS);
    expect(await cast(at(0))).toBe('recorded');
    expect(await cast(at(58.5))).toBe('recorded');

    expect(await shown(at(59))).toBeNull();
    expect(await cast(at(60))).toBe('recorded');
  });

  it('pauses for ten minutes from the vote over the limit when Redis catches it', async () => {
    const { cast, shown } = setup(LIMITS);
    await cast(at(0));
    await cast(at(1));

    expect(await cast(at(30))).toEqual(at(630));
    expect(await shown(at(100))).toEqual({ until: at(630), windowSeconds: 60 });
    expect(await ledgerRows()).toBe(2);
  });

  it('pauses the same way when only the ledger catches it, across two fixed Redis minutes', async () => {
    const { cast, shown } = setup([{ windowSeconds: 60, max: 3 }]);
    for (const second of [0, 50, 55]) expect(await cast(at(second))).toBe('recorded');
    expect(await cast(at(61))).toBe('recorded');

    // Redis started a new minute at 61 s; the trailing minute already holds 50, 55 and 61.
    expect(await cast(at(62))).toEqual(at(662));
    expect(await shown(at(100))).toEqual({ until: at(662), windowSeconds: 60 });
  });

  it('keeps the first end while votes keep being refused, then takes votes again', async () => {
    const { cast } = setup(LIMITS);
    await cast(at(0));
    await cast(at(1));
    for (const second of [2, 90, 601]) expect(await cast(at(second))).toEqual(at(602));

    expect(await cast(at(602))).toBe('recorded');
    expect(await ledgerRows()).toBe(3);
  });

  it('still refuses a vote over the limit when Redis is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gate = createVoteGate({ client: () => down, limits: async () => LIMITS, timeoutMs: 50 });
    await vote(LIMITS, gate);
    await vote(LIMITS, gate);

    const pause = { until: at(600), windowSeconds: 60 };
    expect(await vote(LIMITS, gate)).toEqual({ status: 'limited', ...pause });
    expect(await votePause(1, NOW, gate, pause)).toEqual(pause);
  });
});

describe('a vote over two limits at once', () => {
  const BOTH: VoteLimit[] = [
    { windowSeconds: 60, max: 2 },
    { windowSeconds: 3600, max: 4 },
  ];
  const TIMES = [0, 1, 70, 71];

  it('gets the shortest pause whichever layer refuses it, then the longer one if still over it', async () => {
    const { cast, shown } = setup(BOTH);
    for (const second of TIMES) await cast(at(second));
    // The same votes straight to the ledger check, which must answer as Redis does.
    expect(await vote(BOTH, undefined, at(75))).toMatchObject({
      status: 'limited',
      until: at(675),
      windowSeconds: 60,
    });

    expect(await cast(at(75))).toEqual(at(675));
    expect(await shown(at(80))).toEqual({ until: at(675), windowSeconds: 60 });
    expect(await cast(at(675))).toEqual(at(675 + 3600));
  });
});

describe('votes sent at the same moment', () => {
  it('records no more than the limit and answers every refusal with one end', async () => {
    const { cast, shown } = setup([{ windowSeconds: 60, max: 4 }]);
    const answers: (Date | 'recorded')[] = [];
    for (let burst = 0; burst < 4; burst++)
      answers.push(...(await Promise.all([1, 2, 3].map(() => cast(at(burst))))));

    expect(await ledgerRows()).toBe(4);
    const ends = answers.filter((answer): answer is Date => answer !== 'recorded');
    expect(ends).toHaveLength(8);
    expect(new Set(ends.map(Number))).toEqual(new Set([(await shown(at(4)))!.until.getTime()]));
  });

  it('keeps the first end when two ledger refusals land together', async () => {
    const { gate, shown } = setup(LIMITS);
    const pause = (seconds: number) => ({ until: at(seconds), windowSeconds: 60 });
    await Promise.all([votePause(1, NOW, gate, pause(600)), votePause(1, NOW, gate, pause(600.9))]);
    expect(await shown(NOW)).toEqual(pause(600));
  });

  it('lets a longer limit take over a shorter pause, never the reverse', async () => {
    const { gate, shown } = setup(LIMITS);
    const hour = { until: at(3600), windowSeconds: 3600 };
    const minute = { until: at(600), windowSeconds: 60 };
    await votePause(1, NOW, gate, minute);
    expect(await votePause(1, NOW, gate, hour)).toEqual(hour);
    expect(await votePause(1, NOW, gate, minute)).toEqual(hour);
    expect(await shown(NOW)).toEqual(hour);
  });
});
