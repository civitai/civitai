import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';

import {
  CONTEXT,
  FAST_CHECKS,
  clearPending,
  decideChecks,
  gate,
  main,
} from '../ci/full-ci-gate.mjs';
import { fullCiStatus } from '../ci/full-ci-status.mjs';
import { SUITES } from '../ci/lint-dispatch-passed.mjs';
import { BATCH_WORKFLOWS, dispatchArgs } from '../ci/unit-batched.mjs';

// The `full-ci` PR label: lint.yml, apps.yml and moderator-boot.yml read it on every PR run, and
// full-ci.yml dispatches all three when it is added.
//
// INVARIANT GUARD, not a regression test. It pins the shape of the change that added the label;
// the behaviour behind that shape was proven on a live throwaway PR when it shipped (see the PR
// that added this file): another label started only the dispatcher's one skipped check and no
// Lint or App suites run; `full-ci` dispatched both, with all four unit shards. A PR run never
// runs the unit or component shards, labelled or not: the label's dispatch is the one full run
// (pinned below).
//
// The shape matters because the obvious alternative was built first and was wrong: `labeled` in
// lint.yml / apps.yml makes EVERY label start a run whose skipped jobs carry the same names as
// the real ones and overlay their results in `gh pr checks` (full-ci.yml's header has the
// measurement). Nothing turns red when someone re-adds `labeled` there, so this test does.
//
// Clauses are pinned as whole normalised strings, and as top-level AND conjuncts of the job's
// `if`: a clause that sits inside an `||` gates nothing.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const requireHere = createRequire(import.meta.url);
const WORKFLOW_DIR = path.resolve(HERE, '../../.github/workflows');

const FULL = "contains(github.event.pull_request.labels.*.name, 'full-ci')";
const DRAFT_GATE = `(github.event_name != 'pull_request' || !github.event.pull_request.draft || ${FULL})`;
const UNIT_PR_GATE = `(github.event_name != 'pull_request' || ${FULL})`;
const DISPATCH_IF =
  "github.event.label.name == 'full-ci' && github.event.pull_request.head.repo.full_name == github.repository";

type Step = {
  name?: string;
  if?: string;
  'continue-on-error'?: boolean | string;
  run?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
  env?: Record<string, string>;
};
type Job = {
  name?: string;
  if?: string;
  'continue-on-error'?: boolean | string;
  'timeout-minutes'?: number;
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  strategy?: { matrix?: Record<string, unknown>; 'max-parallel'?: string | number };
  steps?: (Step & { id?: string })[];
};
type Workflow = {
  on?: Record<string, { types?: string[] } | null>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string };
  jobs?: Record<string, Job>;
};

function load(file: string): Workflow {
  return parse(readFileSync(path.join(WORKFLOW_DIR, file), 'utf8')) as Workflow;
}

/** Strip a `${{ }}` wrapper and collapse whitespace. */
function norm(expr: string): string {
  return expr
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Remove one pair of parentheses that wraps the WHOLE expression, if there is one. */
function unwrap(expr: string): string {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return expr;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')') depth--;
    if (depth === 0 && i < expr.length - 1) return expr; // the first paren closes early
  }
  return expr.slice(1, -1).trim();
}

/** Split on `op` at paren depth 0 (quotes respected). One part when `op` is not top-level. */
function splitTop(expr: string, op: '&&' | '||'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i).trim());
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/**
 * The top-level AND conjuncts of a job's `if`. An `if` with a top-level `||` is one conjunct,
 * wrapped in parentheses, so it can only match a clause that is itself the whole `if`.
 */
function conjuncts(ifExpr: string): string[] {
  const e = unwrap(norm(ifExpr));
  if (splitTop(e, '||').length > 1) return [`(${e})`];
  return splitTop(e, '&&');
}

