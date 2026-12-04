import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// The guard's contract, without its env-driven deadline and breaker: a failed write resolves false.
vi.mock('~/server/redis/cluster-cache-guard', () => ({
  clusterCacheGuard: {
    call: (_: string, op: () => Promise<unknown>) => op(),
    readOr: (_: string, op: () => Promise<unknown>, fallback: unknown) =>
      op().catch(() => fallback),
    writeBestEffort: (_: string, op: () => Promise<unknown>) =>
      op().then(
        () => true,
        () => false
      ),
  },
}));

import { jobsArrayEntries } from './run-jobs-array';
import { BlocklistType } from '~/server/common/enums';
import { profanityBlocklistCacheWriterJob } from '~/server/jobs/profanity-blocklist-cache-writer';
import { profanityBlocklistCacheWriteCounter } from '~/server/prom/profanity-blocklist-cache-writer.metrics';
import {
  readBlocklistWithSource,
  refreshBlocklistCache,
  resetBlocklistLastKnownForTests,
} from '~/server/services/blocklist.service';

/**
 * The `profanity-blocklist-cache-writer` job runs beside Node's on-demand populate of the same keys,
 * and must write exactly what it writes. Each case drives the EXISTING writer (a
 * `readBlocklistWithSource` that misses the cache) and the job's writer against the same row, and
 * pins both writes to the same literals. The literals are the Go feed service's reader's contract
 * (apps/feed-go/internal/profanity/check.go: `system:blocklist:<type>`, a JSON BlocklistDTO whose
 * missing `id` means "no moderator row").
 */

const set = redisMock.redis.set;
const get = redisMock.redis.get;
const findMany = dbMock.dbWrite.blocklist.findMany;

// Pairwise-distinct ids and entries per type, so a writer that reads or writes the wrong type cannot
// produce the other's literal.
const ROWS: Record<string, { id: number; type: string; data: string[] }[]> = {
  ProfanityWord: [{ id: 41, type: 'ProfanityWord', data: ['blockone', 'blocktwo'] }],
  ProfanityBenignWord: [{ id: 73, type: 'ProfanityBenignWord', data: ['benignone'] }],
};

type SetCall = [string, string, { EX: number }];
const setCalls = () => set.mock.calls as unknown as SetCall[];

beforeEach(() => {
  vi.clearAllMocks();
  resetBlocklistLastKnownForTests();
  get.mockReset().mockResolvedValue(null);
  set.mockReset().mockResolvedValue('OK');
  findMany
    .mockReset()
    .mockImplementation(
      (async (args?: { where?: { type?: string } }) => ROWS[args?.where?.type ?? ''] ?? []) as never
    );
});

describe('the job writes what the on-demand populate writes', () => {
  it.each([
    [
      BlocklistType.ProfanityWord,
      'system:blocklist:ProfanityWord',
      '{"id":41,"type":"ProfanityWord","data":["blockone","blocktwo"]}',
    ],
    [
      BlocklistType.ProfanityBenignWord,
      'system:blocklist:ProfanityBenignWord',
      '{"id":73,"type":"ProfanityBenignWord","data":["benignone"]}',
    ],
  ] as const)('%s: same key, value, TTL, and no lock', async (type, key, value) => {
    // The existing writer: a read that misses the cache reads the row and populates the key.
    expect((await readBlocklistWithSource(type)).source).toBe('db');
    const onDemand = setCalls().slice();

    set.mockClear();
    expect(await refreshBlocklistCache(type)).toBe('wrote');
    const job = setCalls().slice();

    for (const writes of [onDemand, job]) expect(writes).toEqual([[key, value, { EX: 300 }]]);
    // Neither takes a refresh lock: the populate is a plain SET.
    expect(redisMock.redis.setNxKeepTtlWithEx).not.toHaveBeenCalled();
    expect(redisMock.redis.setNX).not.toHaveBeenCalled();
  });

  it('a type with no row: both write the DTO with no id (the "no moderator row" sentinel)', async () => {
    findMany.mockResolvedValue([] as never);
    await readBlocklistWithSource(BlocklistType.ProfanityBenignWord);
    const onDemand = setCalls().slice();
    set.mockClear();
    expect(await refreshBlocklistCache(BlocklistType.ProfanityBenignWord)).toBe('wrote');
    for (const writes of [onDemand, setCalls()])
      expect(writes).toEqual([
        [
          'system:blocklist:ProfanityBenignWord',
          '{"type":"ProfanityBenignWord","data":[]}',
          { EX: 300 },
        ],
      ]);
  });

  it('a refused write is write_failed; a database read that throws propagates and writes nothing', async () => {
    set.mockRejectedValue(new Error('cluster down'));
    expect(await refreshBlocklistCache(BlocklistType.ProfanityWord)).toBe('write_failed');

    set.mockReset().mockResolvedValue('OK');
    findMany.mockRejectedValue(new Error('db down') as never);
    await expect(refreshBlocklistCache(BlocklistType.ProfanityWord)).rejects.toThrow('db down');
    expect(set).not.toHaveBeenCalled();
  });
});

