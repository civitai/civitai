# Handoff: civit-worktree-cleanup — 2026-12-05

## Run this first — the repo's candidate list

```bash
node .claude/skills/dev-server/cli.mjs wt stale
```

Read the SAFE TO REMOVE and KEEP sections before removing anything. The command is read-only; remove only through `wt rm`.

## Goal

Reduce accumulated Civitai worktrees safely and improve the repo-owned cleanup tool. Cleanup remains manual at work-completion time; no scheduled auto-deletion.

- **closing-condition:** `check` — The worktree self-tests pass; after cleanup resumes against a stable report, a final `wt stale` has no in-scope SAFE TO REMOVE candidates, with every removal done through `wt rm`.

## State now

- Branch: `docs/civit-worktree-cleanup`; draft PR [#11787](https://github.com/civitai/civitai/pull/11787) is open on `main`. Implementation commit `e9ad1efb2d` is based on the updated `origin/main` through merge commit `f5ccdf3f5b`.
- Implemented: batched GitHub PR-status lookups, lock reasons in KEEP, and unconditional `wt rm` refusal for locked trees (even with `--force`).
- The two worktree self-tests and CLI-verbs self-test pass on the merged tree. The port check reports no affected Go ports.
- The latest read-only `wt stale` run exited 0, but a path-set comparison immediately afterward found one candidate had disappeared during the scan. No worktrees have been removed by this session; cleanup is paused per the stop-on-change decision.

## Next steps

1. Review PR #11787 CI and address any findings; keep the PR draft until ready. Repo: Civitai; files: `.claude/skills/dev-server/scripts/worktree.mjs`, `.claude/skills/dev-server/scripts/worktree.selftest.mjs`, `.claude/skills/dev-server/scripts/worktree-remove.integration.selftest.mjs`, `.claude/skills/dev-server/cli.mjs`, `docs/dev/worktrees.md`; forcing: user.
2. Resume cleanup only after a fresh `wt stale` path set matches `git worktree list --porcelain`; remove approved in-scope candidates in batches of 25 via `wt rm`, stopping on any refusal or changed state. Repo: Civitai; files: none expected; forcing: user.

## Defects (batched)

- The two listed tool defects are fixed in the current branch; no unresolved tool defect remains from this batch.

## Gotchas / decisions / dead-ends

- The Civitai repo's lifecycle is `wt new` / `wt stale` / `wt rm`; do not hand-remove registered worktrees.
- The primary checkout may be stale; `wt new` fetched and created this branch from `origin/main`.
- A prior read-only `wt stale` run exceeded 2 minutes. Avoid treating that incomplete run as a candidate inventory.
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
