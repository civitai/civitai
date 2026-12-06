/**
 * Cases for the moderator-view rule (`moderatorWithheldSql`) that every suite reading it runs
 * against its own route: rows that share the target's url, and the post-text and article holds.
 * Each `mark` is plain SQL for a PGlite whose schema includes `CSAM_LINK_TABLES_SQL`;
 * `csamCaseCleanupSql` removes what any case wrote and clears the target's post. The
 * `restricts: false` cases pin the ruling in civitai/civitai#10377.
 */

import { CSAM_HOLD_POST_UNPUBLISH_REASON } from '../held-url';
import { csamReportListingSql } from '../csam-report-listing-harness';

/** The tables these cases write that the older suite schemas lack. */
export const CSAM_LINK_TABLES_SQL = `
CREATE TABLE "PostText" (id INTEGER PRIMARY KEY, "postId" INTEGER NOT NULL, "csamHeld" BOOLEAN NOT NULL DEFAULT false);
CREATE TABLE "Article" (id INTEGER PRIMARY KEY, "coverId" INTEGER, "bannerId" INTEGER);
CREATE TABLE "ImageConnection" ("imageId" INTEGER NOT NULL, "entityId" INTEGER NOT NULL, "entityType" TEXT NOT NULL);
CREATE TABLE "ServiceOffering" (id INTEGER PRIMARY KEY, "coverImageId" INTEGER);
CREATE TABLE "UserProfile" ("userId" INTEGER PRIMARY KEY, "coverImageId" INTEGER, "sfwCoverImageId" INTEGER);
CREATE TABLE "EntityModeration" ("entityType" TEXT NOT NULL, "entityId" INTEGER NOT NULL, status TEXT NOT NULL, "triggeredLabels" TEXT[] NOT NULL DEFAULT '{}', result JSONB);
`;

/** The tables `moderatorWithheldSql` reads besides "Image" and `CSAM_LINK_TABLES_SQL`'s, for a
 *  suite that brings its own "Image". */
export const WITHHELD_TABLES_SQL = `
CREATE TABLE "Post" (id int PRIMARY KEY, metadata jsonb, "modelVersionId" int, "userId" int, "publishedAt" timestamp);
CREATE TABLE "ModelVersion" (id int PRIMARY KEY, meta jsonb, "modelId" int);
CREATE TABLE "Model" (id int PRIMARY KEY, meta jsonb);
CREATE TABLE "User" (id int PRIMARY KEY, meta jsonb);
CREATE TABLE "ImageCdnModeratorDelete" ("imageId" int PRIMARY KEY, url text, "userId" int, "csamReview" boolean);
CREATE TABLE "BlockedImage" (hash bigint, reason text);
CREATE TABLE "ScanLabelItem" (id int PRIMARY KEY, "imageId" int, "voidReason" text);
CREATE TABLE "ScanLabelFlag" ("itemId" int, snapshot jsonb);
CREATE TABLE "ScanLabelVote" ("itemId" int, reason text);
CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, details jsonb, images jsonb, "reportSentAt" timestamp);
CREATE TABLE "TextScanHold" (id SERIAL PRIMARY KEY, "entityType" TEXT NOT NULL, "entityId" INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL, "textHash" TEXT, meta JSONB);
CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean NOT NULL DEFAULT false);
-- An outright retraction by default; an upgraded deny sets "deniedAt" earlier.
CREATE TABLE "ImageCdnAccess" (url text PRIMARY KEY, state text NOT NULL, "deniedAt" timestamptz NOT NULL DEFAULT now(), "retractedAt" timestamptz DEFAULT now());
CREATE TABLE "ImageCdnShopTakedown" (url text, "shopItemId" int, "userId" int);
${csamReportListingSql()}
`;

/** The same tables for a suite that brings its own schema: each created where it is missing, and
 *  the columns the rule reads added where the suite's own table lacks them. */
