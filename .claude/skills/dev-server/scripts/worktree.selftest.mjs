/**
 * `node .claude/skills/dev-server/scripts/worktree.selftest.mjs`
 *
 * Two reporting defects that made `wt stale` and `wt rm` say the same thing about different
 * situations (868kwae7j, 868kwae5h):
 *
 * - every non-merged branch printed `no merged PR`, so an open PR, a draft, a closed-unmerged PR and
 *   a branch nobody ever opened a PR for were indistinguishable — and that is the line a person reads
 *   before deleting a tree.
 * - `git worktree prune` is repo-wide, so its `-v` output named registrations this command had
 *   nothing to do with. Printed raw, it read as work `wt rm <path>` had just done.
 *
 * A revert fails on the label text, not on a count, so the failing line names the wrong string.
 */

import {
  daemonAnswer,
  daemonBlockReason,
  daemonHeldFrom,
  describePrRows,
  describePrune,
  inspect,
  keepReasons,
  partitionStale,
  prStatus,
  prStatuses,
  tipIsIn,
  worktreesRootOf,
} from './worktree.mjs';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, sep } from 'path';

let failures = 0;
function check(name, actual, expected) {
  const pass = actual === expected;
  if (!pass) failures++;
  console.log(
    `${pass ? 'PASS' : 'FAIL'}  ${name}\n        got=${JSON.stringify(actual)}\n       want=${JSON.stringify(expected)}`
  );
}

const TIP = 'a'.repeat(40);
const own = (r) => ({ isCrossRepository: false, headRefOid: TIP, ...r });
const holdsTip = (sha) => sha === TIP;

check(
  'merged PR',
  describePrRows([own({ number: 4321, state: 'MERGED' })], holdsTip).label,
  'PR #4321 merged'
);
check(
  'merged PR carries the number',
  describePrRows([own({ number: 4321, state: 'MERGED' })], holdsTip).merged,
  4321
);

// The four cases that used to collapse into one string. Each must differ from the others.
check(
  'open PR',
  describePrRows([own({ number: 99, state: 'OPEN', isDraft: false })], holdsTip).label,
  'PR #99 still OPEN'
);
check(
  'draft PR',
  describePrRows([own({ number: 99, state: 'OPEN', isDraft: true })], holdsTip).label,
  'PR #99 still OPEN (draft)'
);
check(
  'closed unmerged',
  describePrRows([own({ number: 12, state: 'CLOSED' })], holdsTip).label,
  'PR #12 closed WITHOUT merging'
);
check('gh found none', describePrRows([], holdsTip).label, 'gh found no PR for this branch');
// `gh` flips accounts on this box and an unprivileged account answers []. The empty case must not
// claim no PR EXISTS, because deleting a tree on the strength of that is the expensive mistake.
check(
  'and it does not claim none exists',
  describePrRows([], holdsTip).label.includes('no PR for'),
  true
);
check(
  'a row with no number',
  describePrRows([own({ state: 'CLOSED' })], holdsTip).label,
  'PR of unknown number closed WITHOUT merging'
);
check(
  'gh returned a non-array',
  describePrRows(null).label,
  'PR state unknown (gh returned unparseable JSON)'
);

// None of the four may be treated as removable.
for (const rows of [
  [own({ number: 99, state: 'OPEN', isDraft: false })],
  [own({ number: 99, state: 'OPEN', isDraft: true })],
  [own({ number: 12, state: 'CLOSED' })],
  [],
]) {
  check(`not removable: ${JSON.stringify(rows)}`, describePrRows(rows, holdsTip).merged, null);
}

// A merged row wins even when an older closed PR for the same branch comes back first.
check(
  'merged wins over a closed sibling',
  describePrRows(
    [own({ number: 12, state: 'CLOSED' }), own({ number: 13, state: 'MERGED' })],
    holdsTip
  ).label,
  'PR #13 merged'
);

