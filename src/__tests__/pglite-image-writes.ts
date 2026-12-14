import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * The withheld rule's tables, plus an "Image" with the columns the moderator image writes set and
 * match on, for a suite that runs those writes on PGlite through `pgliteKysely`.
 */
export const IMAGE_WRITE_TABLES_SQL = `
${CSAM_LINK_TABLES_SQL}
${WITHHELD_TABLES_SQL}
ALTER TABLE "User" ADD "bannedAt" timestamp, ADD "deletedAt" timestamp;
-- Block-marker SQL (hasBlockMarkerSql) casts to the enum; text is enough here.
CREATE DOMAIN "ImageIngestionStatus" AS text;
CREATE TABLE "Image" (
  id int PRIMARY KEY, url text NOT NULL DEFAULT 'img', type text NOT NULL DEFAULT 'image',
  ingestion text NOT NULL DEFAULT 'Scanned', "needsReview" text, "blockedFor" text,
  "userId" int NOT NULL DEFAULT 1, "pHash" bigint, "postId" int,
  "nsfwLevel" int NOT NULL DEFAULT 0, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
  metadata jsonb DEFAULT '{}', minor boolean NOT NULL DEFAULT false,
  poi boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
  "scannedAt" timestamp, "createdAt" timestamp NOT NULL DEFAULT now(), "updatedAt" timestamp
);
`;

/** Withholds `id` from a moderator without the grant: a CSAM-blocked image shares its url. */
export const withholdImageSql = (id: number, siblingId = 990000000 + id) => `
  INSERT INTO "Image" (id, url, ingestion, "blockedFor", "nsfwLevel")
  SELECT ${siblingId}, url, 'Blocked', 'CSAM', 32 FROM "Image" WHERE id = ${id}
  ON CONFLICT DO NOTHING;
`;
