# Weights lock

A model version can be weights-locked: its files can be used for generation on Civitai, but no one
can download them, the owner and moderators included.

## What it does

- A moderator turns it on or off from the version's menu on the model page
  (`generation.setWeightsLocked`). Every change records a moderator activity row with who made it and
  the state before and after.
- While it is on, the routes that deliver the version's files refuse, before any owner, moderator
  or purchase exception: file downloads, attachments, training epochs (in the Training Studio too:
  its run page, epoch archive and publish-from-run), and the epoch urls stored in
  the version's training-data metadata. Only Civitai's generation service fetches the files, and
  only with a credential named in `LOCKED_WEIGHTS_API_KEY_IDS` (deployment config). Being allowed to
  fetch for generation in general is not enough; while that list is unset, no download link fetches a
  locked version's files. The model-version mini route still hands the url to the orchestrator's
  own service token. Set the list before locking anything.
- The lock protects the bytes, not the row: a file on another, unlocked version that shares a locked
  version's storage url is refused the same way on file downloads, the Link download command, the
  vault and download links.
- A training run is withheld by the lock of the version it trained, whoever owns that model now. If
  the set of locked runs can't be read, every run asked about is withheld.
- One system path is exempt: the CSAM report pipeline's own fetch of a reported version's files.
- Its file rows and hashes are not listed, the owner included: the model page, the v1 models,
  model-version, by-hash and mini routes, model cards and the search index carry none, and neither a
  model search nor the generator's lookup of the hashes in an image's meta finds the version. Moderators
  get the rows without hashes or epoch urls.
- The owner can't delete the locked version, the model that holds it, or one of its files. Merging
  it, replacing one of its files, moving a training checkpoint into it, and attaching one of its
  files' urls to another version are refused for everyone until a moderator unlocks it. The owner
  also can't swap one of its component files for a linked component, which queues the file for purge,
  and the two automatic swaps of a copy of an official file (the hourly dedupe job and the post-scan
  check) skip it.
- The old-drafts cleanup keeps a model that holds a locked version, and the Studio dataset archiver
  doesn't copy its dataset. The training-data purge does not look at the lock: a locked version's
  dataset is purged on the same clock as any other.
- The owner deleting their own account with its models removes a locked model too: the lock keeps
  the owner from changing what generation is served, not from erasing their account. Each such
  deletion logs the model and locked version ids (`self-deleted-weights-locked`).
- The lock never blocks a moderation remedy: a moderator's delete, permanent delete, unpublish and
  content removal go through.

## Where it lives

- Flag: `ModelVersionFlag.WeightsLocked` (`src/shared/constants/model-version-flags.constants.ts`),
  checked with `isVersionWeightsLocked` (`src/server/utils/model-version-gates.ts`).
- Storage keys of locked files: `src/server/services/weights-lock.service.ts`.
- A locked version's files as a viewer sees them: `lockedVersion` / `lockedVersionFiles`
  (`src/server/services/training-data-restricted.service.ts`).
- The SQL predicate: `weightsLockedSql` (`src/server/utils/weights-locked-sql.ts`).
- Locked versions are found through the partial index `ModelVersion_weightsLocked_idx` and the
  expression statistics `ModelVersion_weightsLocked_stat` (migrations `20280107120000` and
  `20280107120100`). Without the statistics the planner overestimates locked rows and can still scan
  Model and ModelFile.
