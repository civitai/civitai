-- Idempotent: applied by hand, possibly more than once.
-- Reports on rating images join "KnightsQuestionReport": "itemId" is then the rating item (the negative of the reference
-- image's id for a skill check) and "reason" one of the block reasons. The yes/no question the reviewers answer about a
-- reported image needs its axis row, which only the yes/no import writes for the other axes.
-- Order: apply this, then in the same window grant the Knights app's role (knights-app-grants.ts lists it):
--   UPDATE ("resolvedAt") on "KnightsImagePull".
-- Then deploy the main app, the moderator app and Knights, in that order. Knights before this file fails every
-- report of a rating image.
ALTER TABLE "KnightsQuestionReport" DROP CONSTRAINT IF EXISTS "KnightsQuestionReport_reason_check";
ALTER TABLE "KnightsQuestionReport" ADD CONSTRAINT "KnightsQuestionReport_reason_check" CHECK ("reason" IN (
  'image', 'question',
  'InappropriateMinors', 'RealisticMinors', 'DepictsRealPerson', 'Bestiality', 'Other'
));
-- The daily report cap counts a player's reports since midnight UTC.
CREATE INDEX IF NOT EXISTS "KnightsQuestionReport_playerId_createdAt_idx" ON "KnightsQuestionReport" ("playerId", "createdAt");

INSERT INTO "KnightsQuestion" ("key", "kind", "prompt", "options", "minRank", "votesToResolve", "maxVotes", "threshold")
VALUES (
  'knights.yesno.content_check', 'bool', 'Answer the question about this image.',
  '[{"value":"yes","label":"Yes"},{"value":"no","label":"No"}]'::jsonb, 'Templar', 4, 10, 0.5
)
ON CONFLICT ("key") DO NOTHING;
