-- DO NOT MERGE. Seed for the FP live read preview demo (dev database only; never production).
-- Idempotent: rerunning changes nothing. Fails, and writes nothing, if FeaturePageTopic 1 or
-- CommentV3 4055384-4055387 already exist as different rows. Needs users 1 and 2 to exist.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "FeaturePageTopic"
             WHERE id = 1 AND urn <> 'urn:data.civitai.com:feature-pages/features/demo-live-read') THEN
    RAISE EXCEPTION 'FeaturePageTopic 1 is another topic: not the demo database';
  END IF;
  IF EXISTS (SELECT 1 FROM "CommentV3"
             WHERE id BETWEEN 4055384 AND 4055387 AND ("entityType" <> 'featurePage' OR "entityId" <> 1)) THEN
    RAISE EXCEPTION 'CommentV3 4055384-4055387 hold other comments: not the demo database';
  END IF;
  IF (SELECT count(*) FROM "User" WHERE id IN (1, 2)) <> 2 THEN
    RAISE EXCEPTION 'users 1 and 2 must exist';
  END IF;
END $$;

INSERT INTO "FeaturePageTopic" (id, urn, kind)
VALUES (1, 'urn:data.civitai.com:feature-pages/features/demo-live-read', 'feature')
ON CONFLICT DO NOTHING;

INSERT INTO "CommentTopic" ("entityType", "entityId")
VALUES ('featurePage', 1)
ON CONFLICT DO NOTHING;

INSERT INTO "CommentV3" (id, "entityType", "entityId", "userId", content, hidden)
VALUES
  (4055384, 'featurePage', 1, 1, '<p>Love that comments now come straight from the data platform.</p>', false),
  (4055385, 'featurePage', 1, 2, '<p>Does this show &lt;b>bold&lt;/b> &amp; &lt;script>alert(1)&lt;/script>? It should print as plain text.</p>', false),
  (4055386, 'featurePage', 1, 1, '<p>Second reply, newest first.</p>', false),
  (4055387, 'featurePage', 1, 2, '<p>A moderator hid this one on civitai; the live read must drop it.</p>', true)
ON CONFLICT DO NOTHING;

INSERT INTO "FeaturePageCommentMirror" ("commentId", "userId", "requestId")
VALUES
  (4055384, 1, 'demo-live-read-1'),
  (4055385, 2, 'demo-live-read-2'),
  (4055386, 1, 'demo-live-read-3'),
  (4055387, 2, 'demo-live-read-4')
ON CONFLICT DO NOTHING;

-- Keep the id sequences ahead of the explicit ids (a no-op when they already are).
SELECT setval(pg_get_serial_sequence('"FeaturePageTopic"', 'id'),
              GREATEST((SELECT max(id) FROM "FeaturePageTopic"), 1));
SELECT setval(pg_get_serial_sequence('"CommentV3"', 'id'),
              GREATEST((SELECT max(id) FROM "CommentV3"), 4055387));

COMMIT;
