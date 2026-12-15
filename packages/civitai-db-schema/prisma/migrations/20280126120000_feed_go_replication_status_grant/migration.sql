-- Let the feed-go service's primary login run get_replication_status(), as the web and writer
-- logins already can (20261122120000_function_execute_grants, which revoked it from PUBLIC).
--
-- GET /api/v1/model-versions/{id} on feed-go checks an `etag` query the way checkNotUpToDate does
-- (FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG). Without EXECUTE every check fails, and a failed check
-- reads as "not up to date", so every such answer would carry X-Expires where the app's would not.
--
-- A function or role a database does not have (local and preview databases) is skipped.
DO $$
BEGIN
  IF to_regprocedure('public.get_replication_status()') IS NOT NULL
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'feed_go_primary_ro') THEN
    GRANT EXECUTE ON FUNCTION public.get_replication_status() TO feed_go_primary_ro;
  END IF;
END $$;
