import { existsSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, inject, TestRunner } from 'vitest';

let template: Blob | null | undefined;

// Dropping an unclosed cluster does not free its memory in time: a file opening one per test grows
// until the CI runner dies with a shutdown signal and no failed test.
const openedInTest = new Map<string, PGlite[]>();
afterEach(async ({ task }) => {
  const opened = openedInTest.get(task.id) ?? [];
  openedInTest.delete(task.id);
  await Promise.all(opened.filter((pg) => !pg.closed).map((pg) => pg.close()));
});

function loadTemplate(): Blob | null {
  if (template !== undefined) return template;
  const path = inject('pgliteTemplatePath');
  if (path && existsSync(path)) {
    template = new Blob([readFileSync(path)]);
  } else {
    template = null;
    console.warn(
      '[freshPglite] no cluster template (pglite-template.setup.ts did not run for this project), ' +
        'so every cluster runs its own initdb. Correct, just ~5x slower.'
    );
  }
  return template;
}

/**
 * A `timestamp` literal for a "KnightsVote" row whose date the test does not care about: noon on the 15th of
 * the current UTC month. The Knights v2 migration only makes vote partitions for the real current month and the
 * two after it, so a fixed date stops having a partition once its month is past. PGlite's clock is the real one,
 * in UTC.
 */
export const voteCastAtThisUtcMonth = (now = new Date()) =>
  `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-15 12:00:00`;

/**
 * A brand-new, empty Postgres cluster: what `PGlite.create()` returns, started from the cluster the
 * globalSetup built instead of running initdb again. Every call loads its own copy, so no two tests
 * share a data directory. One opened during a test (or its `beforeEach`) is closed when that test
 * ends; one opened in `beforeAll` is the suite's to close.
 *
 * Takes no options on purpose: the template is built with none, and a cluster loaded from it with
 * different ones (an extension, a database name) would not be the cluster the test asked for. A
 * suite that needs options gets its own template here first.
 */
export async function freshPglite(): Promise<PGlite> {
  const loadDataDir = loadTemplate();
  const pg = await (loadDataDir ? PGlite.create({ loadDataDir }) : PGlite.create());
  const test = TestRunner.getCurrentTest();
  if (test) openedInTest.set(test.id, [...(openedInTest.get(test.id) ?? []), pg]);
  return pg;
}