// `gh pr list --head` matches the branch NAME only. Both shapes below are a branch with
// no PR of its own that `wt stale` listed as SAFE TO REMOVE.
const FORK = { number: 4603, state: 'MERGED', isCrossRepository: true, headRefOid: TIP };
check('a fork PR sharing the name is not ours', describePrRows([FORK], holdsTip).merged, null);
check(
  'and says it was a fork',
  describePrRows([FORK], holdsTip).label,
  "gh found no PR for this branch (only a fork's PR #4603 shares its name)"
);
check(
  'a row that does not say which repo is treated as a fork',
  describePrRows([{ ...FORK, isCrossRepository: undefined }], holdsTip).merged,
  null
);
const REUSED = own({ number: 5079, state: 'MERGED', headRefOid: 'b'.repeat(40) });
check(
  'a merged PR that does not hold the tip clears nothing',
  describePrRows([REUSED], holdsTip).merged,
  null
);
check(
  'and says why',
  describePrRows([REUSED], holdsTip).label,
  "PR #5079 merged, but this branch's tip is not in what merged"
);
check(
  'with no tip check supplied, nothing merged clears',
  describePrRows([own({ number: 1, state: 'MERGED' })]).merged,
  null
);
check(
  'the new work on a reused name reports its own open PR',
  describePrRows([REUSED, own({ number: 6000, state: 'OPEN', headRefOid: TIP })], holdsTip).label,
  'PR #6000 still OPEN'
);
check(
  'a fork merge beside our own covering merge still clears',
  describePrRows([{ ...FORK, number: 1 }, own({ number: 2, state: 'MERGED' })], holdsTip).merged,
  2
);
const repo = mkdtempSync(join(tmpdir(), 'wt-tip-'));
try {
  const g = (...a) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a],
      {
        cwd: repo,
        encoding: 'utf8',
      }
    ).trim();
  g('init', '-q', '-b', 'work');
  g('commit', '-q', '--allow-empty', '-m', 'one');
  const merged = g('rev-parse', 'HEAD');
  g('commit', '-q', '--allow-empty', '-m', 'two');
  const later = g('rev-parse', 'HEAD');
  check('tip equal to the PR head is held', tipIsIn('work', repo)(later), true);
  check('commits after the PR head are NOT held', tipIsIn('work', repo)(merged), false);
  g('branch', 'behind', merged);
  check('a tip behind the PR head is held', tipIsIn('behind', repo)(later), true);
  check('an unknown sha is not held', tipIsIn('work', repo)('c'.repeat(40)), false);
  check('an absent branch holds nothing', tipIsIn('nope', repo)(later), false);
  check('a missing sha holds nothing', tipIsIn('work', repo)(undefined), false);

  // `wt rm` decides `git branch -D` on prStatus, so the wiring to the tip check is pinned here too.
  const asked = [];
  const fakeGh = (rows) => (args) => {
    asked.push(args);
    return JSON.stringify(rows);
  };
  const ownMerge = (headRefOid) => [
    { number: 7, state: 'MERGED', isCrossRepository: false, headRefOid },
  ];
  check(
    'prStatus clears a merge that holds the tip',
    prStatus('work', repo, fakeGh(ownMerge(later))).merged,
    7
  );
  check(
    'prStatus keeps a branch with commits after the merge',
    prStatus('work', repo, fakeGh(ownMerge(merged))).merged,
    null
  );
  const fields = asked[0][asked[0].indexOf('--json') + 1].split(',');
  check('gh is asked which repo each PR is from', fields.includes('isCrossRepository'), true);
  check('and for its head commit', fields.includes('headRefOid'), true);

  const batchCalls = [];
  const batchGh = (args) => {
    batchCalls.push(args);
    return JSON.stringify({
      data: {
        repository: {
          p0: { nodes: ownMerge(later) },
          p1: { nodes: [] },
        },
      },
    });
  };
  const batched = prStatuses(['work', 'behind'], repo, batchGh);
  check('one GraphQL request looks up both branches', batchCalls.length, 1);
  check('batch maps a merged PR to the matching branch tip', batched.get('work').merged, 7);
  check(
    'batch keeps the other branch independent',
    batched.get('behind').label,
    'gh found no PR for this branch'
  );
  check('batch query uses the GraphQL endpoint', batchCalls[0][1], 'graphql');
  check(
    'batch rejects valid non-object JSON conservatively',
    prStatuses(['work'], repo, () => 'null').get('work').label,
    'PR state unknown (gh returned unparseable JSON)'
  );

  const manyCalls = [];
  const manyBranches = Array.from({ length: 26 }, (_, i) => `branch-${i}`);
  const manyStatuses = prStatuses(manyBranches, repo, (args) => {
    manyCalls.push(args);
    const query = args.find((arg) => arg.startsWith('query='));
    const aliases = [...query.matchAll(/p(\d+): pullRequests/g)].map(([, index]) => index);
    const repository = Object.fromEntries(aliases.map((index) => [`p${index}`, { nodes: [] }]));
    return JSON.stringify({ data: { repository } });
  });
  check('a 26-branch inventory uses two bounded PR batches', manyCalls.length, 2);
  check('every branch gets a conservative status', manyStatuses.size, 26);
} finally {
  rmSync(repo, { recursive: true, force: true });
}

