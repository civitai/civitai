-- conn_fp: the connector reads hold and moderation state, not label values.
-- TextScanHold drops "label"; EntityModeration replaces "triggeredLabels" with "hasLabels".
-- CREATE OR REPLACE VIEW cannot drop a column, so both views are dropped and recreated. A dropped view
-- loses its grants: apply this together with infra's re-grant to the connector's role, in one transaction.
-- Re-runnable.

DROP VIEW IF EXISTS conn_fp."TextScanHold";
CREATE VIEW conn_fp."TextScanHold" WITH (security_barrier = true) AS
SELECT h."entityType", h."entityId", h."status"
FROM public."TextScanHold" h
WHERE h."entityType" = 'CommentV3'
  AND h."entityId" IN (SELECT c."id" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');

DROP VIEW IF EXISTS conn_fp."EntityModeration";
CREATE VIEW conn_fp."EntityModeration" WITH (security_barrier = true) AS
SELECT m."entityType", m."entityId", m."status",
  coalesce(cardinality(m."triggeredLabels"), 0) > 0 AS "hasLabels", m."contentHash"
FROM public."EntityModeration" m
WHERE m."entityType" = 'CommentV3'
  AND m."entityId" IN (SELECT c."id" FROM public."CommentV3" c WHERE c."entityType" = 'featurePage');
