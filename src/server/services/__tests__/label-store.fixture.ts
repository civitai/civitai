import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

export const LABEL_STORE_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20261103120000_label_store/migration.sql'
);

/** Redefines `label_store.image_row_excluded`, so every store test runs the live exclusion rule. */
export const CSAM_COMMA_LIST_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20271210120100_csam_comma_list_label_store/migration.sql'
);

/** Redefines `label_store.image_row_excluded` again, to read a bare-id listing too. */
export const SCALAR_LISTING_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20271231210400_csam_scalar_listing_label_store/migration.sql'
);

/** Redefines `label_store.training_examples` to leave out flagged images. */
export const IMAGE_FLAGS_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20271231180000_label_store_image_flags/migration.sql'
);

/** The newest `label_store.training_examples`, with the legs `labelStoreHeldSql` generates. */
export const HELD_LEGS_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20271231210200_label_store_post_owner_holds/migration.sql'
);

/** The V3 allow-list, owners, deletes and feed filters. */
export const V3_SHADOW_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280103120000_label_store_v3_shadow/migration.sql'
);

/** The three migrations that make v3_image_held probe per image. */
export const LISTED_IDS_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108120000_csam_report_listed_ids_idx/migration.sql'
);
export const IMAGE_PHASH_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108120100_image_phash_idx/migration.sql'
);
export const V3_HELD_PROBE_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108120200_label_store_v3_held_probe/migration.sql'
);
/** training_examples, v3_image_held, v3_owner_media_held and image_row_excluded read the listing table. */
export const LISTED_IMAGE_TABLE_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108130200_label_store_listed_image_table/migration.sql'
);
/** v3_owner_media_held and image_row_excluded read the listing table. */
export const LISTED_IMAGE_FUNCTIONS_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108130250_label_store_listed_image_functions/migration.sql'
);

/** training_examples and v3_image_held read a post's hold takedown entry. */
export const POST_HOLD_KEY_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280127120100_label_store_post_hold_key/migration.sql'
);

/** v3_image_held's pHash-twin leg probes the users a CsamReport names through these indexes. */
export const CSAM_REPORT_USER_IDX_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20261227140000_evidence_hold_owner_held_indexes/migration.sql'
);
export const V3_HELD_TWIN_PROBE_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280108120300_label_store_v3_held_twin_probe/migration.sql'
);

/** Re-runnable, so a suite that applies it again after booting the store gets the same table. */
const TEXT_SCAN_HOLD_MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20261016150000_text_scan_hold/migration.sql'
);