// Every prune line below is git's real wording, captured from `git worktree prune -n -v` in a
// scratch repo on 2026-08-25. `worktree.c` emits `Removing worktrees/<admin>: <reason>` and nothing
// else, so a test of any other shape is a test of a branch no input reaches.
const ADMIN = 'C:\\Dev\\Repos\\work\\model-share\\.git\\worktrees\\mine1';
const REASON = 'gitdir file points to non-existent location';
const PRUNE = [`Removing worktrees/mine1: ${REASON}`, `Removing worktrees/mine: ${REASON}`].join(
  '\n'
);

const pruned = describePrune(PRUNE, ADMIN);
check(
  'the target is not marked collateral',
  pruned[0],
  `pruned: Removing worktrees/mine1: ${REASON}`
);
check(
  'somebody else\u2019s tree IS marked collateral',
  pruned[1],
  `pruned (ALSO, not your target): Removing worktrees/mine: ${REASON}`
);
check(
  'and the count is stated',
  pruned[2],
  'note: 1 of those registration(s) were stale before this command ran - prune is repo-wide'
);
check(
  'no collateral note when there is none',
  describePrune(`Removing worktrees/mine1: ${REASON}`, ADMIN).length,
  1
);

// The finding this pair exists for: `git worktree add` de-duplicates a colliding BASENAME by
// appending a digit, so two live trees both called `mine` register as `mine` and `mine1`. Matching
// on the worktree's basename cannot tell them apart, and marks one agent's tree as the other's.
check(
  'the sibling that shares a basename is collateral',
  describePrune(`Removing worktrees/mine: ${REASON}`, ADMIN)[0],
  `pruned (ALSO, not your target): Removing worktrees/mine: ${REASON}`
);
check(
  'and matching runs on the ADMIN name, not the path',
  describePrune(`Removing worktrees/mine1: ${REASON}`, 'C:/anywhere/else/.git/worktrees/mine1')[0],
  `pruned: Removing worktrees/mine1: ${REASON}`
);

// On a case-sensitive filesystem `Mine` and `mine` are two different trees, and both sides here are
// git's own spelling of one directory, so the comparison must not fold case.
check(
  'a tree differing only in case is somebody else\u2019s',
  describePrune(`Removing worktrees/mine1: ${REASON}`, 'C:/x/.git/worktrees/Mine1')[0],
  `pruned (ALSO, not your target): Removing worktrees/mine1: ${REASON}`
);

// Unattributable rather than guessed: a line is never credited to the target on a hunch.
check(
  'no admin name means no attribution',
  describePrune(`Removing worktrees/mine1: ${REASON}`, null)[0],
  `pruned (could not tell whose): Removing worktrees/mine1: ${REASON}`
);
check(
  'and that is called out',
  describePrune(`Removing worktrees/mine1: ${REASON}`, null)[1],
  'note: 1 line(s) could not be attributed - prune is repo-wide, so do not read them as this removal'
);
check(
  'a line in some other shape is not credited either',
  describePrune('Something git has never printed', ADMIN)[0],
  'pruned (could not tell whose): Something git has never printed'
);
check(
  'empty prune output says so',
  describePrune('', ADMIN)[0],
  'pruned: no stale worktree registrations'
);

// 868kzk7pf: `wt stale` called a tree safe while the daemon ran out of it, because it asked about
// dev servers and never about the daemon's own home. HELD, ruled out, and never asked — the last
// two used to print the same nothing.
const TREE = 'C:/Dev/Repos/work/worktrees/mine';
const PRIMARY = 'C:/Dev/Repos/work/model-share';
const skill = (root) => `${root}/.claude/skills/dev-server`;
const root = (data) => ({ ok: true, status: 200, data });
const AT_PRIMARY = root({ pid: 7, skillDir: skill(PRIMARY), cwd: PRIMARY });
const IN_TREE = root({ pid: 7, skillDir: skill(TREE), cwd: PRIMARY });
const TOO_OLD = root({ pid: 46332 });
const DOWN = { ok: false, status: 0 };
const ERRORING = { ok: false, status: 500 };

