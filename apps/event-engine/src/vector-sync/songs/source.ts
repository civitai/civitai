import type { Pool } from 'pg';
import { eligibleSql } from '../eligibility';
import { csamFlaggedImageSql } from '../image-flags';
import { normalizeTitle } from '../models/document';
import { songDocument } from './document';

/** Songs of "Image", unaliased for the walks; matches the partial index `Image_audio_id_idx`. */
export const SONG_WHERE = `type = 'audio'`;

/** The `EntityModeration.entityType` of a song's lyrics verdict (song-rating.ts on the site). */
const TRACK_LYRICS_ENTITY_TYPE = 'TrackLyrics';

/**
 * Which songs get a point: the image rules (eligibility.ts) on a published, non-private post by an
 * owner who is neither banned nor deleted, rated and not CSAM-flagged. A superset of the songs
 * text index's rule (`songSearchEligibleWhere`, src/server/search-index/song-index-eligibility.ts):
 * the site re-reads every hit through the viewer's own visibility, so a point this keeps that the
 * site would not is dropped there, never shown.
 */
export const SONG_ELIGIBLE_SQL = `i.type = 'audio' AND ${eligibleSql('i')}
  AND i."nsfwLevel" != 0
  AND NOT ${csamFlaggedImageSql('i')}
  AND p."publishedAt" < now() AND p.availability != 'Private'
  AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL`;

/**
 * Lyrics count only with their own clean verdict, as `getSongLyrics` reads them; a song whose
 * lyrics are unreviewed or blocked is indexed without them.
 */
const LYRICS_CLEAN_SQL = `EXISTS (
  SELECT 1 FROM "EntityModeration" em
  WHERE em."entityType" = '${TRACK_LYRICS_ENTITY_TYPE}' AND em."entityId" = i.id
    AND em.status = 'Succeeded' AND em.blocked IS NOT TRUE)`;

/**
 * The tags an owner attached and still may: plain PG labels (tagsOnSong.service.ts). The site also
 * drops its moderated set, which is never a UserGenerated or Label PG tag.
 */
const SONG_TAG_SQL = `toi.source::text = 'User' AND NOT toi.automated AND NOT toi.disabled
  AND t.type::text IN ('UserGenerated', 'Label') AND t."nsfwLevel" = 1
  AND NOT t."adminOnly" AND NOT t.unlisted AND NOT t."isCategory"`;

export type SongPayload = {
  /** Exact-title key, see normalizeTitle. */
  title_normalized: string;
  /** The embedded document, for phrase filters. */
  search_text: string;
  title: string | null;
  genre: string | null;
  /** Every enabled tag id, the genre's included: the /music page filters genre as a tag id. */
  tagIds: number[];
  /** Image.nsfwLevel: already the song's final level (title, lyrics and cover folded in). */
  nsfwLevel: number;
  sortAt: string;
  userId: number;
  username: string | null;
  postId: number;
  /** sha256 of search_text: a point whose hash differs is re-embedded. */
  docHash: string;
  /** Set on write, see withPayloadHash. */
  payloadHash?: string;
};

type Row = {
  id: number;
  title: string | null;
  genre: string | null;
  nsfwLevel: number;
  sortAt: Date;
  userId: number;
  username: string | null;
  postId: number;
  lyrics: string | null;
  tagIds: number[] | null;
  tags: string[] | null;
};

/** The payloads of the eligible songs among `ids`; an id missing from the map gets no point. */
export async function getSongDocs(
  pg: Pick<Pool, 'query'>,
  ids: number[]
): Promise<Map<number, SongPayload>> {
  if (!ids.length) return new Map();
  const { rows } = await pg.query<Row>(
    `SELECT i.id,
       CASE WHEN jsonb_typeof(i.metadata->'title') = 'string' THEN i.metadata->>'title' END AS title,
       tr.genre, i."nsfwLevel", i."sortAt", i."userId", u.username, i."postId",
       CASE WHEN ${LYRICS_CLEAN_SQL} THEN left(tl.text, 20000) END AS lyrics,
       (SELECT array_agg(toi."tagId" ORDER BY toi."tagId") FROM "TagsOnImageDetails" toi
         WHERE toi."imageId" = i.id AND NOT toi.disabled) AS "tagIds",
       (SELECT array_agg(t.name ORDER BY t.name) FROM "TagsOnImageDetails" toi
         JOIN "Tag" t ON t.id = toi."tagId"
         WHERE toi."imageId" = i.id AND ${SONG_TAG_SQL}) AS tags
     FROM "Image" i
     JOIN "Post" p ON p.id = i."postId"
     JOIN "User" u ON u.id = i."userId"
     LEFT JOIN "Track" tr ON tr."imageId" = i.id
     LEFT JOIN "TrackLyrics" tl ON tl."imageId" = i.id
     WHERE i.id = ANY($1::int[]) AND ${SONG_ELIGIBLE_SQL}`,
    [ids]
  );
  const docs = new Map<number, SongPayload>();
  for (const row of rows) {
    const title = row.title?.trim() || null;
    const { text, docHash } = songDocument({
      title,
      username: row.username,
      genre: row.genre,
      tags: row.tags ?? [],
      lyrics: row.lyrics,
    });
    docs.set(row.id, {
      title_normalized: normalizeTitle(title ?? ''),
      search_text: text,
      title,
      genre: row.genre,
      tagIds: row.tagIds ?? [],
      nsfwLevel: row.nsfwLevel,
      sortAt: new Date(row.sortAt).toISOString(),
      userId: row.userId,
      username: row.username,
      postId: row.postId,
      docHash,
    });
  }
  return docs;
}
