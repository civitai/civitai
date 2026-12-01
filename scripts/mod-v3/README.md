# Mod v3 offline training export

Builds an offline training export: image ids, labels and stored wemm-2b vectors. It never reads image bytes,
urls or prompts. It reads a replica and Qdrant, and it writes only local files.

## 1. Generate the SQL

```bash
pnpm exec tsx scripts/mod-v3/export-sql.ts --out <dir> \
  [--candidates <file.sql>] [--locked-limit N] [--exclude-tag-ids-file <path>]
```

- **Default candidates:** the rating label sets. `knights` is the settled Knights verdict. `mod_confirmed` is an
  Inquisitor review that two moderators confirmed. `mod_locked` is a level a moderator set by hand, most recent first,
  capped by `--locked-limit` (default 50000).
- **Your own candidates:** `--candidates` takes one SELECT with an `"imageId"` column. Its other columns pass through
  to the export.
- **Tag list:** `--exclude-tag-ids-file` lists integer tag ids, one per line. Keep the file out of the repo.
- **Output:** `audit.sql` prints a dropped-image count and one control id for each exclusion leg. `export.sql` prints
  the candidate rows whose image is kept.

An image is kept only when `"KnightsImageGate"."sweepServable"` is true, it has an Image row, and it carries no tag from
the list. The audit legs only attribute each drop to a reason; they never decide what is kept.

## 2. Run it on a replica

```bash
psql "$REPLICA_URL" -X -q --csv -f <dir>/audit.sql  -o <dir>/audit.csv
psql "$REPLICA_URL" -X -q --csv -f <dir>/export.sql -o <dir>/export.csv
```

## 3. Fetch vectors

```bash
QDRANT_URL=... QDRANT_API_KEY=... node scripts/mod-v3/fetch-vectors.mjs --labels <dir>/export.csv --out <dir>/vectors
```

This requests vectors only (`with_payload: false`) from the `images_semantic` alias by default. It prints how many ids
had no point.

## 4. Rating head

```bash
node scripts/mod-v3/rating-head.mjs --audit <dir>/audit.csv --labels <dir>/export.csv --vectors <dir>/vectors --out <dir>/head
node scripts/mod-v3/rating-head.mjs ... --out <dir>/head-shuffled --shuffle-train-labels   # control
```

- **Control check first:** the script stops with exit 1 if any dropped leg's control id is in the export, or if the
  kept control id is missing.
- **Split:** every image with a moderator label is held out, plus one in five Knights-only images, chosen by id hash.
- **Head:** a multinomial logistic probe that takes the argmax.
- **Report:** `report.json` gives n and accuracy for each held-out set, for the probe and for the scanner level on the
  same ids.
- **Shuffled control:** the `--shuffle-train-labels` run must fall to the base rate.

Results, weights and exports stay on the machine that ran them. Do not commit them.