check(
  'a daemon whose script is in the tree is the holder',
  daemonHeldFrom(IN_TREE, TREE).holder?.reason,
  `its running script: ${skill(TREE)}`
);
// Started by hand from inside the tree: it runs the primary's script and pins by cwd alone.
check(
  'and so is one merely CWD’d there',
  daemonHeldFrom(root({ pid: 7, skillDir: skill(PRIMARY), cwd: TREE }), TREE).holder?.reason,
  `its working directory: ${TREE}`
);
check('a daemon at the primary holds nothing', daemonHeldFrom(AT_PRIMARY, TREE).holder, null);
check('and that verdict is a checked one', daemonHeldFrom(AT_PRIMARY, TREE).checked, true);
// The live case on 2026-09-09: pid 46332 predates PR #4641, so `/` answers with a bare pid.
check('a daemon too old to report is NOT ruled out', daemonHeldFrom(TOO_OLD, TREE).checked, false);
check('and it IS running', daemonHeldFrom(TOO_OLD, TREE).reachable, true);
// The one unknown that rules itself out: a daemon that does not answer is not running, and a daemon
// that is not running holds no directory. Without this a box with no daemon clears no tree, ever.
check('a daemon that never answered is not running', daemonHeldFrom(DOWN, TREE).reachable, false);
// A path prefix is not a path segment: without segment-wise matching, a daemon in `…/mine1` reads
// as holding `…/mine` and blames the wrong agent's tree.
check(
  'a sibling sharing a path prefix is not this tree',
  daemonHeldFrom(root({ pid: 7, skillDir: skill(`${TREE}1`), cwd: `${TREE}1` }), TREE).holder,
  null
);

check(
  'the holder blocks removal, naming the pid',
  daemonBlockReason(daemonHeldFrom(IN_TREE, TREE)),
  `hosts the dev-server daemon (pid 7) - its running script: ${skill(TREE)}`
);
check(
  'a ruled-out daemon blocks nothing',
  daemonBlockReason(daemonHeldFrom(AT_PRIMARY, TREE)),
  null
);
check(
  'and an unanswered check blocks removal too',
  daemonBlockReason(daemonHeldFrom(TOO_OLD, TREE))?.includes('NOT ruled out'),
  true
);
check(
  'but a daemon that is down blocks nothing',
  daemonBlockReason(daemonHeldFrom(DOWN, TREE)),
  null
);
// `reachable` turns on the transport, not on `ok`. A live daemon that 500s on `/` — one session's
// status throwing is enough — arrives as ok:false too, and reading that as "no daemon is running"
// hands back the same confidently-wrong verdict from a rarer cause.
check('a daemon that answered 500 IS running', daemonHeldFrom(ERRORING, TREE).reachable, true);
check(
  'so it blocks removal like any other silent one',
  daemonBlockReason(daemonHeldFrom(ERRORING, TREE))?.includes('NOT ruled out'),
  true
);

// The decision `wt stale` prints, over rows `inspect` would have built. Without these the filter and
// the banner condition are covered by nothing — swapping `every` for `some` at the banner, or
// dropping the daemon term from the filter, both stay green on the helpers alone.
const row = (over) => ({
  path: TREE,
  branch: 'feat/mine',
  isPrimary: false,
  mergedPr: 4321,
  prLabel: 'PR #4321 merged',
  dirty: 0,
  sessions: [],
  daemon: daemonHeldFrom(AT_PRIMARY, TREE),
  ...over,
});
const PRIME = row({ path: PRIMARY, isPrimary: true, daemon: daemonHeldFrom(AT_PRIMARY, PRIMARY) });