export const WITHHELD_RULE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS "PostText" (id INTEGER PRIMARY KEY, "postId" INTEGER NOT NULL, "csamHeld" BOOLEAN NOT NULL DEFAULT false);
ALTER TABLE "PostText" ADD COLUMN IF NOT EXISTS "postId" INTEGER NOT NULL, ADD COLUMN IF NOT EXISTS "csamHeld" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS "Article" (id INTEGER PRIMARY KEY, "coverId" INTEGER, "bannerId" INTEGER);
ALTER TABLE "Article" ADD COLUMN IF NOT EXISTS "coverId" INTEGER, ADD COLUMN IF NOT EXISTS "bannerId" INTEGER;
CREATE TABLE IF NOT EXISTS "ImageConnection" ("imageId" INTEGER NOT NULL, "entityId" INTEGER NOT NULL, "entityType" TEXT NOT NULL);
ALTER TABLE "ImageConnection" ADD COLUMN IF NOT EXISTS "imageId" INTEGER NOT NULL, ADD COLUMN IF NOT EXISTS "entityId" INTEGER NOT NULL, ADD COLUMN IF NOT EXISTS "entityType" TEXT NOT NULL;
CREATE TABLE IF NOT EXISTS "ServiceOffering" (id INTEGER PRIMARY KEY, "coverImageId" INTEGER);
ALTER TABLE "ServiceOffering" ADD COLUMN IF NOT EXISTS "coverImageId" INTEGER;
CREATE TABLE IF NOT EXISTS "UserProfile" ("userId" INTEGER PRIMARY KEY, "coverImageId" INTEGER, "sfwCoverImageId" INTEGER);
ALTER TABLE "UserProfile" ADD COLUMN IF NOT EXISTS "userId" INTEGER, ADD COLUMN IF NOT EXISTS "coverImageId" INTEGER, ADD COLUMN IF NOT EXISTS "sfwCoverImageId" INTEGER;
CREATE TABLE IF NOT EXISTS "EntityModeration" ("entityType" TEXT NOT NULL, "entityId" INTEGER NOT NULL, status TEXT NOT NULL, "triggeredLabels" TEXT[] NOT NULL DEFAULT '{}', result JSONB);
ALTER TABLE "EntityModeration" ADD COLUMN IF NOT EXISTS "entityType" TEXT NOT NULL, ADD COLUMN IF NOT EXISTS "entityId" INTEGER NOT NULL, ADD COLUMN IF NOT EXISTS status TEXT NOT NULL, ADD COLUMN IF NOT EXISTS "triggeredLabels" TEXT[] NOT NULL DEFAULT '{}', ADD COLUMN IF NOT EXISTS result JSONB;
CREATE TABLE IF NOT EXISTS "Post" (id int PRIMARY KEY, metadata jsonb, "modelVersionId" int, "userId" int, "publishedAt" timestamp);
ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS metadata jsonb, ADD COLUMN IF NOT EXISTS "modelVersionId" int, ADD COLUMN IF NOT EXISTS "userId" int, ADD COLUMN IF NOT EXISTS "publishedAt" timestamp;
CREATE TABLE IF NOT EXISTS "ModelVersion" (id int PRIMARY KEY, meta jsonb, "modelId" int);
ALTER TABLE "ModelVersion" ADD COLUMN IF NOT EXISTS meta jsonb, ADD COLUMN IF NOT EXISTS "modelId" int;
CREATE TABLE IF NOT EXISTS "Model" (id int PRIMARY KEY, meta jsonb);
ALTER TABLE "Model" ADD COLUMN IF NOT EXISTS meta jsonb;
CREATE TABLE IF NOT EXISTS "User" (id int PRIMARY KEY, meta jsonb);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS meta jsonb;
CREATE TABLE IF NOT EXISTS "ImageCdnModeratorDelete" ("imageId" int PRIMARY KEY, url text, "userId" int, "csamReview" boolean);
ALTER TABLE "ImageCdnModeratorDelete" ADD COLUMN IF NOT EXISTS "imageId" int, ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS "userId" int, ADD COLUMN IF NOT EXISTS "csamReview" boolean;
CREATE TABLE IF NOT EXISTS "BlockedImage" (hash bigint, reason text);
ALTER TABLE "BlockedImage" ADD COLUMN IF NOT EXISTS hash bigint, ADD COLUMN IF NOT EXISTS reason text;
CREATE TABLE IF NOT EXISTS "ScanLabelItem" (id int PRIMARY KEY, "imageId" int, "voidReason" text);
ALTER TABLE "ScanLabelItem" ADD COLUMN IF NOT EXISTS "imageId" int, ADD COLUMN IF NOT EXISTS "voidReason" text;
CREATE TABLE IF NOT EXISTS "ScanLabelFlag" ("itemId" int, snapshot jsonb);
ALTER TABLE "ScanLabelFlag" ADD COLUMN IF NOT EXISTS "itemId" int, ADD COLUMN IF NOT EXISTS snapshot jsonb;
CREATE TABLE IF NOT EXISTS "ScanLabelVote" ("itemId" int, reason text);
ALTER TABLE "ScanLabelVote" ADD COLUMN IF NOT EXISTS "itemId" int, ADD COLUMN IF NOT EXISTS reason text;
CREATE TABLE IF NOT EXISTS "CsamReport" (id serial PRIMARY KEY, "userId" int, details jsonb, images jsonb, "reportSentAt" timestamp);
ALTER TABLE "CsamReport" ADD COLUMN IF NOT EXISTS "userId" int, ADD COLUMN IF NOT EXISTS details jsonb, ADD COLUMN IF NOT EXISTS images jsonb, ADD COLUMN IF NOT EXISTS "reportSentAt" timestamp;
CREATE TABLE IF NOT EXISTS "TextScanHold" (id SERIAL PRIMARY KEY, "entityType" TEXT NOT NULL, "entityId" INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL, "textHash" TEXT, meta JSONB);
ALTER TABLE "TextScanHold" ADD COLUMN IF NOT EXISTS "entityType" TEXT NOT NULL, ADD COLUMN IF NOT EXISTS "entityId" INTEGER NOT NULL, ADD COLUMN IF NOT EXISTS label TEXT NOT NULL, ADD COLUMN IF NOT EXISTS status TEXT NOT NULL, ADD COLUMN IF NOT EXISTS "textHash" TEXT, ADD COLUMN IF NOT EXISTS meta JSONB;
CREATE TABLE IF NOT EXISTS "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean NOT NULL DEFAULT false);
ALTER TABLE "TagsOnImageDetails" ADD COLUMN IF NOT EXISTS "imageId" int, ADD COLUMN IF NOT EXISTS "tagId" int, ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS "ImageCdnAccess" (url text PRIMARY KEY, state text NOT NULL, "deniedAt" timestamptz NOT NULL DEFAULT now(), "retractedAt" timestamptz DEFAULT now());
ALTER TABLE "ImageCdnAccess" ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS state text NOT NULL, ADD COLUMN IF NOT EXISTS "deniedAt" timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS "retractedAt" timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS "ImageCdnShopTakedown" (url text, "shopItemId" int, "userId" int);
ALTER TABLE "ImageCdnShopTakedown" ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS "shopItemId" int, ADD COLUMN IF NOT EXISTS "userId" int;
ALTER TABLE IF EXISTS "Image" ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS "pHash" bigint;
${csamReportListingSql()}
`;

/** `WITHHELD_RULE_TABLES_SQL` for a suite whose "Image" exists already, with one url per row unless
 *  a test sets one, so no row is another's url sibling. */
export const WITHHELD_RULE_ON_IMAGE_SQL = `
${WITHHELD_RULE_TABLES_SQL}
CREATE FUNCTION image_default_url() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN NEW.url := COALESCE(NEW.url, 'img-' || NEW.id); RETURN NEW; END $$;
CREATE TRIGGER image_default_url BEFORE INSERT ON "Image"
  FOR EACH ROW EXECUTE FUNCTION image_default_url();
