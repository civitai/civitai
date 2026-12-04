# Weights lock

A model version can be weights-locked: its files can be used for generation on Civitai, but no one
can download them, the owner and moderators included.

## What it does

- A moderator turns it on or off from the version's menu on the model page
  (`generation.setWeightsLocked`). Every change records a moderator activity row with who made it and
  the state before and after.
- While it is on, the routes that deliver the version's files refuse, before any owner, moderator
  or purchase exception: file downloads, attachments, training epochs, and the epoch urls stored in
  the version's training-data metadata. Only Civitai's generation service fetches the files.
- A locked version cannot be deleted, merged into another version, or have its files attached to
  another version until a moderator unlocks it.

## Where it lives

- Flag: `ModelVersionFlag.WeightsLocked` (`src/shared/constants/model-version-flags.constants.ts`),
  checked with `isVersionWeightsLocked` (`src/server/utils/model-version-gates.ts`).
- Storage keys of locked files: `src/server/services/weights-lock.service.ts`.
