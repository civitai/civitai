import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';

import { SUITES, statusTarget, verdictOutput } from '../ci/unit-batched.mjs';

// A release cut reads CHECK-RUN conclusions, not commit statuses. Before this file, every verify
// job concluded `success` once it had posted, whatever it posted: on run 48023393444 (ad68193) a
// unit shard was cancelled, `Unit tests (main batch)` was posted `error`, and `Unit verified (main
// batch)` was green, as was `Batch suites verified (main batch)` over a posted `failure`. Each
// verdict job now ends with a step that fails the job unless its verdict step recorded `success`.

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
  ['apps.yml', 'apps-verify'],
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
    expect(steps.some((s) => s.id === 'verdict')).toBe(true);
  });

  // The step itself, run with bash: red for every state but success, and for no state at all
  // (the verdict step crashed before recording one).
  describe('the red step, run', () => {
    const step = load('lint.yml')['unit-verify']?.steps?.at(-1) ?? {};
    const tmp = mkdtempSync(path.join(tmpdir(), 'verdict-red-'));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const script = path.join(tmp, 'step.sh');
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
    it('passes on success only', () => {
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
  it('only the unit suite asks for reports on success', () => {
    expect(SUITES.unit.reportsOnSuccess).toBe(true);
    expect((SUITES.component as { reportsOnSuccess?: boolean }).reportsOnSuccess).toBeUndefined();
    expect((SUITES.apps as { reportsOnSuccess?: boolean }).reportsOnSuccess).toBeUndefined();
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
