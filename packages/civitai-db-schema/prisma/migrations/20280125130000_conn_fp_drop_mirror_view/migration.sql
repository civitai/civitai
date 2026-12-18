-- Drops the connector's view of "FeaturePageCommentMirror": feature-comments@1.4.0 and later read the
-- other six conn_fp views, not this one. The public table stays: the site records each Feature Pages
-- send and edit request in it.
--
-- MANUAL APPLY as the owner of the conn_fp views, only where no connector before 1.4.0 runs. No CASCADE,
-- so it fails if anything still depends on the view. Undo: the CREATE VIEW in
-- 20280108140000_conn_fp_scoping_views, then the connector role's grant.
DROP VIEW IF EXISTS conn_fp."FeaturePageCommentMirror";