check(
  'a merged, clean, unheld tree is offered',
  partitionStale([PRIME, row({})], daemonAnswer(AT_PRIMARY)).removable.length,
  1
);
check(
  'a git status error is not offered as safe',
  partitionStale([PRIME, row({ dirty: null })], daemonAnswer(AT_PRIMARY)).removable.length,
  0
);
check(
  'a dirty tree is not offered as safe',
  partitionStale([PRIME, row({ dirty: 3 })], daemonAnswer(AT_PRIMARY)).removable.length,
  0
);
check(
  'unknown cleanliness is explained in KEEP',
  keepReasons(row({ dirty: null }), false).join('; '),
  'git status unavailable - cleanliness not verified'
);
check(
  'a locked tree is not offered',
  partitionStale(
    [PRIME, row({ locked: true, lockReason: 'keep for review' })],
    daemonAnswer(AT_PRIMARY)
  ).removable.length,
  0
);
check(
  'and its lock reason is shown',
  keepReasons(row({ locked: true, lockReason: 'keep for review' }), false).includes(
    'worktree locked: keep for review'
  ),
  true
);
check(
  'the same tree is NOT offered when the daemon lives in it',
  partitionStale([PRIME, row({ daemon: daemonHeldFrom(IN_TREE, TREE) })], daemonAnswer(IN_TREE))
    .removable.length,
  0
);
check(
  'nor when no running daemon would say',
  partitionStale([PRIME, row({ daemon: daemonHeldFrom(TOO_OLD, TREE) })], daemonAnswer(TOO_OLD))
    .removable.length,
  0
);
// The regression this pair exists for: a down daemon must not zero the command.
check(
  'but a down daemon offers it as before',
  partitionStale([PRIME, row({ daemon: daemonHeldFrom(DOWN, TREE) })], daemonAnswer(DOWN)).removable
    .length,
  1
);
check(
  'and the primary is never a candidate',
  partitionStale([PRIME, row({})], daemonAnswer(AT_PRIMARY)).candidates.length,
  1
);

// The banner is one fact about the daemon, so it fires only when NO row could be cleared of it —
// never for a single held tree, which is named on its own row instead.
check(
  'the banner fires when nothing could be asked',
  partitionStale([PRIME, row({ daemon: daemonHeldFrom(TOO_OLD, TREE) })], daemonAnswer(TOO_OLD))
    .daemonUnasked,
  true
);
check(
  'but not for a daemon that answered and named one tree',
  partitionStale([PRIME, row({ daemon: daemonHeldFrom(IN_TREE, TREE) })], daemonAnswer(IN_TREE))
    .daemonUnasked,
  false
);
check(
  'nor when the daemon answered and there is nothing to judge',
  partitionStale([PRIME], daemonAnswer(AT_PRIMARY)).daemonUnasked,
  false
);
// Read from the daemon, not tallied out of the rows: a box holding only the primary checkout has no
// candidates to tally, and used to print no banner while `wt rm` refused on that same daemon.
check(
  'the banner still fires with no candidate trees at all',
  partitionStale([PRIME], daemonAnswer(TOO_OLD)).daemonUnasked,
  true
);

check(
  'a held tree says so, with the pid',
  keepReasons(row({ daemon: daemonHeldFrom(IN_TREE, TREE) }), false)[0],
  `hosts the dev-server daemon (pid 7) - its running script: ${skill(TREE)}`
);
check(
  'and defers to the banner when there is one',
  keepReasons(row({ daemon: daemonHeldFrom(TOO_OLD, TREE) }), true).join('; '),
  'daemon NOT ruled out (see above)'
);
// Every other reason survives alongside it; the daemon term is added, not substituted.
check(
  'the other reasons are still all there',
  keepReasons(
    row({
      dirty: 3,
      mergedPr: null,
      prLabel: 'PR #9 still OPEN',
      sessions: [{ id: 'a', port: 3001 }],
      daemon: daemonHeldFrom(IN_TREE, TREE),
    }),
    false
  ).length,
  4
);

