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
 * block pins that no other code writes it: the exact set of non-test code files that name the key,
 * and of those that name the write, across src, packages and apps.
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
 * The job is the key's only writer. If anything else wrote it (a public model route handler again,
 * or any code calling `hSetWithTTL(redis, REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, …)` directly),
 * it could keep a field live while the job is not running, and `v1-models-training-data-drift`
 * could no longer show whether the job keeps it live. So this pins, as exact ledgers that fail when
 * they grow or shrink, every non-test code file under src, packages and apps that names the key, and
 * every one that names the write. A new writer has to name one or the other, so it lands in a ledger
 * and the case goes red until someone decides it belongs there.
 */
const ROOT = path.resolve(__dirname, '../../../..');
const SCANNED = ['src', 'packages', 'apps'];
const SERVICE = 'src/server/services/feed-go-training-data-rules.ts';
const JOB = 'src/server/jobs/training-data-rules-live-writer.ts';

/**
 * The key: its REDIS_KEYS name, or its literal. `\b` keeps the metric's
 * `TRAINING_DATA_RULES_LIVE_WRITE_*` constants out; `(?!-writer)` keeps the job's name out (a
 * module path or a mention of the job is not the key).
 */
const KEY_REF = /TRAINING_DATA_RULES_LIVE\b|training-data-rules-live(?!-writer)/;
/** The one write function a caller outside the service module goes through. */
const WRITE_REF = /\brefreshTrainingDataRulesLive\b/;

const CODE = /\.(tsx?|jsx?|mjs|cjs|svelte|go|lua)$/;
const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?|_test\.go)$/;
const SKIPPED_DIRS = new Set(['node_modules', '__tests__', '__mocks__', 'testdata', 'dist']);

/** Every non-test code file under `dir`, repo-relative (hidden directories skipped: build output). */
function codeFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory())
      return SKIPPED_DIRS.has(e.name) || e.name.startsWith('.') ? [] : codeFiles(rel);
    return e.isFile() && CODE.test(e.name) && !TEST_FILE.test(e.name) ? [rel] : [];
  });
}

describe('the job is the only writer', () => {
  const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');
  const files = SCANNED.flatMap((d) => codeFiles(d));
  const referencing = (re: RegExp) => files.filter((f) => re.test(read(f))).sort();

  it('the scan reaches every scanned tree and sees the key and the write (positive control)', () => {
    for (const dir of SCANNED)
      expect(files.filter((f) => f.startsWith(`${dir}/`)).length, dir).toBeGreaterThan(100);
    // The real write, and the hypothetical direct writer the ledger exists to catch.
    expect(read(SERVICE)).toMatch(KEY_REF);
    expect(
      "await hSetWithTTL(redis, REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, id, '1', 300_000);"
    ).toMatch(KEY_REF);
    expect("redis.hSet('feed-go:training-data-rules-live', id, '1');").toMatch(KEY_REF);
    expect('void refreshTrainingDataRulesLive();').toMatch(WRITE_REF);
    // What the key pattern must not take for the key.
    expect('TRAINING_DATA_RULES_LIVE_WRITE_OUTCOMES').not.toMatch(KEY_REF);
    expect("from '~/server/jobs/training-data-rules-live-writer';").not.toMatch(KEY_REF);
  });

  it('the non-test code files that name the key are exactly these', () => {
    expect(referencing(KEY_REF)).toEqual([
      // feed-go's reader (HGETALL); it never writes.
      'apps/feed-go/internal/v1models/trainingdata_rules.go',
      // REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, the definition.
      'packages/civitai-redis/src/client.ts',
      // The job: its doc comment, and the literal as its counter's `key` label.
      JOB,
      // The counter's `key` label values.
      'src/server/prom/training-data-rules-live-writer.metrics.ts',
      // The write itself.
      SERVICE,
    ]);
  });

  it('the non-test code files that name the write are exactly these', () => {
    expect(referencing(WRITE_REF)).toEqual([
      // The only caller.
      JOB,
      // A comment naming the write.
      'src/server/prom/training-data-rules-live-writer.metrics.ts',
      // The definition.
      SERVICE,
    ]);
  });
});
