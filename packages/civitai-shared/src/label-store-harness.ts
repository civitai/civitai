import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Test harnesses only. The site tables the label store's migration reads, besides "Image" (which each
 * harness defines with the columns its own code reads, plus "userId", "url", "needsReview" and
 * "blockedFor"). IF NOT EXISTS, so a harness that already has a fuller stand-in keeps it.
 */
export const LABEL_STORE_SOURCES = `
CREATE TABLE IF NOT EXISTS "CsamReport" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER,
  "images" JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS "ScanLabelItem" (
  "id" serial PRIMARY KEY,
  "imageId" integer NOT NULL,
  "lane" text NOT NULL DEFAULT 'flagged',
  "status" text NOT NULL DEFAULT 'open',
  "copyState" text,
  "copyKey" text,
  "copiedAt" timestamptz(3),
  "voidReason" text
);
CREATE TABLE IF NOT EXISTS "ScanLabelFlag" (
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
CREATE TABLE IF NOT EXISTS "ScanLabelVote" (
  "itemId" integer NOT NULL REFERENCES "ScanLabelItem"("id") ON DELETE CASCADE,
  "userId" integer NOT NULL,
  "block" boolean NOT NULL,
  "reason" text,
  "reasonComment" text,
  "msOnItem" integer,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("itemId", "userId")
);
CREATE TABLE IF NOT EXISTS "Appeal" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER NOT NULL DEFAULT 0,
  "entityType" TEXT,
  "entityId" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'Pending'
);
CREATE TABLE IF NOT EXISTS "ScanLabelCopyObject" (
  "key" text PRIMARY KEY,
  "itemId" integer NOT NULL,
  "imageId" integer NOT NULL,
  "createdAt" timestamptz(3) NOT NULL DEFAULT now(),
  "withdrawnAt" timestamptz(3),
  "withdrawReason" text
);
CREATE TABLE IF NOT EXISTS "AppealDecisionRecord" (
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

const RELATIVE =
  'packages/civitai-db-schema/prisma/migrations/20261103120000_label_store/migration.sql';

/** Found from the working directory up, not this file's URL: event-engine compiles to CommonJS, where `import.meta` does not. */
function findMigration(): string {
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, RELATIVE);
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) throw new Error(`label-store-harness: ${RELATIVE} not found`);
  }
}

/** Installs the real label store over a database that already has an "Image" table. */
export async function applyLabelStore(db: { exec(sql: string): Promise<unknown> }) {
  await db.exec(LABEL_STORE_SOURCES);
  await db.exec(readFileSync(findMigration(), 'utf8'));
}
