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

- Branch: `docs/civit-worktree-cleanup`; draft PR [#11787](https://github.com/civitai/civitai/pull/11787) is open on `main`, head `5627097c9d`.
- The batched PR lookup, locked-worktree protection, and fail-closed unknown-status handling are implemented. Targeted worktree, removal-integration, and CLI-verb self-tests pass.
- PR checks on `5627097c9d`: changed-file ESLint/Prettier, gitleaks, officer-pr-check, and Tekton typecheck passed. Full/unit/component suites were skipped because this is a draft PR.
- Latest read-only `wt stale` report is stable: its 641 candidate paths exactly match `git worktree list --porcelain` before and after the scan (642 registrations including primary); 327 SAFE TO REMOVE, 314 KEEP. Four trees with unavailable or changing git status are in KEEP. No worktrees were removed.
- Ignored-state inventory of the 327 safe candidates: 258 contain ignored non-cache/config/output or unclassified data; 69 contain only known regenerable caches/generated hooks or no ignored data. All removals remain paused pending the owner's preservation decision.

## Next steps

1. Keep PR #11787 draft until ready; review any checks triggered by a later update. Repo: Civitai; files: `.claude/skills/dev-server/scripts/worktree.mjs`, `.claude/skills/dev-server/scripts/worktree.selftest.mjs`, `.claude/skills/dev-server/scripts/worktree-remove.integration.selftest.mjs`, `docs/dev/worktrees.md`; forcing: user.
2. Await the owner's choice: remove only the 69 cache-only/no-ignored candidates, or hold all removals until a preservation policy is chosen for the other 258. Then require a fresh stable `wt stale` path set matching `git worktree list --porcelain`; remove only approved in-scope candidates in batches of 25 through `wt rm`, stopping on any refusal or changed state. Repo: Civitai; files: none expected; forcing: user.

## Defects (batched)

- Status-read failures previously returned `null`, which the stale filter treated as clean. The current branch requires an explicit zero dirty count, reports unknown status in KEEP, and makes `wt rm` refuse unknown status before stopping a dev server, even with `--force`; focused tests cover both paths.

## Gotchas / decisions / dead-ends

- The Civitai repo's lifecycle is `wt new` / `wt stale` / `wt rm`; do not hand-remove registered worktrees.
- The primary checkout may be stale; `wt new` fetched and created this branch from `origin/main`.
- A prior read-only `wt stale` run exceeded 2 minutes. Avoid treating that incomplete run as a candidate inventory.
- `git status --porcelain` does not include ignored files. Do not treat SAFE TO REMOVE as permission to discard ignored `.env*`, `.envrc`, `.opencode`, test outputs, or other unclassified state; preserve those trees pending the owner's choice.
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