describe('the full-ci label', () => {
  // The masking hazard: a `labeled` trigger here means every label starts a run of same-named
  // skipped jobs.
  it.each(['lint.yml', 'apps.yml', 'moderator-boot.yml'])(
    '%s does not fire on labeled events',
    (file) => {
      const types = load(file).on?.pull_request?.types;
      expect(types, `${file} must list its pull_request types explicitly`).toBeDefined();
      expect(types).not.toContain('labeled');
    }
  );

  // lint.yml's batched suites never run on a pull_request event, labelled or not: a labelled PR
  // run would re-run all nine shards on every push (lint.yml header). The label's one full run is
  // full-ci.yml's dispatch. Both event conjuncts at the top level of the `if`, so neither can sit
  // inside an `||`, and no clause may read the label (a label clause would bring PR runs back).
  it.each(['unit', 'component', 'component-ledger'])(
    'lint.yml:%s is a batch suite: no push, no pull_request, labelled or not',
    (id) => {
      const ifExpr = load('lint.yml').jobs?.[id]?.if ?? '';
      const c = conjuncts(ifExpr);
      expect(c).toContain("github.event_name != 'push'");
      expect(c).toContain("github.event_name != 'pull_request'");
      expect(norm(ifExpr)).not.toContain(FULL);
    }
  );

  // apps.yml's app suites still read the label on their PR runs, behind apps.yml's `paths:`.
  it('apps.yml:apps is a batch suite: no push, PR only with the label', () => {
    const c = conjuncts(load('apps.yml').jobs?.apps?.if ?? '');
    expect(c).toContain("github.event_name != 'push'");
    expect(c).toContain(UNIT_PR_GATE);
    expect(c).not.toContain(DRAFT_GATE);
  });

  // The component suites run in the bot's `only: unit` batch run (one run per batch, so every
  // `(main batch)` status names it), and only for the bot: a person's `only: unit` stays unit-only.
  it.each(['component', 'component-ledger'])(
    'lint.yml:%s runs on the bot only: unit batch dispatch',
    (id) => {
      const only = conjuncts(load('lint.yml').jobs?.[id]?.if ?? '').find((c) =>
        c.startsWith("(!inputs.only || inputs.only == 'all'")
      );
      expect(splitTop(unwrap(only ?? ''), '||')).toContain(
        "(inputs.only == 'unit' && github.actor == 'github-actions[bot]')"
      );
    }
  );

  // Or on a dispatch that asks for it by name; never on a push. Labelled PRs too: the label's
  // full run is one dispatch on one commit, so every later push still needs this tier.
  it('lint.yml runs related-tests on every ready PR, and nowhere else', () => {
    expect(norm(load('lint.yml').jobs?.['related-tests']?.if ?? '')).toBe(
      "(github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name == 'workflow_dispatch' && inputs.only == 'related')"
    );
  });

  // Every ready PR, labelled or not, and only a PR: no dispatch reaches it, since a dispatch can
  // run the whole component suite instead.
  it('lint.yml runs colocated-browser on every ready PR, and nowhere else', () => {
    expect(norm(load('lint.yml').jobs?.['colocated-browser']?.if ?? '')).toBe(
      "github.event_name == 'pull_request' && !github.event.pull_request.draft"
    );
  });

  // The split tier: the plan, the shards and the ledger take the same gate, the ledger after a
  // `!cancelled()` so a red shard still gets its verdict.
  it('lint.yml:related-ledger keeps the check name and needs the shards', () => {
    const job = load('lint.yml').jobs?.['related-ledger'] ?? {};
    expect(job.name).toBe('Related unit tests + smoke (PR)');
    expect(([] as string[]).concat(job.needs ?? [])).toEqual(['related-tests']);
    expect(conjuncts(job.if ?? '')[0]).toBe('!cancelled()');
    expect(norm(job.if ?? '')).toContain(norm(load('lint.yml').jobs?.['related-tests']?.if ?? ''));
  });

  // A verify job posts commit statuses and bisects. full-ci.yml's dispatches are ALSO
  // github-actions[bot], on a PR branch, so a new verify job must check the ref. (unit-verify
  // predates this: full-ci never sends `only: unit`; it sends `only: all`.)
  it.each([
    [
      'lint.yml',
      'component-verify',
      ["github.actor == 'github-actions[bot]'", "inputs.only == 'unit'"],
    ],
    ['apps.yml', 'apps-verify', ['inputs.batch']],
  ])('%s:%s verifies only the batch on main', (file, id, extra) => {
    const c = conjuncts(load(file).jobs?.[id]?.if ?? '');
    expect(c).toContain("github.event_name == 'workflow_dispatch'");
    expect(c).toContain("github.ref == 'refs/heads/main'");
    for (const e of extra) expect(c).toContain(e);
  });

  // The label lifts the draft gate on every job that has one. `eslint` has none (it runs on
  // drafts already), and `unit` / `component` never run on a pull_request event.
  it.each([
    ['lint.yml', 'typecheck'],
    ['lint.yml', 'typecheck-tests'],
    ['lint.yml', 'packages'],
    ['apps.yml', 'apps-typecheck'],
    ['apps.yml', 'creator-studio-build'],
  ])('%s:%s runs on a labeled draft', (file, id) => {
    expect(conjuncts(load(file).jobs?.[id]?.if ?? '')).toContain(DRAFT_GATE);
  });

  // apps-ledger takes no draft gate of its own: it follows the shards, so it can never run over
  // skipped shards (and go red) when their gate changes. Pinned whole, so a copied gate added back
  // fails here.
  it('apps.yml:apps-ledger runs exactly when the shards ran', () => {
    expect(conjuncts(load('apps.yml').jobs?.['apps-ledger']?.if ?? '')).toEqual([
      '!cancelled()',
      "needs.apps.result != 'skipped'",
    ]);
  });

  // Moderator boot left pull requests and pushes for the main batch: it runs on a dispatch only
  // (the batch, a hand dispatch, the full-ci dispatcher), never on a PR run, labelled or not.
  // Pinned whole, so a clause that brings PR runs back fails here.
  it('moderator-boot.yml:boot never runs on a pull_request event', () => {
    expect(norm(load('moderator-boot.yml').jobs?.boot?.if ?? '')).toBe(
      "github.event_name != 'pull_request'"
    );
  });

  // Ledger: the job set the assertions above were written against. A new job fails here so its
  // author decides which draft gate it takes.
  it.each([
    [
      'lint.yml',
      [
        'colocated-browser',
        'component',
        'component-ledger',
        'component-verify',
        'eslint',
        'full-ci-status',
        'full-ci-status-pending',
        'packages',
        'passed',
        'related-cache',
        'related-ledger',
        'related-tests',
        'typecheck',
        'typecheck-release-compiler',
        'typecheck-tests',
        'unit',
        'unit-verify',
        'batch-suites',
        // Runs on its own dispatch only (`only: unit-clock`), never on a PR: no draft gate.
        'unit-clock-verdict',
      ].sort(),
    ],
    [
      'apps.yml',
      [
        'apps',
        'apps-ledger',
        'apps-typecheck',
        'apps-verify',
        'creator-studio-build',
        'full-ci-apps-not-run',
        'full-ci-apps-pending',
        'full-ci-apps-status',
      ],
    ],
    ['moderator-boot.yml', ['boot']],
  ])('%s has exactly the jobs this guard was written for', (file, ids) => {
    expect(Object.keys(load(file).jobs ?? {}).sort()).toEqual(ids);
  });

  // typecheck-tests must also run on push to `main`: skipping it lets type errors from draft and
  // red-merged PRs land unmeasured. The whole conjunct set is pinned, so any event-excluding clause
  // added back fails here.
  it('lint.yml runs typecheck-tests on push to main, with only the draft and dispatch gates', () => {
    const doc = load('lint.yml');
    expect((doc.on?.push as { branches?: string[] } | null)?.branches).toContain('main');
    expect(conjuncts(doc.jobs?.['typecheck-tests']?.if ?? '')).toEqual([
      '!cancelled()',
      DRAFT_GATE,
      "(!inputs.only || inputs.only == 'all' || inputs.only == 'typecheck-tests')",
      "needs.passed.outputs.typecheck_tests != 'true'",
    ]);
  });

  // The `passed` job runs only on a full-ci dispatch, so on every PR and push it is SKIPPED, and
  // a job that needs a skipped job is skipped too unless its `if` has a status function. Drop
  // `!cancelled()` from one of these and that suite silently stops running on every PR and on
  // `main`, with nothing red.
  describe('lint.yml, jobs gated on `passed`', () => {
    const jobs = load('lint.yml').jobs ?? {};
    const needsPassed = Object.entries(jobs).filter(([, j]) =>
      ([] as string[]).concat(j.needs ?? []).includes('passed')
    );

    it('`passed` itself runs only on a skip_passed dispatch', () => {
      expect(conjuncts(jobs.passed?.if ?? '')).toEqual([
        "github.event_name == 'workflow_dispatch'",
        'inputs.skip_passed',
      ]);
    });

    // No PR run runs the component shards, so no PR verdict exists for a dispatch to reuse; a
    // `passed` read there could only wait on jobs that never appear.
    it("is exactly the suites a full-ci dispatch may skip on the PR run's verdict", () => {
      expect(needsPassed.map(([id]) => id).sort()).toEqual(['packages', 'typecheck-tests']);
      for (const id of ['component', 'component-ledger'])
        expect(JSON.stringify(jobs[id] ?? {}), `${id} reads \`passed\``).not.toMatch(
          /needs\.passed/
        );
    });

    it.each(needsPassed.map(([id]) => id))('%s still runs when `passed` is skipped', (id) => {
      expect(conjuncts(jobs[id]?.if ?? '')[0]).toBe('!cancelled()');
    });

    // Each consumer skips on its own output. A clause dropped from one `if` reruns that suite on
    // every full-ci dispatch, with nothing red.
    it.each([
      ['typecheck-tests', "needs.passed.outputs.typecheck_tests != 'true'"],
      ['packages', "needs.passed.outputs.packages != 'true'"],
    ])('%s skips on its `passed` output', (id, clause) => {
      expect(conjuncts(jobs[id]?.if ?? ''), `${id}: missing conjunct ${clause}`).toContain(clause);
    });

    // The shard matrix narrows only for `only: geometry` (geometry lives on shard 1).
    it('component narrows to shard 1 only for only: geometry', () => {
      expect(norm(String(jobs.component?.strategy?.matrix?.shard ?? ''))).toBe(
        "inputs.only == 'geometry' && fromJSON('[1]') || fromJSON('[1, 2, 3]')"
      );
    });

    // scripts/ci/lint-dispatch-passed.mjs names the PR run's jobs and the outputs; this file is
    // what those names refer to. A renamed job or a drifted output never matches, the suite always
    // runs, and the script's own tests stay green, so the relationship is pinned here.
    it('`passed` outputs exactly the SUITES keys, each from the script step', () => {
      const outputs = jobs.passed?.outputs ?? {};
      expect(Object.keys(outputs).sort(), '`passed` outputs vs SUITES keys').toEqual(
        Object.keys(SUITES).sort()
      );
      for (const k of Object.keys(outputs))
        expect(outputs[k], `output ${k}`).toBe(`\${{ steps.find.outputs.${k} }}`);
      const find = (jobs.passed?.steps ?? []).find((s) => s.id === 'find');
      expect(find?.run).toBe('node scripts/ci/lint-dispatch-passed.mjs');
    });

    /** A job's check names: `${{ matrix.<k> }}` in its name expanded over the FULL matrix. */
    function checkNames(job: Job): string[] {
      const name = job.name ?? '';
      const m = /\$\{\{\s*matrix\.(\w+)\s*\}\}/.exec(name);
      if (!m) return [name];
      const raw = job.strategy?.matrix?.[m[1]];
      let values: unknown[] = [];
      if (Array.isArray(raw)) values = raw;
      else {
        // An expression: its last `||` alternative is the full list.
        const parts = splitTop(norm(String(raw ?? '')), '||');
        const lit = /^fromJSON\('(.*)'\)$/.exec(parts[parts.length - 1] ?? '');
        if (lit) values = JSON.parse(lit[1]) as unknown[];
      }
      return values.map((v) => name.replace(m[0], String(v)));
    }

    it.each(Object.keys(SUITES))(
      'SUITES.%s names exactly the check names of the jobs that skip on it',
      (suite) => {
        const re = new RegExp(`needs\\.passed\\.outputs\\.${suite}\\b`);
        const consumers = needsPassed.filter(([, j]) => re.test(JSON.stringify(j)));
        expect(consumers.length, `no job reads needs.passed.outputs.${suite}`).toBeGreaterThan(0);
        const names = consumers.flatMap(([, j]) => checkNames(j)).sort();
        expect(
          [...SUITES[suite as keyof typeof SUITES]].sort(),
          `SUITES.${suite} vs lint.yml`
        ).toEqual(names);
      }
    );
  });

  // A person removing the label by hand fires `unlabeled` with their own token, which starts
  // runs (full-ci.yml's own removal uses GITHUB_TOKEN, whose events start none). A
  // workflow on `unlabeled` would then start a run whose skipped jobs overlay the PR's real
  // checks under the same names, the hazard full-ci.yml's header measured for `labeled`. Every
  // workflow file, not just the ones that read the label.
  it('no workflow fires on unlabeled', () => {
    const listeners = readdirSync(WORKFLOW_DIR)
      .filter((f) => /\.ya?ml$/.test(f))
      .filter((f) =>
        ['pull_request', 'pull_request_target'].some((ev) =>
          (load(f).on?.[ev]?.types ?? []).includes('unlabeled')
        )
      );
    expect(listeners).toEqual([]);
  });

  // THE LABEL IS A TRIGGER: full-ci.yml removes it as soon as its run starts, so lint.yml keeps no
  // label state: no job edits pull requests or labels, and the `pr` input only names the PR the
  // `full-ci / unit` status is posted for.
  describe('lint.yml holds no label state', () => {
    const doc = load('lint.yml');
    const inputs = (
      (doc.on as Record<string, unknown> | undefined)?.workflow_dispatch as
        | { inputs?: Record<string, unknown> }
        | undefined
    )?.inputs;

    it('has no job that edits pull requests or labels', () => {
      const writers = Object.entries(doc.jobs ?? {})
        .filter(([, j]) => j.permissions?.['pull-requests'] !== undefined)
        .map(([id]) => id);
      expect(writers).toEqual([]);
      expect(Object.keys(inputs ?? {}).sort()).toEqual(['only', 'pr', 'runner', 'skip_passed']);
      expect(readFileSync(path.join(WORKFLOW_DIR, 'lint.yml'), 'utf8')).not.toMatch(
        /labels\/full-ci|--remove-label/
      );
    });

    // `inputs.pr` is read only by the two status jobs: nothing else may key on it again.
    it('reads `inputs.pr` only in the full-ci / unit status jobs', () => {
      const readers = Object.entries(doc.jobs ?? {})
        .filter(([, j]) => /inputs\.pr\b/.test(JSON.stringify(j)))
        .map(([id]) => id)
        .sort();
      expect(readers).toEqual(['full-ci-status', 'full-ci-status-pending']);
    });

    // unit-verify reads `needs.unit.result`, so `unit` must stay fail-closed: a
    // `continue-on-error` job or test step would read success over a red suite.
    it('keeps `unit` fail-closed: no continue-on-error on the job', () => {
      expect(doc.jobs?.unit?.['continue-on-error']).toBeUndefined();
    });

    // `Upload test timings` is telemetry for an external reader, and `Upload memory samples` a
    // diagnostic artifact: their failure says nothing about the suite, and must not red a passing
    // shard (unit-verify would post a false `failure`).
    it('keeps `unit` fail-closed: continue-on-error only on the named cache-save and telemetry steps', () => {
      const lenient = (doc.jobs?.unit?.steps ?? [])
        .filter((st) => st['continue-on-error'] !== undefined && st['continue-on-error'] !== false)
        .map((st) => st.name ?? st.uses ?? '(unnamed)');
      expect(lenient).toEqual([
        'Upload memory samples',
        'Upload test timings',
        'Save Vite pre-bundle cache',
      ]);
    });

    // Evaluate the matrix expression for every `only` a full run can have.
    it('runs a full `unit` matrix: [1, 2, 3, 4, 5, 6] when only is unset, all or unit', () => {
      const expr = norm(String(doc.jobs?.unit?.strategy?.matrix?.shard ?? ''));
      const m =
        /^fromJSON\('(\{.*\})'\)\[inputs\.only \|\| 'all'\] \|\| fromJSON\('(\[.*\])'\)$/.exec(
          expr
        );
      expect(m, `unrecognised shard expression: ${expr}`).not.toBeNull();
      const perOnly = JSON.parse(m?.[1] ?? '{}') as Record<string, number[]>;
      const fallback = JSON.parse(m?.[2] ?? '[]') as number[];
      const shards = (only: string | undefined) => perOnly[only || 'all'] || fallback;
      for (const only of [undefined, '', 'all', 'unit'])
        expect(shards(only), `only=${only}`).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  // A full-ci dispatch posts `full-ci / unit` on the commit it tests: `pending` at start, the
  // verdict at the end. It is the PR's only visible full-ci verdict (the label is removed right
  // after the dispatch, and the dispatched run's check-runs are not in the PR's checks). Only a
  // dispatch carrying `pr` (the main batch never passes it), only `statuses: write`, and SHA/PR
  // reach the shell through env.
  describe('lint.yml, the `full-ci / unit` status', () => {
    const jobs = load('lint.yml').jobs ?? {};
    const pending = jobs['full-ci-status-pending'] ?? {};
    const verdict = jobs['full-ci-status'] ?? {};
    const ON_PR_DISPATCH = "github.event_name == 'workflow_dispatch' && inputs.pr != ''";
    const URL =
      '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}';

    it('pending: on a dispatch carrying pr, nothing else', () => {
      expect(norm(pending.if ?? '')).toBe(ON_PR_DISPATCH);
      expect(pending.needs).toBeUndefined();
    });

    it('verdict: after pending, unit and component, also when cancelled or failed', () => {
      expect(norm(verdict.if ?? '')).toBe(`always() && ${ON_PR_DISPATCH}`);
      // After `pending` too: otherwise a late pending job could overwrite the verdict.
      expect(([] as string[]).concat(verdict.needs ?? [])).toEqual([
        'full-ci-status-pending',
        'unit',
        'component',
        'component-ledger',
      ]);
    });

    it('the main batch never passes `pr`', () => {
      expect(dispatchArgs('main', 'o/r').some((a) => a.startsWith('pr='))).toBe(false);
    });

    it.each([
      ['pending', pending, { statuses: 'write' }],
      // `actions: read`: a cancelled run reads its own start time (the newer-status rule below).
      ['verdict', verdict, { actions: 'read', statuses: 'write' }],
    ])('%s: least permissions, SHA and PR through env, nothing interpolated', (_n, job, perms) => {
      expect(job.permissions).toEqual(perms);
      expect(job['continue-on-error']).toBeUndefined();
      const step = (job.steps ?? []).find((st) => typeof st.run === 'string');
      expect(step?.run).not.toContain('${{');
      expect(step?.env?.SHA).toBe('${{ github.sha }}');
      expect(step?.env?.PR).toBe('${{ inputs.pr }}');
      expect(step?.env?.RUN_URL).toBe(URL);
    });

    // Runs both steps with a stand-in gh that logs each call and answers the statuses read with
    // the case's newest `full-ci / unit` target_url.
    describe('run with a stand-in gh', () => {
      const tmp = mkdtempSync(path.join(tmpdir(), 'full-ci-status-'));
      afterAll(() => rmSync(tmp, { recursive: true, force: true }));
      const bin = path.join(tmp, 'bin');
      mkdirSync(bin);
      const log = path.join(tmp, 'gh.log');
      writeFileSync(
        path.join(bin, 'gh'),
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> '${log}'`,
          'case "$*" in',
          '  *"/commits/"*"/statuses"*) printf "%s" "$LATEST" ;;',
          '  *"/actions/runs/"*) printf "%s" "$STARTED" ;;',
          'esac',
          '',
        ].join('\n')
      );
      chmodSync(path.join(bin, 'gh'), 0o755);
      const SHA = 'b'.repeat(40);
      const RUN = 'https://github.com/o/r/actions/runs/77';
      const runStep = (job: Job, env: Record<string, string>) => {
        const script = path.join(tmp, 'step.sh');
        writeFileSync(
          script,
          (job.steps ?? []).find((st) => typeof st.run === 'string')?.run ?? ''
        );
        writeFileSync(log, '');
        execFileSync('bash', ['-e', script], {
          cwd: path.resolve(HERE, '../..'),
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            GH_TOKEN: 'x',
            REPO: 'o/r',
            SHA,
            PR: '305',
            RUN_URL: RUN,
            LATEST: RUN,
            STARTED: '',
            ...env,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        return readFileSync(log, 'utf8')
          .split('\n')
          .filter((l) => l.startsWith('api -X POST'));
      };
      const post = (state: string, description: string) =>
        `api -X POST repos/o/r/statuses/${SHA} -f state=${state} -f context=full-ci / unit -f description=${description} (full-ci for #305) -f target_url=${RUN}`;

      it('pending posts pending on the commit, linking the run', () => {
        expect(runStep(pending, {})).toEqual([post('pending', 'Full unit suite running')]);
      });

      it.each([
        ['success', 'success', 'success', 'success', 'Full unit suite passed'],
        [
          'failure',
          'failure',
          'success',
          'success',
          'Full unit suite failed: unit failure, component success, ledger success',
        ],
        ['error', 'cancelled', 'skipped', 'skipped', 'Full unit suite cancelled'],
      ])('verdict posts %s', (state, UNIT, COMPONENT, COMPONENT_LEDGER, description) => {
        expect(runStep(verdict, { UNIT, COMPONENT, COMPONENT_LEDGER })).toEqual([
          post(state, description),
        ]);
      });

      // A cancelled run replaced by a newer dispatch must not overwrite the newer `pending`.
      it('a cancelled run posts nothing once a newer run owns the status', () => {
        const env = { UNIT: 'cancelled', COMPONENT: 'skipped', COMPONENT_LEDGER: 'skipped' };
        expect(
          runStep(verdict, { ...env, LATEST: 'https://github.com/o/r/actions/runs/78' })
        ).toEqual([]);
      });

      // REGRESSION (red at 684ffb6341, which compared target_urls only): full-ci.yml's gate posts
      // a "waiting for the PR checks" pending, linking ITS run, before it dispatches this one.
      // When this run is cancelled before its own `pending` job posts, that older pending is the
      // newest status, and it is not a newer run's: replace it with error, or it stays for good.
      it('a cancelled run replaces a status posted before it started (the gate pending)', () => {
        const env = { UNIT: 'cancelled', COMPONENT: 'skipped', COMPONENT_LEDGER: 'skipped' };
        expect(
          runStep(verdict, {
            ...env,
            LATEST: 'https://github.com/o/r/actions/runs/66 2026-12-05T18:37:54Z',
            STARTED: '2026-12-05T18:50:00Z',
          })
        ).toEqual([post('error', 'Full unit suite cancelled')]);
      });

      it('a cancelled run posts nothing over a status posted after it started', () => {
        const env = { UNIT: 'cancelled', COMPONENT: 'skipped', COMPONENT_LEDGER: 'skipped' };
        for (const at of ['2026-12-05T18:50:01Z', '2026-12-05T18:50:00Z'])
          expect(
            runStep(verdict, {
              ...env,
              LATEST: `https://github.com/o/r/actions/runs/78 ${at}`,
              STARTED: '2026-12-05T18:50:00Z',
            })
          ).toEqual([]);
        // Either time unreadable: the old rule, post nothing.
        expect(
          runStep(verdict, {
            ...env,
            LATEST: 'https://github.com/o/r/actions/runs/66 2026-12-05T18:37:54Z',
            STARTED: '',
          })
        ).toEqual([]);
      });

      it('posts nothing for a pr that is not a number', () => {
        expect(runStep(pending, { PR: '1; rm -rf /' })).toEqual([]);
      });
    });
  });

  // The app suites' twin, plus the PR run's "not run" (apps.yml, `full-ci-apps-*`).
  describe('apps.yml, the `full-ci / apps` status', () => {
    const jobs = load('apps.yml').jobs ?? {};
    const notRun = jobs['full-ci-apps-not-run'] ?? {};
    const pending = jobs['full-ci-apps-pending'] ?? {};
    const verdict = jobs['full-ci-apps-status'] ?? {};
    const ON_PR_DISPATCH = "github.event_name == 'workflow_dispatch' && inputs.pr != ''";

    it('runs "not run" on a ready same-repo PR without the label, the others on a pr dispatch', () => {
      expect(conjuncts(notRun.if ?? '')).toEqual([
        "github.event_name == 'pull_request'",
        '!github.event.pull_request.draft',
        'github.event.pull_request.head.repo.full_name == github.repository',
        "!contains(github.event.pull_request.labels.*.name, 'full-ci')",
      ]);
      expect(norm(pending.if ?? '')).toBe(ON_PR_DISPATCH);
      expect(norm(verdict.if ?? '')).toBe(`always() && ${ON_PR_DISPATCH}`);
      expect(verdict.needs).toEqual(['full-ci-apps-pending', 'apps', 'apps-ledger']);
    });

    it.each([
      ['not run', notRun],
      ['pending', pending],
      ['verdict', verdict],
    ])('%s: only statuses: write, no PR code, nothing interpolated', (_n, job) => {
      expect(job.permissions).toEqual({ statuses: 'write' });
      for (const st of job.steps ?? []) {
        expect(st.uses).toBeUndefined();
        expect(st.run).not.toContain('${{');
      }
    });

    describe('run with a stand-in gh', () => {
      const tmp = mkdtempSync(path.join(tmpdir(), 'full-ci-apps-'));
      afterAll(() => rmSync(tmp, { recursive: true, force: true }));
      const log = path.join(tmp, 'gh.log');
      writeFileSync(
        path.join(tmp, 'gh'),
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> '${log}'`,
          'case "$*" in *"/commits/"*"/statuses"*) [ "$LATEST" = FAIL ] && exit 1; printf "%s" "$LATEST" ;; esac',
          '',
        ].join('\n')
      );
      chmodSync(path.join(tmp, 'gh'), 0o755);
      const RUN = 'https://github.com/o/r/actions/runs/77';
      const OTHER = 'https://github.com/o/r/actions/runs/78';
      const posts = (job: Job, env: Record<string, string>) => {
        writeFileSync(log, '');
        execFileSync('bash', ['-e', '-c', job.steps?.[0]?.run ?? 'exit 9'], {
          env: {
            PATH: `${tmp}:${process.env.PATH}`,
            REPO: 'o/r',
            SHA: 'abc',
            PR: '305',
            RUN_URL: RUN,
            LATEST: '',
            ...env,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        return readFileSync(log, 'utf8')
          .split('\n')
          .filter((l) => l.startsWith('api -X POST'));
      };
      const post = (state: string, description: string) =>
        `api -X POST repos/o/r/statuses/abc -f state=${state} -f context=full-ci / apps -f description=${description} -f target_url=${RUN}`;

      it('"not run" posts pending on a commit with no status, and never over one', () => {
        expect(posts(notRun, {})).toEqual([
          post('pending', 'App tests not run: add the full-ci label'),
        ]);
        expect(posts(notRun, { LATEST: OTHER })).toEqual([]);
        expect(posts(notRun, { LATEST: 'FAIL' })).toEqual([]);
      });

      it('the dispatch posts pending', () => {
        expect(posts(pending, {})).toEqual([
          post('pending', 'App tests running (full-ci for #305)'),
        ]);
        expect(posts(pending, { PR: '1; rm -rf /' })).toEqual([]);
      });

      it.each([
        ['success', 'success', 'success', 'App tests passed'],
        ['failure', 'success', 'failure', 'App tests failed: shards failure, ledger success'],
        ['success', 'failure', 'failure', 'App tests failed: shards success, ledger failure'],
        ['skipped', 'skipped', 'failure', 'App tests failed: shards skipped, ledger skipped'],
        ['cancelled', 'skipped', 'error', 'App tests cancelled'],
      ])('shards %s, ledger %s: %s', (APPS, LEDGER, state, description) => {
        expect(posts(verdict, { APPS, LEDGER, LATEST: RUN })).toEqual([
          post(state, `${description} (full-ci for #305)`),
        ]);
      });

      it('a cancelled run leaves any status that is not its own', () => {
        for (const LATEST of [OTHER, '', 'FAIL'])
          expect(posts(verdict, { APPS: 'cancelled', LEDGER: 'skipped', LATEST })).toEqual([]);
      });
    });
  });

  // The `full-ci / unit` verdict a full-ci dispatch posts (lint.yml, `full-ci-status`). Strict:
  // a full-ci dispatch runs all three jobs, so a skip means a suite never ran.
  describe('fullCiStatus', () => {
    it.each([
      ['every job passed', 'success', 'success', 'success', 'success'],
      ['the component suite skipped', 'success', 'skipped', 'skipped', 'failure'],
      ['the component ledger skipped', 'success', 'success', 'skipped', 'failure'],
      ['a unit shard failed', 'failure', 'success', 'success', 'failure'],
      ['a component shard failed', 'success', 'failure', 'skipped', 'failure'],
      ['the component ledger failed', 'success', 'success', 'failure', 'failure'],
      ['unit skipped', 'skipped', 'success', 'success', 'failure'],
      ['no unit result', '', 'success', 'success', 'failure'],
      ['unit cancelled', 'cancelled', 'skipped', 'skipped', 'error'],
      ['component cancelled after unit failed', 'failure', 'cancelled', 'skipped', 'error'],
      ['the ledger cancelled', 'success', 'success', 'cancelled', 'error'],
    ])('%s', (_label, unit, component, componentLedger, state) => {
      expect(fullCiStatus({ unit, component, componentLedger }).state).toBe(state);
    });

    it('prints `<state> <description>` from the CLI', () => {
      const cli = path.resolve(HERE, '../ci/full-ci-status.mjs');
      const out = (...a: string[]) => execFileSync('node', [cli, ...a], { encoding: 'utf8' });
      expect(out('success', 'success', 'success')).toBe('success Full unit suite passed\n');
      expect(out('cancelled', 'skipped', 'skipped')).toBe('error Full unit suite cancelled\n');
      expect(out('failure', 'success', 'success')).toBe(
        'failure Full unit suite failed: unit failure, component success, ledger success\n'
      );
    });
  });

  // BURST: a dispatched run starts at most half its shards at once, except the bot's batch on
  // `main`, whose wall time is the batch contract. Pinned whole: dropping the batch exemption,
  // the cap, or widening it to the full matrix each fails here. self-hosted-runner-gate.test.ts
  // evaluates the expression for dispatch contexts; this pin also holds what no case there
  // isolates (the `event_name` and `inputs.only` conjuncts, and a pull_request context).
  describe('lint.yml, `max-parallel` on the shard matrices', () => {
    const doc = load('lint.yml');
    const BATCH =
      "(github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]' && inputs.only == 'unit' && github.ref == 'refs/heads/main')";
    const maxParallel = (id: string) =>
      norm(String(doc.jobs?.[id]?.strategy?.['max-parallel'] ?? ''));

    it.each([
      ['unit', 6, 3],
      ['component', 3, 2],
    ] as const)('%s: all %i in the main batch, %i otherwise', (id, all, capped) => {
      expect(maxParallel(id)).toBe(`${BATCH} && ${all} || ${capped}`);
    });
  });

  describe('full-ci.yml, the dispatcher', () => {
    const doc = load('full-ci.yml');
    const jobs = Object.values(doc.jobs ?? {});

    it('fires on pull_request labeled events and nothing else', () => {
      expect(Object.keys(doc.on ?? {})).toEqual(['pull_request']);
      expect(doc.on?.pull_request?.types).toEqual(['labeled']);
    });

    // Two jobs, named so that their skipped check-runs (every other label) overlay nothing: the
    // dispatcher, and the label removal (its own job so the PR-controlled scripts never run with
    // PR-write).
    it('has the dispatch job and the remove-label job, gated on the label name and a same-repo PR', () => {
      expect(Object.keys(doc.jobs ?? {})).toEqual(['dispatch', 'remove-label']);
      expect(jobs[0].name).toBe('Start full CI on label');
      expect(norm(jobs[0].if ?? '')).toBe(DISPATCH_IF);
      // `pull-requests: read` and `statuses: write` are the gate's (it reads the PR's head and
      // posts `full-ci / unit` while it waits); the label stays `remove-label`'s.
      expect(jobs[0].permissions).toEqual({
        actions: 'write',
        contents: 'read',
        'pull-requests': 'read',
        statuses: 'write',
      });
    });

    // Script injection: the branch name is attacker-chosen text. It must reach the shell as an
    // env var, and no `run:` may interpolate any `${{ }}` at all.
    it('passes the head ref through env, and interpolates nothing into a script', () => {
      const steps = jobs[0].steps ?? [];
      const runs = steps.filter((s) => typeof s.run === 'string');
      expect(runs.length).toBeGreaterThan(0);
      for (const s of runs) expect(s.run).not.toContain('${{');
      const dispatching = runs.filter((s) => /gh workflow run lint\.yml/.test(s.run ?? ''));
      expect(dispatching).toHaveLength(1);
      const step = dispatching[0];
      expect(step.env?.HEAD_REF).toBe('${{ github.event.pull_request.head.ref }}');
      // `pr`: the dispatched run posts `full-ci / unit` for this PR (lint.yml, `full-ci-status`).
      expect(step.run).toContain(
        'gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all -f skip_passed=true -f pr="$PR"'
      );
      expect(step.env?.PR).toBe('${{ github.event.pull_request.number }}');
      // A continue-on-error dispatch step would read green after failing to start anything.
      expect(step['continue-on-error']).toBeUndefined();
    });

    // Lint is always dispatched; apps.yml (draft-gated) only on a draft PR, since on a ready PR
    // its own PR run covers the commit; the main batch suites (BATCH_WORKFLOWS) on any labelled
    // PR, since no PR run covers them. All but Lint only when their paths filter matches.
    describe('the other workflows', () => {
      const step = (jobs[0].steps ?? []).find((s) => /gh workflow run lint\.yml/.test(s.run ?? ''));
      const run = step?.run ?? '';

      it('are dispatched by name only from a loop that skips on a skip verdict first', () => {
        expect(run).not.toMatch(/gh workflow run (?!lint\.yml)[\w.-]+\.yml/);
        const loop =
          /for wf in "\$\{batch\[@\]\}"; do\s+if \[ "\$\{verdict\[\$wf\]\}" = skip \]; then\s+echo [^\n]*\n\s+continue\n/;
        const at = run.search(loop);
        expect(at, 'no dispatch loop that skips on a skip verdict first').toBeGreaterThan(-1);
        const dispatches = [...run.matchAll(/gh workflow run "\$wf"/g)].map((m) => m.index ?? -1);
        expect(dispatches.length).toBeGreaterThan(0);
        for (const i of dispatches) expect(i).toBeGreaterThan(at);
      });

      // Runs the step itself, with a stand-in `gh` that records each call (and answers the PR
      // files list with the case's fixture, or a failure), a stand-in `yq` that answers the one query
      // the step makes (`-o=json '.on' <file>`, from the real workflow files via the `yaml`
      // package, since a runner of this suite need not have yq) and a no-op `sleep`, and reads
      // which workflows it dispatched.
      describe('run with a stand-in gh', () => {
        const tmp = mkdtempSync(path.join(tmpdir(), 'full-ci-dispatch-'));
        afterAll(() => rmSync(tmp, { recursive: true, force: true }));
        const bin = path.join(tmp, 'bin');
        mkdirSync(bin);
        const log = path.join(tmp, 'gh.log');
        const files = path.join(tmp, 'files.txt');
        writeFileSync(
          path.join(bin, 'gh'),
          [
            '#!/usr/bin/env bash',
            `echo "$*" >> '${log}'`,
            'case "$*" in',
            `  *"repos/o/r/pulls/1/files"*) [ "$FILES_FAIL" = 1 ] && exit 1; cat '${files}' ;;`,
            `  "workflow run apps.yml "*" -f pr="*) [ -n "$APPS_ERR" ] && { echo "$APPS_ERR" >&2; exit 1; } ;;`,
            'esac',
            'exit 0',
            '',
          ].join('\n')
        );
        writeFileSync(
          path.join(bin, 'yq'),
          [
            '#!/usr/bin/env node',
            `const { parse } = require(${JSON.stringify(requireHere.resolve('yaml'))});`,
            'const [flag, expr, file, ...rest] = process.argv.slice(2);',
            "if (flag !== '-o=json' || expr !== '.on' || !file || rest.length) process.exit(2);",
            "const doc = parse(require('fs').readFileSync(file, 'utf8'));",
            'process.stdout.write(JSON.stringify(doc.on ?? null));',
            '',
          ].join('\n')
        );
        writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\n');
        chmodSync(path.join(bin, 'gh'), 0o755);
        chmodSync(path.join(bin, 'yq'), 0o755);
        chmodSync(path.join(bin, 'sleep'), 0o755);
        const script = path.join(tmp, 'step.sh');
        writeFileSync(script, run);

        const runStep = (draft: string, changed: string[], env: Record<string, string> = {}) => {
          writeFileSync(log, '');
          writeFileSync(files, changed.map((f) => `${f}\n`).join(''));
          execFileSync('bash', ['-e', script], {
            cwd: path.resolve(HERE, '../..'),
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              GITHUB_STEP_SUMMARY: path.join(tmp, 'summary'),
              RUNNER_TEMP: tmp,
              GH_TOKEN: 'x',
              HEAD_REF: 'some-branch',
              DRAFT: draft,
              PR: '1',
              REPO: 'o/r',
              ...env,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          });
        };
        const dispatched = (draft: string, changed: string[] = [], filesFail = false) => {
          runStep(draft, changed, { FILES_FAIL: filesFail ? '1' : '0' });
          // Without `pr` the app run posts no `full-ci / apps`.
          for (const l of readFileSync(log, 'utf8').split('\n'))
            if (l.startsWith('workflow run apps.yml')) expect(l).toMatch(/ -f pr=1$/);
          return readFileSync(log, 'utf8')
            .split('\n')
            .map((l) => /^workflow run (\S+)/.exec(l)?.[1])
            .filter(Boolean)
            .sort();
        };
        // Every workflow dispatched here is a main batch suite (BATCH_WORKFLOWS, apps.yml among
        // them since its app suites left PR runs), which no PR run covers, so the label
        // dispatches it on a READY PR as on a draft, when its paths filter matches.
        const BATCH = BATCH_WORKFLOWS.map((b) => b.workflow);
        const ALL = BATCH;
        // Each lists its own workflow file in its filter, so a PR changing all of them reaches all.
        const ALL_FILES = ALL.map((f) => `.github/workflows/${f}`);

        it('on a ready PR, dispatches Lint and the batch suites the files reach, apps.yml too', () => {
          expect(BATCH).toContain('apps.yml');
          expect(dispatched('false', ALL_FILES)).toEqual(['lint.yml', ...BATCH].sort());
          // (windows-dev-env's filter has `apps/**`: every app's prepare step runs in its install.)
          expect(dispatched('false', ['apps/moderator/src/hooks.server.ts'])).toEqual([
            'apps.yml',
            'lint.yml',
            'moderator-boot.yml',
            'windows-dev-env.yml',
          ]);
        });

        it('retries apps.yml without `pr` on the unknown-input rejection, and fails on any other', () => {
          const app = ['apps/moderator/src/hooks.server.ts'];
          const appRuns = () =>
            readFileSync(log, 'utf8')
              .split('\n')
              .filter((l) => l.startsWith('workflow run apps.yml'));
          const withPr = 'workflow run apps.yml -R o/r --ref some-branch -f pr=1';
          runStep('false', app, { APPS_ERR: 'HTTP 422: Unexpected inputs provided: ["pr"]' });
          expect(appRuns()).toEqual([withPr, 'workflow run apps.yml -R o/r --ref some-branch']);
          expect(() => runStep('false', app, { APPS_ERR: 'HTTP 500' })).toThrow();
          expect(appRuns()).toEqual([withPr]);
        });

        it('on a ready docs-only PR, dispatches Lint alone', () => {
          expect(dispatched('false', ['docs/testing/reading-ci-results.md'])).toEqual(['lint.yml']);
        });

        it('on a draft PR whose change every filter reaches, dispatches Lint and all of them', () => {
          expect(dispatched('true', ALL_FILES)).toEqual(['lint.yml', ...ALL].sort());
        });

        it('treats a draft flag that is anything but an exact false as a draft', () => {
          expect(dispatched('', ALL_FILES)).toEqual(['lint.yml', ...ALL].sort());
        });

        // REGRESSION: before the path check, a labelled draft dispatched all of them whatever it
        // changed. A feed-go change reaches apps.yml (`apps/**`), feed-go, ports (it holds feed-go
        // ports) and Windows (`apps/**`) only.
        it("on a draft PR, dispatches only the workflows whose paths filter the PR's files reach", () => {
          expect(dispatched('true', ['apps/feed-go/internal/feed/rank.go'])).toEqual([
            'apps.yml',
            'feed-go.yml',
            'lint.yml',
            'ports.yml',
            'windows-dev-env.yml',
          ]);
        });

        it('on a docs-only draft PR, dispatches Lint alone', () => {
          expect(dispatched('true', ['docs/testing/reading-ci-results.md'])).toEqual(['lint.yml']);
        });

        // A rename's old name counts too: it is in the list the step builds.
        it('reads the PR files with the old name of a rename', () => {
          dispatched('true', ['src/a.ts']);
          expect(readFileSync(log, 'utf8')).toContain(
            'api repos/o/r/pulls/1/files?per_page=100 --paginate --jq .[] | .filename, (.previous_filename // empty)'
          );
        });

        // FAILS OPEN: no file list (a failed call, or none) dispatches every batch suite, ready or
        // draft.
        it.each([
          ['the PR files call fails', true],
          ['the PR files call answers nothing', false],
        ])('dispatches everything the PR state allows when %s', (_label, fail) => {
          expect(dispatched('true', [], fail)).toEqual(['lint.yml', ...ALL].sort());
          expect(dispatched('false', [], fail)).toEqual(['lint.yml', ...BATCH].sort());
        });
      });

      // The step reads the batch list from the one source, never a copy of it.
      it('reads BATCH_WORKFLOWS through `unit-batched.mjs workflows`, which prints exactly it', () => {
        expect(run).toContain('mapfile -t batch < <(node scripts/ci/unit-batched.mjs workflows)');
        const printed = execFileSync(
          'node',
          [path.resolve(HERE, '../ci/unit-batched.mjs'), 'workflows'],
          { encoding: 'utf8' }
        )
          .trim()
          .split('\n');
        expect(printed).toEqual(BATCH_WORKFLOWS.map((b) => b.workflow));
      });

      // A ledger, so a new label-reading workflow is either dispatched here or exempted here. The
      // dispatched set is BATCH_WORKFLOWS alone: no draft-gated list is left in the step.
      it('are exactly the label-reading, dispatchable workflows other than Lint, plus the batch', () => {
        const EXEMPT: Record<string, string> = {
          'lint.yml': 'dispatched first, with its own inputs, and never filtered',
          'feed-go-release.yml':
            'a dispatch publishes a release for a tag input; its PR run only builds',
        };
        const gated = readdirSync(WORKFLOW_DIR)
          .filter((f) => /\.ya?ml$/.test(f))
          .filter((f) => {
            const wf = load(f);
            const jobsIfs = Object.values(wf.jobs ?? {}).map((j) => j.if ?? '');
            return wf.on && 'workflow_dispatch' in wf.on && jobsIfs.some((c) => c.includes(FULL));
          });
        for (const f of Object.keys(EXEMPT)) expect(gated, f).toContain(f);
        expect(run).not.toMatch(/others=\(/);
        const batch = BATCH_WORKFLOWS.map((b) => b.workflow);
        const all = batch;
        for (const f of gated.filter((g) => !(g in EXEMPT)))
          expect(all, `${f} is draft-gated but not dispatched`).toContain(f);
        for (const f of batch)
          expect('workflow_dispatch' in (load(f).on ?? {}), `${f} is not dispatchable`).toBe(true);
      });
    });

    // A branch cut before `pr` existed rejects it with this text (measured: gh prints
    // "HTTP 422: Unexpected inputs provided: [...]"). Only then is Lint dispatched without `pr`;
    // any other failure fails the step, and the summary says no status will be posted.
    it('drops `pr` only on the unknown-input rejection, and says so', () => {
      const run =
        (jobs[0].steps ?? []).find((st) => /gh workflow run lint\.yml/.test(st.run ?? ''))?.run ??
        '';
      const first =
        'if ! err=$(gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all -f skip_passed=true -f pr="$PR" 2>&1 >/dev/null); then';
      const gate = 'if ! grep -q \'Unexpected inputs provided\' <<< "$err"; then';
      const retry =
        'gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all -f skip_passed=true \\';
      expect(run).toContain(first);
      expect(run).toContain(gate);
      expect(run.indexOf(first)).toBeLessThan(run.indexOf(gate));
      expect(run.indexOf(gate)).toBeLessThan(run.indexOf(retry));
      expect(run.slice(run.indexOf(gate), run.indexOf(retry))).toContain('exit 1');
      expect(run).toContain('if [ -n "$nopr" ]; then');
      expect(run).toMatch(/no \\`full-ci \/ unit\\` status will be posted/);
    });

    // The green `Start full CI on label` check only says it dispatched: the summary must point at
    // the status as the verdict.
    it('says in its summary that the `full-ci / unit` status is the verdict', () => {
      const run =
        (jobs[0].steps ?? []).find((st) => /gh workflow run lint\.yml/.test(st.run ?? ''))?.run ??
        '';
      expect(run).toContain(
        "The verdict is the \\`full-ci / unit\\` commit status in the PR's checks (pending until the run finishes), not this check:"
      );
    });

    // The PR run evaluates lint.yml from the merge ref, so it never runs the shards: a poll of
    // it for expanded `Unit tests (<n>)` jobs could only ever answer "dispatch". The dispatcher
    // reads the PR run only through the gate script, for the fast checks, and its checkout
    // fetches only what its steps read.
    it("reads the PR's own Lint run only through the gate, never for shards", () => {
      const steps = jobs[0].steps ?? [];
      const run = steps.map((st) => st.run ?? '').join('\n');
      expect(run).not.toContain('actions/workflows/lint.yml/runs');
      expect(run).not.toContain('full-ci-unit-shards');
      const checkout = steps.find((st) => st.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with?.['sparse-checkout']).toBe(
        'scripts/ci/full-ci-gate.mjs\nscripts/ci/full-ci-paths.mjs\nscripts/ci/unit-batched.mjs\n.github/workflows/\n'
      );
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    });

    // REGRESSION (red on the dispatcher before the gate, which dispatched in its first step):
    // the full run starts only after the PR's fast checks on the head passed. The step order is
    // checkout, gate, dispatch (only on the gate's `dispatch` output), then the step that clears
    // this run's pending status when the run is cancelled or failed.
    it('dispatches only after the gate step says so, and clears its own pending otherwise', () => {
      const steps = jobs[0].steps ?? [];
      expect(steps.map((st) => st.id ?? st.uses ?? st.name)).toEqual([
        'actions/checkout@v7',
        'gate',
        'Dispatch Lint (only=all) and the batch suites the PR reaches, on the PR branch',
        "Replace this run's pending status if it never dispatched",
      ]);
      const gateStep = steps[1] ?? {};
      const dispatchStep = steps[2] ?? {};
      const clear = steps[3] ?? {};
      expect(gateStep.run).toBe('node scripts/ci/full-ci-gate.mjs');
      expect(gateStep.if).toBeUndefined();
      expect(gateStep['continue-on-error']).toBeUndefined();
      expect(gateStep.env).toEqual({
        GH_TOKEN: '${{ github.token }}',
        PR: '${{ github.event.pull_request.number }}',
        SHA: '${{ github.event.pull_request.head.sha }}',
        RUN_URL:
          '${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
        STATE_FILE: '${{ runner.temp }}/full-ci-gate-sha',
      });
      expect(norm(dispatchStep.if ?? '')).toBe("steps.gate.outputs.dispatch == 'true'");
      expect(dispatchStep.env?.SHA).toBe('${{ steps.gate.outputs.sha }}');
      expect(norm(clear.if ?? '')).toBe('cancelled() || failure()');
      expect(clear.run).toBe('node scripts/ci/full-ci-gate.mjs clear-pending');
      expect(clear.env?.STATE_FILE).toBe(gateStep.env?.STATE_FILE);
      expect(clear.env?.RUN_URL).toBe(gateStep.env?.RUN_URL);
      // The gate waits up to 25 minutes (MAX_WAIT_S default); the job must outlast it.
      expect(doc.jobs?.dispatch?.['timeout-minutes']).toBe(35);
    });

    // One waiting run per PR, replaced by the next `full-ci` label; any other label gets a group
    // of its own (its run_id), so it can never cancel a waiting run.
    it('runs one full-ci request per PR, the newest replacing a waiting one', () => {
      expect(doc.concurrency).toEqual({
        group:
          "full-ci-${{ github.event.pull_request.number }}-${{ github.event.label.name == 'full-ci' && 'label' || github.run_id }}",
        'cancel-in-progress': true,
      });
    });

    // THE LABEL IS A TRIGGER: removed by its own job as soon as the run starts, beside the
    // waiting dispatch job rather than after it, so a re-add while the gate waits fires
    // `labeled` (and replaces the waiting run), and no failed, cancelled or timed-out dispatch
    // job can leave the label on. Behind the same label and same-repo gate. Only
    // `pull-requests: write`, no checkout and no `uses:`, so no PR-controlled code runs with
    // PR-write. A failed removal warns and never fails the job; 404 means it is already gone.
    it('removes the label in its own job at the start, and never fails on it', () => {
      const job = doc.jobs?.['remove-label'] ?? {};
      expect(job.needs).toBeUndefined();
      expect(norm(job.if ?? '')).toBe(DISPATCH_IF);
      expect(job.permissions).toEqual({ 'pull-requests': 'write' });
      const steps = job.steps ?? [];
      expect(steps).toHaveLength(1);
      expect(steps.some((st) => st.uses !== undefined)).toBe(false);
      const step: Step = steps[0] ?? {};
      const run = step.run ?? '';
      expect(run).toContain(
        'if out=$(gh api -X DELETE "repos/$REPO/issues/$PR/labels/full-ci" 2>&1); then'
      );
      expect(run).toContain('elif grep -q \'HTTP 404\' <<< "$out"; then');
      expect(run).toContain('::warning title=full-ci label not removed::');
      expect(run).not.toMatch(/exit [1-9]/);
      expect(run).not.toContain('${{');
      expect(step['continue-on-error']).toBeUndefined();
      expect(step.env?.PR).toBe('${{ github.event.pull_request.number }}');
      // The dispatch job touches no label.
      for (const st of jobs[0].steps ?? [])
        expect(st.run ?? '', `dispatch step "${st.name}" edits a label`).not.toMatch(
          /labels\/full-ci|--remove-label/
        );
    });
  });
});

// scripts/ci/full-ci-gate.mjs: full-ci.yml's dispatch job waits for the PR's fast checks on the
// head commit and dispatches the full run only once they passed on a commit that is still the
// head. Driven here with a fake GitHub API and a virtual clock. Every expectation is a literal:
// job names as lint.yml spells them, states and descriptions as a reader of the PR sees them.
describe('full-ci-gate.mjs', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const ESL = 'ESLint + Prettier (changed files)';
  const TT = 'Typecheck test files (ratchet)';
  const PKG = 'Package unit tests';
  const REL = 'Related unit tests + smoke (PR)';

  type FakeJob = { name: string; status: string; conclusion?: string | null };
  type FakeRun = { id: number; head_sha: string; status: string; jobs: FakeJob[] };
  type Poll = { head?: string; state?: string; runs?: FakeRun[]; error?: boolean };

  const done = (name: string, conclusion = 'success'): FakeJob => ({
    name,
    status: 'completed',
    conclusion,
  });
  const going = (name: string): FakeJob => ({ name, status: 'in_progress', conclusion: null });
  // A ready PR's run: the four fast checks, the related shards, and a job that is not one of
  // them (the fork-only typecheck) failing, which must not stop the dispatch.
  const greenJobs = (): FakeJob[] => [
    done(ESL),
    done(TT),
    done(PKG),
    done(`${REL} (1/2)`),
    done(`${REL} (2/2)`),
    done(REL),
    done('Typecheck (main pushes / fork PRs / non-main base)', 'failure'),
  ];
  const run = (id: number, head_sha: string, jobs: FakeJob[], status = 'completed'): FakeRun => ({
    id,
    head_sha,
    status,
    jobs,
  });

  /**
   * Each poll starts with the run listing, which takes the next entry (the last one repeats);
   * the PR and jobs reads in that poll answer from the same entry.
   */
  async function drive(polls: Poll[], over: Partial<Parameters<typeof gate>[0]> = {}) {
    let clock = 1_000_000;
    let i = -1;
    const statuses: Array<[string, string, string]> = [];
    const paths: string[] = [];
    const cur = () => polls[Math.min(i, polls.length - 1)];
    const result = await gate({
      repo: 'o/r',
      pr: '7',
      sha: A,
      maxWaitMs: 1500_000,
      pollMs: 60_000,
      noRunGraceMs: 300_000,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      postStatus: async (sha: string, state: string, description: string) => {
        statuses.push([sha, state, description]);
      },
      fetchJson: async (p: string) => {
        paths.push(p);
        const listed =
          /^repos\/o\/r\/actions\/workflows\/lint\.yml\/runs\?event=pull_request&head_sha=([0-9a-f]{40})&per_page=20$/.exec(
            p
          );
        if (listed) {
          i++;
          if (cur().error) throw new Error('HTTP 502');
          return { workflow_runs: (cur().runs ?? []).filter((r) => r.head_sha === listed[1]) };
        }
        if (p === 'repos/o/r/pulls/7')
          return { state: cur().state ?? 'open', head: { sha: cur().head ?? A } };
        const jobs = /^repos\/o\/r\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/.exec(
          p
        );
        if (jobs) return { jobs: (cur().runs ?? []).find((r) => r.id === Number(jobs[1]))?.jobs };
        throw new Error(`unexpected path ${p}`);
      },
      ...over,
    });
    return { result, statuses, polls: i + 1, paths, waitedMs: clock - 1_000_000 };
  }

  const WAITING = 'Waiting for the PR checks on this commit to pass before the full suite starts';
  const LIST_A = `repos/o/r/actions/workflows/lint.yml/runs?event=pull_request&head_sha=${A}&per_page=20`;
  const PULL = 'repos/o/r/pulls/7';

  it('names exactly the four fast checks, each a lint.yml job that runs on pull requests', () => {
    expect(FAST_CHECKS).toEqual([ESL, TT, PKG, REL]);
    expect(CONTEXT).toBe('full-ci / unit');
    const lint = load('lint.yml');
    for (const name of FAST_CHECKS) {
      const found = Object.values(lint.jobs ?? {}).filter((j) => j.name === name);
      expect(found, `no lint.yml job named "${name}"`).toHaveLength(1);
      expect(conjuncts(found[0]?.if ?? ''), `${name} never runs on a PR`).not.toContain(
        "github.event_name != 'pull_request'"
      );
    }
  });

  it('dispatches once the PR run on the head completed with the fast checks passed', async () => {
    const { result, statuses, polls, paths } = await drive([
      { runs: [run(1, A, [done(ESL), going(TT), going(PKG)], 'in_progress')] },
      {
        runs: [run(1, A, [done(ESL), done(TT), going(PKG), going(`${REL} (1/2)`)], 'in_progress')],
      },
      { runs: [run(1, A, greenJobs())] },
    ]);
    expect(result).toEqual({
      dispatch: true,
      sha: A,
      reason: 'the PR checks on this commit passed',
    });
    expect(polls).toBe(3);
    expect(statuses).toEqual([[A, 'pending', WAITING]]);
    expect(paths).toEqual([
      LIST_A,
      PULL,
      LIST_A,
      LIST_A,
      PULL,
      'repos/o/r/actions/runs/1/jobs?filter=latest&per_page=100',
    ]);
  });

  it('treats checks a draft run skipped as passed', async () => {
    const draft = [done(ESL), done(TT, 'skipped'), done(PKG, 'skipped'), done(REL, 'skipped')];
    const { result } = await drive([{ runs: [run(1, A, draft)] }]);
    expect(result.dispatch).toBe(true);
  });

  // The GITHUB_TOKEN budget is shared by every workflow in the repository: while the PR run is
  // going, ONE call a poll (the run listing), the PR every 5th poll, never the jobs. 26 polls
  // in 25 minutes: 26 listings + 6 PR reads, so ~72 counted requests an hour at a 60 s poll.
  it('reads only the run listing while the run is going, and the PR every 5th poll', async () => {
    const { paths, polls } = await drive([{ runs: [run(1, A, [going(ESL)], 'in_progress')] }]);
    expect(polls).toBe(26);
    expect(paths.filter((p) => p === LIST_A)).toHaveLength(26);
    expect(paths.filter((p) => p === PULL)).toHaveLength(6);
    expect(paths).toHaveLength(32);
    expect(paths.slice(0, 8)).toEqual([LIST_A, PULL, LIST_A, LIST_A, LIST_A, LIST_A, LIST_A, PULL]);
  });

  it.each([
    [PKG, 'failure'],
    [ESL, 'timed_out'],
    [`${REL} (2/2)`, 'failure'],
  ])('does not dispatch when "%s" ends %s, and posts failure naming it', async (name, c) => {
    const jobs = greenJobs().map((j) => (j.name === name ? done(name, c) : j));
    const { result, statuses } = await drive([{ runs: [run(1, A, jobs)] }]);
    expect(result).toEqual({ dispatch: false, sha: A, reason: `PR check "${name}" ${c}` });
    expect(statuses).toEqual([
      [A, 'pending', WAITING],
      [A, 'failure', `Not run: PR check "${name}" ${c}. Fix it, then add the full-ci label again`],
    ]);
  });

  it('reads the jobs once the run completed, a failure included', async () => {
    const { result, polls, paths } = await drive([
      { runs: [run(1, A, [done(ESL, 'failure'), going(TT), going(PKG)], 'in_progress')] },
      { runs: [run(1, A, [done(ESL, 'failure'), done(TT), done(PKG)])] },
    ]);
    expect(result.dispatch).toBe(false);
    expect(polls).toBe(2);
    expect(paths.filter((p) => p.includes('/jobs'))).toHaveLength(1);
  });

  it('reads only the newest PR run on the commit', async () => {
    const older = run(1, A, [done(ESL), done(TT, 'cancelled'), done(PKG, 'failure')]);
    const { result } = await drive([{ runs: [older, run(2, A, greenJobs())] }]);
    expect(result.dispatch).toBe(true);
  });

  it('posts error after a cancelled check seen on two polls in a row, not on one', async () => {
    const cancelled = greenJobs().map((j) => (j.name === TT ? done(TT, 'cancelled') : j));
    const once = await drive([
      { runs: [run(1, A, cancelled)] },
      { runs: [run(1, A, cancelled), run(2, A, greenJobs())] },
    ]);
    expect(once.result.dispatch).toBe(true);
    const twice = await drive([{ runs: [run(1, A, cancelled)] }]);
    expect(twice.result).toEqual({
      dispatch: false,
      sha: A,
      reason: `PR check "${TT}" was cancelled`,
    });
    expect(twice.polls).toBe(2);
    expect(twice.statuses[twice.statuses.length - 1]).toEqual([
      A,
      'error',
      `Not run: PR check "${TT}" was cancelled. Add the full-ci label again`,
    ]);
  });

  // REGRESSION for the measured waste: a dispatch on a commit the next push replaced.
  it('never dispatches a superseded commit: marks it, and follows the new head', async () => {
    const { result, statuses } = await drive([
      { head: A, runs: [run(1, A, [going(ESL)], 'in_progress')] },
      { head: B, runs: [run(1, A, greenJobs()), run(2, B, [going(ESL)], 'in_progress')] },
      { head: B, runs: [run(1, A, greenJobs()), run(2, B, greenJobs())] },
    ]);
    expect(result).toEqual({
      dispatch: true,
      sha: B,
      reason: 'the PR checks on this commit passed',
    });
    expect(statuses).toEqual([
      [A, 'pending', WAITING],
      [A, 'error', 'Not run: superseded by bbbbbbbbbb before the PR checks finished'],
      [B, 'pending', WAITING],
    ]);
  });

  it('sees a moved head at the periodic PR read while the old run still shows running', async () => {
    const going1 = { head: A, runs: [run(1, A, [going(ESL)], 'in_progress')] };
    const { result, polls } = await drive([
      going1,
      going1,
      going1,
      going1,
      going1,
      { head: B, runs: [run(1, A, [going(ESL)], 'in_progress'), run(2, B, greenJobs())] },
    ]);
    expect(result).toEqual({
      dispatch: true,
      sha: B,
      reason: 'the PR checks on this commit passed',
    });
    expect(polls).toBe(7);
  });

  it('does not dispatch the old commit even when its checks passed after the head moved', async () => {
    const { result, statuses } = await drive([
      { head: B, runs: [run(1, A, greenJobs()), run(2, B, [done(ESL, 'failure')])] },
    ]);
    expect(result.dispatch).toBe(false);
    expect(result.sha).toBe(B);
    expect(statuses.map(([sha, state]) => `${sha[0]} ${state}`)).toEqual([
      'a pending',
      'a error',
      'b pending',
      'b failure',
    ]);
  });

  it('times out after 25 minutes of unfinished checks: no dispatch, error', async () => {
    const { result, statuses, polls, waitedMs } = await drive([
      { runs: [run(1, A, [going(ESL)], 'in_progress')] },
    ]);
    expect(result).toEqual({
      dispatch: false,
      sha: A,
      reason: 'the PR checks did not finish within 25 min',
    });
    expect(waitedMs).toBe(1500_000);
    expect(polls).toBe(26);
    expect(statuses[statuses.length - 1]).toEqual([
      A,
      'error',
      'Not run: the PR checks did not finish within 25 min. Add the full-ci label again',
    ]);
  });

  it('keeps one deadline across a moved head', async () => {
    const polls: Poll[] = [
      ...Array.from({ length: 15 }, () => ({
        head: A,
        runs: [run(1, A, [going(ESL)], 'in_progress')],
      })),
      { head: B, runs: [run(2, B, [going(ESL)], 'in_progress')] },
    ];
    const { result, waitedMs } = await drive(polls);
    expect(result.dispatch).toBe(false);
    expect(result.sha).toBe(B);
    expect(waitedMs).toBe(1500_000);
  });

  it('dispatches as before when no PR Lint run appears within 5 minutes, not sooner', async () => {
    const { result, polls, statuses } = await drive([{ runs: [] }]);
    expect(result).toEqual({
      dispatch: true,
      sha: A,
      reason: 'no pull_request Lint run on this commit after 300 s: nothing to wait for',
    });
    expect(polls).toBe(6);
    expect(statuses).toEqual([[A, 'pending', WAITING]]);
    // A run listed for another commit is no run for this one.
    const other = await drive([{ runs: [run(9, B, greenJobs())] }]);
    expect(other.polls).toBe(6);
  });

  it('fails open on the third API error in a row, and retries before that', async () => {
    const third = await drive([{ error: true }]);
    expect(third.result.dispatch).toBe(true);
    expect(third.result.reason).toBe(
      'reading the PR checks failed 3 times in a row: dispatching as before'
    );
    expect(third.polls).toBe(3);
    const recovered = await drive([
      { error: true },
      { error: true },
      { runs: [run(1, A, [going(ESL)], 'in_progress')] },
      { error: true },
      { error: true },
      { runs: [run(1, A, [done(ESL, 'failure')])] },
    ]);
    expect(recovered.result.dispatch).toBe(false);
  });

  // REGRESSION (red at 684ffb6341, which returned without a status): a PR closed while the gate
  // waits gets `error`, so a reopened PR shows no `pending` that nothing will ever replace.
  it('posts error and does not dispatch when the PR is closed while waiting', async () => {
    const { result, statuses } = await drive([{ state: 'closed' }]);
    expect(result).toEqual({ dispatch: false, sha: A, reason: 'the PR was closed while waiting' });
    expect(statuses).toEqual([
      [A, 'pending', WAITING],
      [A, 'error', 'Not run: the PR was closed while waiting. Add the full-ci label again'],
    ]);
  });

  it('asks for the pull_request Lint runs on the commit and the latest attempt of the newest', async () => {
    const { paths } = await drive([{ runs: [run(41, A, greenJobs())] }]);
    expect(paths).toEqual([
      LIST_A,
      PULL,
      'repos/o/r/actions/runs/41/jobs?filter=latest&per_page=100',
    ]);
  });

  it('decides on the checks alone', () => {
    expect(decideChecks({ status: 'completed', jobs: greenJobs() })).toEqual({ verdict: 'pass' });
    expect(
      decideChecks({ status: 'completed', jobs: [done('Package unit tests extra', 'failure')] })
    ).toEqual({ verdict: 'pass' });
    expect(decideChecks({ status: 'in_progress', jobs: [] })).toEqual({ verdict: 'wait' });
  });

  describe('clearPending', () => {
    const URL = 'https://github.com/o/r/actions/runs/5';
    const drive2 = async (statuses: unknown, sha = A) => {
      const posted: Array<[string, string, string]> = [];
      const did = await clearPending({
        repo: 'o/r',
        sha,
        runUrl: URL,
        fetchJson: async (p: string) => {
          expect(p).toBe(`repos/o/r/commits/${A}/statuses?per_page=100`);
          return statuses;
        },
        postStatus: async (s: string, state: string, d: string) => {
          posted.push([s, state, d]);
        },
      });
      return { did, posted };
    };

    it("replaces this run's own pending with error", async () => {
      const { did, posted } = await drive2([
        { context: 'tekton / typecheck', state: 'pending', target_url: 'x' },
        { context: 'full-ci / unit', state: 'pending', target_url: URL },
      ]);
      expect(did).toBe(true);
      expect(posted).toEqual([
        [
          A,
          'error',
          'Not run: this full-ci request was cancelled or failed before the full suite started. Add the full-ci label again',
        ],
      ]);
    });

    it.each([
      [
        'a newer run owns it',
        [{ context: 'full-ci / unit', state: 'pending', target_url: 'other' }],
      ],
      [
        'it is no longer pending',
        [{ context: 'full-ci / unit', state: 'failure', target_url: URL }],
      ],
      [
        'the newest is not ours though an older one is',
        [
          { context: 'full-ci / unit', state: 'pending', target_url: 'other' },
          { context: 'full-ci / unit', state: 'pending', target_url: URL },
        ],
      ],
      ['there is none', []],
    ])('posts nothing when %s', async (_l, statuses) => {
      expect((await drive2(statuses)).posted).toEqual([]);
    });

    it('posts nothing without a commit to clear', async () => {
      expect((await drive2([], '')).did).toBe(false);
    });
  });
  // The CLI itself (full-ci.yml runs `node scripts/ci/full-ci-gate.mjs [clear-pending]`): its
  // $GITHUB_OUTPUT lines are what the dispatch step's `if` reads, so they are pinned exactly.
  describe('main', () => {
    const RUN_URL = 'https://github.com/o/r/actions/runs/99';
    type Call = { method: string; path: string; headers: Record<string, string>; body?: string };
    type Answer = { status?: number; body?: unknown; etag?: string };

    /** A fake `fetch`: `answer` picks the reply for each call; every call is recorded. */
    const fakeFetch = (answer: (c: Call, n: number) => Answer) => {
      const calls: Call[] = [];
      const impl = async (url: string | URL | Request, init?: RequestInit) => {
        const c: Call = {
          method: init?.method ?? 'GET',
          path: String(url).replace('https://api.example/', ''),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: typeof init?.body === 'string' ? init.body : undefined,
        };
        calls.push(c);
        const a = answer(c, calls.filter((x) => x.path === c.path).length);
        const headers: Record<string, string> = { 'x-ratelimit-remaining': '4321' };
        if (a.etag) headers.etag = a.etag;
        const status = a.status ?? 200;
        return new Response(status === 304 ? null : JSON.stringify(a.body ?? {}), {
          status,
          headers,
        });
      };
      return { calls, impl: impl as typeof fetch };
    };

    const tmp = mkdtempSync(path.join(tmpdir(), 'full-ci-gate-main-'));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    let n = 0;
    const files = () => {
      n++;
      const output = path.join(tmp, `out-${n}`);
      const state = path.join(tmp, `state-${n}`);
      writeFileSync(output, '');
      return { output, state };
    };
    const envFor = (output: string, state: string, extra: Record<string, string> = {}) => ({
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.example',
      GH_TOKEN: 't',
      PR: '7',
      SHA: A,
      RUN_URL,
      STATE_FILE: state,
      GITHUB_OUTPUT: output,
      POLL_S: '0',
      ...extra,
    });
    const gateApi =
      (jobs: FakeJob[]) =>
      (c: Call): Answer => {
        if (c.method === 'POST') return { status: 201 };
        if (c.path.startsWith('repos/o/r/actions/workflows/lint.yml/runs'))
          return { body: { workflow_runs: [run(3, A, [])] } };
        if (c.path === 'repos/o/r/pulls/7') return { body: { state: 'open', head: { sha: A } } };
        if (c.path === 'repos/o/r/actions/runs/3/jobs?filter=latest&per_page=100')
          return { body: { jobs } };
        return { status: 404 };
      };
    const quiet = () => {};
    const noSleep = async () => {};

    it('writes dispatch=true and the sha when the checks passed, and the state file', async () => {
      const { output, state } = files();
      const api = fakeFetch(gateApi(greenJobs()));
      await main('gate', envFor(output, state), api.impl, noSleep, quiet);
      expect(readFileSync(output, 'utf8')).toBe(`dispatch=true\nsha=${A}\n`);
      expect(readFileSync(state, 'utf8')).toBe(`${A}\n`);
      const posts = api.calls.filter((c) => c.method === 'POST');
      expect(posts.map((c) => [c.path, JSON.parse(c.body ?? '{}')])).toEqual([
        [
          `repos/o/r/statuses/${A}`,
          {
            state: 'pending',
            context: 'full-ci / unit',
            description: `${WAITING} (full-ci for #7)`,
            target_url: RUN_URL,
          },
        ],
      ]);
    });

    it('writes dispatch=false and the sha when a check failed', async () => {
      const { output, state } = files();
      const jobs = greenJobs().map((j) => (j.name === PKG ? done(PKG, 'failure') : j));
      await main('gate', envFor(output, state), fakeFetch(gateApi(jobs)).impl, noSleep, quiet);
      expect(readFileSync(output, 'utf8')).toBe(`dispatch=false\nsha=${A}\n`);
    });

    it('writes dispatch=true alone for a malformed SHA, calling nothing', async () => {
      const { output, state } = files();
      const api = fakeFetch(() => ({ status: 500 }));
      await main('gate', envFor(output, state, { SHA: 'nope' }), api.impl, noSleep, quiet);
      expect(readFileSync(output, 'utf8')).toBe('dispatch=true\n');
      expect(api.calls).toEqual([]);
    });

    // Conditional requests: a 304 does not count against the shared GITHUB_TOKEN budget.
    it('sends the last ETag, reuses the cached body on a 304, and logs the rate limit', async () => {
      const { output, state } = files();
      const lines: string[] = [];
      const list = 'repos/o/r/actions/workflows/lint.yml/runs';
      const api = fakeFetch((c, nth) => {
        if (c.path.startsWith(list)) {
          if (nth === 1)
            return { etag: '"e1"', body: { workflow_runs: [run(3, A, [], 'in_progress')] } };
          if (nth === 2) return { status: 304 };
          return { etag: '"e2"', body: { workflow_runs: [run(3, A, [])] } };
        }
        return gateApi(greenJobs())(c);
      });
      await main('gate', envFor(output, state), api.impl, noSleep, (l) => lines.push(l));
      const listCalls = api.calls.filter((c) => c.path.startsWith(list));
      expect(listCalls.map((c) => c.headers['if-none-match'])).toEqual([undefined, '"e1"', '"e1"']);
      expect(readFileSync(output, 'utf8')).toBe(`dispatch=true\nsha=${A}\n`);
      expect(lines.filter((l) => /^poll \d+ on /.test(l))).toHaveLength(2);
      expect(lines).toContain(
        'poll 2 on aaaaaaaaaa: 4 API calls so far (1 answered 304), x-ratelimit-remaining=4321'
      );
    });

    it('clear-pending replaces the pending of the commit in STATE_FILE', async () => {
      const { output, state } = files();
      writeFileSync(state, `${A}\n`);
      const api = fakeFetch((c) => {
        if (c.method === 'POST') return { status: 201 };
        if (c.path === `repos/o/r/commits/${A}/statuses?per_page=100`)
          return { body: [{ context: 'full-ci / unit', state: 'pending', target_url: RUN_URL }] };
        return { status: 404 };
      });
      await main('clear-pending', envFor(output, state), api.impl, noSleep, quiet);
      const posts = api.calls.filter((c) => c.method === 'POST');
      expect(posts.map((c) => [c.path, JSON.parse(c.body ?? '{}').state])).toEqual([
        [`repos/o/r/statuses/${A}`, 'error'],
      ]);
      expect(readFileSync(output, 'utf8')).toBe('');
    });

    it('clear-pending calls nothing without a STATE_FILE', async () => {
      const { output } = files();
      const api = fakeFetch(() => ({ status: 500 }));
      await main(
        'clear-pending',
        envFor(output, path.join(tmp, 'missing')),
        api.impl,
        noSleep,
        quiet
      );
      expect(api.calls).toEqual([]);
    });
  });
});
