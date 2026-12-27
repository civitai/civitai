import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';

import {
  SUITES,
  needsReports,
  reportsIncomplete,
  statusTarget,
  verdictOutput,
} from '../ci/unit-batched.mjs';

// A release cut reads check-run conclusions, not commit statuses, so each verdict job must end with
// a step that fails it unless its verdict step recorded success.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_DIR = path.resolve(HERE, '../../.github/workflows');
type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
};
type Job = { name?: string; steps?: Step[] };
const load = (file: string) =>
  (parse(readFileSync(path.join(WORKFLOW_DIR, file), 'utf8')) as { jobs: Record<string, Job> })
    .jobs;

const VERDICT_JOBS: Array<[string, string]> = [
  ['lint.yml', 'unit-verify'],
  ['lint.yml', 'component-verify'],
  ['lint.yml', 'batch-suites'],
  ['lint.yml', 'full-ci-status'],
  ['lint.yml', 'unit-clock-verdict'],
  ['apps.yml', 'apps-verify'],
  ['apps.yml', 'full-ci-apps-status'],
];

describe('every verdict job: its check-run is red unless the verdict is success', () => {
  it.each(VERDICT_JOBS)('%s %s ends with the red step, reading the verdict step', (file, key) => {
    const job = load(file)[key];
    expect(job, `${file} has no job ${key}`).toBeDefined();
    const steps = job?.steps ?? [];
    const last = steps[steps.length - 1] ?? {};
    expect(last.if).toBe('always()');
    expect(last.env?.STATE).toBe('${{ steps.verdict.outputs.state }}');
    expect(last.run).toContain('if [ "$STATE" != success ]; then');
    expect(last.run).toContain('exit 1');
    const verdict = steps.find((s) => s.id === 'verdict');
    expect(verdict, `${file} ${key} has no verdict step`).toBeDefined();
    // The verdict step records state= for the red step: inline, or through the script it runs.
    const run = verdict?.run ?? '';
    const script = run.match(/scripts\/ci\/[\w-]+\.mjs/)?.[0];
    const writes = run.includes('>> "${GITHUB_OUTPUT')
      ? true
      : !!script &&
        /^\s+verdictOutput\(/m.test(readFileSync(path.resolve(HERE, '../..', script), 'utf8'));
    expect(writes, `${file} ${key}: verdict step never records state=`).toBe(true);
  });

  it('full-ci-status records state= only after its POST succeeds (or on the newer-run exit)', () => {
    const run =
      load('lint.yml')['full-ci-status']?.steps?.find((s) => s.id === 'verdict')?.run ?? '';
    const post = run.indexOf('gh api -X POST');
    const writes = [...run.matchAll(/echo "state=\$state" >> /g)].map((m) => m.index ?? -1);
    expect(post).toBeGreaterThan(-1);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toBeGreaterThan(post);
    expect(run.slice(writes[0], post)).toContain('exit 0');
  });

  // Every job's red step itself, run with bash: red for every state but success, and for no
  // state at all (the verdict step crashed before recording one).
  describe('the red step, run', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'verdict-red-'));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    it.each(VERDICT_JOBS)('%s %s passes on success only', (file, key) => {
      const step = load(file)[key]?.steps?.at(-1) ?? {};
      const script = path.join(tmp, `${key}.sh`);
      writeFileSync(script, step.run ?? '');
      const exitOf = (STATE: string) => {
        try {
          execFileSync('bash', ['-e', script], {
            env: { PATH: process.env.PATH, STATE, GITHUB_SHA: 'a'.repeat(40) },
            stdio: 'ignore',
          });
          return 0;
        } catch (err) {
          return (err as { status?: number }).status ?? -1;
        }
      };
      expect(exitOf('success')).toBe(0);
      for (const s of ['error', 'failure', 'pending', '']) expect(exitOf(s), s).toBe(1);
    });
  });
});

describe('verdictOutput', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'verdict-out-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  it('appends state=<s> to GITHUB_OUTPUT', () => {
    const out = path.join(tmp, 'out');
    writeFileSync(out, 'other=1\n');
    const prev = process.env.GITHUB_OUTPUT;
    process.env.GITHUB_OUTPUT = out;
    try {
      verdictOutput('error');
    } finally {
      if (prev === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = prev;
    }
    expect(readFileSync(out, 'utf8')).toBe('other=1\nstate=error\n');
  });
});

describe('a unit green needs every shard to have reported a pass', () => {
  const HEAD = 'h'.repeat(40);
  const pass = { success: true, testResults: [] };
  const red = { success: false, testResults: [] };
  const six = Array.from({ length: 6 }, () => pass);
  const inc = (unitResult: string, reports: unknown[], suite = SUITES.unit) =>
    reportsIncomplete({ unitResult, suite, reports, shards: '6' });

  it('a unit green reads reports; a component or app green does not', () => {
    expect(needsReports('success', SUITES.unit)).toBe(true);
    expect(needsReports('success', SUITES.component)).toBe(false);
    expect(needsReports('success', SUITES.apps)).toBe(false);
    for (const s of [SUITES.unit, SUITES.component, SUITES.apps])
      expect(needsReports('failure', s)).toBe(true);
    expect(needsReports('cancelled', SUITES.unit)).toBe(false);
  });
  it('a unit green with all six passing reports is complete', () => {
    expect(inc('success', six)).toBe(false);
  });
  it('a unit green with five reports, or a red report, is incomplete', () => {
    expect(inc('success', six.slice(1))).toBe(true);
    expect(inc('success', [...six.slice(1), red])).toBe(true);
    expect(inc('success', [])).toBe(true);
  });
  it('a component green with no reports stays complete', () => {
    expect(inc('success', [], SUITES.component)).toBe(false);
  });
  it('unit-verify downloads the reports on success as well as failure', () => {
    const dl = load('lint.yml')['unit-verify']?.steps?.find((st) => st.id === 'download');
    expect(dl?.if).toContain("needs.unit.result == 'success'");
    expect(dl?.if).toContain("needs.unit.result == 'failure'");
  });
  it('success with a missing or red report is error, not success', () => {
    expect(statusTarget({ unitResult: 'success', head: HEAD, incomplete: true })).toEqual({
      sha: HEAD,
      state: 'error',
      description: 'Not every unit shard reported a pass; no verdict. Re-verified next batch.',
    });
  });
  it('a cancelled shard is error, never success', () => {
    expect(statusTarget({ unitResult: 'cancelled', head: HEAD })?.state).toBe('error');
  });
});