async function counts() {
  const { values } = await profanityBlocklistCacheWriteCounter.get();
  return Object.fromEntries(values.map((v) => [`${v.labels.key}|${v.labels.outcome}`, v.value]));
}

async function deltaSince(before: Record<string, number>) {
  const after = await counts();
  return Object.fromEntries(
    Object.entries(after)
      .map(([k, v]) => [k, v - (before[k] ?? 0)])
      .filter(([, v]) => v !== 0)
  );
}

describe('the job counts each key by outcome', () => {
  it('is scheduled every minute, from the run-jobs list the scheduler reads', () => {
    expect(profanityBlocklistCacheWriterJob.cron).toBe('* * * * *');
    expect(profanityBlocklistCacheWriterJob.name).toBe('profanity-blocklist-cache-writer');
    expect(jobsArrayEntries()).toContain('profanityBlocklistCacheWriterJob');
  });

  it('seeds every key and outcome at 0', async () => {
    const seeded = Object.keys(await counts());
    for (const key of ['ProfanityWord', 'ProfanityBenignWord'])
      for (const outcome of ['wrote', 'write_failed', 'error'])
        expect(seeded).toContain(`${key}|${outcome}`);
  });

  it('wrote on both keys; then write_failed and error each where it happened', async () => {
    let before = await counts();
    await profanityBlocklistCacheWriterJob.run({}).result;
    expect(await deltaSince(before)).toEqual({
      'ProfanityWord|wrote': 1,
      'ProfanityBenignWord|wrote': 1,
    });
    expect(setCalls().map(([k]) => k)).toEqual([
      'system:blocklist:ProfanityWord',
      'system:blocklist:ProfanityBenignWord',
    ]);

    // The blocked row's write refused, the benign row's read failing.
    before = await counts();
    set.mockImplementation((async (k: string) => {
      if (k === 'system:blocklist:ProfanityWord') throw new Error('cluster down');
      return 'OK';
    }) as never);
    findMany.mockImplementation((async (args?: { where?: { type?: string } }) => {
      if (args?.where?.type === 'ProfanityBenignWord') throw new Error('db down');
      return ROWS[args?.where?.type ?? ''];
    }) as never);
    await expect(profanityBlocklistCacheWriterJob.run({}).result).rejects.toThrow('db down');
    expect(await deltaSince(before)).toEqual({
      'ProfanityWord|write_failed': 1,
      'ProfanityBenignWord|error': 1,
    });
  });

  it('a failing first key still writes the second', async () => {
    const before = await counts();
    findMany.mockImplementation((async (args?: { where?: { type?: string } }) => {
      if (args?.where?.type === 'ProfanityWord') throw new Error('db down');
      return ROWS[args?.where?.type ?? ''];
    }) as never);
    await expect(profanityBlocklistCacheWriterJob.run({}).result).rejects.toThrow('db down');
    expect(await deltaSince(before)).toEqual({
      'ProfanityWord|error': 1,
      'ProfanityBenignWord|wrote': 1,
    });
    expect(setCalls()).toEqual([
      [
        'system:blocklist:ProfanityBenignWord',
        '{"id":73,"type":"ProfanityBenignWord","data":["benignone"]}',
        { EX: 300 },
      ],
    ]);
  });
});