`;

/** The whole withheld rule over an empty "Image", for a suite that only needs nothing withheld. */
export const NOTHING_WITHHELD_SQL = `
${CSAM_LINK_TABLES_SQL}
${WITHHELD_TABLES_SQL}
CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL, ingestion text, "needsReview" text,
  "blockedFor" text, "userId" int, "pHash" bigint, "postId" int);
`;

const SIBLING = 990900001;
const SIBLING_OWNER = 990910001;
const POST = 990920001;
const VERSION = 990930001;
const MODEL = 990940001;
const TEXT = 990950001;
const ARTICLE = 990960001;
const ITEM = 990970001;
const HASH = 990980001;
const OFFERING = 990990001;
const PROFILE_USER = 990910002;
const OTHER_IMAGE = 990900002;
const REPORTED_USER = 990910003;
/** Marks the reports a case writes, so the cleanup removes only those. */
const CASE_DETAILS = '{"case": "csam-restriction"}';

type Target = { id: number; url: string };
/** `held`: the case makes the target held media (`heldImageSql`), served only through a held leg.
 *  `csamRestricted`: what the review batch's rule (`csamRestrictedSql`) decides, where it differs
 *  from `restricts` (civitai/civitai#10377). */
export type CsamCase = {
  label: string;
  restricts: boolean;
  csamRestricted?: boolean;
  held?: true;
  mark: (target: Target) => string;
};

const sibling = (t: Target, columns: Record<string, string | number> = {}) => {
  const row: Record<string, string | number> = {
    id: SIBLING,
    url: `'${t.url}'`,
    userId: SIBLING_OWNER,
    ingestion: "'Scanned'",
    ...columns,
  };
  return `INSERT INTO "Image" (${Object.keys(row)
    .map((c) => `"${c}"`)
    .join(', ')})
    VALUES (${Object.values(row).join(', ')});`;
};
const hold = (entityType: string, entityId: number, status: string, label = 'csam') =>
  `INSERT INTO "TextScanHold" ("entityType", "entityId", label, status) VALUES ('${entityType}', ${entityId}, '${label}', '${status}');`;
const post = `INSERT INTO "Post" (id, metadata, "modelVersionId") VALUES (${POST}, '{}', NULL);`;
const ownPost = (t: Target) => `${post} UPDATE "Image" SET "postId" = ${POST} WHERE id = ${t.id};`;
const postText = (csamHeld = false) =>
  `INSERT INTO "PostText" (id, "postId", "csamHeld") VALUES (${TEXT}, ${POST}, ${csamHeld});`;
const item = (imageId: number) =>
  `INSERT INTO "ScanLabelItem" (id, "imageId", "voidReason") VALUES (${ITEM}, ${imageId}, NULL);`;
const ban = (reasonCode: string) =>
  `INSERT INTO "User" (id, meta) VALUES (${SIBLING_OWNER}, '{"banDetails": {"reasonCode": "${reasonCode}"}}');`;

export const CSAM_RESTRICTION_CASES: CsamCase[] = [
  // Rows sharing the target's url.
  {
    label: 'a row on its url blocked as CSAM',
    restricts: true,
    mark: (t) => sibling(t, { ingestion: "'Blocked'", blockedFor: "'CSAM'" }),
  },
  {
    label: 'a row on its url with a CSAM hash',
    restricts: true,
    mark: (t) =>
      `${sibling(t, {
        pHash: HASH,
      })} INSERT INTO "BlockedImage" (hash, reason) VALUES (${HASH}, 'CSAM');`,
  },
  {
    label: 'a row on its url whose label item is on a csam hold',
    restricts: false,
    csamRestricted: true,
    mark: (t) =>
      `${sibling(
        t
      )} INSERT INTO "ScanLabelItem" (id, "imageId", "voidReason") VALUES (${ITEM}, ${SIBLING}, 'csam-hold');`,
  },
  {
    // An automated review flag is a signal for review, not a CSAM mark.
    label: 'a row on its url with only an automated review flag',
    restricts: false,
    csamRestricted: true,
    mark: (t) =>
      `${sibling(t)} ${item(
        SIBLING
      )} INSERT INTO "ScanLabelFlag" ("itemId", snapshot) VALUES (${ITEM}, '{"csam": "true"}');`,
  },
  {
    label: 'a row on its url with a csam vote',
    restricts: true,
    mark: (t) =>
      `${sibling(t)} ${item(
        SIBLING
      )} INSERT INTO "ScanLabelVote" ("itemId", reason) VALUES (${ITEM}, 'csam-realistic');`,
  },
  {
    label: 'a row on its url whose owner is banned for minor safety',
    restricts: false,
    mark: (t) => `${sibling(t)} ${ban('SexualMinor')}`,
  },
  {
    label: 'a row on its url whose post is on an undecided csam hold',
    restricts: false,
    mark: (t) => `${post} ${sibling(t, { postId: POST })} ${hold('Post', POST, 'Pending')}`,
  },
  {
    label: 'a row on its url whose model is on a confirmed csam hold',
    restricts: false,
    mark: (t) => `
      INSERT INTO "ModelVersion" (id, meta, "modelId") VALUES (${VERSION}, '{}', ${MODEL});
      INSERT INTO "Post" (id, metadata, "modelVersionId") VALUES (${POST}, '{}', ${VERSION});
      ${sibling(t, { postId: POST })} ${hold('Model', MODEL, 'Confirmed')}`,
  },
  {
    label: "a row on its url whose post's text is on a csam hold",
    restricts: false,
    mark: (t) =>
      `${post} ${postText()} ${sibling(t, { postId: POST })} ${hold('PostText', TEXT, 'Pending')}`,
  },
  {
    label: 'a row on its url that is the cover of an article on a csam hold',
    restricts: false,
    mark: (t) => `${sibling(t)}
      INSERT INTO "Article" (id, "coverId") VALUES (${ARTICLE}, ${SIBLING}); ${hold(
      'Article',
      ARTICLE,
      'Confirmed'
    )}`,
  },
  {
    label: 'a row on its url whose post hold is dismissed',
    restricts: false,
    mark: (t) => `${post} ${sibling(t, { postId: POST })} ${hold('Post', POST, 'Dismissed')}`,
  },
  {
    label: "a row on its url whose post's text hold is dismissed",
    restricts: false,
    mark: (t) =>
      `${post} ${postText()} ${sibling(t, { postId: POST })} ${hold(
        'PostText',
        TEXT,
        'Dismissed'
      )}`,
  },
  {
    label: 'a row on its url with only minor flags',
    restricts: false,
    mark: (t) => sibling(t, { minor: 'true', needsReview: "'minor'" }),
  },
  {
    label: 'a row on its url with only a minor vote',
    restricts: false,
    mark: (t) =>
      `${sibling(t)} ${item(
        SIBLING
      )} INSERT INTO "ScanLabelVote" ("itemId", reason) VALUES (${ITEM}, 'minor-other');`,
  },
  {
    label: 'a row on its url whose owner is banned for another reason',
    restricts: false,
    mark: (t) => `${sibling(t)} ${ban('Other')}`,
  },
  {
    label: 'a row on its url blocked with no reason',
    restricts: false,
    mark: (t) => sibling(t, { ingestion: "'Blocked'", blockedFor: 'NULL' }),
  },
  {
    label: 'a row on its url with a block reason not known to be routine',
    restricts: false,
    csamRestricted: true,
    mark: (t) => sibling(t, { ingestion: "'Blocked'", blockedFor: "'unlisted'" }),
  },
  {
    label: 'a row on its url with a routine block reason',
    restricts: false,
    mark: (t) => sibling(t, { ingestion: "'Blocked'", blockedFor: "'moderated'" }),
  },
  // The image's own post text, articles, service offerings and profiles.
  {
    label: "its post's text on a confirmed csam hold",
    restricts: false,
    mark: (t) => `${ownPost(t)} ${postText()} ${hold('PostText', TEXT, 'Confirmed')}`,
  },
  {
    label: "its post's text held for CSAM",
    restricts: false,
    mark: (t) => `${ownPost(t)} ${postText(true)}`,
  },
  {
    label: 'the cover of an article on an undecided csam hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "Article" (id, "coverId") VALUES (${ARTICLE}, ${t.id}); ${hold(
        'Article',
        ARTICLE,
        'Pending'
      )}`,
  },
  {
    label: 'the banner of an article on a csam hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "Article" (id, "bannerId") VALUES (${ARTICLE}, ${t.id}); ${hold(
        'Article',
        ARTICLE,
        'Confirmed'
      )}`,
  },
  {
    label: 'an image in an article on a csam hold',
    restricts: false,
    mark: (t) => `
      INSERT INTO "Article" (id) VALUES (${ARTICLE});
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${
        t.id
      }, ${ARTICLE}, 'Article');
      ${hold('Article', ARTICLE, 'Pending')}`,
  },
  {
    label: "its post's text on a dismissed csam hold",
    restricts: false,
    mark: (t) => `${ownPost(t)} ${postText()} ${hold('PostText', TEXT, 'Dismissed')}`,
  },
  {
    label: "its post's text on a hold for another label",
    restricts: false,
    mark: (t) => `${ownPost(t)} ${postText()} ${hold('PostText', TEXT, 'Confirmed', 'other')}`,
  },
  {
    label: "another post's text on a csam hold",
    restricts: false,
    mark: (t) =>
      `${ownPost(t)} INSERT INTO "PostText" (id, "postId") VALUES (${TEXT}, ${POST + 1}); ${hold(
        'PostText',
        TEXT,
        'Confirmed'
      )}`,
  },
  {
    label: 'the cover of an article whose csam hold is dismissed',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "Article" (id, "coverId") VALUES (${ARTICLE}, ${t.id}); ${hold(
        'Article',
        ARTICLE,
        'Dismissed'
      )}`,
  },
  {
    label: "an image connected to another entity with the held article's id",
    restricts: false,
    mark: (t) => `
      INSERT INTO "Article" (id) VALUES (${ARTICLE});
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${
        t.id
      }, ${ARTICLE}, 'Bounty');
      ${hold('Article', ARTICLE, 'Confirmed')}`,
  },
  {
    label: 'another image in an article on a csam hold',
    restricts: false,
    mark: () => `
      INSERT INTO "Article" (id) VALUES (${ARTICLE});
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${OTHER_IMAGE}, ${ARTICLE}, 'Article');
      ${hold('Article', ARTICLE, 'Confirmed')}`,
  },
  {
    label: "the cover of an article, and a csam hold on a post with the article's id",
    restricts: false,
    mark: (t) =>
      `INSERT INTO "Article" (id, "coverId") VALUES (${ARTICLE}, ${t.id}); ${hold(
        'Post',
        ARTICLE,
        'Confirmed'
      )}`,
  },
  {
    label: "its post's text, and a csam hold on a post with the text's id",
    restricts: false,
    mark: (t) => `${ownPost(t)} ${postText()} ${hold('Post', TEXT, 'Confirmed')}`,
  },
  {
    label: 'the cover of a service offering on a csam hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ServiceOffering" (id, "coverImageId") VALUES (${OFFERING}, ${t.id}); ${hold(
        'ServiceOffering',
        OFFERING,
        'Pending'
      )}`,
  },
  {
    label: 'the cover of a service offering whose csam hold is dismissed',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ServiceOffering" (id, "coverImageId") VALUES (${OFFERING}, ${t.id}); ${hold(
        'ServiceOffering',
        OFFERING,
        'Dismissed'
      )}`,
  },
  {
    label: 'the cover of a profile on a csam hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "UserProfile" ("userId", "coverImageId") VALUES (${PROFILE_USER}, ${
        t.id
      }); ${hold('UserProfile', PROFILE_USER, 'Confirmed')}`,
  },
  {
    label: 'the SFW cover of a profile on a csam hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "UserProfile" ("userId", "sfwCoverImageId") VALUES (${PROFILE_USER}, ${
        t.id
      }); ${hold('UserProfile', PROFILE_USER, 'Pending')}`,
  },
  {
    label: 'the cover of a service offering whose csam verdict has no hold yet',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ServiceOffering" (id, "coverImageId") VALUES (${OFFERING}, ${t.id});
       INSERT INTO "EntityModeration" ("entityType", "entityId", status, "triggeredLabels", result)
       VALUES ('ServiceOffering', ${OFFERING}, 'Succeeded', '{csam}', '{"textHash": "h1"}');`,
  },
  {
    label: 'the cover of a service offering whose csam verdict a moderator dismissed',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ServiceOffering" (id, "coverImageId") VALUES (${OFFERING}, ${t.id});
       INSERT INTO "EntityModeration" ("entityType", "entityId", status, "triggeredLabels", result)
       VALUES ('ServiceOffering', ${OFFERING}, 'Succeeded', '{csam}', '{"textHash": "h1"}');
       INSERT INTO "TextScanHold" ("entityType", "entityId", label, status, "textHash")
       VALUES ('ServiceOffering', ${OFFERING}, 'csam', 'Dismissed', 'h1');`,
  },
  {
    label: "the cover of a profile, and a csam hold on a service offering with the user's id",
    restricts: false,
    mark: (t) =>
      `INSERT INTO "UserProfile" ("userId", "coverImageId") VALUES (${PROFILE_USER}, ${
        t.id
      }); ${hold('ServiceOffering', PROFILE_USER, 'Confirmed')}`,
  },
  {
    label: "the cover of a service offering, and a csam hold on a profile with the offering's id",
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ServiceOffering" (id, "coverImageId") VALUES (${OFFERING}, ${t.id}); ${hold(
        'UserProfile',
        OFFERING,
        'Confirmed'
      )}`,
  },
  // Its own label item: a hold or a vote keeps it with the grant, an automated review flag alone does not.
  {
    label: 'its own label item with only an automated review flag',
    restricts: false,
    csamRestricted: true,
    mark: (t) =>
      `${item(
        t.id
      )} INSERT INTO "ScanLabelFlag" ("itemId", snapshot) VALUES (${ITEM}, '{"csam": "true"}');`,
  },
  {
    label: 'its own label item on a csam hold',
    restricts: false,
    csamRestricted: true,
    mark: (t) =>
      `INSERT INTO "ScanLabelItem" (id, "imageId", "voidReason") VALUES (${ITEM}, ${t.id}, 'csam-hold');`,
  },
  {
    label: 'its own label item with a csam vote',
    restricts: true,
    mark: (t) =>
      `${item(
        t.id
      )} INSERT INTO "ScanLabelVote" ("itemId", reason) VALUES (${ITEM}, 'csam-realistic');`,
  },
  // civitai/civitai#10202: item-level CSAM signals stay with the grant; owner, post, model and entity
  // signals do not.
  {
    label: 'its owner named as the subject of a CSAM report',
    restricts: false,
    held: true,
    mark: (t) =>
      `INSERT INTO "CsamReport" ("userId", details, images) SELECT "userId", '${CASE_DETAILS}', '[]' FROM "Image" WHERE id = ${t.id};`,
  },
  {
    label: 'its owner named as the secondary user of a CSAM report',
    restricts: false,
    held: true,
    mark: (t) =>
      `INSERT INTO "CsamReport" ("userId", details, images)
        SELECT ${REPORTED_USER}, '${CASE_DETAILS}'::jsonb || jsonb_build_object('secondaryUserId', "userId"::text), '[]'
        FROM "Image" WHERE id = ${t.id};`,
  },
  {
    label: 'a row on its url whose owner is named on a CSAM report',
    restricts: false,
    mark: (t) =>
      `${sibling(
        t
      )} INSERT INTO "CsamReport" ("userId", details, images) VALUES (${SIBLING_OWNER}, '${CASE_DETAILS}', '[]');`,
  },
  {
    label: 'its post unpublished by a CSAM text hold',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "Post" (id, metadata, "modelVersionId") VALUES (${POST}, '{"unpublishedReason": "${CSAM_HOLD_POST_UNPUBLISH_REASON}"}', NULL);
        UPDATE "Image" SET "postId" = ${POST} WHERE id = ${t.id};`,
  },
  {
    label: 'a moderator delete on its url with no owner recorded',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview") VALUES (${OTHER_IMAGE}, '${t.url}', NULL, false);`,
  },
  {
    label: 'a shop takedown on its url with no owner recorded',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ImageCdnShopTakedown" (url, "shopItemId", "userId") VALUES ('${t.url}', ${OFFERING}, NULL);`,
  },
  // Item-level marks.
  {
    label: 'a row on its url in the CSAM review queue',
    restricts: true,
    mark: (t) => sibling(t, { needsReview: "'csam'" }),
  },
  {
    label: 'its listing on a CSAM report',
    restricts: true,
    mark: (t) =>
      `INSERT INTO "CsamReport" ("userId", details, images) VALUES (${REPORTED_USER}, '${CASE_DETAILS}', jsonb_build_array(jsonb_build_object('id', ${t.id})));`,
  },
  {
    label: 'a moderator delete on its url flagged for CSAM review',
    restricts: true,
    mark: (t) =>
      `INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview") VALUES (${OTHER_IMAGE}, '${t.url}', ${SIBLING_OWNER}, true);`,
  },
  {
    label: 'a moderator delete on its url not flagged for CSAM review',
    restricts: false,
    mark: (t) =>
      `INSERT INTO "ImageCdnModeratorDelete" ("imageId", url, "userId", "csamReview") VALUES (${OTHER_IMAGE}, '${t.url}', ${SIBLING_OWNER}, false);`,
  },
];