/** A hand-written subset of the site tables the label store hooks into. */
const SOURCE_TABLES = `
  CREATE TABLE "Image" (
    "id" integer PRIMARY KEY,
    "userId" integer NOT NULL,
    "url" text NOT NULL,
    "postId" integer,
    "pHash" bigint,
    "meta" jsonb,
    "metadata" jsonb NOT NULL DEFAULT '{}',
    "needsReview" text,
    "blockedFor" text,
    "ingestion" text NOT NULL DEFAULT 'Scanned',
    "nsfwLevel" integer NOT NULL DEFAULT 1,
    "minor" boolean NOT NULL DEFAULT false,
    "acceptableMinor" boolean NOT NULL DEFAULT false,
    "poi" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "CsamReport" (
    "id" serial PRIMARY KEY,
    "userId" integer,
    "images" jsonb NOT NULL DEFAULT '[]',
    "details" jsonb NOT NULL DEFAULT '{}'
  );
  CREATE TABLE "TagsOnImageDetails" (
    "imageId" integer NOT NULL,
    "tagId" integer NOT NULL,
    "disabled" boolean NOT NULL DEFAULT false,
    PRIMARY KEY ("imageId", "tagId")
  );
  CREATE TABLE "BlockedImage" ("hash" bigint PRIMARY KEY, "reason" text NOT NULL);
  CREATE TABLE "ImageCdnModeratorDelete" (
    "imageId" integer PRIMARY KEY,
    "url" text NOT NULL,
    "csamReview" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "Model" (
    "id" integer PRIMARY KEY,
    "minor" boolean NOT NULL DEFAULT false,
    "poi" boolean NOT NULL DEFAULT false,
    "meta" jsonb
  );
  CREATE TABLE "ModelVersion" ("id" integer PRIMARY KEY, "modelId" integer NOT NULL, "meta" jsonb);
  CREATE TABLE "Post" (
    "id" integer PRIMARY KEY,
    "modelVersionId" integer,
    "metadata" jsonb NOT NULL DEFAULT '{}'
  );
  CREATE TABLE "PostText" (
    "id" integer PRIMARY KEY,
    "postId" integer NOT NULL,
    "csamHeld" boolean NOT NULL DEFAULT false
  );
  -- A suite may create "User" with its own columns before booting the store.
  CREATE TABLE IF NOT EXISTS "User" ("id" integer PRIMARY KEY);
  ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "bannedAt" timestamp, ADD COLUMN IF NOT EXISTS "meta" jsonb,
    ADD COLUMN IF NOT EXISTS "deletedAt" timestamp;
  CREATE TABLE "ImageResourceNew" (
    "imageId" integer NOT NULL,
    "modelVersionId" integer NOT NULL,
    PRIMARY KEY ("imageId", "modelVersionId")
  );
  CREATE TABLE "Appeal" ("id" serial PRIMARY KEY, "userId" integer NOT NULL);
  CREATE TABLE "ScanLabelItem" (
    "id" serial PRIMARY KEY,
    "imageId" integer NOT NULL REFERENCES "Image"("id") ON DELETE CASCADE,
    "voidReason" text,
    "copyState" text,
    "copyKey" text,
    "copiedAt" timestamptz(3)
  );
  CREATE TABLE "ScanLabelFlag" (
    "id" serial PRIMARY KEY,
    "itemId" integer NOT NULL REFERENCES "ScanLabelItem"("id") ON DELETE CASCADE,
    "source" text NOT NULL,
    "flaggerVersion" text NOT NULL,
    "reason" text,
    "workflowId" text NOT NULL UNIQUE,
    "flaggedAt" timestamptz(3) NOT NULL,
    "snapshot" jsonb,
    "createdAt" timestamptz(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "ScanLabelVote" (
    "itemId" integer NOT NULL REFERENCES "ScanLabelItem"("id") ON DELETE CASCADE,
    "userId" integer NOT NULL,
    "block" boolean NOT NULL,
    "reason" text,
    "reasonComment" text,
    "msOnItem" integer,
    "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
    PRIMARY KEY ("itemId", "userId")
  );
  CREATE TABLE "ScanLabelCopyObject" (
    "key" text PRIMARY KEY,
    "itemId" integer NOT NULL,
    "imageId" integer NOT NULL,
    "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
    "withdrawnAt" timestamptz(3),
    "withdrawReason" text
  );
  CREATE TABLE "AppealDecisionRecord" (
    "id" bigserial PRIMARY KEY,
    "appealId" integer NOT NULL UNIQUE,
    "imageId" integer NOT NULL,
    "imageUrl" text NOT NULL,
    "pHash" bigint,
    "nsfwLevel" integer NOT NULL,
    "nsfwLevelReason" text,
    "aiNsfwLevel" integer,
    "blockedFor" text,
    "decision" text NOT NULL,
    "decidedAt" timestamptz(3) NOT NULL
  );
`;

export async function bootLabelStore(db: PGlite) {
  await db.exec(SOURCE_TABLES);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(readFileSync(TEXT_SCAN_HOLD_MIGRATION, 'utf8'));
  await db.exec(readFileSync(LABEL_STORE_MIGRATION, 'utf8'));
  await db.exec(readFileSync(CSAM_COMMA_LIST_MIGRATION, 'utf8'));
  await db.exec(readFileSync(SCALAR_LISTING_MIGRATION, 'utf8'));
  await db.exec(readFileSync(IMAGE_FLAGS_MIGRATION, 'utf8'));
  await db.exec(readFileSync(HELD_LEGS_MIGRATION, 'utf8'));
  // exec runs the file as one transaction, which CONCURRENTLY refuses.
  await db.exec(readFileSync(V3_SHADOW_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
  await db.exec(readFileSync(LISTED_IDS_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
  await db.exec(readFileSync(IMAGE_PHASH_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', ''));
  await db.exec(readFileSync(V3_HELD_PROBE_MIGRATION, 'utf8'));
  await db.exec(
    readFileSync(CSAM_REPORT_USER_IDX_MIGRATION, 'utf8').replaceAll(' CONCURRENTLY', '')
  );
  await db.exec(readFileSync(V3_HELD_TWIN_PROBE_MIGRATION, 'utf8'));
  await db.exec(readFileSync(LISTED_IMAGE_TABLE_MIGRATION, 'utf8'));
  await db.exec(readFileSync(LISTED_IMAGE_FUNCTIONS_MIGRATION, 'utf8'));
  await db.exec(readFileSync(POST_HOLD_KEY_MIGRATION, 'utf8'));
}
