-- Rejecting a collection entry you added yourself now removes it (updateCollectionItemsStatus).
-- This removes the rows the old behaviour left behind: REJECTED entries in non-contest
-- collections that were rejected by the same user who added them. Rejections of someone else's
-- submission keep their row (it blocks a resubmit), and auto-featured tombstones stay.
--
-- Before applying, count the rows and keep their ids:
--   SELECT count(*), count(DISTINCT ci."collectionId") FROM "CollectionItem" ci
--   JOIN "Collection" c ON c.id = ci."collectionId"
--   WHERE ci.status = 'REJECTED' AND ci."addedById" = ci."reviewedById"
--     AND c.mode IS DISTINCT FROM 'Contest'
--     AND (ci.note IS NULL OR ci.note NOT LIKE 'auto-featured:%');
--   \copy (SELECT ci.* FROM ... same WHERE ...) TO 'collection-self-rejected-items.csv' CSV HEADER

DELETE FROM "CollectionItem" ci
USING "Collection" c
WHERE c.id = ci."collectionId"
  AND ci.status = 'REJECTED'
  AND ci."addedById" = ci."reviewedById"
  AND c.mode IS DISTINCT FROM 'Contest'
  AND (ci.note IS NULL OR ci.note NOT LIKE 'auto-featured:%');
