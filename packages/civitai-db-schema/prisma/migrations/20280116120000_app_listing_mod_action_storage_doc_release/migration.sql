-- App Storage closed keys: widen the app_listing_moderation_events action CHECK
-- Adds ONE moderation action, written by `doc-store-moderation.service.ts` only
-- (`apps.mod.docStore.release`):
--   * 'storage-doc-release' — a moderator reopened a shared-document key that a moderator delete
--                             closed, so the app may create it again.
-- It does not change `app_listings.status` and is withheld from the owner's history.
-- Event shape: see `APP_LISTING_MODERATION_ACTIONS` in `offsite-moderation.schema.ts`.
--
-- MANUAL APPLY. Migrations are not auto-applied to the main database: this file is committed
-- for history and a human runs the SQL below on each environment (preview / dev, then
-- production). CI and deploys do not run it.
--
-- WITHOUT IT a release does not run: it writes its audit row BEFORE it changes anything, so the
-- CHECK's 23514 refuses it with nothing written. (Releases also need the datastore migration
-- `src/server/services/apps/migrations/20261210143000_appdata_doc_closed.sql`.)
--
-- ADDITIVE: the new IN-list is a strict superset of the previous widen
-- (20271126120000_app_listing_mod_action_storage_maintenance), so no existing row can violate
-- it. DROP then ADD in one transaction, so the table is never without the constraint.
-- Idempotent: re-running it is a no-op.
--
-- LOCKING: the DROP + ADD takes an ACCESS EXCLUSIVE lock on the table and the ADD validates
-- every row. `lock_timeout` bounds the wait for that lock to 5s; on a timeout, re-run it.
--
-- ROLLBACK: re-run the previous widen. That fails while any 'storage-doc-release' event exists,
-- by design: those rows are the audit trail.
--
-- Verify by reading the constraint back (`pg_get_constraintdef`).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "app_listing_moderation_events"
  DROP CONSTRAINT IF EXISTS "app_listing_mod_events_action_check";
ALTER TABLE "app_listing_moderation_events"
  ADD  CONSTRAINT "app_listing_mod_events_action_check"
  CHECK ("action" IN (
    'delist',
    'relist',
    'claim',
    'purge',
    'report-resolve',
    'report-dismiss',
    'reset-to-pending',
    'owner-unpublish',
    'owner-republish',
    'message-owner',
    'purge-user-storage',
    'set-visibility',
    'rating-change',
    'storage-doc-hide',
    'storage-doc-unhide',
    'storage-doc-delete',
    'storage-doc-dismiss',
    'storage-doc-release',
    'storage-mark-migration',
    'storage-collection-purge',
    'moderator-edit',
    'set-official',
    'offline-cut',
    'offline-cut-failed'
  ));
COMMIT;
