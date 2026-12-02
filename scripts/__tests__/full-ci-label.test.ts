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

import { SUITES } from '../ci/lint-dispatch-passed.mjs';
import { BATCH_WORKFLOWS } from '../ci/unit-batched.mjs';

// The `full-ci` PR label: lint.yml, apps.yml and moderator-boot.yml read it on every PR run, and
// full-ci.yml dispatches all three when it is added.
//
// INVARIANT GUARD, not a regression test. It pins the shape of the change that added the label;
// the behaviour behind that shape was proven on a live throwaway PR when it shipped (see the PR
// that added this file): another label started only the dispatcher's one skipped check and no
// Lint or App suites run; `full-ci` dispatched both, with all four unit shards; a later push ran
// the shards in the PR run; removing the label went back to ESLint only on a draft. (Since
// 2026-12 a PR run never runs the unit or component shards, labelled or not: the label's
// dispatch is the one full run. Pinned below.)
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
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  strategy?: { matrix?: Record<string, unknown>; 'max-parallel'?: string | number };
  steps?: (Step & { id?: string })[];
};
type Workflow = {
  on?: Record<string, { types?: string[] } | null>;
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
  // run used to run all nine shards on every push until a unit run passed, which was the largest
  // block of this workflow's runner-hours (lint.yml header). The label's one full run is
  // full-ci.yml's dispatch. Both event conjuncts at the top level of the `if`, so neither can sit
  // inside an `||`, and no clause may read the label (a label clause is how PR runs came back).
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
        'component',
        'component-ledger',
        'component-verify',
        'eslint',
        'packages',
        'passed',
        'related-cache',
        'related-ledger',
        'related-tests',
        'typecheck',
        'typecheck-tests',
        'unit',
        'unit-verify',
        'batch-suites',
      ].sort(),
    ],
    ['apps.yml', ['apps', 'apps-ledger', 'apps-typecheck', 'apps-verify', 'creator-studio-build']],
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
        expect(JSON.stringify(jobs[id] ?? {}), `${id} reads \`passed\``).not.toMatch(/needs\.passed/);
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

  // THE LABEL IS A TRIGGER (2026-12): full-ci.yml removes it once it has dispatched, so lint.yml
  // keeps no label state. The `full-ci-done` job (removal after a passing unit run) and the `pr`
  // dispatch input it read are gone; each would fail one of these.
  describe('lint.yml holds no label state', () => {
    const doc = load('lint.yml');
    const inputs = (
      (doc.on as Record<string, unknown> | undefined)?.workflow_dispatch as
        | { inputs?: Record<string, unknown> }
        | undefined
    )?.inputs;

    it('has no job that edits pull requests, and no `pr` input', () => {
      const writers = Object.entries(doc.jobs ?? {})
        .filter(([, j]) => j.permissions?.['pull-requests'] !== undefined)
        .map(([id]) => id);
      expect(writers).toEqual([]);
      expect(Object.keys(inputs ?? {}).sort()).toEqual(['only', 'runner', 'skip_passed']);
      expect(readFileSync(path.join(WORKFLOW_DIR, 'lint.yml'), 'utf8')).not.toMatch(
        /labels\/full-ci|inputs\.pr\b/
      );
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

  // BURST: a dispatched run starts at most half its shards at once, except the bot's batch on
  // `main`, whose wall time is the batch contract. Pinned whole: dropping the batch exemption,
  // the cap, or widening it to the full matrix each fails here.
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

    // One job, named so that its skipped check-run (every other label) overlays nothing.
    it('has one job, gated on the label name and on a same-repo PR', () => {
      expect(jobs).toHaveLength(1);
      expect(jobs[0].name).toBe('Start full CI on label');
      expect(norm(jobs[0].if ?? '')).toBe(DISPATCH_IF);
      // `pull-requests: write`: this job removes the label once it has dispatched.
      expect(jobs[0].permissions).toEqual({
        actions: 'write',
        contents: 'read',
        'pull-requests': 'write',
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
      expect(step.run).toContain(
        'gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all -f skip_passed=true 2>&1'
      );
      expect(step.run).not.toMatch(/-f pr=/);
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
            'esac',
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

        const dispatched = (draft: string, changed: string[] = [], filesFail = false) => {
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
              FILES_FAIL: filesFail ? '1' : '0',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          });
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

    // A branch cut before `skip_passed` existed rejects it with this text (measured: gh prints
    // "HTTP 422: Unexpected inputs provided: [...]"). Only then is Lint dispatched without it; any
    // other failure fails the step.
    it('drops `skip_passed` only on the unknown-input rejection', () => {
      const run =
        (jobs[0].steps ?? []).find((st) => /gh workflow run lint\.yml/.test(st.run ?? ''))?.run ??
        '';
      const first =
        'if ! err=$(gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all -f skip_passed=true 2>&1 >/dev/null); then';
      const gate = 'if ! grep -q \'Unexpected inputs provided\' <<< "$err"; then';
      const retry = 'gh workflow run lint.yml -R "$REPO" --ref "$HEAD_REF" -f only=all\n';
      expect(run).toContain(first);
      expect(run).toContain(gate);
      expect(run.indexOf(first)).toBeLessThan(run.indexOf(gate));
      expect(run.indexOf(gate)).toBeLessThan(run.indexOf(retry));
      expect(run.slice(run.indexOf(gate), run.indexOf(retry))).toContain('exit 1');
    });

    // The PR run evaluates lint.yml from the merge ref, so it never runs the shards: a poll of
    // it for expanded `Unit tests (<n>)` jobs could only ever answer "dispatch". It is gone, with
    // its classifier script; the checkout fetches only what the step reads.
    it("does not poll the PR's own Lint run", () => {
      const steps = jobs[0].steps ?? [];
      const run = steps.map((st) => st.run ?? '').join('\n');
      expect(run).not.toContain('actions/workflows/lint.yml/runs');
      expect(run).not.toContain('full-ci-unit-shards');
      const checkout = steps.find((st) => st.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with?.['sparse-checkout']).toBe(
        'scripts/ci/full-ci-paths.mjs\nscripts/ci/unit-batched.mjs\n.github/workflows/\n'
      );
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    });

    // THE LABEL IS A TRIGGER: removed in its own step AFTER the dispatch step, even when the
    // dispatch failed (`!cancelled()`), so a re-add always fires `labeled` again. A failed removal
    // warns and never fails the job; 404 means it is already gone.
    it('removes the label in its own step after dispatching, and never fails on it', () => {
      const steps = jobs[0].steps ?? [];
      const dispatchAt = steps.findIndex((st) => /gh workflow run lint\.yml/.test(st.run ?? ''));
      const removers = steps
        .map((st, i) => [st, i] as const)
        .filter(([st]) => /labels\/full-ci|--remove-label/.test(st.run ?? ''));
      expect(removers.map(([, i]) => i)).toEqual([dispatchAt + 1]);
      const step: Step = removers[0]?.[0] ?? {};
      expect(norm(step.if ?? '')).toBe('!cancelled()');
      const run = step.run ?? '';
      expect(run).toContain(
        'if out=$(gh api -X DELETE "repos/$REPO/issues/$PR/labels/full-ci" 2>&1); then'
      );
      expect(run).toContain('elif grep -q \'HTTP 404\' <<< "$out"; then');
      expect(run).toContain('::warning title=full-ci label not removed::');
      expect(run).not.toMatch(/exit [1-9]/);
      expect(step['continue-on-error']).toBeUndefined();
      expect(step.env?.PR).toBe('${{ github.event.pull_request.number }}');
    });
  });
});
