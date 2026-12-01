import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as TrainingDataRestricted from '~/server/services/training-data-restricted.service';

// The rule set id, real by default; a case can swap in a distinct literal (or a throw) to prove a
// writer reads it at write time rather than one it fixed earlier.
const rules = vi.hoisted(() => ({ id: undefined as undefined | (() => string) }));
vi.mock('~/server/services/training-data-restricted.service', async (importOriginal) => {
  const real = await importOriginal<typeof TrainingDataRestricted>();
  return {
    ...real,
    trainingDataListingRulesId: () => (rules.id ?? real.trainingDataListingRulesId)(),
  };
});

import { jobsArrayEntries } from './run-jobs-array';
import { trainingDataRulesLiveWriterJob } from '~/server/jobs/training-data-rules-live-writer';
import { trainingDataRulesLiveWriteCounter } from '~/server/prom/training-data-rules-live-writer.metrics';
import {
  publishTrainingDataRulesLive,
  refreshTrainingDataRulesLive,
} from '~/server/services/feed-go-training-data-rules';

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
  rules.id = undefined;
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
      expect(opts.arguments[0]).toMatch(/^[0-9a-f]{64};rules=\d+$/);
      expect(opts.arguments.slice(1)).toEqual(['1', '300000']);
    }
    expect(job).toEqual(onDemand);
    // Neither takes a lock: the write is one EVAL.
    expect(redisMock.redis.setNxKeepTtlWithEx).not.toHaveBeenCalled();
    expect(redisMock.redis.setNX).not.toHaveBeenCalled();
  });

  it('reads the rule set id at write time', async () => {
    rules.id = () => 'f00dfeed;rules=9';
    expect(await refreshTrainingDataRulesLive()).toBe('wrote');
    expect(evalCalls().map(([, o]) => o)).toEqual([
      { keys: [KEY], arguments: ['f00dfeed;rules=9', '1', '300000'] },
    ]);
  });

  it('a refused write is write_failed; a rule set id that throws propagates and writes nothing', async () => {
    evalCmd.mockRejectedValue(new Error('cluster down'));
    expect(await refreshTrainingDataRulesLive()).toBe('write_failed');

    evalCmd.mockReset().mockResolvedValue(1 as never);
    rules.id = () => {
      throw new Error('no statement');
    };
    await expect(refreshTrainingDataRulesLive()).rejects.toThrow('no statement');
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

  it('wrote; then write_failed; then error, which fails the run', async () => {
    let before = await counts();
    await trainingDataRulesLiveWriterJob.run({}).result;
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|wrote': 1 });
    expect(evalCalls().map(([, o]) => o.keys)).toEqual([[KEY]]);

    before = await counts();
    evalCmd.mockRejectedValue(new Error('cluster down'));
    await trainingDataRulesLiveWriterJob.run({}).result;
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|write_failed': 1 });

    before = await counts();
    evalCmd.mockReset().mockResolvedValue(1 as never);
    rules.id = () => {
      throw new Error('no statement');
    };
    await expect(trainingDataRulesLiveWriterJob.run({}).result).rejects.toThrow('no statement');
    expect(await deltaSince(before)).toEqual({ 'training-data-rules-live|error': 1 });
    expect(evalCmd).not.toHaveBeenCalled();
  });
});
