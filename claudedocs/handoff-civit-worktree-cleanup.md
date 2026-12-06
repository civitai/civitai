# Handoff: civit-worktree-cleanup — 2026-12-06

## Run this first — the repo's candidate list

```bash
node .claude/skills/dev-server/cli.mjs wt stale
```

Read the SAFE TO REMOVE and KEEP sections before removing anything. The command is read-only; remove only through `wt rm`.

## Goal

Reduce accumulated Civitai worktrees safely and improve the repo-owned cleanup tool. Cleanup remains manual at work-completion time; no scheduled auto-deletion.

- **closing-condition:** `check` — The worktree self-tests pass; after cleanup resumes against a stable report, a final `wt stale` has no in-scope SAFE TO REMOVE candidates, with every removal done through `wt rm`.

## State now

- Branch: `docs/civit-worktree-cleanup`; draft PR [#11787](https://github.com/civitai/civitai/pull/11787) is open on `main`. The fail-closed fix is in `5627097c9d`.
- The batched PR lookup, locked-worktree protection, and fail-closed unknown-status handling are implemented. Targeted worktree, removal-integration, and CLI-verb self-tests pass.
- PR checks passed for changed-file ESLint/Prettier, gitleaks, and officer-pr-check; Tekton typecheck passed on the code-fix commit. Full/unit/component suites were skipped because the PR remains a draft.
- Final read-only `wt stale` report is stable: its 585 candidate paths exactly match `git worktree list --porcelain` before and after the scan (586 registrations including primary); 271 SAFE TO REMOVE, 314 KEEP. Four trees with unavailable or changing git status remain in KEEP.
- Removed 56 approved in-scope workspace worktrees through `wt rm` in batches of 25, 25, and 6, with no refusal or unexpected registry change. One branch with two commits on no remote was kept by the CLI.
- The preservation inventory found 258 remaining SAFE rows with ignored non-cache/config/output or unclassified data, plus 13 cache-only candidates outside the workspace scope. These were left untouched. Under the approved scope (workspace paths with only regenerable caches/generated hooks or no ignored data), no SAFE candidates remain.

## Next steps

No further cleanup is in scope for this arc. Keep the PR draft until the owner decides it is ready. Do not remove the remaining ignored-data or out-of-scope temporary-root worktrees without a new owner decision.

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
