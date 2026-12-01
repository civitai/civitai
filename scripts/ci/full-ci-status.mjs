#!/usr/bin/env node
/**
 * The `full-ci / unit` commit status a full-ci dispatch of lint.yml posts at the end (lint.yml,
 * `full-ci-status`), from the results of its `unit`, `component` and `component-ledger` jobs.
 *
 *   error    any of them was cancelled (the run was cancelled, usually by a newer dispatch)
 *   success  `unit` succeeded, and `component` and `component-ledger` succeeded or were skipped
 *            (a dispatch skips the component suite the PR run on that commit already passed)
 *   failure  anything else, a skipped `unit` included: the status claims the unit suite ran
 *
 * Usage:  node scripts/ci/full-ci-status.mjs <unit> <component> <component-ledger>
 *         prints "<state> <description>".
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PASSED_OR_SKIPPED = new Set(['success', 'skipped']);

/**
 * @param {{ unit: string; component: string; componentLedger: string }} results
 * @returns {{ state: 'success' | 'failure' | 'error'; description: string }}
 */
export function fullCiStatus({ unit, component, componentLedger }) {
  const all = [unit, component, componentLedger];
  if (all.includes('cancelled'))
    return { state: 'error', description: 'Full unit suite cancelled' };
  if (
    unit === 'success' &&
    PASSED_OR_SKIPPED.has(component) &&
    PASSED_OR_SKIPPED.has(componentLedger)
  )
    return { state: 'success', description: 'Full unit suite passed' };
  return {
    state: 'failure',
    description: `Full unit suite failed: unit ${unit || 'none'}, component ${
      component || 'none'
    }, ledger ${componentLedger || 'none'}`,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [unit = '', component = '', componentLedger = ''] = process.argv.slice(2);
  const { state, description } = fullCiStatus({ unit, component, componentLedger });
  process.stdout.write(`${state} ${description}\n`);
}
