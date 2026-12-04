/**
 * The song document: one text per song, embedded for semantic search and stored as `search_text`
 * for phrase filters. Lyrics come last, so a long song loses lyric lines to the cut, never its
 * title or genre.
 */
import { createHash } from 'crypto';
import { cleanHtml, DOCUMENT_MAX_CHARS } from '../models/document';

export type SongSource = {
  title: string | null;
  username: string | null;
  genre: string | null;
  tags: string[];
  /** Only lyrics with their own clean verdict; null otherwise and for an instrumental. */
  lyrics: string | null;
};

export function songDocument(song: SongSource) {
  const genre = song.genre?.toLowerCase() ?? '';
  // The genre is also attached as a tag; listing it twice would weight it over the title.
  const tags = [...new Set(song.tags.map(cleanHtml).filter((t) => t && t.toLowerCase() !== genre))];
  const text = [
    `Title: ${cleanHtml(song.title)}`,
    `Creator: ${song.username ?? ''}`,
    `Genre: ${song.genre ?? ''}`,
    `Tags: ${tags.join(', ')}`,
    `Lyrics: ${(song.lyrics ?? '').replace(/\s+/g, ' ').trim()}`,
  ]
    .join('\n')
    // Code points, so a cut never splits a surrogate pair.
    .match(/[\s\S]/gu)!
    .slice(0, DOCUMENT_MAX_CHARS)
    .join('');
  return { text, docHash: createHash('sha256').update(text).digest('hex') };
}
