# Handoff: civit-worktree-cleanup — 2026-12-07

## Run this first — the repo's candidate list

```bash
node .claude/skills/dev-server/cli.mjs wt stale
```

Read the SAFE TO REMOVE and KEEP sections before removing anything. The command is read-only; remove only through `wt rm`.

## Goal

Reduce accumulated Civitai worktrees safely and improve the repo-owned cleanup tool. Cleanup remains manual at work-completion time; no scheduled auto-deletion.

- **closing-condition:** MET — The worktree self-tests passed; the latest read-only `wt stale` report has no SAFE TO REMOVE candidates in the approved Civit workspace, and all 309 approved removals were performed through `wt rm`.

## State now

- Branch: `docs/civit-worktree-cleanup`; draft PR [#11787](https://github.com/civitai/civitai/pull/11787) is open on `main`. The fail-closed fix is in `5627097c9d`.
- The batched PR lookup, locked-worktree protection, and fail-closed unknown-status handling are implemented. Targeted worktree, removal-integration, and CLI-verb self-tests pass.
- PR checks passed for changed-file ESLint/Prettier, gitleaks, and officer-pr-check; Tekton typecheck passed on the code-fix commit. Full/unit/component suites were skipped because the PR remains a draft.
- The initial stable read-only `wt stale` report had 641 candidates (327 SAFE TO REMOVE, 314 KEEP; 642 registrations including the primary checkout). After the first 56 approved removals through `wt rm` (batches of 25, 25, and 6), a fresh stable report had 585 candidates (271 SAFE TO REMOVE, 314 KEEP).
- On 2026-12-07, removed 253 more approved Civit workspace worktrees through `wt rm` in 11 batches. No force flags were used; the cleanup worktree and draft PR were preserved.
- The latest read-only `wt stale` report has 18 SAFE candidates: 17 under temporary roots and one separate checkout, all outside the approved Civit workspace. None were removed. The 271-to-18 change accounts for the 253 additional removals; no SAFE candidates remain in the Civit workspace. KEEP entries, ignored state, and other worktrees were preserved.
- A separate owner-approved cache audit was read-only. It identified generated build output for possible future review; no cache or additional worktree was removed.

## Next steps

No further cleanup is in scope for this arc. Keep the PR draft until the owner decides it is ready. Do not remove the remaining ignored-data or out-of-scope temporary-root worktrees, or generated caches, without a new owner decision.

## Defects (batched)

- Status-read failures previously returned `null`, which the stale filter treated as clean. The current branch requires an explicit zero dirty count, reports unknown status in KEEP, and makes `wt rm` refuse unknown status before stopping a dev server, even with `--force`; focused tests cover both paths.

## Gotchas / decisions / dead-ends

- The Civitai repo's lifecycle is `wt new` / `wt stale` / `wt rm`; do not hand-remove registered worktrees.
- The primary checkout may be stale; `wt new` fetched and created this branch from `origin/main`.
- A prior read-only `wt stale` run exceeded 2 minutes. Avoid treating that incomplete run as a candidate inventory.
- `git status --porcelain` does not include ignored files. Do not treat SAFE TO REMOVE as permission to discard ignored `.env*`, `.envrc`, `.opencode`, test outputs, or other unclassified state; preserve those trees pending a new owner decision.
- The repo is public: keep this handoff free of local absolute paths, private infrastructure details, and credentials.

## How to verify

```bash
node .claude/skills/dev-server/scripts/worktree.selftest.mjs
node .claude/skills/dev-server/scripts/worktree-remove.integration.selftest.mjs
node .claude/skills/dev-server/scripts/cli-verbs.selftest.mjs
node .claude/skills/dev-server/cli.mjs wt stale
git worktree list --porcelain
```

For every removal, review the current row and use `wt rm` without `--force` or `--stop-server`.
