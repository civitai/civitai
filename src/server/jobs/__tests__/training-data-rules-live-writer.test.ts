import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { jobsArrayEntries } from './run-jobs-array';
import {
  trainingDataRulesLiveWriterJob,
  writeTrainingDataRulesLiveCounted,
} from '~/server/jobs/training-data-rules-live-writer';
import { trainingDataRulesLiveWriteCounter } from '~/server/prom/training-data-rules-live-writer.metrics';
import { refreshTrainingDataRulesLive } from '~/server/services/feed-go-training-data-rules';
import { trainingDataListingRulesId } from '~/server/services/training-data-restricted.service';

/**
 * The `training-data-rules-live-writer` job is the only writer of `feed-go:training-data-rules-live`.
 * The first case pins its write to literals: they are the Go feed service's reader's contract
 * (apps/feed-go/internal/v1models/trainingdata_rules.go: HGETALL `feed-go:training-data-rules-live`,
 * vouching only while its live fields are exactly the Go build's `<sha256>;rules=<n>`). The last
 * block pins that no other code writes it: the public model route handlers import nothing from the
 * writer's module, and the job is the only non-test caller of the write.
 */

const KEY = 'feed-go:training-data-rules-live';
const evalCmd = redisMock.redis.eval;

type EvalCall = [string, { keys: string[]; arguments: string[] }];
const evalCalls = () => evalCmd.mock.calls as unknown as EvalCall[];

beforeEach(() => {
  evalCmd.mockReset().mockResolvedValue(1 as never);
});

describe("the job's write", () => {
  it("this build's rule set id as a field of the hash, value '1', a 5-minute TTL, and no lock", async () => {
    expect(await refreshTrainingDataRulesLive()).toBe('wrote');
    expect(evalCalls()).toHaveLength(1);
    const [[script, opts]] = evalCalls();
    expect(script).toContain("redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])");
    expect(script).toContain("redis.call('HPEXPIRE', KEYS[1], ARGV[3], 'FIELDS', 1, ARGV[1])");
    expect(opts.keys).toEqual(['feed-go:training-data-rules-live']);
    expect(opts.arguments).toHaveLength(3);
    // This build's rule set id, `<sha256 hex>;rules=<n>`, the shape the Go side compares to.
    expect(opts.arguments[0]).toMatch(/^[0-9a-f]{64};rules=\d+$/);
    expect(opts.arguments[0]).toBe(trainingDataListingRulesId());
    expect(opts.arguments.slice(1)).toEqual(['1', '300000']);
    // No lock: the write is one EVAL.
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

/**
 * The job is the key's only writer. If a public model route handler wrote it again, the handlers
 * would keep the field live on every request they serve, and `v1-models-training-data-drift` could
 * no longer show whether the job keeps it live.
 */
const ROOT = path.resolve(__dirname, '../../../..');
const MODULE = 'feed-go-training-data-rules';
const JOB = 'src/server/jobs/training-data-rules-live-writer.ts';
const HANDLERS = ['src/pages/api/v1/models/index.ts', 'src/pages/api/v1/models/[id].ts'];

/** The module specifiers a source text imports (static, dynamic, require, re-export). */
function specifiers(text: string) {
  return [...text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]([^'"]+)['"]/g)].map(
    (m) => m[1]
  );
}
const importsModule = (text: string) =>
  specifiers(text).some((s) => s.split('/').pop()?.replace(/\.ts$/, '') === MODULE);

/** Every non-test .ts/.tsx file under src, repo-relative. */
function sourceFiles(dir = 'src'): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory())
      return e.name === 'node_modules' || e.name === '__tests__' ? [] : sourceFiles(rel);
    return /\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) ? [rel] : [];
  });
}

describe('the job is the only writer', () => {
  const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

  it('the scan sees an import of the module (positive control)', () => {
    expect(importsModule(read(JOB))).toBe(true);
    // The two shapes the handlers used to import it in, and a multi-line one.
    expect(
      importsModule(
        "import { publishTrainingDataRulesLive } from '~/server/services/feed-go-training-data-rules';"
      )
    ).toBe(true);
    expect(
      importsModule("import {\n  a,\n  b,\n} from '../services/feed-go-training-data-rules';")
    ).toBe(true);
    expect(
      importsModule("import { x } from '~/server/services/feed-go-training-data-rules-x';")
    ).toBe(false);
  });

  it('neither public model route handler imports from the module', () => {
    for (const handler of HANDLERS) {
      const text = read(handler);
      expect(text.length, handler).toBeGreaterThan(0);
      expect(importsModule(text), handler).toBe(false);
    }
  });

  it('the job is the only non-test file that imports the module or calls the write', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toEqual(expect.arrayContaining([JOB, ...HANDLERS]));
    const importers = files.filter((f) => importsModule(read(f)));
    expect(importers).toEqual([JOB]);
    // A caller of the write has to import it; the job imports it by name.
    const callers = importers.filter((f) => read(f).includes('refreshTrainingDataRulesLive'));
    expect(callers).toEqual([JOB]);
  });
});
