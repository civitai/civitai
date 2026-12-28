-- conn_fp: the read surface of the data platform's Feature Pages connector. Each view keeps the name
-- and columns of the site table it reads, limited to Feature Pages comments and what they reference,
-- so the connector reads these instead of the site tables.
--
-- Its own schema, outside Prisma: the drift guard reads `public` only. Apply as the owner of the site
-- tables: the views run with their owner's rights. Grants to the connector's role are managed by infra,
-- not here. security_barrier: a reader's own conditions run only on rows a view returns.
--
-- Plain CREATE OR REPLACE VIEW statements: no table lock beyond catalog updates, safe to re-run.
-- A later migration that drops or retypes a column listed here must drop or replace its view first.

CREATE SCHEMA IF NOT EXISTS conn_fp;

CREATE OR REPLACE VIEW conn_fp."CommentV3" WITH (security_barrier = true) AS
SELECT c."id", c."entityType", c."entityId", c."userId", c."content", c."createdAt", c."deletedAt",
  c."tosViolation", c."hidden"
FROM public."CommentV3" c
WHERE c."entityType" = 'featurePage';

CREATE OR REPLACE VIEW conn_fp."User" WITH (security_barrier = true) AS
SELECT u."id", u."username", u."deletedAt", u."bannedAt", u."muted"
FROM public."User" u
WHERE u."id" IN (SELECT c."userId" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');

CREATE OR REPLACE VIEW conn_fp."TextScanHold" WITH (security_barrier = true) AS
SELECT h."entityType", h."entityId", h."label", h."status"
FROM public."TextScanHold" h
WHERE h."entityType" = 'CommentV3'
  AND h."entityId" IN (SELECT c."id" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');

CREATE OR REPLACE VIEW conn_fp."EntityModeration" WITH (security_barrier = true) AS
SELECT m."entityType", m."entityId", m."status", m."triggeredLabels", m."contentHash"
FROM public."EntityModeration" m
WHERE m."entityType" = 'CommentV3'
  AND m."entityId" IN (SELECT c."id" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');

-- Feature Pages tables: every row is in scope.
CREATE OR REPLACE VIEW conn_fp."FeaturePageCommentMirror" WITH (security_barrier = true) AS
SELECT "commentId", "goneCause", "version", "removeWantedAt", "liftGrantedVersion", "scanClearVersion"
FROM public."FeaturePageCommentMirror";

CREATE OR REPLACE VIEW conn_fp."FeaturePageTopic" WITH (security_barrier = true) AS
SELECT "id", "urn"
FROM public."FeaturePageTopic";

CREATE OR REPLACE VIEW conn_fp."FeaturePageAuthorErasure" WITH (security_barrier = true) AS
SELECT "userId"
FROM public."FeaturePageAuthorErasure";