// An inspection should make one batched lookup; prStatuses bounds each GitHub request to 25 branches,
// rather than issuing one request per branch.
{
  const inspectionRepo = mkdtempSync(join(tmpdir(), 'wt-inspect-'));
  const treeA = `${inspectionRepo}-a`;
  const treeB = `${inspectionRepo}-b`;
  const g = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: inspectionRepo,
        encoding: 'utf8',
      }
    ).trim();
  try {
    g('init', '-q', '-b', 'main');
    g('commit', '-q', '--allow-empty', '-m', 'base');
    g('worktree', 'add', '-q', treeA, '-b', 'inspect/a', 'main');
    g('worktree', 'add', '-q', treeB, '-b', 'inspect/b', 'main');
    g('worktree', 'lock', '--reason', 'keep for review', treeA);

    let calls = 0;
    const batchLookup = (branches) => {
      calls++;
      const unknown = { merged: null, label: 'PR state unknown (selftest)' };
      const merged = { merged: 4321, label: 'PR #4321 merged' };
      return Array.isArray(branches)
        ? new Map(branches.map((branch) => [branch, branch === 'inspect/b' ? merged : unknown]))
        : unknown;
    };
    const daemonRequest = async (path) =>
      path === '/' ? AT_PRIMARY : { ok: true, status: 200, data: { sessions: [], apps: [] } };

    const inspected = await inspect(inspectionRepo, daemonRequest, batchLookup, (path) =>
      path === treeB ? null : 0
    );
    check('one PR lookup batch covers all three branches', calls, 1);
    const locked = inspected.rows.find((candidate) => candidate.path === treeA);
    check('inspection carries the locked bit', locked.locked, true);
    check('inspection carries the lock reason', locked.lockReason, 'keep for review');
    const statusUnknown = inspected.rows.find((candidate) => candidate.path === treeB);
    check('inspection preserves a failed git-status result', statusUnknown.dirty, null);
    check(
      'inspection keeps a merged tree when cleanliness is unknown',
      partitionStale(inspected.rows, inspected.daemon).removable.some(
        (candidate) => candidate.path === treeB
      ),
      false
    );
    const statusKnown = inspected.rows.map((candidate) =>
      candidate.path === treeB ? { ...candidate, dirty: 0 } : candidate
    );
    check(
      'the same merged tree is offered when status confirms clean',
      partitionStale(statusKnown, inspected.daemon).removable.some(
        (candidate) => candidate.path === treeB
      ),
      true
    );
  } finally {
    rmSync(inspectionRepo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(treeA, { recursive: true, force: true, maxRetries: 3 });
    rmSync(treeB, { recursive: true, force: true, maxRetries: 3 });
  }
}

// WORKTREE_ROOT: where `wt new` puts trees. Unset must stay exactly <repos-root>/worktrees.
{
  const PRIMARY = resolve('C:' + sep + 'Dev', 'Repos', 'work', 'model-share');
  const NO_FILE = join(tmpdir(), 'no-such-skill-env-file');
  const DEFAULT = resolve(PRIMARY, '..', 'worktrees');
  const scratch = mkdtempSync(join(tmpdir(), 'wt-root-'));
  const envFile = join(scratch, '.env');
  const elsewhere = join(scratch, 'wt');
  try {
    check(
      'unset: the sibling worktrees dir, as before',
      worktreesRootOf(PRIMARY, {}, NO_FILE),
      DEFAULT
    );
    check(
      'process env overrides',
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: elsewhere }, NO_FILE),
      elsewhere
    );
    check(
      'empty process env means default',
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: '' }, NO_FILE),
      DEFAULT
    );
    writeFileSync(envFile, `# a comment\nWORKTREE_ROOT="${elsewhere}"  # kept off C:\nOTHER=1\n`);
    check(
      'the skill .env sets it, quotes and trailing comment stripped',
      worktreesRootOf(PRIMARY, {}, envFile),
      elsewhere
    );
    check(
      'process env beats the file',
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: '' }, envFile),
      DEFAULT
    );
    writeFileSync(envFile, `# WORKTREE_ROOT=${elsewhere}\n`);
    check('a commented-out line is not a setting', worktreesRootOf(PRIMARY, {}, envFile), DEFAULT);
    const spaced = join(scratch, 'my #dir');
    check(
      'a quoted value keeps a # inside it',
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: `"${spaced}"` }, NO_FILE),
      spaced
    );
    writeFileSync(envFile, `export WORKTREE_ROOT='${spaced}'\n`);
    check(
      'export prefix and single quotes in the file',
      worktreesRootOf(PRIMARY, {}, envFile),
      spaced
    );
    writeFileSync(envFile, `WORKTREE_ROOT=${join(scratch, 'first')}\nWORKTREE_ROOT=${elsewhere}\n`);
    check('with two settings the last wins', worktreesRootOf(PRIMARY, {}, envFile), elsewhere);
    let nested = null;
    try {
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: join(PRIMARY, 'wt') }, NO_FILE);
    } catch (e) {
      nested = e.message;
    }
    check(
      'a root inside the primary checkout is refused',
      nested,
      `WORKTREE_ROOT must be outside the primary checkout: ${join(PRIMARY, 'wt')}`
    );
    let message = null;
    try {
      worktreesRootOf(PRIMARY, { WORKTREE_ROOT: 'wt' }, NO_FILE);
    } catch (e) {
      message = e.message;
    }
    check('a relative path is refused', message, 'WORKTREE_ROOT must be an absolute path, got: wt');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

console.log(failures ? `\n${failures} FAILURES` : '\nall green');
process.exit(failures ? 1 : 0);
