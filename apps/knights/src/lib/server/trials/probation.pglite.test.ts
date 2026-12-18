import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { createQueueDb } from '../../../test/pglite-kysely';
import { seedImage } from '../../../test/seed';
import { ensureVotePartitions } from '../queue/queue.service';
import { logToAxiom } from '../axiom';
import { reviewProbation } from './probation.service';

vi.mock('../axiom', () => ({ logToAxiom: vi.fn() }));

const Q = 'knights.image.nsfwLevel';
const NOW = new Date('2026-12-15T12:00:00Z');

let pg: PGlite;
let db: Kysely<DB>;

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec(
    `TRUNCATE "KnightsReferenceImage","KnightsVote","Image","Post" RESTART IDENTITY CASCADE`
  );
});

let nextPlayer = 100;
async function vote(
  itemId: number,
  imageId: number,
  answer: string,
  playerId = nextPlayer++,
  weight = 1,
  questionKey = Q
) {
  await pg.query(
    `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight")
     VALUES ($1,$2,$3,$4,$5,'Knight',$6,$7)`,
    [itemId, playerId, NOW.toISOString(), questionKey, imageId, answer, weight]
  );
  return playerId;
}

/** A hidden check on `imageId` (answer 4), answered with `answers` by new players. */
async function check(
  imageId: number,
  { status = 'probation', source = 'agreement', pool = 'hiddenCheck' } = {},
  answers: string[] = []
) {
  await seedImage(pg, imageId, { nsfwLevel: 4 });
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO "KnightsReferenceImage" ("imageId","pool","answer","source","questionKey","status") VALUES ($1,$2,'4',$3,$4,$5) RETURNING id`,
    [imageId, pool, source, Q, status]
  );
  const id = rows[0].id;
  const players: number[] = [];
  for (const answer of answers) players.push(await vote(-id, imageId, answer));
  return { id, players };
}

const statusOf = async (id: number) =>
  (
    await pg.query<{ status: string }>(`SELECT status FROM "KnightsReferenceImage" WHERE id=$1`, [
      id,
    ])
  ).rows[0].status;

const agree = (n: number, disagree: number) => [
  ...Array(n).fill('4'),
  ...Array(disagree).fill('8'),
];

const poolOf = async (id: number) =>
  (
    await pg.query<{ pool: string; status: string; source: string }>(
      `SELECT pool, status, source FROM "KnightsReferenceImage" WHERE id=$1`,
      [id]
    )
  ).rows[0];

const review = (probationShare = 0.1) => reviewProbation(db, { now: NOW, probationShare });

describe('reviewProbation', () => {
  it('promotes a probation check 20+ players answered at least 80% exactly into the skill pool, and retires one under 80%', async () => {
    const kept = await check(10, {}, agree(16, 4));
    const weak = await check(11, {}, agree(15, 5));
    // One level off is a miss for the bar: 15 exact of 20.
    const close = await check(12, {}, [...agree(15, 0), '2', '2', '2', '2', '2']);
    const short = await check(13, {}, agree(19, 0));

    expect(await review()).toEqual({ promoted: 1, retired: 2, demoted: 0 });
    expect(await poolOf(kept.id)).toEqual({
      pool: 'skillCheck',
      status: 'active',
      source: 'agreement',
    });
    expect(await statusOf(weak.id)).toBe('retired');
    expect(await statusOf(close.id)).toBe('retired');
    expect(await poolOf(short.id)).toMatchObject({ pool: 'hiddenCheck', status: 'probation' });
  });

  it('re-reviews an active agreement hidden check the same way, in the same run', async () => {
    const pass = await check(10, { status: 'active' }, agree(16, 4));
    const fail = await check(11, { status: 'active' }, agree(15, 5));

    expect(await review()).toEqual({ promoted: 1, retired: 1, demoted: 0 });
    expect(await poolOf(pass.id)).toEqual({
      pool: 'skillCheck',
      status: 'active',
      source: 'agreement',
    });
    expect(await statusOf(fail.id)).toBe('retired');
  });

  it('sends an active agreement hidden check with under 20 players back to probation, where it grades nobody', async () => {
    const few = await check(10, { status: 'active' }, agree(19, 0));

    expect(await review()).toEqual({ promoted: 0, retired: 0, demoted: 1 });
    expect(await poolOf(few.id)).toMatchObject({ pool: 'hiddenCheck', status: 'probation' });
  });

  it('pauses at a probation share of 0: nothing is promoted, retired or sent back', async () => {
    const kept = await check(10, {}, agree(20, 0));
    const weak = await check(11, {}, agree(10, 10));
    const few = await check(12, { status: 'active' }, agree(3, 0));

    expect(await review(0)).toEqual({ promoted: 0, retired: 0, demoted: 0 });
    expect(await poolOf(kept.id)).toMatchObject({ pool: 'hiddenCheck', status: 'probation' });
    expect(await statusOf(weak.id)).toBe('probation');
    expect(await statusOf(few.id)).toBe('active');
  });

  it('leaves promoted skill checks, other sources, core and trials alone', async () => {
    const promoted = await check(9, { status: 'active', pool: 'skillCheck' }, agree(0, 20));
    const harvested = await check(10, { status: 'active', source: 'harvested' }, agree(0, 20));
    const inquisitor = await check(
      11,
      { status: 'active', source: 'inquisitor', pool: 'skillCheck' },
      agree(1, 20)
    );
    const core = await check(12, { status: 'probation', source: 'core' }, agree(0, 20));
    const trials = await check(15, { status: 'probation', pool: 'trials' }, agree(20, 0));

    expect(await review()).toEqual({ promoted: 0, retired: 0, demoted: 0 });
    expect(await statusOf(promoted.id)).toBe('active');
    expect(await statusOf(harvested.id)).toBe('active');
    expect(await statusOf(inquisitor.id)).toBe('active');
    expect(await statusOf(core.id)).toBe('probation');
    expect(await statusOf(trials.id)).toBe('probation');
  });

  it('counts a player who answered twice once', async () => {
    // 20 rows, 19 players: too few, however many rows agree.
    const { id, players } = await check(10, {}, agree(19, 0));
    await pg.query(
      `INSERT INTO "KnightsVote" ("itemId","playerId","createdAt","questionKey","imageId","stage","answer","weight")
       VALUES ($1,$2,$3,$4,10,'Knight','4',1)`,
      [-id, players[0], new Date(NOW.getTime() - 60_000).toISOString(), Q]
    );
    expect(await review()).toEqual({ promoted: 0, retired: 0, demoted: 0 });
    expect(await statusOf(id)).toBe('probation');
  });

  it('does not count held players, whose votes carry no weight', async () => {
    // 19 weighted players agree, 5 held agree too: still too few.
    const { id } = await check(10, {}, agree(19, 0));
    for (let i = 0; i < 5; i++) await vote(-id, 10, '4', nextPlayer++, 0);
    // 20 weighted players agreeing, plus 10 held dissenters: promoted.
    const kept = await check(11, {}, agree(20, 0));
    for (let i = 0; i < 10; i++) await vote(-kept.id, 11, '8', nextPlayer++, 0);

    expect(await review()).toEqual({ promoted: 1, retired: 0, demoted: 0 });
    expect(await statusOf(id)).toBe('probation');
    expect(await poolOf(kept.id)).toMatchObject({ pool: 'skillCheck', status: 'active' });
  });

  it('does not count the votes of players who also voted on the image in the queue', async () => {
    // 17 of 21 agree, but 2 of the 17 made the verdict the check came from: 15 of 19 is too few anyway.
    const { id, players } = await check(10, {}, agree(17, 4));
    await vote(55, 10, '4', players[0]);
    await vote(55, 10, '4', players[1]);
    // 20 agree, 5 disagree (80%), but 2 agreeing made the verdict: 18 of 23 is under 80%.
    const own = await check(11, {}, agree(20, 5));
    for (const p of own.players.slice(0, 2)) await vote(56, 11, '4', p);

    expect(await review()).toEqual({ promoted: 0, retired: 1, demoted: 0 });
    expect(await statusOf(id)).toBe('probation');
    expect(await statusOf(own.id)).toBe('retired');
  });

  it('still counts players whose queue votes were on other images or other questions', async () => {
    const { id, players } = await check(10, {}, agree(16, 4));
    await seedImage(pg, 99, { nsfwLevel: 4 });
    await vote(57, 99, '4', players[0]);
    await vote(58, 10, '4', players[1], 1, 'knights.test.other');

    expect(await review()).toEqual({ promoted: 1, retired: 0, demoted: 0 });
    expect(await statusOf(id)).toBe('active');
  });

  it('logs one event per run listing every promoted and retired check, so the moved rows can be found again', async () => {
    const kept = await check(10, {}, agree(16, 4));
    const weak = await check(11, {}, agree(15, 5));
    vi.mocked(logToAxiom).mockClear();

    await review();

    expect(vi.mocked(logToAxiom).mock.calls.map(([event]) => event)).toEqual([
      {
        type: 'info',
        name: 'knights-agreement-review',
        payload: {
          promoted: [{ id: kept.id, imageId: 10, answer: '4', players: 20, exact: 0.8 }],
          retired: [{ id: weak.id, imageId: 11, answer: '4', players: 20, exact: 0.75 }],
        },
      },
    ]);
  });

  it('logs nothing when no check moved', async () => {
    await check(10, {}, agree(10, 0));
    vi.mocked(logToAxiom).mockClear();

    await review();

    expect(logToAxiom).not.toHaveBeenCalled();
  });
});
