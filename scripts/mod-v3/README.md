# Mod v3 offline training export

Builds an offline training export: image ids, labels and stored wemm-2b vectors. It never reads image bytes, urls or
prompts. It reads a replica and Qdrant, and it writes only local files.

## 1. Export (replica, read-only, batched)

```bash
DATABASE_URL=<replica> pnpm exec tsx scripts/mod-v3/export.ts --out <dir> [--batch 10000] [--max-batches N] [--statement-timeout-ms 30000]
  [--candidates <file.sql>] [--locked-limit N] [--exclude-tag-ids-file <path>] [--print-sql] [--control-weak-gate]
```

- **Kept:** an image is kept only if all of these hold:

  - it has an Image row;
  - `"KnightsImageGate"."sweepServable"` and `"modReviewContent"` are true;
  - none of the skill-check exclusions `csam-signal`, `reported-image`, `minor-signal` (scan half) or
    `minor-or-poi-model` matches it, each compiled from `SKILL_CHECK_EXCLUSIONS`;
  - `heldPHashTwinSql` (shared held-media) does not match it;
  - it carries no child-browsing tag (`childBrowsingTagIds`);
  - it carries none of the private tag ids.

  Each of these is an existing gate column or a shared constant.

- **Candidates:** by default, the rating label sets (`knights`, `mod_confirmed`, `mod_locked`), each read in bounded
  primary-key windows and joined in node; `mod_locked` takes the newest `--locked-limit` images by moderator rating
  activity (the most recently ruled, not the newest images). `--candidates` takes one SELECT with an `"imageId"` column, read through a cursor one `--batch` page per
  FETCH, so it must stream (each FETCH is its own capped statement); its other columns pass through to `export.csv`.
- **Cap:** every statement runs under `SET LOCAL statement_timeout` (`--statement-timeout-ms`, default 30000).
- **Batches:** all batches run in one REPEATABLE READ READ ONLY transaction, `--batch` images per statement.
  `--max-batches` is a pilot: its audit is marked incomplete and rating-head refuses it. The real run starts again
  in a new `--out`, so every row comes from one snapshot.
- **Role:** the role must be able to read `"KnightsImageGate"`.
- **Outputs:** `audit.csv`, `export.csv` (kept images, plus `splitKey`), `meta.json` (the view's definition hash,
  server version, batches) and `manifest.json` (path, sha256 and row count of each output, and the directory).

### Audit

Each line of `audit.csv` is one exclusion leg. The skill-check legs (`gate:*`) are compiled from the same definitions
as the view; the others come from the shared CSAM, held and withheld SQL. For each leg the audit gives:

- the number of dropped images it matches;
- the lowest such id, as the control;
- `leaked`, the number of kept images it matches.

`leaked` must be 0 on every `exclusion` leg. On the legs that are themselves keep terms (the four ruled skill-check
legs, the two tag legs, `no_image_row`) it is 0 by construction; on the others it checks the database's view
against this repo's definitions. Otherwise `export.ts` exits 2 and the export must not be used. `info` legs
(`gate:prompt-flag`, `gate:uploader-banned-or-muted`, `not_servable`) are not excluded and are reported for their n. A leg with no dropped
images has no control id; report it as "no instance to prove".

Positive control for the leak check: run `--control-weak-gate --out <other dir>` on the same candidates. It keeps on
`sweepServable` and writes `audit.csv` only. Its `leaked` column must go above 0 on any stricter leg that has instances.

## 2. Vectors (Qdrant)

```bash
QDRANT_URL=... QDRANT_API_KEY=... node scripts/mod-v3/fetch-vectors.mjs --labels <dir>/export.csv --out <dir>/vectors \
  [--batch 256] [--concurrency 1] [--max-batches N] [--resume]
```

These reads come from Qdrant's on-disk vectors and compete with live search. Pilot `--max-batches 1` while someone
watches search p99, then continue with `--resume` (vectors carry no snapshot). The script requests vectors only (`with_payload: false`).

## 3. Rating head

```bash
node scripts/mod-v3/rating-head.mjs --audit <dir>/audit.csv --labels <dir>/export.csv --vectors <dir>/vectors --out <dir>/head
node scripts/mod-v3/rating-head.mjs ... --out <dir>/head-shuffled --shuffle-train-labels   # must fall to base rate
```

- **Checks before training:** each check exits 1 on failure:
  - every leg has `leaked` = 0;
  - no dropped control id is in the export;
  - the kept control id is in the export;
  - the export's image count equals the audit's kept count.
- **Held out:** every image a moderator rated or reviewed, plus one `splitKey` group (pHash, else contentHash, else id) in five.
- **Head:** a multinomial logistic probe that takes the argmax.
- **Baseline:** the image's level before the verdict (`resolvedFromLevel`). The `mod_locked` set has no recorded
  pre-ruling level, so it reports none unless `--tag-levels` is given.
- **Tag-level proxy (optional):** `DATABASE_URL=<replica> node scripts/mod-v3/tag-levels.mjs --labels <dir>/export.csv
--out <dir>/tag-levels` recomputes each image's level from its machine tags (read-only) and prints coverage,
  agreement with the recorded level on `knights`, and a control id per set. Pass
  `--tag-levels <dir>/tag-levels/tag-levels.csv [--tag-variant tagLevel|tagLevelEnabled]` to rating-head: it becomes
  the `mod_locked` baseline, adds `knights_heldout_tag` (the same ids as `knights_heldout`, against the proxy) and
  reports `keepHeadOnLocked`: `inconclusive` unless the proxy agrees with `resolvedFromLevel` on `knights` rows at
  0.80 or better (`proxyValidity`), with `lockedCoverage`. `keepHead` is unchanged. Add the tag-levels manifest to the deletion step.

## 3b. v2 rater (optional)

```bash
DATABASE_URL=<replica> ORCHESTRATOR_ENDPOINT=<url> pnpm exec tsx scripts/mod-v3/rate-v2.ts --labels <dir>/export.csv \
  --out <dir>/v2 --token-env <NAME> [--steps 50] [--max-workflows N] [--sleep-ms N] [--dry-run]
node scripts/mod-v3/rating-head.mjs ... --v2-levels <dir>/v2/v2.csv --v2-map <map.json> --v2-map-sha256 <hex>
```

- `rate-v2.ts` scores the `mod_locked` ids on the v2 rater: imageScanning steps on the internal pool, no callback
  (`--dry-run` prints the body), polled until done. It reads only each image's url on the replica and writes the
  raw axes to `v2.csv`; a stopped run resumes from it.
- The map from axes to site levels is kept off the repo. rating-head exits 1 before reading any v2 score unless its
  sha256 matches `--v2-map-sha256`. It adds `mod_locked_v2` and a coarse mature/not comparison (`report.v2`).
- Add `v2/manifest.json` and the map file to the deletion step.

## 4. Deletion

Copy every `manifest.json` out of the export directory and delete the directory. Then run
`node scripts/mod-v3/manifest.mjs absent <manifests…>`, which exits 0 only when every listed path is gone.

Results, weights and exports stay on the machine that ran them. Do not commit them.
