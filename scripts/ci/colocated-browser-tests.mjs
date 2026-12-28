#!/usr/bin/env node
// The per-PR browser tier: the component tests that sit BESIDE what a pull request changed.
//
// The `component` suite does not run on a pull request (lint.yml, the `component` job): it is
// verified in batches on `main`, and for a PR only through the `full-ci` label. So a PR that edits
// `X.tsx` without the label merged without ever running `X.browser.test.tsx` next to it, and the
// main batch found the break afterwards (civitai/civitai#11704). A merge-desk rule cannot cover a
// person's own merge; only a check in CI runs on those.
//
// Colocation only, no import graph: cheap and predictable. A browser test a change reaches through
// an import still waits for the main batch.
//
//   node scripts/ci/colocated-browser-tests.mjs <since> <out-file>
//       Lists the files changed since <since> (the PR merge commit's first parent) and writes the
//       colocated browser tests to run to <out-file>, one per line (empty when there are none or
//       the selection is over the cap). Writes `count=<n>` to $GITHUB_OUTPUT and a summary to
//       $GITHUB_STEP_SUMMARY when they are set.
//
// COLOCATED, for a changed `src/` source file `dir/X.ts(x)` that is not itself a test: a tracked
// `dir/X.browser.test.tsx` or `dir/__tests__/X.browser.test.tsx`, plus the dotted variants
// (`X.<anything>.browser.test.tsx`, in either place), which test X under one scenario. A changed
// browser test is selected itself. A deleted source still selects its tests: they may import it.
//
// THE CAP. Over COLOCATED_BROWSER_CAP files (default 25) nothing runs and the summary says
// "Deferred to batch", as related-tests.mjs does with RELATED_UNIT_CAP: a wide refactor would
// otherwise become a full component run on every push.
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseNameStatus } from './related-tests.mjs';

export const DEFAULT_CAP = 25;

const BROWSER_TEST = /^src\/.+\.browser\.test\.tsx$/;
const SOURCE = /^src\/.+\.(ts|tsx)$/;
const ANY_TEST = /\.(test|spec)\.(ts|tsx)$/;
const TEST_SUFFIX = '.browser.test.tsx';

/** The directory a test belongs to: its own, or its parent when it sits in `__tests__/`. */
function ownerDir(testPath) {
  const dir = posix.dirname(testPath);
  return posix.basename(dir) === '__tests__' ? posix.dirname(dir) : dir;
}

/**
 * The decision, pure. `changes` from parseNameStatus; `browserTests` every tracked browser test.
 * Returns { mode: 'run' | 'none' | 'deferred', files, selected }: `files` is what runs (sorted,
 * deduplicated), `selected` how many the selection held before the cap.
 */
export function selectColocated({ changes, browserTests, cap = DEFAULT_CAP }) {
  const tracked = new Set(browserTests);
  const byDir = new Map();
  for (const t of tracked) {
    const d = ownerDir(t);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(t);
  }
  const picked = new Set();
  for (const { file } of changes) {
    if (BROWSER_TEST.test(file)) {
      if (tracked.has(file)) picked.add(file);
      continue;
    }
    if (!SOURCE.test(file) || ANY_TEST.test(file)) continue;
    const stem = posix.basename(file).replace(/\.(ts|tsx)$/, '');
    for (const t of byDir.get(posix.dirname(file)) ?? []) {
      const name = posix.basename(t);
      if (
        name === `${stem}${TEST_SUFFIX}` ||
        (name.startsWith(`${stem}.`) && name.endsWith(TEST_SUFFIX))
      )
        picked.add(t);
    }
  }
  const sel = [...picked].sort();
  if (sel.length > cap) return { mode: 'deferred', files: [], selected: sel.length };
  return { mode: sel.length ? 'run' : 'none', files: sel, selected: sel.length };
}

/** The step summary. A deferred run says so in words a reader can search for. */
export function summaryLines(plan, cap) {
  const lines = ['### Colocated browser tests (PR tier)', ''];
  if (plan.mode === 'deferred')
    lines.push(
      `**Deferred to batch: ${plan.selected} colocated browser files**, over the cap of ${cap}. Ran none.`,
      '',
      'The component suite verifies this change on `main` in the next batch run. For a verdict' +
        ' before merging, add the `full-ci` label.'
    );
  else if (plan.mode === 'none') lines.push('No colocated browser tests for this change.');
  else
    lines.push(
      `Running ${plan.files.length} colocated browser test file(s):`,
      '',
      ...plan.files.map((f) => `- \`${f}\``),
      '',
      'Not the full component suite: the main batch still runs every browser test after merge.'
    );
  return lines;
}

export function parseCap(raw) {
  if (raw === undefined || raw === '') return DEFAULT_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 });

function main(since, outFile) {
  if (!since || !outFile) {
    console.error('usage: colocated-browser-tests.mjs <since> <out-file>');
    process.exit(2);
  }
  const cap = parseCap(process.env.COLOCATED_BROWSER_CAP);
  if (cap === null) {
    console.error(
      `::error::COLOCATED_BROWSER_CAP must be a whole number, got "${process.env.COLOCATED_BROWSER_CAP}"`
    );
    process.exit(2);
  }
  const changes = parseNameStatus(sh('git', ['diff', '--name-status', '-M', since, 'HEAD']));
  const browserTests = sh('git', ['ls-files', 'src'])
    .split('\n')
    .filter((f) => BROWSER_TEST.test(f));
  const plan = selectColocated({ changes, browserTests, cap });
  writeFileSync(outFile, plan.files.length ? `${plan.files.join('\n')}\n` : '');
  const summary = summaryLines(plan, cap).join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${plan.files.length}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2], process.argv[3]);
}
