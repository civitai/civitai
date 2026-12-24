import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedPlayer } from '../../../test/seed';
import { castVote, enqueueItem, ensureVotePartitions, type QueueDeps } from './queue.service';
import { voteLockUntil, type VoteLimit } from './vote-rate';

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');
const LIMITS: VoteLimit[] = [{ windowSeconds: 60, max: 3 }];
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

let pg: PGlite;
let db: Kysely<DB>;
const applyConsensus = vi.fn<QueueDeps['applyConsensus']>(async () => ({ outcome: 'applied' }));
const depsAt = (now: Date, voteLimits: VoteLimit[] | undefined = LIMITS): QueueDeps => ({
  applyConsensus,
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
async function freshItem() {
  const id = nextImage++;
  await pg.query(`INSERT INTO "Post" ("id","publishedAt") VALUES ($1,'2020-01-01')`, [id]);
  await pg.query(`INSERT INTO "Image" ("id","url","nsfwLevel","postId") VALUES ($1,$2,4,$1)`, [
    id,
    `key-${id}`,
  ]);
  return enqueueItem(db, { questionKey: Q, imageId: id, source: 'test', minRank: 'Knight' }, NOW);
}

async function vote(now: Date, extra: { isModerator?: boolean } = {}, limits?: VoteLimit[]) {
  const itemId = await freshItem();
  return castVote(db, { userId: 1, itemId, answer: '4', ...extra }, depsAt(now, limits));
}

describe('vote pacing', () => {
  it('counts votes up to the limit, then pauses for ten minutes from the vote that filled the minute', async () => {
    for (let i = 0; i < 3; i++) expect((await vote(at(i))).status).toBe('recorded');

    const limited = await vote(at(10));

    expect(limited).toEqual({ status: 'limited', until: at(2 + 600) });
    expect(await voteLockUntil(db, 1, at(10), LIMITS)).toEqual(at(602));
  });

  it('does not record the refused vote', async () => {
    for (let i = 0; i < 3; i++) await vote(at(i));
    await vote(at(10));

    const { rows } = await pg.query(`SELECT 1 FROM "KnightsVote" WHERE "playerId" = 1`);
    expect(rows).toHaveLength(3);
  });

  it('keeps the pause after the minute itself has passed, and lets the player vote once it ends', async () => {
    for (let i = 0; i < 3; i++) await vote(at(i));

    expect(await vote(at(61))).toEqual({ status: 'limited', until: at(602) });
    expect(await voteLockUntil(db, 1, at(601), LIMITS)).toEqual(at(602));
    expect((await vote(at(602))).status).toBe('recorded');
  });

  it('CONTROL: does not pause a player whose votes never fill the window', async () => {
    for (let i = 0; i < 6; i++) expect((await vote(at(i * 31))).status).toBe('recorded');
  });

  it('applies the tightest of several windows', async () => {
    const limits: VoteLimit[] = [
      { windowSeconds: 60, max: 100 },
      { windowSeconds: 3600, max: 2 },
    ];
    await vote(at(0), {}, limits);
    await vote(at(30), {}, limits);

    expect(await voteLockUntil(db, 1, at(31), limits)).toEqual(at(30 + 3600));
  });

  it('does not limit a moderator', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await vote(at(i), { isModerator: true })).status).toBe('recorded');
    }
  });

  it('does not limit anyone when no limits are configured', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await vote(at(i), {}, [])).status).toBe('recorded');
    }
  });

  it("does not count another player's votes", async () => {
    await seedPlayer(pg, 2);
    for (let i = 0; i < 3; i++) await vote(at(i));

    expect(await voteLockUntil(db, 2, at(5), LIMITS)).toBeNull();
  });
});

describe('vote pacing on the day limit', () => {
  const DAY: VoteLimit[] = [{ windowSeconds: 86400, max: 3 }];
  const MIDNIGHT = new Date('2026-12-16T00:00:00Z');
  const utcAt = (iso: string) => new Date(`2026-12-${iso}Z`);

  it('locks a player who reaches the day limit until the next UTC midnight', async () => {
    for (let i = 0; i < 3; i++) await vote(utcAt(`15T04:00:0${i}`), {}, DAY);

    expect(await vote(utcAt('15T04:00:10'), {}, DAY)).toEqual({
      status: 'limited',
      until: MIDNIGHT,
    });
    expect(await voteLockUntil(db, 1, utcAt('15T23:59:59'), DAY)).toEqual(MIDNIGHT);
  });

  it('lets them vote again from midnight, though their votes are not yet 24 hours old', async () => {
    for (let i = 0; i < 3; i++) await vote(utcAt(`15T04:00:0${i}`), {}, DAY);

    expect(await voteLockUntil(db, 1, MIDNIGHT, DAY)).toBeNull();
    expect((await vote(utcAt('16T00:00:30'), {}, DAY)).status).toBe('recorded');
  });

  it("counts only the current UTC day's votes", async () => {
    for (let i = 0; i < 2; i++) await vote(utcAt(`15T23:50:0${i}`), {}, DAY);
    for (let i = 0; i < 3; i++) {
      expect((await vote(utcAt(`16T00:10:0${i}`), {}, DAY)).status).toBe('recorded');
    }
    expect(await vote(utcAt('16T00:10:10'), {}, DAY)).toEqual({
      status: 'limited',
      until: new Date('2026-12-17T00:00:00Z'),
    });
  });

  it('counts a vote cast exactly at midnight toward the new day', async () => {
    for (let i = 0; i < 3; i++) await vote(MIDNIGHT, {}, DAY);

    expect(await voteLockUntil(db, 1, utcAt('16T00:00:01'), DAY)).toEqual(
      new Date('2026-12-17T00:00:00Z')
    );
  });

  it('CONTROL: an hour limit pauses a full hour from the vote that filled it, across midnight too', async () => {
    const HOUR: VoteLimit[] = [{ windowSeconds: 3600, max: 3 }];
    for (let i = 0; i < 3; i++) await vote(utcAt(`15T23:30:0${i}`), {}, HOUR);

    expect(await voteLockUntil(db, 1, utcAt('16T00:00:30'), HOUR)).toEqual(utcAt('16T00:30:02'));
  });
});
