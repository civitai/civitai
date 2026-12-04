/**
 * The tag recompute (`update_nsfw_levels_new`) over `ids`, leaving out songs: a song is rated only by
 * its own scans, and a recompute from its tags alone could take it below the level they earned. Null
 * when no id is an integer, so the caller runs nothing. The moderator app keeps the same rule in its
 * own Kysely calls.
 */
export function tagLevelRecomputeSql(ids: number[]): string | null {
  const valid = [...new Set(ids)].filter(Number.isInteger);
  if (!valid.length) return null;
  return `SELECT update_nsfw_levels_new(ARRAY(SELECT id FROM "Image" WHERE id = ANY(ARRAY[${valid.join(
    ','
  )}]::int[]) AND type <> 'audio'))`;
}
