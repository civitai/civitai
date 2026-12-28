-- One row per (challenge, image) whose entry fee is fully paid: both ledger legs confirmed by
-- chargeEntryFees. The row is written in the same statement that grows Challenge.prizePool, so a
-- pool contribution is credited at most once per entry even when a pool leg commits and the call
-- then throws. A pool leg charged by code older than this table is recorded without a credit. It
-- is state, not an event log. entryRemovedAt is stamped when the entry's CollectionItem is
-- deleted, so a reconcile can tell a withdrawn entry from one that never landed.
--
-- MANUAL APPLY, per environment, BEFORE the code that writes it deploys: that code fails every
-- paid contest save while the table is missing. Then run the ChallengeEntryFee backfill once
-- after the migration and once more after the rollout ends. The pool does not depend on it; the
-- reconcile's withdrawal verdicts do.
CREATE TABLE public."ChallengeEntryFee" (
  "challengeId" INTEGER NOT NULL REFERENCES public."Challenge"("id") ON DELETE CASCADE,
  "imageId" INTEGER NOT NULL,
  "collectionId" INTEGER NOT NULL,
  "userId" INTEGER NOT NULL,
  "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "entryRemovedAt" TIMESTAMP(3),
  -- Written by the backfill for legs charged before this table existed: no removal trace before then.
  "backfilled" BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY ("challengeId", "imageId")
);
CREATE INDEX "ChallengeEntryFee_collectionId_imageId_idx" ON public."ChallengeEntryFee" ("collectionId", "imageId");

-- Statement-level, so a bulk delete or an image-delete cascade on CollectionItem costs one join
-- against the deleted rows per statement, not a lookup per row. Rows outside paid contests match
-- nothing in ChallengeEntryFee.
-- SECURITY DEFINER: it fires on every DELETE on CollectionItem, even one matching no rows, and the
-- UPDATE is checked against the deleting role, so any role that can delete collection items but
-- holds no rights on this table would otherwise fail every delete.
CREATE FUNCTION public.challenge_entry_fee_mark_removed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public."ChallengeEntryFee" f SET "entryRemovedAt" = CURRENT_TIMESTAMP
  FROM removed r
  WHERE r."imageId" IS NOT NULL
    AND f."collectionId" = r."collectionId" AND f."imageId" = r."imageId"
    AND f."entryRemovedAt" IS NULL;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.challenge_entry_fee_mark_removed() FROM PUBLIC;

CREATE TRIGGER challenge_entry_fee_mark_removed
  AFTER DELETE ON public."CollectionItem"
  REFERENCING OLD TABLE AS removed
  FOR EACH STATEMENT EXECUTE FUNCTION public.challenge_entry_fee_mark_removed();
