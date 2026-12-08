// Server-only: `retracted-media-tier` reaches node:crypto, and `minor-review-activity` is imported by
// client code.
import { liveMinorTagOnClearedImageSql } from './minor-review-activity';
import { notWithheldImageSql } from './retracted-media-tier';

/**
 * SQL: the live minor-related tags a not-a-minor ruling disables on `imageIds`, each with its
 * attributes for the undo row. An image withheld from moderators keeps its tags, whatever the ruling
 * moderator's grant.
 */
export const minorTagsToDisableSql = (imageIds: number[]) => {
  if (!imageIds.every(Number.isSafeInteger)) throw new Error(`Bad image ids: ${imageIds}`);
  return `
    SELECT t."imageId", t."tagId", n.attributes
    FROM "TagsOnImageDetails" t
    JOIN "TagsOnImageNew" n ON n."imageId" = t."imageId" AND n."tagId" = t."tagId"
    JOIN "Image" i ON i.id = t."imageId"
    WHERE t."imageId" = ANY(ARRAY[${imageIds.join(', ')}]::int[])
      AND ${liveMinorTagOnClearedImageSql('t', 'i')}
      AND ${notWithheldImageSql('t."imageId"', { csamReview: false })}`;
};
