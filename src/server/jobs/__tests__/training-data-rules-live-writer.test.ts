import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { jobsArrayEntries } from './run-jobs-array';
import {
  trainingDataRulesLiveWriterJob,
  writeTrainingDataRulesLiveCounted,
} from '~/server/jobs/training-data-rules-live-writer';
import { trainingDataRulesLiveWriteCounter } from '~/server/prom/training-data-rules-live-writer.metrics';
import {
  publishTrainingDataRulesLive,
  refreshTrainingDataRulesLive,
} from '~/server/services/feed-go-training-data-rules';
import { trainingDataListingRulesId } from '~/server/services/training-data-restricted.service';

/**
 * The `training-data-rules-live-writer` job runs beside Node's on-demand publisher of the same hash
 * field, and must write exactly what it writes. The first case drives the EXISTING writer
 * (`publishTrainingDataRulesLive`, as the public model routes call it) and the job's writer, and pins
 * both writes to the same literals. The literals are the Go feed service's reader's contract
 * (apps/feed-go/internal/v1models/trainingdata_rules.go: HGETALL `feed-go:training-data-rules-live`,
 * vouching only while its live fields are exactly the Go build's `<sha256>;rules=<n>`).
 */

const KEY = 'feed-go:training-data-rules-live';
const evalCmd = redisMock.redis.eval;

type EvalCall = [string, { keys: string[]; arguments: string[] }];
const evalCalls = () => evalCmd.mock.calls as unknown as EvalCall[];

beforeEach(() => {
  evalCmd.mockReset().mockResolvedValue(1 as never);
});

describe('the job writes what the on-demand publisher writes', () => {
  it("same hash, field (this build's rule set id), value, TTL and script, and no lock", async () => {
    // The existing writer: the first request a process answers publishes (fire and forget).
    publishTrainingDataRulesLive();
    await vi.waitFor(() => expect(evalCalls()).toHaveLength(1));
    const [onDemand] = evalCalls();

    evalCmd.mockClear();
    expect(await refreshTrainingDataRulesLive()).toBe('wrote');
    const [job] = evalCalls();
    expect(evalCalls()).toHaveLength(1);

    for (const [script, opts] of [onDemand, job]) {
      expect(script).toContain("redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])");
      expect(script).toContain("redis.call('HPEXPIRE', KEYS[1], ARGV[3], 'FIELDS', 1, ARGV[1])");
      expect(opts.keys).toEqual([KEY]);
      expect(opts.arguments).toHaveLength(3);
      // This build's rule set id, `<sha256 hex>;rules=<n>`, the shape the Go side compares to.
      expect(opts.arguments[0]).toMatch(/^[0-9a-f]{64};rules=\d+$/);
      expect(opts.arguments[0]).toBe(trainingDataListingRulesId());
      expect(opts.arguments.slice(1)).toEqual(['1', '300000']);
    }
    expect(job).toEqual(onDemand);
    // Neither takes a lock: the write is one EVAL.
    expect(redisMock.redis.setNxKeepTtlWithEx).not.toHaveBeenCalled();
    expect(redisMock.redis.setNX).not.toHaveBeenCalled();
  });

  it('writes the rule set id it reads on this call', async () => {
    let id = 'f00dfeed;rules=9';
    const rulesId = () => id;
    expect(await refreshTrainingDataRulesLive(rulesId)).toBe('wrote');
    id = 'beefcafe;rules=10';
    expect(await refreshTrainingDataRulesLive(rulesId)).toBe('wrote');
    expect(evalCalls().map(([, o]) => o)).toEqual([
      { keys: [KEY], arguments: ['f00dfeed;rules=9', '1', '300000'] },
      { keys: [KEY], arguments: ['beefcafe;rules=10', '1', '300000'] },
    ]);
  });

  it('a refused write is write_failed; a rule set id that throws propagates and writes nothing', async () => {
    evalCmd.mockRejectedValue(new Error('cluster down'));
    expect(await refreshTrainingDataRulesLive()).toBe('write_failed');

    evalCmd.mockReset().mockResolvedValue(1 as never);
    await expect(
      refreshTrainingDataRulesLive(() => {
        throw new Error('no statement');
      })
    ).rejects.toThrow('no statement');
    expect(evalCmd).not.toHaveBeenCalled();
  });
});

async function counts() {
  const { values } = await trainingDataRulesLiveWriteCounter.get();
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

describe('the job counts the key by outcome', () => {
  it('is scheduled every minute, from the run-jobs list the scheduler reads', () => {
    expect(trainingDataRulesLiveWriterJob.cron).toBe('* * * * *');
    expect(trainingDataRulesLiveWriterJob.name).toBe('training-data-rules-live-writer');
    expect(jobsArrayEntries()).toContain('trainingDataRulesLiveWriterJob');
  });

  it('seeds every outcome at 0', async () => {
    const seeded = Object.keys(await counts());
    for (const outcome of ['wrote', 'write_failed', 'error'])
      expect(seeded).toContain(`training-data-rules-live|${outcome}`);
  });

  it('wrote, then write_failed (the run still succeeds), through the scheduled job', async () => {
    let before = await counts();
    expect(await trainingDataRulesLiveWriterJob.run({}).result).toEqual({
      'training-data-rules-live': 'wrote',
    });
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|wrote': 1 });
    expect(evalCalls().map(([, o]) => o.keys)).toEqual([[KEY]]);

    before = await counts();
    evalCmd.mockRejectedValue(new Error('cluster down'));
    expect(await trainingDataRulesLiveWriterJob.run({}).result).toEqual({
      'training-data-rules-live': 'write_failed',
    });
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|write_failed': 1 });
  });

  it('a refresh that throws counts error and fails the run', async () => {
    const before = await counts();
    await expect(
      writeTrainingDataRulesLiveCounted(() => Promise.reject(new Error('no statement')))
    ).rejects.toThrow('no statement');
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|error': 1 });
    expect(evalCmd).not.toHaveBeenCalled();
  });
});