/** Removes every row a case writes, and the target's post. */
export const csamCaseCleanupSql = (t: Target) => `
  DELETE FROM "Image" WHERE id = ${SIBLING};
  UPDATE "Image" SET "postId" = NULL WHERE id = ${t.id};
  DELETE FROM "User" WHERE id = ${SIBLING_OWNER};
  DELETE FROM "Post" WHERE id = ${POST};
  DELETE FROM "ModelVersion" WHERE id = ${VERSION};
  DELETE FROM "PostText" WHERE id = ${TEXT};
  DELETE FROM "Article" WHERE id = ${ARTICLE};
  DELETE FROM "ImageConnection" WHERE "entityId" = ${ARTICLE};
  DELETE FROM "ServiceOffering" WHERE id = ${OFFERING};
  DELETE FROM "EntityModeration" WHERE "entityId" = ${OFFERING};
  DELETE FROM "UserProfile" WHERE "userId" = ${PROFILE_USER};
  DELETE FROM "TextScanHold"
    WHERE "entityId" IN (${POST}, ${MODEL}, ${TEXT}, ${ARTICLE}, ${OFFERING}, ${PROFILE_USER});
  DELETE FROM "ScanLabelFlag" WHERE "itemId" = ${ITEM};
  DELETE FROM "ScanLabelVote" WHERE "itemId" = ${ITEM};
  DELETE FROM "ScanLabelItem" WHERE id = ${ITEM};
  DELETE FROM "BlockedImage" WHERE hash = ${HASH};
  DELETE FROM "CsamReport" WHERE details ->> 'case' = 'csam-restriction';
  DELETE FROM "ImageCdnModeratorDelete" WHERE "imageId" = ${OTHER_IMAGE};
  DELETE FROM "ImageCdnShopTakedown" WHERE "shopItemId" = ${OFFERING};
`;
