-- label_store.training_examples leaves out an image while its row carries a minor or real-person flag or is held for
-- minor or real-person review, and shows it again once that is lifted. Read at query time: nothing is scrubbed or untrained, and consensus is unchanged.
-- The flag rule is `imageNotPersonFlagged` (packages/civitai-db/src/knights.ts), which "KnightsImageGate" also reads;
-- the SQL between the generated markers is `labelStoreImageFlagsSql`'s output (apps/knights), and
-- `label-store-flags.test.ts` fails if this copy differs: regenerate it rather than editing it here.
-- An image subject with no Image row is held back too, since its flags can no longer be read; a subject that is not an
-- image is not.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20261103120000_label_store.
-- Re-runnable. Same columns in the same order, so CREATE OR REPLACE keeps the grants on the view, and
-- pipeline_failures, which selects from it, follows.

CREATE OR REPLACE VIEW label_store.training_examples WITH (security_barrier) AS
SELECT
  s."id" AS "subjectId", s."subjectType", s."subjectId" AS "siteId", s."contentHash", s."pHash",
  CASE WHEN s."bytesExpireAt" > now() THEN s."bytesRef" END AS "bytesRef",
  CASE WHEN s."bytesExpireAt" > now() THEN s."bytesExpireAt" END AS "bytesExpireAt",
  s."snapshot", c."question", c."questionVersion", c."outcome", c."humanLabels", c."agreeing",
  c."unanimous", c."rule", c."modelValue", c."modelRef", c."modelAgrees", c."computedAt"
FROM label_store.consensus c
JOIN label_store.subject s ON s."id" = c."subjectId"
-- Nested CASE, so a subject id outside integer range is never cast.
LEFT JOIN public."Image" img ON img."id" = CASE
  WHEN s."subjectType" = 'image' AND s."subjectId" ~ '^[0-9]{1,10}$' THEN
    CASE WHEN s."subjectId"::bigint <= 2147483647 THEN s."subjectId"::integer END
END
WHERE c."trainable" AND s."excludedAt" IS NULL
  AND COALESCE(
-- generated: labelStoreImageFlagsSql
("img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false)
-- end generated
    AND "img"."needsReview" IS DISTINCT FROM 'minor' AND "img"."needsReview" IS DISTINCT FROM 'poi'
  , s."subjectType" <> 'image');
