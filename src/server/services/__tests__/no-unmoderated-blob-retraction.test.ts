import { readFileSync, statSync } from 'fs';
import { globSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { uniq } from 'lodash-es';

/**
 * `retractPublicBlobs` asks the image-cache service to delete an image's public copies and purge
 * them from the CDN, not just invalidate its caches. It is a takedown, and the whole design is that
 * only moderation takedowns can reach it. The one other route is `retractHardDeletes` in
 * cdn-access.service.ts, which retracts the derived public copies of a hard-deleted image once no
 * live row, takedown, shop artwork or second owner stands on its url (a deny, block or ban never
 * gets there). It goes through cdn-access's own call, not this option. That claim is about a SET OF CALL
 * SITES, so no behavioural test can pin it — a test asserts what the sites it knows about do, and
 * the risk is the site nobody thought to write a test for.
 *
 * This guard is that ledger, and it fails in BOTH directions:
 *   - the set GROWS — a new flow starts asking for retraction, deliberately or by copy-paste;
 *   - the set SHRINKS — the moderation flow silently stops asking, and takedowns go back to
 *     leaving the bytes in place with nothing to say so.
 *
 * 🔴 It counts CALL SITES, not files, and it walks the whole workspace, not just `src/`. Both are
 * scars. Ledgering file NAMES over a walk rooted at `src/` left two ways to add a retracting call
 * with the guard green: append a second one to a file already on the ledger — `image-ingestion.ts`
 * hosts several jobs, so that is exactly where a copy-paste lands — or put it anywhere outside
 * `src/`, which is most of this repo (`apps/`, `packages/`, `scripts/`). Both were demonstrated
 * against the previous version of this file.
 *
 * A legitimate change to either set edits the ledger below, in the same commit, with a reason.
 * That is the point: adding a caller should require saying out loud that you are adding one.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

/** The identifier every layer of the plumbing spells the same way. */
const OPTION = 'retractPublicBlobs';
/**
 * Setting it ON. The plumbing mentions the name; only a caller with intent writes `: true`.
 * Global, because the number of sites in a file is the thing being ledgered.
 */
const SET_TRUE = /retractPublicBlobs:\s*true/g;

/** Every top-level directory that holds first-party code. Not `src` alone — see the header. */
const SCAN_ROOTS = ['src', 'apps', 'packages', 'scripts', 'test', 'tests'];

/**
 * The roots the walk MUST have reached, read out of `pnpm-workspace.yaml` rather than restated
 * here. That independence is the whole point: a control derived from `SCAN_ROOTS` is satisfied by
 * editing `SCAN_ROOTS`, so narrowing the walk back to `src` would pass its own breadth check. The
 * workspace file is a different source of truth — it says where this repo keeps first-party code —
 * so dropping `apps` or `packages` from the walk fails against it.
 */
function parseWorkspaceRoots(yaml: string): string[] {
  // 🔴 Only the `packages:` block, NOT every `- item` in the file. pnpm 10 writes its own
  // top-level sequences into this same file — `onlyBuiltDependencies:` is the one `pnpm
  // approve-builds` adds, and this repo is on pnpm 10 — so a whole-file scan would read
  // `esbuild` and `sharp` as workspace roots, find that the walk contributed no files under
  // them, and fail the retraction guard on a PR that only approved a build script.
  //
  // Anchored on a top-level key (column 0) and ended by the next one, so the block's own
  // indented items are the only thing read.
  const block = /^packages:[^\S\n]*\n((?:[^\S\n]+\S.*\n|[^\S\n]*\n)*)/m.exec(yaml)?.[1] ?? '';
  const globs = [...block.matchAll(/^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/gm)].map((m) => m[1]);
  // `.` is the root package, whose own code is `src`; the rest are `<root>/*` globs. A `!`-prefixed
  // entry is an EXCLUSION (`'!apps/feed-go'` keeps a non-Node dir out of the workspace), not a
  // root: read as one it becomes `!apps`, which no walk can reach.
  return uniq(globs.filter((g) => g !== '.' && !g.startsWith('!')).map((g) => g.split('/')[0]));
}

function workspaceRoots(): string[] {
  return parseWorkspaceRoots(readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8'));
}
const EXTENSIONS = 'ts,tsx,mts,cts,js,mjs,cjs,jsx,svelte';
/** Dependency trees and build output: not authored here, and each workspace package has its own. */
const NOT_SOURCE = /(^|\/)(node_modules|dist|build|\.next|\.svelte-kit|coverage|\.turbo|out)(\/|$)/;

/**
 * Every non-test source file allowed to mention the option at all — the plumbing plus the
 * callers. `image.service.ts` declares it, threads it and builds the query parameter;
 * `image-ingestion.ts` is the moderation takedown that asks for it.
 *
 * `cdn-access.service.ts` is the takedown CDN sync. It builds the query parameter itself rather
 * than going through `purgeResizeCache`, so it never appears in `LEDGER_SETTERS`: it asks for
 * retraction only when `desiredUrlAccess` returns `retract`, which needs the same moderator record
 * (`MODERATOR_TAKEDOWN_ACTIVITIES`, dated at or after the block) or a moderator post or violation
 * unpublish, and never for a held image. `cdn-access.behavior.test.ts` pins which writes reach it.
 */
const LEDGER_MENTIONS = [
  'src/server/jobs/image-ingestion.ts',
  'src/server/services/cdn-access.service.ts',
  'src/server/services/image.service.ts',
];

/**
 * 🔴 The narrow claim, and the one that matters: every place that turns retraction ON, and how
 * many times each does it. `remove-blocked-images` is the only one, and it asks once — for the
 * subset of the images it is deleting that carries an affirmative record of a human moderator
 * taking THAT image down (a `ModActivity` row of one of `MODERATOR_TAKEDOWN_ACTIVITIES`, dated at
 * or after the block). Everything else in the same batch is deleted without retraction.
 */
const LEDGER_SETTERS = ['src/server/jobs/image-ingestion.ts ×1'];

/**
 * Persist keeps a takedown's deny until it is lifted. Only the takedown CDN sync builds the
 * parameter, and the one other way to ask for it is `persistDeletedTakedowns`, which
 * `remove-blocked-images` calls once, for the takedowns among the images it hard-deletes.
 */
const PERSIST_PARAM = '&persist=true';
const PERSIST_ENTRY = 'persistDeletedTakedowns';
const PERSIST_CALL = /persistDeletedTakedowns\(/g;
const PERSIST_LEDGER_MENTIONS = [
  'src/server/jobs/image-ingestion.ts',
  'src/server/services/cdn-access.service.ts',
];
const PERSIST_LEDGER_SETTERS = ['src/server/jobs/image-ingestion.ts ×1'];
const PERSIST_LEDGER_PARAM = ['src/server/services/cdn-access.service.ts'];

type Scan = {
  mentions: string[];
  setters: string[];
  persistMentions: string[];
  persistSetters: string[];
  persistParam: string[];
  scanned: number;
  scannedByRoot: Record<string, number>;
};

let cached: Scan | undefined;

/**
 * Memoised: the walk is ~8k files and every test below needs the same answer. Still called from
 * INSIDE the tests, never at module scope — a throw at module scope would collect zero tests and
 * the guard would vanish from the run instead of failing it.
 */
function scan(): Scan {
  if (cached) return cached;
  // One glob per root rather than a `{a,b,c}` brace list. A brace holding a SINGLE alternative is
  // not expanded, so a one-root list silently matches the literal directory `{src}` and the walk
  // returns nothing — a reassuring zero that would make every claim below vacuous.
  const files = SCAN_ROOTS.flatMap((root) =>
    globSync(`${root}/**/*.{${EXTENSIONS}}`, {
      cwd: REPO_ROOT,
      exclude: (p) => NOT_SOURCE.test(p.replace(/\\/g, '/')),
    })
  );
  const mentions: string[] = [];
  const setters: string[] = [];
  const persistMentions: string[] = [];
  const persistSetters: string[] = [];
  const persistParam: string[] = [];
  // Keyed on what the walk actually YIELDED, never seeded from `SCAN_ROOTS`: a root that was not
  // walked has to come back absent, not as a zero the constant put there.
  const scannedByRoot: Record<string, number> = {};
  let scanned = 0;
  for (const rel of files) {
    const file = rel.replace(/\\/g, '/');
    // Tests necessarily talk about the option; they are not call sites in a running app.
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    const abs = path.join(REPO_ROOT, rel);
    // A full-suite run can create directories mid-walk; one matching the glob would otherwise
    // reach readFileSync as EISDIR and take the guard down for an unrelated reason.
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    scanned++;
    const root = file.slice(0, file.indexOf('/'));
    scannedByRoot[root] = (scannedByRoot[root] ?? 0) + 1;
    const src = readFileSync(abs, 'utf8');
    if (src.includes(PERSIST_PARAM)) persistParam.push(file);
    if (src.includes(PERSIST_ENTRY)) {
      persistMentions.push(file);
      // Calls, not mentions; a definition is `function name(`, which this does not count.
      const count = [...src.matchAll(PERSIST_CALL)].filter(
        (m) => !src.slice(Math.max(0, m.index - 9), m.index).endsWith('function ')
      ).length;
      if (count > 0) persistSetters.push(`${file} ×${count}`);
    }
    if (!src.includes(OPTION)) continue;
    mentions.push(file);
    const count = src.match(SET_TRUE)?.length ?? 0;
    if (count > 0) setters.push(`${file} ×${count}`);
  }
  cached = {
    mentions: mentions.sort(),
    setters: setters.sort(),
    persistMentions: persistMentions.sort(),
    persistSetters: persistSetters.sort(),
    persistParam: persistParam.sort(),
    scanned,
    scannedByRoot,
  };
  return cached;
}

describe('no-unmoderated-blob-retraction', () => {
  // POSITIVE CONTROL. Everything below is a claim about a set of files. If the walk returns
  // nothing — a moved root, a broken glob — every claim is vacuously satisfied and the guard
  // reports success having read no code at all.
  it('actually scanned the source tree', () => {
    const { scanned } = scan();
    expect(scanned).toBeGreaterThan(2000);
  });

  // Second positive control, on the BREADTH of the walk rather than its size. `src` alone is
  // ~6,000 files, so the floor above is satisfied while `apps`, `packages` and `scripts` are
  // invisible — which is precisely the hole a setter outside `src` walked through. The required
  // set comes from `pnpm-workspace.yaml`, not from `SCAN_ROOTS`, so narrowing the walk is red
  // rather than self-approving.
  it('reaches every first-party root the workspace declares', () => {
    const { scannedByRoot } = scan();
    const required = workspaceRoots();
    // Guards the guard: an unparsed or moved workspace file would make the check below vacuous.
    expect(required.length, 'no workspace roots parsed out of pnpm-workspace.yaml').toBeGreaterThan(
      0
    );
    const missed = required.filter((r) => !scannedByRoot[r]);
    expect(
      missed,
      'these workspace roots contributed no files — the walk cannot see a retracting call ' +
        'placed there'
    ).toEqual([]);
  });

  // The breadth control above reads `pnpm-workspace.yaml`, and pnpm 10 writes ITS OWN top-level
  // sequences into that file — `onlyBuiltDependencies`, added by `pnpm approve-builds`. Read
  // whole-file, those items parse as workspace roots, contribute no files to the walk, and take
  // this guard red on a PR that has nothing to do with retraction. A permanently-red gate is worse
  // than no gate, so the parser is pinned here against the exact shape pnpm produces.
  it('reads workspace roots from the packages block only, not from pnpm 10 build approvals', () => {
    const roots = parseWorkspaceRoots(
      [
        'onlyBuiltDependencies:',
        '  - esbuild',
        '  - sharp',
        '',
        'packages:',
        "  - '.'",
        "  - 'packages/*'",
        "  - 'apps/*'",
        '',
        'ignoredBuiltDependencies:',
        '  - core-js',
        '',
      ].join('\n')
    );
    expect(roots).toEqual(['packages', 'apps']);
  });

  // An exclusion in the packages block (`'!apps/feed-go'`) is not a root. Read as one, it parses
  // as `!apps`, contributes no files, and takes the breadth control red on any PR that adds one.
  it('does not read a negated packages entry as a workspace root', () => {
    const roots = parseWorkspaceRoots(
      ['packages:', "  - '.'", "  - 'packages/*'", "  - 'apps/*'", "  - '!apps/feed-go'", ''].join(
        '\n'
      )
    );
    expect(roots).toEqual(['packages', 'apps']);
  });

  // Third positive control, on the PATTERN rather than the walk. A rename of the option would
  // empty both sets, and "no file sets it" is indistinguishable from "the guard cannot see it".
  it('can still find the option it is guarding', () => {
    const { mentions } = scan();
    expect(
      mentions.length,
      `no source file mentions \`${OPTION}\` — if it was renamed, rename it here too`
    ).toBeGreaterThan(0);
  });

  it('lets exactly one call site ask for retraction', () => {
    const { setters } = scan();
    expect(
      setters,
      'Retraction deletes an image’s public copies. Only a moderation takedown may request ' +
        'it. The count after each file is part of ' +
        'the claim: a SECOND call site in an already-listed file is the copy-paste this exists ' +
        'to catch. If you are adding a flow, say why here; if the moderation flow has stopped ' +
        'asking, that is a silent loss of the capability.'
    ).toEqual(LEDGER_SETTERS);
  });

  it('keeps the plumbing that carries it to exactly the known files', () => {
    const { mentions } = scan();
    expect(
      mentions,
      'A new file mentioning this option is a new way to reach retraction. Add it here ' +
        'deliberately, or route the call through image.service.'
    ).toEqual(LEDGER_MENTIONS);
  });

  it('lets persist be asked for only by the takedown sync and the takedown hard delete', () => {
    const { persistMentions, persistSetters, persistParam } = scan();
    expect(
      persistSetters,
      'Persist keeps a takedown deny in place; only the moderation takedown may request it.'
    ).toEqual(PERSIST_LEDGER_SETTERS);
    expect(
      persistMentions,
      `A new file mentioning ${PERSIST_ENTRY} is a new way to reach it.`
    ).toEqual(PERSIST_LEDGER_MENTIONS);
    expect(
      persistParam,
      'A new file spelling the persist parameter is a new caller of it on the image server.'
    ).toEqual(PERSIST_LEDGER_PARAM);
  });
});
