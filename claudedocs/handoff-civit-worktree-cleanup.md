# Handoff: civit-worktree-cleanup — 2026-12-05

## Run this first — the repo's candidate list

```bash
node .claude/skills/dev-server/cli.mjs wt stale
```

Read the SAFE TO REMOVE and KEEP sections before removing anything. The command is read-only; remove only through `wt rm`.

## Goal

Reduce accumulated Civitai worktrees safely and improve the repo-owned cleanup tool so its report is fast and locked trees stay protected. Cleanup remains manual at work-completion time; no scheduled auto-deletion.

- **closing-condition:** `judgement` — Zach reviews the final `wt stale` evidence and confirms every removed tree was clean, covered by a merged same-repo PR, inactive, and unlocked; remaining trees have a specific keep reason.

## State now

- Branch: `docs/civit-worktree-cleanup`, created with the repo's `wt new` from `origin/main`; no PR yet.
- The primary checkout is clean on `main`, but was 113 commits behind `origin/main`; continue in this feature worktree, not the primary checkout.
- The current worktree audit did not complete: the prior `wt stale` attempt timed out at 2 minutes and a longer attempt had not produced a report by the checkpoint.
- No worktrees were removed from the Civitai repo in this round.
- No Muster task was resolved for this session; no task field is recorded.

## Next steps

1. Batch the GitHub PR-status lookup and make locked worktrees a KEEP reason in the Civitai dev-server worktree lifecycle tool; add reachable regression tests. Repo: Civitai; files: `.claude/skills/dev-server/scripts/worktree.mjs`, `.claude/skills/dev-server/scripts/worktree.selftest.mjs`; forcing: user.
2. Re-run the candidate report, review each row, and remove only approved safe candidates through `wt rm`; leave all others with their keep reason. Repo: Civitai; files: none expected; forcing: user.

## Defects (batched)

- `wt stale` performs one `gh pr list --head <branch>` call per worktree; large worktree sets make the read-only report slow.
- Git's `locked` marker is parsed by the listing code but is not carried into the inspection rows or used as a keep/refusal reason.

## Gotchas / decisions / dead-ends

- The Civitai repo's lifecycle is `wt new` / `wt stale` / `wt rm`; do not hand-remove registered worktrees.
- The primary checkout may be stale; `wt new` fetched and created this branch from `origin/main`.
- A prior read-only `wt stale` run exceeded 2 minutes. Avoid treating that incomplete run as a candidate inventory.
- The repo is public: keep this handoff free of local absolute paths, private infrastructure details, and credentials.

## How to verify

```bash
node .claude/skills/dev-server/scripts/worktree.selftest.mjs
node .claude/skills/dev-server/cli.mjs wt stale
```

The self-test must cover batch lookup and locked-tree retention; the real report must show locked trees only under KEEP. Any deletion uses `wt rm` after reviewing that tree's current state.
