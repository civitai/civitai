-- Apply AFTER the client carrying this value has deployed, and BEFORE
-- 20280109120000_article_rerate_image_triggers, whose triggers write it. No app code writes the
-- label; every JobQueue reader filters on its own type, so an old pod never decodes it.
ALTER TYPE "JobQueueType" ADD VALUE IF NOT EXISTS 'UpdateArticleImages';
